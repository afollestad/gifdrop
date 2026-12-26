// Loads a video into a <video> element until its frames can be captured, and
// says why when they can't.
import { showsNothing, watchFirstFrame } from './first-frame.js';
import { earliestPosition } from './seek-policy.js';
import { whenVisible } from './video-seeker.js';

const LOAD_TIMEOUT_MS = 20000;
const FETCH_GRACE_MS = 500;
const REFUSED_PLAY_GRACE_MS = 5000;
const FIRST_SEEK_DISTANCE = 0.05;
const FIRST_FRAME_WAIT_MS = 150;
const PLAY_TO_FIRST_FRAME_MS = 5000;
const PROBE_TIMEOUT_MS = 10000;
const PROBE_TIME = 1e7;
const SLOWEST_SCAN_BYTES_PER_MS = 10000;
const HAVE_CURRENT_DATA = 2;

export class VideoLoadError extends Error {
    // `reason` is one of:
    //   undecodable - the browser can't read the file
    //   no-video    - it read the file, which has no picture
    //   no-length   - it's a single moment, with nothing to play
    //   blocked     - the browser wouldn't start it without a tap
    //   timeout     - it never got as far as a frame
    constructor(reason, message) {
        super(message);
        this.name = 'VideoLoadError';
        this.reason = reason;
    }
}

function decodeFailure(video) {
    return new VideoLoadError('undecodable', `Media error ${video.error?.code ?? 'unknown'}`);
}

function waitForEvents(video, eventNames, timeoutMs) {
    return new Promise((resolve, reject) => {
        const finish = (settle) => {
            clearTimeout(timer);
            for (const eventName of eventNames) video.removeEventListener(eventName, onEvent);
            video.removeEventListener('error', onError);
            settle();
        };
        const onEvent = () => finish(resolve);
        const onError = () => finish(() => reject(decodeFailure(video)));
        const timer = setTimeout(() => finish(() => reject(new VideoLoadError('timeout', `Timed out waiting for ${eventNames.join(' or ')}`))), timeoutMs);
        for (const eventName of eventNames) video.addEventListener(eventName, onEvent);
        video.addEventListener('error', onError);
    });
}

async function seekTo(video, position) {
    if (video.error) throw decodeFailure(video);
    video.currentTime = position;
    await waitForEvents(video, ['seeked'], PROBE_TIMEOUT_MS);
}

// Rejects if the video fails, or after `timeoutMs`, until cancelled.
function watchForFailure(video, timeoutMs) {
    let cancel;
    const promise = new Promise((resolve, reject) => {
        const onError = () => reject(decodeFailure(video));
        const timer = setTimeout(() => reject(new VideoLoadError('timeout', 'Timed out starting playback')), timeoutMs);
        video.addEventListener('error', onError);
        if (video.error) onError();
        cancel = () => {
            clearTimeout(timer);
            video.removeEventListener('error', onError);
        };
    });
    return { promise, cancel };
}

// Resolves with the first frame's time, or null if none has shown. Later seeks can go by
// way of where the video was, so it can't stay before that frame.
async function goToFirstFrame(video, firstFrame) {
    const time = await firstFrame(FIRST_FRAME_WAIT_MS);
    if (time > 0) await seekTo(video, earliestPosition(time));
    return time;
}

// iOS holds back frame data until a video has played, whatever `preload` says,
// so a video with none shortly after its metadata gets played. Other browsers
// have it by then, or soon after. Safari does too, but shows nothing until it has
// played if the first frame comes later than the start. Resolves with that frame's time.
async function ensureFrameData(video, firstFrame) {
    if (video.readyState < HAVE_CURRENT_DATA) {
        try {
            await waitForEvents(video, ['loadeddata'], FETCH_GRACE_MS);
        } catch (error) {
            if (error.reason !== 'timeout') throw error;
        }
    }
    // No frame shows in a hidden tab, so its time couldn't be learned there.
    await whenVisible();
    if (video.readyState >= HAVE_CURRENT_DATA) {
        const time = await goToFirstFrame(video, firstFrame);
        if (time !== null || !showsNothing(video)) return time ?? 0;
    }
    return playForFrameData(video, firstFrame);
}

