// Server-sent events for interview rooms (whiteboard strokes, live transcript,
// presence, call ended). In-process only: run a single app instance, or swap
// publish() for Redis pub/sub / VideoSDK PubSub when scaling horizontally.
const rooms = new Map(); // interviewId -> Set<{ res, who }>

export function subscribe(interviewId, res, who) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(`retry: 3000\n\n`);
  const sub = { res, who };
  if (!rooms.has(interviewId)) rooms.set(interviewId, new Set());
  rooms.get(interviewId).add(sub);
  publish(interviewId, 'presence', { who, online: true, count: rooms.get(interviewId).size });
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  res.on('close', () => {
    clearInterval(ping);
    rooms.get(interviewId)?.delete(sub);
    if (!rooms.get(interviewId)?.size) rooms.delete(interviewId);
    else publish(interviewId, 'presence', { who, online: false, count: rooms.get(interviewId).size });
  });
}

export function publish(interviewId, event, data) {
  const subs = rooms.get(interviewId);
  if (!subs) return;
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const s of subs) s.res.write(msg);
}

export const presenceCount = (interviewId) => rooms.get(interviewId)?.size || 0;
