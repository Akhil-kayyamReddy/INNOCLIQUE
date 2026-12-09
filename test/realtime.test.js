// Realtime fan-out between app instances (PostgreSQL LISTEN/NOTIFY). Each
// createBus() below behaves like a separate server process.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startTestServer, stopTestServer, db, realtime } from './helpers.js';

before(startTestServer);
after(stopTestServer);

const buses = [];
const bus = async (opts) => {
  const b = realtime().createBus(opts);
  buses.push(b);
  await b.start();
  return b;
};
after(() => Promise.all(buses.map((b) => b.stop({ silent: true }))));

/** Stands in for an Express response holding an SSE stream. */
function fakeRes() {
  const events = [];
  const closers = [];
  return {
    events,
    writeHead() {},
    write(chunk) {
      const ev = /^event: (.+)$/m.exec(chunk)?.[1];
      const data = /^data: (.+)$/m.exec(chunk)?.[1];
      if (ev) events.push({ event: ev, data: data ? JSON.parse(data) : null });
      return true;
    },
    on(name, fn) { if (name === 'close') closers.push(fn); },
    close() { closers.splice(0).forEach((f) => f()); },
    of: (name) => events.filter((e) => e.event === name),
    lastCount: () => events.filter((e) => e.event === 'presence').at(-1)?.data.count
  };
}
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const viewer = (name) => ({ role: 'observer', name });

test('an event published on one instance reaches the others, and its own subscribers once', async () => {
  const room = crypto.randomUUID();
  const b = await bus({ instanceId: 'instance-b' });
  const onB = fakeRes();
  b.subscribe(room, onB, viewer('On B'));
  const onA = fakeRes();
  realtime().subscribe(room, onA, viewer('On A'));
  await realtime().realtimeReady();

  await realtime().publish(room, 'wb_text', { text: 'Design a rate limiter' });
  const got = await waitFor(() => onB.of('wb_text')[0]);
  assert.equal(got.data.text, 'Design a rate limiter');
  await pause(300);
  assert.equal(onA.of('wb_text').length, 1, 'no echo back to the publishing instance');
  assert.equal(onB.of('wb_text').length, 1);

  const other = fakeRes();
  b.subscribe(crypto.randomUUID(), other, viewer('Elsewhere'));
  await realtime().publish(room, 'ended', { by: 'host' });
  await waitFor(() => onB.of('ended')[0]);
  assert.equal(other.of('ended').length, 0, 'other rooms hear nothing');
  for (const r of [onA, onB, other]) r.close();
});

test('events bigger than a NOTIFY payload travel by reference and keep their order', async () => {
  const room = crypto.randomUUID();
  const b = await bus({ instanceId: 'instance-big' });
  const onB = fakeRes();
  b.subscribe(room, onB, viewer('On B'));
  const points = Array.from({ length: 3000 }, (_, i) => [i % 4000, (i * 7) % 4000]);
  await realtime().publish(room, 'wb_stroke', { stroke: { color: '#2563EB', width: 3, points } });
  await realtime().publish(room, 'wb_clear', {});
  await waitFor(() => onB.of('wb_clear')[0]);
  assert.deepEqual(onB.events.filter((e) => e.event !== 'presence').map((e) => e.event), ['wb_stroke', 'wb_clear'], 'the big stroke is not overtaken');
  assert.equal(onB.of('wb_stroke')[0].data.stroke.points.length, 3000);
  const spilled = await db().withSystem((t) => t.val('SELECT COUNT(*)::int FROM realtime_spill'));
  assert.ok(spilled >= 1);
  const asTenant = await db().withTx({ tenantId: crypto.randomUUID() }, (t) => t.val('SELECT COUNT(*)::int FROM realtime_spill'));
  assert.equal(asTenant, 0, 'room content in transit is hidden from tenant sessions');
  onB.close();
});

test('presence counts add up across instances; a dead instance drops out', async () => {
  const room = crypto.randomUUID();
  const fast = { heartbeatMs: 100, staleMs: 500 };
  const c = await bus({ instanceId: 'instance-c', ...fast });
  const d = await bus({ instanceId: 'instance-d', ...fast });
  const onC = fakeRes();
  c.subscribe(room, onC, viewer('Interviewer'));
  assert.equal(onC.lastCount(), 1);
  await pause(150);
  const onD = fakeRes();
  d.subscribe(room, onD, viewer('Candidate'));
  await waitFor(() => onC.lastCount() === 2);
  assert.equal(onD.lastCount(), 2);

  // A third instance leaves politely: everyone hears at once.
  const e = await bus({ instanceId: 'instance-e', ...fast });
  const onE = fakeRes();
  e.subscribe(room, onE, viewer('Observer'));
  await waitFor(() => onC.lastCount() === 3 && onD.lastCount() === 3);
  await e.stop();
  await waitFor(() => onC.lastCount() === 2);

  // D crashes (no goodbye): its count expires.
  await d.stop({ silent: true });
  await waitFor(() => onC.lastCount() === 1, 3000);
  assert.equal(c.presenceCount(room), 1);
  onC.close();
});

test('the listener reconnects after its connection is dropped', async () => {
  const room = crypto.randomUUID();
  const b = await bus({ instanceId: 'reconnect-test' });
  const onB = fakeRes();
  b.subscribe(room, onB, viewer('On B'));
  const killed = await db().withSystem((t) => t.val(
    `SELECT COUNT(pg_terminate_backend(pid))::int FROM pg_stat_activity WHERE application_name = 'innoclique-realtime:reconnec'`));
  assert.equal(killed, 1);
  // Keep publishing until the bus is back on its own (first retry after 1 s).
  const t0 = Date.now();
  for (let n = 0; !onB.of('wb_text').length; n += 1) {
    assert.ok(Date.now() - t0 < 6000, 'reconnected within 6 s');
    await realtime().publish(room, 'wb_text', { text: `try ${n}` });
    await pause(150);
  }
  onB.close();
});

test('REALTIME_BUS=memory keeps events in one process', async () => {
  const room = crypto.randomUUID();
  const m = realtime().createBus({ instanceId: 'memory', mode: 'memory' });
  buses.push(m);
  const listening = await bus({ instanceId: 'instance-listening' });
  const onM = fakeRes();
  const onL = fakeRes();
  m.subscribe(room, onM, viewer('Memory'));
  listening.subscribe(room, onL, viewer('Listening'));
  await m.publish(room, 'wb_text', { text: 'local only' });
  assert.equal(onM.of('wb_text').length, 1);
  await realtime().publish(room, 'wb_clear', {});
  await waitFor(() => onL.of('wb_clear')[0]);
  await pause(200);
  assert.equal(onL.of('wb_text').length, 0, 'nothing left the memory bus');
  assert.equal(onM.of('wb_clear').length, 0, 'and it hears nothing from others');
  onM.close();
  onL.close();
});
