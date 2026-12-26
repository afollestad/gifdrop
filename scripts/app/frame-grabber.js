// Captures frames from a <video>, one seek at a time. Waits out a hidden tab,
// where throttled timers and frame callbacks can't be trusted to show the right
// frame, and retries a stalled or failed seek once.
import { FrameReader } from './frame-reader.js';
import { seekTarget } from './seek-policy.js';
import { SeekStalledError, VideoDecodeError, VideoSeeker, whenVisible } from './video-seeker.js';
import { loadVideo } from './video-source.js';

const RETRY_OFFSET = 0.005;

export class FrameGrabber {
    #video;
    #source;
    #signal;
    #onMiss;
    #onPaused;
    #onResumed;
    #seeker;
    #reader;
    #frames = 0;
    #retries = 0;
    #hiddenPauses = 0;

    constructor(video, { source, crop, width, height, alpha, signal, onPaused, onResumed, onMiss }) {
        this.#video = video;
        this.#source = source;
        this.#signal = signal;
        this.#onMiss = onMiss;
        this.#onPaused = onPaused;
        this.#onResumed = onResumed;
        this.#seeker = new VideoSeeker(video, { signal, onMiss });
        this.#reader = new FrameReader({ source, crop, width, height, alpha });
    }

    get stats() {
        return {
            frames: this.#frames,
            presentFallbacks: this.#seeker.presentFallbacks,
            retries: this.#retries,
            hiddenPauses: this.#hiddenPauses,
        };
    }

    // Resolves with the RGBA ImageData of the frame showing at `time`.
    async grab(time) {
        for (;;) {
            if (document.hidden) {
                this.#hiddenPauses++;
                this.#onPaused?.();
                await whenVisible(this.#signal);
                this.#onResumed?.();
            }
            await this.#seekWithRetry(time);
            if (!document.hidden) break;
        }
        this.#frames++;
        return this.#reader.read(this.#video);
    }

    // The new seeker doesn't settle first, since waiting at the start would let the video
    // decode ahead into any damage there.
    async #reload(decodeError) {
        this.#retries++;
        try {
            await loadVideo(this.#video, this.#video.currentSrc, this.#source);
        } catch {
            throw decodeError;
        }
        this.#seeker = new VideoSeeker(this.#video, { signal: this.#signal, onMiss: this.#onMiss, settled: true });
    }

    async #seekWithRetry(time) {
        const { duration, firstFrameTime } = this.#source;
        const seek = (to) => this.#seeker.seek(seekTarget(to, duration, firstFrameTime));
        try {
            await seek(time);
        } catch (error) {
            if (error instanceof VideoDecodeError) {
                await this.#reload(error);
                await seek(time);
                return;
            }
            if (!(error instanceof SeekStalledError)) throw error;
            this.#retries++;
            try {
                await seek(time + RETRY_OFFSET);
            } catch (retryError) {
                if (retryError instanceof SeekStalledError) throw new SeekStalledError(time, this.#video);
                throw retryError;
            }
        }
    }
}
