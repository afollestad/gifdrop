// What tests/e2e/capture.html runs. `optionalIn` names the browsers that may
// legitimately not decode a format, such as HEVC in Chrome on Linux or VP9 in the iOS
// Simulator, so failing to load it there is reported as unsupported rather than as a
// failure. `appleFixture` allows a file only a Mac can make to be missing.
//
// Every video must pass canSeekNearEnd, except in a browser in `mayNotSeekIn`, where
// failing it is flagged and the frames aren't checked, and `mustNotSeek` requires that
// outcome. `mayWarn` is for a video that passes every frame but can still fail that check,
// as one that barely changes may.
//
// `noLongMiss` fails a case that waited out a seek for a new frame that never came.
//
// `alpha` reads with transparency, and checks the frame number in the alpha too. The
// browsers in `opaqueIn` decode the format's color but not its alpha, so every frame
// coming out opaque there is reported as unsupported. A run fails if no format keeps its
// alpha, so that can't hide alpha being lost everywhere.

const at30 = (t) => Math.floor(t * 30);
const lateAt30 = (t) => 5 + Math.max(0, at30(t - 0.6));

export const CAPTURE_CASES = [
    { name: 'h264 15fps', src: 'barcode.mp4', fps: 15 },
    { name: 'h264 30fps', src: 'barcode.mp4', fps: 30 },

    // Frame 0 reads the same as blank or stale output, so these start later to
    // catch a first capture that shows the wrong frame.
    { name: 'h264 from 1s', src: 'barcode.mp4', fps: 15, start: 1 },
    { name: 'h264 from 2.5s', src: 'barcode.mp4', fps: 15, start: 2.5 },
    { name: 'long GOP from 10s', src: 'barcode-longgop.mp4', fps: 15, start: 10, end: 12 },
    { name: 'vp9 from 1s', src: 'barcode.webm', fps: 15, start: 1, optionalIn: ['ios'] },
    { name: 'hevc from 1s', src: 'barcode-hevc.mp4', fps: 15, start: 1, optionalIn: ['chrome'] },

    { name: 'vp9 alpha from 1s', src: 'barcode-alpha.webm', fps: 15, start: 1, alpha: true, optionalIn: ['ios'], opaqueIn: ['safari', 'ios'] },
    { name: 'hevc alpha from 1s', src: 'barcode-alpha.mov', fps: 15, start: 1, alpha: true, opaqueIn: ['firefox'], appleFixture: true },
    { name: 'vp9 alpha, large downscale', src: 'barcode-alpha.webm', fps: 15, outputWidth: 96, alpha: true, optionalIn: ['ios'], opaqueIn: ['safari', 'ios'] },

    { name: 'rerun on the same video, seeking back', src: 'barcode.mp4', fps: 15, start: 1, rerun: true },
    { name: 'h264 0.5x at 30fps (same-frame seeks)', src: 'barcode.mp4', fps: 30, speed: 0.5 },
    { name: 'h264 4x at 15fps', src: 'barcode.mp4', fps: 15, speed: 4 },
    { name: 'long GOP 15fps', src: 'barcode-longgop.mp4', fps: 15, end: 20 },
    { name: 'vp9 15fps', src: 'barcode.webm', fps: 15, optionalIn: ['ios'] },
    { name: 'hevc 15fps', src: 'barcode-hevc.mp4', fps: 15, optionalIn: ['chrome'] },
    { name: 'vfr 15fps', src: 'barcode-vfr.mp4', fps: 15, frameAt: (t) => (t < 2 ? at30(t) : 60 + Math.floor((t - 2) * 10)) },
    { name: 'vfr speeding up, 30fps', src: 'barcode-vfr-faster.mp4', fps: 30, frameAt: (t) => (t < 2 ? Math.floor(t * 10) : 20 + Math.floor((t - 2) * 30)) },
    { name: 'noisy 15fps', src: 'barcode-noisy.mp4', fps: 15, end: 5 },
    { name: 'noisy 30fps from 3s', src: 'barcode-noisy.mp4', fps: 30, start: 3, end: 6 },
    { name: 'busy 15fps', src: 'barcode-busy.mp4', fps: 15, end: 6 },
    { name: 'busy 15fps from 1s', src: 'barcode-busy.mp4', fps: 15, start: 1, end: 3 },
    { name: 'slideshow at 4x', src: 'barcode-sparse.mp4', fps: 15, speed: 4, frameAt: (t) => Math.floor(t / 2), mayWarn: true },
    { name: 'rotated', src: 'barcode-rotated.mp4', fps: 15, axis: 'height', expectSize: [360, 640] },
    { name: 'anamorphic', src: 'barcode-anamorphic.mp4', fps: 15, expectSize: [640, 360] },
    { name: 'large downscale', src: 'barcode.mp4', fps: 15, outputWidth: 96 },
    { name: 'beside a playing preview', src: 'barcode.mp4', fps: 15, withPreview: true },
    { name: 'without frame callbacks', src: 'barcode.mp4', fps: 15, start: 1, noFrameCallback: true },
    { name: 'no duration webm', src: 'barcode-noduration.webm', fps: 15, optionalIn: ['ios'], mayNotSeekIn: ['firefox'] },
    { name: 'late first frame', src: 'barcode-late.mp4', fps: 15, frameAt: lateAt30, noLongMiss: true },
    { name: 'late first frame, vp9', src: 'barcode-late.webm', fps: 15, frameAt: lateAt30, noLongMiss: true, optionalIn: ['ios'] },
    { name: 'late first frame, no duration webm', src: 'barcode-late-noduration.webm', fps: 15, frameAt: lateAt30, optionalIn: ['ios'], mayNotSeekIn: ['firefox'] },
    { name: 'late first frame, play refused', src: 'barcode-late.mp4', fps: 15, frameAt: lateAt30, noLongMiss: true, refusePlay: true },
    { name: 'cut off partway', src: 'barcode-cutoff.mp4', fps: 15, mustNotSeek: true },
    { name: 'play refused while loading', src: 'barcode.mp4', fps: 15, start: 1, refusePlay: true },
    // Accelerated canvases refuse to be read, as in Safari 27.2 on GitHub's macOS 26 runners.
    { name: 'accelerated reads refused', src: 'barcode.mp4', fps: 15, start: 1, refuseAcceleratedReads: true },
    { name: 'accelerated reads refused, large downscale', src: 'barcode.mp4', fps: 15, start: 1, outputWidth: 96, refuseAcceleratedReads: true },
    { name: 'accelerated reads refused, hevc alpha', src: 'barcode-alpha.mov', fps: 15, start: 1, alpha: true, opaqueIn: ['firefox'], appleFixture: true, refuseAcceleratedReads: true },
];

export const REJECTED_FILES = [
    { name: 'audio only', src: 'audio-only.m4a' },
    { name: 'truncated', src: 'truncated.mp4' },
];
