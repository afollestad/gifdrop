// One opened video: its object URL and two elements of its own. The preview is what
// people see and control. The capture element sits behind it, rendered but covered, so
// converting and estimating never disturb the preview, and its work runs one job at a
// time. Each session's elements are new, so anything still finishing from an earlier
// session can only touch elements that are already gone.
import { hasTransparency } from '../worker/alpha.js';
import { fullCrop } from './crop-math.js';
import { FrameGrabber } from './frame-grabber.js';
import { earliestPosition } from './seek-policy.js';
import { canSeekNearEnd } from './video-seeker.js';
import { isHdr, loadVideo, releaseVideo, resumeBlockedLoad } from './video-source.js';

const PROBE_WIDTH = 160;
const LOST_SEEKED_CHECK_MS = 250;

function makeVideo(className, label) {
    const video = document.createElement('video');
    video.className = className;
    if (label) {
        video.setAttribute('aria-label', label);
    } else {
        video.setAttribute('aria-hidden', 'true');
        video.tabIndex = -1;
    }
    return video;
}

export class VideoSession {
    // From loadVideo, once open.
    source = null;
    #url;
    #queue = Promise.resolve();
    #waitingSeek = null;
    #lastSeek = 0;
    #reloading = false;
    #retried = false;
    #playing = false;
    #resuming = false;
    #seekCheck = 0;
    #closing = new AbortController();

    constructor({ stage, file }) {
        this.file = file;
        this.capture = makeVideo('stage-video');
        this.preview = makeVideo('stage-video stage-preview', 'Video preview');
        stage.prepend(this.capture, this.preview);
        this.#url = URL.createObjectURL(file);
        this.preview.addEventListener('seeked', () => this.#seekNext());
        this.preview.addEventListener('error', () => this.#reloadPreview());
        this.preview.addEventListener('play', () => { this.#playing = true; });
        this.preview.addEventListener('pause', () => { this.#playing = false; });
    }

    // Both load together, so a tap can unlock both at once if it comes to that.
    // Resolves when both are ready, and rejects with the first failure.
    async open() {
        const load = (video) => loadVideo(video, this.#url, { fileSize: this.file.size });
        [this.source] = await Promise.all([load(this.preview), load(this.capture)]);
    }

    // For a load that failed as blocked, called directly from a tap's handler.
    async resume() {
        const resume = (video) => resumeBlockedLoad(video, { fileSize: this.file.size });
        [this.source] = await Promise.all([resume(this.preview), resume(this.capture)]);
    }

    // Reloads a preview that hit damage, and gives what it was doing one more try. If playing
    // fails again, it waits where playing began, since the first frame may be outside the trim.
    // A file that can't be loaded again isn't tried anymore.
    async #reloadPreview() {
        if (!this.source || this.#reloading) return;
        this.#reloading = true;
        const retry = !this.#retried;
        this.#retried = true;
        // By now Chrome has set `paused`, and loading drops the event that would say so.
        const wasPlaying = this.#playing;
        this.#resuming = wasPlaying;
        this.#playing = false;
        const { playbackRate } = this.preview;
        try {
            await loadVideo(this.preview, this.#url, this.source);
        } catch (error) {
            if (!this.#closing.signal.aborted) console.warn('Could not reload the preview', error);
            return;
        }
        this.#reloading = false;
        const undisturbed = this.#waitingSeek === null;
        if (undisturbed && (retry || wasPlaying)) this.#waitingSeek = this.#lastSeek;
        this.#seekNext();
        if (undisturbed && retry && this.#resuming) {
            this.preview.playbackRate = playbackRate;
            this.preview.play().catch(() => {});
        }
    }

    get isHdr() {
        return isHdr(this.preview);
    }

    // Runs `task` once earlier capture work has finished, however it finished.
    runCapture(task) {
        const run = this.#queue.then(task, task);
        this.#queue = run.catch(() => {});
        return run;
    }

    canSeekNearEnd() {
        return this.runCapture(() => canSeekNearEnd(this.capture, { signal: this.#closing.signal }));
    }

    // Whether the first frame has any transparency, captured small, as frames are, since
    // a video that hasn't painted yet reads as transparent.
    firstFrameHasTransparency() {
        return this.runCapture(async () => {
            const { source } = this;
            const { videoWidth, videoHeight } = source;
            const width = Math.min(videoWidth, PROBE_WIDTH);
            const height = Math.max(1, Math.round(width * videoHeight / videoWidth));
            const crop = fullCrop(videoWidth, videoHeight);
            const grabber = new FrameGrabber(this.capture, { source, crop, width, height, alpha: true, signal: this.#closing.signal });
            return hasTransparency((await grabber.grab(0)).data);
        });
    }

    // Each press of Play gets its own second try at damage, from where it starts.
    playPreview() {
        this.#retried = false;
        this.#lastSeek = this.preview.currentTime;
        return this.preview.play();
    }

    // Pausing the element alone wouldn't stop a reload from playing it again.
    pausePreview() {
        this.#resuming = false;
        // On iOS, loading plays the video for a moment, and fails if that's interrupted.
        if (!this.#reloading) this.preview.pause();
    }

    // Whether the preview has yet to be sent to the last position asked for.
    get isSeekWaiting() {
        return this.#waitingSeek !== null;
    }

    // Moves the preview at once, for playing from there.
    jumpPreview(time) {
        this.#retried = false;
        this.#waitingSeek = time;
        if (!this.#reloading) this.#moveToWaiting();
    }

    // Shows a moment in the preview. While a seek is underway only the latest request
    // is kept, so dragging never queues up seeks the video can't keep up with.
    seekPreview(time) {
        this.#retried = false;
        this.#waitingSeek = time;
        this.#seekNext();
    }

    #moveToWaiting() {
        this.#lastSeek = this.#waitingSeek;
        this.#waitingSeek = null;
        this.preview.currentTime = Math.max(this.#lastSeek, earliestPosition(this.source.firstFrameTime));
    }

    #seekNext() {
        clearTimeout(this.#seekCheck);
        if (this.#waitingSeek === null || this.#reloading) return;
        if (this.preview.seeking) {
            // `seeked` gets here sooner, but browsers can drop it.
            this.#seekCheck = setTimeout(() => this.#seekNext(), LOST_SEEKED_CHECK_MS);
            return;
        }
        this.#moveToWaiting();
    }

    close() {
        this.#closing.abort();
        clearTimeout(this.#seekCheck);
        for (const video of [this.preview, this.capture]) {
            releaseVideo(video);
            video.remove();
        }
        URL.revokeObjectURL(this.#url);
    }
}
