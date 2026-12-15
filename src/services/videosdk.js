// VideoSDK adapter (https://docs.videosdk.live). With VIDEOSDK_API_KEY/SECRET set,
// rooms are created through the REST API and participants get short-lived join
// tokens; otherwise the app runs a local in-browser room (camera preview,
// browser speech captions, shared whiteboard over SSE) with no media relay.
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

export const VIDEOSDK_JS_URL = process.env.VIDEOSDK_JS_URL || 'https://sdk.videosdk.live/js-sdk/1.3.3/videosdk.js';

function token({ roles = ['rtc'], permissions = ['allow_join'], roomId, participantId, ttl = '3h' } = {}) {
  const payload = { apikey: config.videosdk.apiKey, permissions, version: 2, roles };
  if (roomId) payload.roomId = roomId;
  if (participantId) payload.participantId = participantId;
  return jwt.sign(payload, config.videosdk.secret, { algorithm: 'HS256', expiresIn: ttl });
}

/** Creates a VideoSDK room; returns provider_room_id ("local-*" when not configured). */
export async function createRoom(interviewId) {
  if (!config.videosdk.enabled) return `local-${interviewId}`;
  const res = await fetch(`${config.videosdk.apiBase}/v2/rooms`, {
    method: 'POST',
    headers: { Authorization: token({ roles: ['crawler'], ttl: '10m' }), 'Content-Type': 'application/json' },
    body: JSON.stringify({ customRoomId: interviewId })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.roomId) throw new Error(`VideoSDK room creation failed (HTTP ${res.status}): ${data.error || data.message || 'unknown error'}`);
  return data.roomId;
}

/** Client join config for a participant, or { enabled: false } for local rooms. */
export function joinConfig(roomId, { participantId, candidateId, isHost }) {
  if (!config.videosdk.enabled || !roomId || roomId.startsWith('local-')) return { enabled: false };
  return {
    enabled: true,
    roomId,
    participantId, candidateId,
    captions: process.env.VIDEOSDK_TRANSCRIPTION === 'true',
    jsUrl: VIDEOSDK_JS_URL,
    token: token({ roomId, participantId, permissions: isHost ? ['allow_join', 'allow_mod'] : ['allow_join'] })
  };
}
