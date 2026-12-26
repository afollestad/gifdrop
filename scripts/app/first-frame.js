// Finds when a video's first frame is. It can come after 0, as when a recording's audio
// starts first, and seeking to before it goes wrong: Chrome gives no sign of a new frame,
// so a capture waits seconds for one, and Safari shows nothing in an MP4 and never finishes
// in a WebM.

const PROBE_SIZE = 16;

// Call before the video loads. Resolves with the first frame's time, or with null if none
// has shown after `timeoutMs`. A page too busy to hear about the first frame hears about a
// later one, which can't stand in for it, or the start would be cut off.
export function watchFirstFrame(video) {
    if (!video.requestVideoFrameCallback) return async () => null;
    const shown = new Promise((resolve) => {
        video.requestVideoFrameCallback((now, { mediaTime, presentedFrames }) => {
            resolve(presentedFrames > 1 ? 0 : Math.max(0, mediaTime));
        });
    });
    return (timeoutMs) => Promise.race([shown, new Promise((resolve) => setTimeout(resolve, timeoutMs, null))]);
}

export function showsNothing(video) {
    const canvas = document.createElement('canvas');
    canvas.width = PROBE_SIZE;
    canvas.height = PROBE_SIZE;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(video, 0, 0, PROBE_SIZE, PROBE_SIZE);
    return context.getImageData(0, 0, PROBE_SIZE, PROBE_SIZE).data.every((value) => value === 0);
}
