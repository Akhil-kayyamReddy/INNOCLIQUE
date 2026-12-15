// A host requests the meeting-wide service once the consenting candidate joins.
// Each client forwards only its own final lines. The API assigns the speaker.
export function wireCaptions(meeting, { host, candidateId, active, save, warn }) {
  let started = false;
  const start = async participant => {
    if (!active() || !host || started || !candidateId || participant.id !== candidateId) return;
    started = true;
    try {
      await meeting.startTranscription({ language: 'en' });
    } catch {
      started = false;
      if (active()) warn('VideoSDK could not start transcription. Check the provider settings.');
    }
  };
  const stop = async () => {
    if (!started) return;
    started = false;
    try {
      await meeting.stopTranscription();
    } catch {
      if (active()) warn('Could not confirm that VideoSDK stopped transcription.');
    }
  };
  meeting.on('participant-left', participant => {
    if (participant.id === candidateId) void stop();
  });
  meeting.on('participant-joined', start);
  meeting.on('meeting-joined', () => meeting.participants?.forEach(start));
  meeting.on('transcription-failed', () => {
    started = false;
    if (active()) warn('VideoSDK transcription stopped.');
  });
  meeting.on('transcription-text', async line => {
    if (!active() || line.participantId !== meeting.localParticipant.id ||
        line.isFinal === false || /interim|partial/i.test(line.type || '')) return;
    const text = line.text?.trim();
    if (!text) return;
    try {
      const key = line.timestamp == null ? crypto.randomUUID() : String(line.timestamp);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key + ':' + text));
      const eventId = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
      if (active()) await save({ text, eventId });
    } catch {
      if (active()) warn('Could not save a caption.');
    }
  });
  return stop;
}
