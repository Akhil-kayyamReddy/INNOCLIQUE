// Server-sent events for interview rooms (whiteboard strokes, live transcript,
// presence, call ended), across any number of app instances.
//
// Each instance holds its own SSE connections. publish() writes to this
// instance's subscribers at once, then sends the event to the other instances
// with PostgreSQL NOTIFY; each instance LISTENs (from its first subscriber on)
// and ignores its own echoes. No extra infrastructure is needed.
//  - NOTIFY payloads are capped at 8000 bytes, so bigger events are parked in
//    realtime_spill and the notification carries the row id. Notifications are
//    handled one at a time, so events keep their order.
//  - Presence counts are summed across instances: an instance announces its
//    per-room count when it changes and every 20 s; a count not refreshed for
//    a minute (its instance died) is dropped.
// REALTIME_BUS=memory keeps everything in this process (single instance).
import crypto from 'node:crypto';
import pg from 'pg';
import { config } from '../config.js';
import { pool, withSystem } from '../db.js';

const CHANNEL = 'innoclique_room';
const MAX_INLINE_BYTES = 7500;
const log = (...a) => { if (!config.isTest) console.log('[realtime]', ...a); };

export function createBus({
  instanceId = crypto.randomUUID(),
  mode = config.realtime.bus,
  connectionString = config.databaseUrl,
  heartbeatMs = 20_000,
  staleMs = 60_000
} = {}) {
  const rooms = new Map(); // interviewId -> Set<{ res, who }>
  const remote = new Map(); // interviewId -> Map<instanceId, { count, at }>
  let listener = null;
  let starting = null;
  let heartbeat = null;
  let retryTimer = null;
  let stopped = false;
  let retryMs = 1000;
  let chain = Promise.resolve();
  const fanOut = mode === 'postgres';

  const localCount = (id) => rooms.get(id)?.size || 0;
  function totalCount(id) {
    let n = localCount(id);
    for (const v of remote.get(id)?.values() || []) n += v.count;
    return n;
  }
  function setRemote(from, id, count) {
    if (!remote.has(id)) remote.set(id, new Map());
    const m = remote.get(id);
    if (count > 0) m.set(from, { count, at: Date.now() });
    else m.delete(from);
    if (!m.size) remote.delete(id);
  }

  function deliver(id, event, data) {
    const subs = rooms.get(id);
    if (!subs) return;
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const s of subs) s.res.write(msg);
  }

  async function notify(msg) {
    if (!fanOut || stopped) return;
    try {
      let body = JSON.stringify({ o: instanceId, ...msg });
      if (Buffer.byteLength(body) > MAX_INLINE_BYTES) {
        const ref = await withSystem((db) => db.val('INSERT INTO realtime_spill (payload_json) VALUES ($1) RETURNING id', [body]));
        body = JSON.stringify({ o: instanceId, ref: String(ref) });
      }
      await pool.query('SELECT pg_notify($1, $2)', [CHANNEL, body]);
    } catch (err) {
      log('notify failed:', err.message);
    }
  }

  async function handle(raw) {
    let msg = JSON.parse(raw);
    if (msg.o === instanceId) return;
    if (msg.ref) {
      msg = await withSystem((db) => db.val('SELECT payload_json FROM realtime_spill WHERE id = $1', [msg.ref]));
      if (!msg) return;
    }
    if (msg.k === 'event') deliver(msg.r, msg.e, msg.d);
    else if (msg.k === 'count') {
      setRemote(msg.o, msg.r, msg.n);
      if (msg.p) deliver(msg.r, 'presence', { ...msg.p, count: totalCount(msg.r) });
    } else if (msg.k === 'counts') {
      for (const [id, n] of Object.entries(msg.c)) {
        const before = totalCount(id);
        setRemote(msg.o, id, n);
        if (totalCount(id) !== before) deliver(id, 'presence', { count: totalCount(id) });
      }
    } else if (msg.k === 'hello' && rooms.size) {
      announceCounts();
    }
  }

  function announceCounts() {
    if (!rooms.size) return;
    notify({ k: 'counts', c: Object.fromEntries([...rooms.keys()].map((id) => [id, localCount(id)])) });
  }

  function tick() {
    announceCounts();
    // Forget instances that stopped announcing, and tell this instance's clients.
    const now = Date.now();
    for (const [id, m] of remote) {
      let dropped = false;
      for (const [from, v] of m) if (now - v.at > staleMs) { m.delete(from); dropped = true; }
      if (!m.size) remote.delete(id);
      if (dropped) deliver(id, 'presence', { online: false, count: totalCount(id) });
    }
    withSystem((db) => db.query(`DELETE FROM realtime_spill WHERE created_at < NOW() - INTERVAL '2 minutes'`)).catch(() => {});
  }

  async function connect() {
    const client = new pg.Client({ connectionString, application_name: `innoclique-realtime:${instanceId.slice(0, 8)}` });
    client.on('notification', (n) => {
      if (n.channel !== CHANNEL) return;
      chain = chain.then(() => handle(n.payload)).catch((err) => log('bad notification:', err.message));
    });
    client.on('error', (err) => { log('listener error:', err.message); lost(client); });
    client.on('end', () => lost(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
    } catch (err) {
      lost(client);
      throw err;
    }
    listener = client;
    retryMs = 1000;
    await notify({ k: 'hello' });
    announceCounts();
  }

  /** A listener connection failed or closed: drop it and try again with backoff. */
  function lost(client) {
    if (client.lost) return;
    client.lost = true;
    if (listener === client) listener = null;
    client.removeAllListeners();
    client.on('error', () => {});
    client.end().catch(() => {});
    if (stopped || retryTimer) return;
    const wait = retryMs;
    retryMs = Math.min(retryMs * 2, 30_000);
    log(`listener lost; reconnecting in ${wait} ms`);
    retryTimer = setTimeout(() => { retryTimer = null; start().catch(() => {}); }, wait);
    retryTimer.unref();
  }

  /** Starts listening (on the first subscriber). Resolves once LISTEN is active; safe to call repeatedly. */
  function start() {
    if (!fanOut || stopped || listener) return Promise.resolve();
    if (!starting) {
      starting = connect().catch((err) => { log('listener failed to start:', err.message); throw err; }).finally(() => { starting = null; });
      if (!heartbeat) { heartbeat = setInterval(tick, heartbeatMs); heartbeat.unref(); }
    }
    return starting;
  }

  function presenceChanged(id, who, online) {
    deliver(id, 'presence', { who, online, count: totalCount(id) });
    notify({ k: 'count', r: id, n: localCount(id), p: { who, online } });
  }

  return {
    instanceId,
    start,
    /** Opens an SSE stream on res for the room, and starts listening to other instances. */
    subscribe(interviewId, res, who) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write('retry: 3000\n\n');
      start().catch(() => {}); // retried in the background; this instance's own room keeps working
      const sub = { res, who };
      if (!rooms.has(interviewId)) rooms.set(interviewId, new Set());
      rooms.get(interviewId).add(sub);
      presenceChanged(interviewId, who, true);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      ping.unref();
      res.on('close', () => {
        clearInterval(ping);
        rooms.get(interviewId)?.delete(sub);
        if (!rooms.get(interviewId)?.size) rooms.delete(interviewId);
        presenceChanged(interviewId, who, false);
      });
    },
    /** Sends an event to everyone in the room, on every instance. Returns when it has been handed to PostgreSQL. */
    publish(interviewId, event, data) {
      deliver(interviewId, event, data);
      return notify({ k: 'event', r: interviewId, e: event, d: data });
    },
    presenceCount: totalCount,
    /** Stops listening. Unless silent, other instances are told this one's rooms are now empty. */
    async stop({ silent = false } = {}) {
      if (!silent && rooms.size) await notify({ k: 'counts', c: Object.fromEntries([...rooms.keys()].map((id) => [id, 0])) });
      stopped = true;
      clearInterval(heartbeat);
      clearTimeout(retryTimer);
      heartbeat = null;
      await starting?.catch(() => {});
      const l = listener;
      listener = null;
      if (l) { l.removeAllListeners(); l.on('error', () => {}); await l.end().catch(() => {}); }
    }
  };
}

const bus = createBus();
export const subscribe = (interviewId, res, who) => bus.subscribe(interviewId, res, who);
export const publish = (interviewId, event, data) => bus.publish(interviewId, event, data);
export const presenceCount = (interviewId) => bus.presenceCount(interviewId);
export const stopRealtime = (opts) => bus.stop(opts);
export const realtimeReady = () => bus.start();
export const realtimeInstanceId = bus.instanceId;
