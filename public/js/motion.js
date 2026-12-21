import { extractLivenessFrameSignal, LivenessChallengeTracker } from './liveness-detector.js';

// Only the outcome is reported. Frames and landmarks stay on the device.
export async function checkMotion(video, note, consentCurrent) {
  if (!video?.srcObject?.getVideoTracks().some(t => t.enabled && t.readyState === 'live')) return 'unavailable';
  const valid = () => video.isConnected && consentCurrent() && !video.hidden;
  let model;
  try {
    note.textContent = 'Preparing camera check…';
    const { FilesetResolver, FaceLandmarker } = await import('/vision/vision_bundle.mjs');
    const files = await FilesetResolver.forVisionTasks('/vision/wasm');
    if (!valid()) return 'unavailable';
    model = await FaceLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: '/models/face_landmarker.task', delegate: 'CPU' },
      runningMode: 'VIDEO', numFaces: 2, outputFaceBlendshapes: true
    });
    const direction = crypto.getRandomValues(new Uint8Array(1))[0] % 2 ? 'turn_head_left' : 'turn_head_right';
    const tracker = new LivenessChallengeTracker(['blink', direction]);
    const end = performance.now() + 18000;
    let frame = -1;
    while (valid() && performance.now() < end) {
      if (video.readyState >= 2 && video.currentTime !== frame) {
        frame = video.currentTime;
        const result = model.detectForVideo(video, performance.now());
        const state = tracker.observe(extractLivenessFrameSignal(result, Date.now()));
        note.textContent = state.guidance;
        if (state.completed) return 'completed';
      }
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    return 'incomplete';
  } catch (err) {
    console.warn('Motion check unavailable', err.name);
    return 'unavailable';
  } finally {
    model?.close();
  }
}
