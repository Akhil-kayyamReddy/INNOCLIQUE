// Adapted from the local Innoclique M1 liveness detector. No frame data leaves the browser.
const LEFT_EYE_OUTER = 33;
const LEFT_EYE_INNER = 133;
const LEFT_EYE_TOP = 159;
const LEFT_EYE_BOTTOM = 145;
const RIGHT_EYE_OUTER = 263;
const RIGHT_EYE_INNER = 362;
const RIGHT_EYE_TOP = 386;
const RIGHT_EYE_BOTTOM = 374;
const NOSE_TIP = 1;
const FACE_LEFT = 234;
const FACE_RIGHT = 454;
function pointAt(points, index) {
    return points[index];
}
function distance(a, b) {
    if (a === undefined || b === undefined) {
        return 0;
    }
    return Math.hypot(a.x - b.x, a.y - b.y);
}
function fallbackEyeBlink(points, topIndex, bottomIndex, outerIndex, innerIndex) {
    const height = distance(pointAt(points, topIndex), pointAt(points, bottomIndex));
    const width = distance(pointAt(points, outerIndex), pointAt(points, innerIndex));
    if (width <= 0) {
        return 0;
    }
    const ratio = height / width;
    return Math.min(1, Math.max(0, (0.22 - ratio) / 0.14));
}
function blendshapeScore(categories, name) {
    const category = categories?.find((item) => item.categoryName === name);
    if (category === undefined || !Number.isFinite(category.score)) {
        return undefined;
    }
    return Math.min(1, Math.max(0, category.score));
}
export function extractLivenessFrameSignal(result, observedAtMs) {
    const faceCount = result.faceLandmarks.length;
    if (faceCount !== 1) {
        return {
            faceCount,
            leftEyeBlink: 0,
            rightEyeBlink: 0,
            yawRatio: 0,
            observedAtMs
        };
    }
    const landmarks = result.faceLandmarks[0] ?? [];
    const categories = result.faceBlendshapes?.[0]?.categories;
    const leftEyeBlink = blendshapeScore(categories, "eyeBlinkLeft") ??
        fallbackEyeBlink(landmarks, LEFT_EYE_TOP, LEFT_EYE_BOTTOM, LEFT_EYE_OUTER, LEFT_EYE_INNER);
    const rightEyeBlink = blendshapeScore(categories, "eyeBlinkRight") ??
        fallbackEyeBlink(landmarks, RIGHT_EYE_TOP, RIGHT_EYE_BOTTOM, RIGHT_EYE_OUTER, RIGHT_EYE_INNER);
    const nose = pointAt(landmarks, NOSE_TIP);
    const leftEye = pointAt(landmarks, LEFT_EYE_OUTER);
    const rightEye = pointAt(landmarks, RIGHT_EYE_OUTER);
    const faceLeft = pointAt(landmarks, FACE_LEFT);
    const faceRight = pointAt(landmarks, FACE_RIGHT);
    const faceWidth = distance(faceLeft, faceRight);
    const eyeMidX = leftEye === undefined || rightEye === undefined ? 0 : (leftEye.x + rightEye.x) / 2;
    const yawRatio = nose === undefined || faceWidth <= 0 ? 0 : (nose.x - eyeMidX) / faceWidth;
    return {
        faceCount,
        leftEyeBlink,
        rightEyeBlink,
        yawRatio,
        observedAtMs
    };
}
function guidanceFor(challenge) {
    if (challenge === "blink") {
        return "Look at the camera and blink once.";
    }
    if (challenge === "turn_head_left") {
        return "Slowly turn your head to your left, then face the camera.";
    }
    return "Slowly turn your head to your right, then face the camera.";
}
export class LivenessChallengeTracker {
    sequence;
    options;
    index = 0;
    results = [];
    blinkPhase = "open";
    blinkClosedAtMs;
    headTurnSamples = 0;
    guidanceOverride;
    constructor(sequence, options = {}) {
        if (sequence.length === 0) {
            throw new Error("Liveness challenge sequence is empty");
        }
        this.sequence = [...sequence];
        this.options = {
            headTurnThreshold: options.headTurnThreshold ?? 0.16,
            blinkClosedThreshold: options.blinkClosedThreshold ?? 0.6,
            blinkOpenThreshold: options.blinkOpenThreshold ?? 0.3,
            blinkWindowMs: options.blinkWindowMs ?? 2500,
            headTurnHoldSamples: options.headTurnHoldSamples ?? 2
        };
    }
    snapshot() {
        const currentChallenge = this.sequence[this.index];
        const completed = currentChallenge === undefined;
        return {
            index: this.index,
            total: this.sequence.length,
            ...(currentChallenge === undefined ? {} : { currentChallenge }),
            guidance: completed
                ? "Face liveness check complete."
                : (this.guidanceOverride ?? this.guidanceForSignal(currentChallenge)),
            progress: this.progressForCurrent(),
            completed,
            results: this.results.map((result) => ({ ...result }))
        };
    }
    isComplete() {
        return this.index >= this.sequence.length;
    }
    observe(signal) {
        const current = this.sequence[this.index];
        if (current === undefined) {
            return this.snapshot();
        }
        this.guidanceOverride = undefined;
        if (signal.faceCount === 0) {
            this.resetCurrentProgress();
            this.guidanceOverride = "No face detected. Center your face in the camera.";
            return this.snapshot();
        }
        if (signal.faceCount > 1) {
            this.resetCurrentProgress();
            this.guidanceOverride = "Multiple faces detected. Only the candidate may remain in view.";
            return this.snapshot();
        }
        if (current === "blink") {
            this.observeBlink(signal);
        }
        else {
            this.observeHeadTurn(current, signal);
        }
        return this.snapshot();
    }
    markCurrent(outcome, observedAtMs, failureReason) {
        const current = this.sequence[this.index];
        if (current === undefined) {
            return;
        }
        this.results.push({
            challenge: current,
            outcome,
            observedAt: new Date(observedAtMs).toISOString(),
            ...(failureReason === undefined ? {} : { failureReason })
        });
        this.advance();
    }
    guidanceForSignal(challenge) {
        if (challenge === undefined) {
            return "Face liveness check complete.";
        }
        return guidanceFor(challenge);
    }
    progressForCurrent() {
        const current = this.sequence[this.index];
        if (current === undefined) {
            return 1;
        }
        if (current === "blink") {
            return this.blinkPhase === "closed" ? 0.5 : 0;
        }
        return Math.min(1, this.headTurnSamples / this.options.headTurnHoldSamples);
    }
    resetCurrentProgress() {
        this.blinkPhase = "open";
        this.blinkClosedAtMs = undefined;
        this.headTurnSamples = 0;
    }
    advance() {
        this.index += 1;
        this.resetCurrentProgress();
    }
    observeBlink(signal) {
        const bothEyesClosed = Math.min(signal.leftEyeBlink, signal.rightEyeBlink) >= this.options.blinkClosedThreshold;
        const bothEyesOpen = Math.max(signal.leftEyeBlink, signal.rightEyeBlink) <= this.options.blinkOpenThreshold;
        if (this.blinkPhase === "open" && bothEyesClosed) {
            this.blinkPhase = "closed";
            this.blinkClosedAtMs = signal.observedAtMs;
            return;
        }
        if (this.blinkPhase !== "closed" || this.blinkClosedAtMs === undefined) {
            return;
        }
        if (signal.observedAtMs - this.blinkClosedAtMs > this.options.blinkWindowMs) {
            this.blinkPhase = "open";
            this.blinkClosedAtMs = undefined;
            return;
        }
        if (bothEyesOpen) {
            this.markCurrent("PASSED", signal.observedAtMs);
        }
    }
    observeHeadTurn(challenge, signal) {
        const target = challenge === "turn_head_left" ? -1 : 1;
        const facingTarget = signal.yawRatio * target >= this.options.headTurnThreshold;
        this.headTurnSamples = facingTarget ? this.headTurnSamples + 1 : 0;
        if (this.headTurnSamples >= this.options.headTurnHoldSamples) {
            this.markCurrent("PASSED", signal.observedAtMs);
        }
    }
}