// Muted inline video may play without a tap, except in iOS Low Power Mode, which
// rejects with NotAllowedError. Desktop Safari can refuse too, while still loading
// on its own, so a refusal only counts once the frame has had time to arrive
// anyway. iOS can also leave play() unsettled for a codec it can't decode, hence
// the timeout.
async function playForFrameData(video, firstFrame) {
    const failure = watchForFailure(video, LOAD_TIMEOUT_MS);
    try {
        await Promise.race([video.play(), failure.promise]);
        const time = await Promise.race([firstFrame(PLAY_TO_FIRST_FRAME_MS), failure.promise]) ?? 0;
        video.pause();
        await spendFirstSeek(video, time);
        return time;
    } catch (error) {
        if (error instanceof VideoLoadError) throw error;
        if (error.name !== 'NotAllowedError') throw new VideoLoadError('undecodable', error.message);
        return await waitForFrameAfterRefusal(video, firstFrame);
    } finally {
        failure.cancel();
    }
}

// On iOS the first seek after that pause can report `seeked` without ever
// painting, however long it's given, while a later one to a different position
// paints at once. Repeating the position doesn't help, and neither does seeking
// to 0, where the video already is. Near the start is the cheapest place to
// spend it, since there's little to decode.
function spendFirstSeek(video, firstFrameTime) {
    return seekTo(video, Math.min(firstFrameTime + FIRST_SEEK_DISTANCE, (firstFrameTime + video.duration) / 2));
}

async function waitForFrameAfterRefusal(video, firstFrame) {
    if (video.readyState < HAVE_CURRENT_DATA) {
        try {
            await waitForEvents(video, ['loadeddata'], REFUSED_PLAY_GRACE_MS);
        } catch (error) {
            if (error.reason !== 'timeout') throw error;
            throw new VideoLoadError('blocked', 'Playback needs a tap');
        }
    }
    const time = await goToFirstFrame(video, firstFrame);
    if (time === null && showsNothing(video)) throw new VideoLoadError('blocked', 'Playback needs a tap');
    return time ?? 0;
}

// Working out a missing duration means reading the whole file.
export function durationTimeoutMs(fileSize) {
    return Math.max(PROBE_TIMEOUT_MS, fileSize / SLOWEST_SCAN_BYTES_PER_MS);
}

// Recorded WebM often has no duration in its header. Seeking past the end makes
// the browser work it out.
async function findDuration(video, firstFrameTime, fileSize) {
    const changed = waitForEvents(video, ['durationchange'], durationTimeoutMs(fileSize));
    video.currentTime = PROBE_TIME;
    await changed;
    if (!Number.isFinite(video.duration)) throw new VideoLoadError('timeout', 'Could not work out the duration');
    await seekTo(video, earliestPosition(firstFrameTime));
}

async function resolveDuration(video, firstFrameTime, fileSize) {
    if (!Number.isFinite(video.duration)) await findDuration(video, firstFrameTime, fileSize);
    if (video.duration === 0) throw new VideoLoadError('no-length', 'The video has no length');
}

// A video's own size can change as it plays, so crops are measured in the one it opened at.
function describeSource({ duration, videoWidth, videoHeight }, firstFrameTime, fileSize) {
    return { duration, videoWidth, videoHeight, firstFrameTime, fileSize };
}

// Resolves with the video's `source`, which stays as it is while the video plays and seeks.
export async function loadVideo(video, url, { fileSize = 0 } = {}) {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');

    // Chrome loads nothing in a hidden tab, so the wait for it would run out.
    await whenVisible();
    const firstFrame = watchFirstFrame(video);
    const metadata = waitForEvents(video, ['loadedmetadata'], LOAD_TIMEOUT_MS);
    video.src = url;
    await metadata;

    if (video.videoWidth === 0) throw new VideoLoadError('no-video', 'The file has no video track');

    const firstFrameTime = await ensureFrameData(video, firstFrame);
    await resolveDuration(video, firstFrameTime, fileSize);
    return describeSource(video, firstFrameTime, fileSize);
}

// Whether the picture is HDR, in which case the browser tone-maps it down for the
// GIF and colors may look flatter than in the original.
export function isHdr(video) {
    if (typeof VideoFrame === 'undefined') return false;
    try {
        const frame = new VideoFrame(video);
        const { transfer } = frame.colorSpace;
        frame.close();
        return transfer === 'pq' || transfer === 'hlg';
    } catch {
        return false;
    }
}

// Finishes a load that failed as `blocked`. Call this directly from a tap's
// handler, since play() has to start within the tap.
export async function resumeBlockedLoad(video, { fileSize = 0 } = {}) {
    const firstFrameTime = await playForFrameData(video, watchFirstFrame(video));
    await resolveDuration(video, firstFrameTime, fileSize);
    return describeSource(video, firstFrameTime, fileSize);
}

// Decoders are scarce on phones, and revoking a URL doesn't free one, so this
// comes before revoking.
export function releaseVideo(video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
}
