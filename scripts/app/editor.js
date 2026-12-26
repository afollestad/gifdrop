// Everything after a file is chosen: opening it, editing, estimating and converting.
// It's loaded separately from the page, so the page's first load stays small. Each open
// gets its own session, so anything finishing late from an earlier one can tell it's
// out of date and do nothing.
import { createControls } from '../ui/controls.js';
import { createCrop } from '../ui/crop.js';
import { createResult } from '../ui/result.js';
import { createTrim } from '../ui/trim.js';
import { convert } from './converter.js';
import { estimate } from './estimator.js';
import { formatBytes, formatTime } from './format.js';
import { convertErrorMessage, HDR_NOTICE, HIDDEN_TAB_MESSAGE, loadErrorMessage, UNREADABLE_END_NOTICE } from './messages.js';
import { earliestPosition } from './seek-policy.js';
import { aspectNumber, clampTrim, deriveOutput, initialSettings, slideTrim, widthLimit, withAspect, withCrop, withOutputWidth } from './settings.js';
import { TimeLeft } from './time-left.js';
import { VideoSession } from './video-session.js';

const ESTIMATE_DELAY_MS = 500;

// `els` holds the page's elements. `dispatch` sends state events to the app, and
// `status` announces to screen readers.
export function createEditor({ els, dispatch, status, prefersReducedMotion }) {
    let session = null;
    let settings = null;
    let notices = [];
    let lastEstimate = null;
    let estimateTimer = 0;
    let estimateJob = null;
    let conversion = null;
    let wantsPlaying = false;
    let lastAnnouncedError = null;

    // Off until a video is open, and from starting a conversion until editing again. The
    // controls are inert or hidden then, but that doesn't stop a drag already underway, such
    // as one finger's while another taps Convert.
    let editable = false;

    function whileEditable(change, putBack) {
        return (...args) => {
            if (editable) change(...args);
            else if (settings) putBack();
        };
    }

    const trim = createTrim({
        track: els.trimTrack,
        selection: els.trimSelection,
        startRange: els.trimStart,
        endRange: els.trimEnd,
        startText: els.trimStartText,
        endText: els.trimEndText,
        length: els.trimLength,
        onChange: whileEditable((trimStart, trimEnd, moved) => {
            pausePreview();
            settings = clampTrim({ ...settings, trimStart, trimEnd }, session.source.duration, moved);
            renderTrim();
            session.seekPreview(moved === 'start' ? settings.trimStart : settings.trimEnd);
            refresh();
        }, renderTrim),
        onSlide: whileEditable((trimStart) => {
            const moved = slideTrim(settings, trimStart, session.source.duration);
            if (moved.trimStart === settings.trimStart) return;
            pausePreview();
            settings = moved;
            renderTrim();
            session.seekPreview(settings.trimStart);
            refresh();
        }, renderTrim),
    });

    const crop = createCrop({
        layer: els.cropLayer,
        box: els.cropBox,
        fields: els.cropFields,
        fieldset: els.cropFieldset,
        announcer: els.cropAnnouncer,
        aspectGroup: els.aspectOptions,
        onCrop: whileEditable((next) => {
            settings = withCrop(settings, next, session.source);
            renderCrop();
            refresh();
        }, renderCrop),
        onAspect: whileEditable((aspect) => {
            settings = withAspect(settings, aspect, session.source);
            renderCrop();
            refresh();
        }, renderCrop),
    });

    const controls = createControls({
        els: els.controls,
        onChange: whileEditable(({ width, ...change }) => {
            const changed = width === undefined ? settings : withOutputWidth(settings, width);
            settings = clampTrim({ ...changed, ...change }, session.source.duration, 'end');
            session.preview.playbackRate = settings.speed;
            renderTrim();
            refresh();
        }, render),
        onConvert: () => startConversion(),
    });

    const result = createResult({ els: els.result, prefersReducedMotion });

    function renderTrim() {
        trim.setRange(settings.trimStart, settings.trimEnd);
    }

    function renderCrop() {
        crop.update(settings.crop, settings.aspect, aspectNumber(settings.aspect));
    }

    function render() {
        const derived = deriveOutput(settings, { estimate: lastEstimate });
        controls.render({
            settings,
            size: derived.size,
            maxWidth: widthLimit(settings.crop),
            errors: derived.errors,
            warnings: [...notices, ...derived.warnings],
        });
        const [error = null] = derived.errors;
        if (error !== lastAnnouncedError) {
            lastAnnouncedError = error;
            if (error) status.say(error);
        }
        return derived;
    }

    // After any change: the screen updates now, and the estimate follows when things
    // settle. Nothing waits on it. The last estimate stays in play until then, so a size
    // warning doesn't vanish and return, moving Convert each time.
    function refresh() {
        const derived = render();
        cancelEstimate();
        if (derived.errors.length > 0) {
            controls.showNoEstimate();
            return;
        }
        controls.showEstimating();
        estimateTimer = setTimeout(() => runEstimate(session), ESTIMATE_DELAY_MS);
    }

    function cancelEstimate() {
        clearTimeout(estimateTimer);
        estimateJob?.abort();
        estimateJob = null;
    }

    async function runEstimate(owner) {
        const job = new AbortController();
        estimateJob = job;
        const { plan, size } = deriveOutput(settings);
        const { crop: cropRect, quality, loop } = settings;
        try {
            const range = await owner.runCapture(() => {
                job.signal.throwIfAborted();
                return estimate({ video: owner.capture, source: owner.source, plan, crop: cropRect, size, quality, loop, signal: job.signal });
            });
            if (job.signal.aborted || owner !== session) return;
            if (range.transparent) showTransparency(owner);
            lastEstimate = range;
            status.say(controls.showEstimate(range));
            render();
        } catch (error) {
            if (job.signal.aborted || owner !== session) return;
            console.warn('Estimate failed', error);
            controls.showNoEstimate();
        }
    }

    function setPlaying(playing) {
        wantsPlaying = playing;
        els.playToggle.setAttribute('aria-label', playing ? 'Pause preview' : 'Play preview');
        els.playToggle.classList.toggle('is-playing', playing);
    }

    function pausePreview() {
        if (!session) return;
        session.pausePreview();
        setPlaying(false);
    }

    function togglePreview() {
        const { preview } = session;
        if (!preview.paused) {
            pausePreview();
            return;
        }
        // A seek still waiting would land after playback had started.
        if (session.isSeekWaiting || preview.currentTime < settings.trimStart || preview.currentTime >= settings.trimEnd) {
            session.jumpPreview(settings.trimStart);
        }
        preview.playbackRate = settings.speed;
        session.playPreview().catch(() => setPlaying(false));
    }

    // Picture-in-picture and the system can play or pause the preview too, so the button
    // follows its events. Reaching the end pauses it as well, just before `ended`, and only
    // `video.ended` tells that pause from someone's, so nothing may rewind before then.
    // Opening can play it before there are settings, and it can reach its end while paused,
    // which isn't a request to play.
    function bindPlayback(owner) {
        const video = owner.preview;
        // Loading a damaged video again stops it without a `pause`.
        for (const change of ['play', 'pause', 'emptied']) {
            video.addEventListener(change, () => {
                if (owner !== session || !settings || video.ended) return;
                setPlaying(!video.paused);
            });
        }
        video.addEventListener('timeupdate', () => {
            if (owner !== session || !settings || !wantsPlaying || video.ended) return;
            if (video.currentTime < settings.trimEnd) return;
            // A trim can end before a late first frame, which leaves nothing to go back to.
            if (settings.trimEnd <= earliestPosition(owner.source.firstFrameTime)) pausePreview();
            else owner.jumpPreview(settings.trimStart);
        });
        video.addEventListener('ended', () => {
            if (owner !== session || !settings || !wantsPlaying) return;
            owner.jumpPreview(settings.trimStart);
            video.play().catch(() => setPlaying(false));
        });
    }

    els.playToggle.addEventListener('click', () => togglePreview());

    function applyAspectRatio({ videoWidth, videoHeight }) {
        els.stageFrame.style.setProperty('--video-aspect', videoWidth / videoHeight);
    }

    // The checkerboard behind the preview only ever goes on, from whichever finds
    // transparency first: the first frame, an estimate's samples, or a conversion.
    function showTransparency(owner) {
        if (owner === session) owner.preview.classList.add('has-transparency');
    }

    function failLoad(error) {
        console.warn('Could not open the video', error);
        closeSession();
        dispatch('loadFailed', { message: loadErrorMessage(error.reason) });
    }

    function afterOpen(owner) {
        if (owner !== session) return;
        const { source } = owner;
        applyAspectRatio(source);
        settings = initialSettings(source);
        notices = owner.isHdr ? [HDR_NOTICE] : [];
        lastEstimate = null;
        trim.setDuration(source.duration);
        renderTrim();
        crop.setVideoSize(source.videoWidth, source.videoHeight);
        owner.jumpPreview(0);
        renderCrop();
        els.stageLoading.hidden = true;
        els.unblockPanel.hidden = true;
        // Before leaving the loading screen, since a failure can't be reported after it.
        refresh();
        editable = true;
        dispatch('loaded');

        owner.firstFrameHasTransparency().then((transparent) => {
            if (transparent) showTransparency(owner);
        }, () => {});

        // Doesn't hold anything up, and only ever adds a warning.
        owner.canSeekNearEnd().then((reachable) => {
            if (owner !== session || reachable) return;
            notices = [...notices, UNREADABLE_END_NOTICE];
            render();
        }, () => {});
    }

    function closeSession() {
        cancelEstimate();
        conversion?.abort();
        conversion = null;
        result.clear();
        session?.close();
        session = null;
        settings = null;
        editable = false;
        lastAnnouncedError = null;
    }

    async function startConversion() {
        cancelEstimate();
        controls.showNoEstimate();
        pausePreview();
        editable = false;
        const owner = session;
        const { plan, size } = deriveOutput(settings);
        const { crop: cropRect, quality, loop } = settings;
        const job = new AbortController();
        conversion = job;
        const isCurrent = () => conversion === job && owner === session;

        status.resetProgress();
        dispatch('convert');
        els.progressBar.value = 0;
        els.progressDetail.textContent = 'Reading the video…';

        const timeLeft = new TimeLeft();
        const onProgress = ({ done, total, bytes }) => {
            if (!isCurrent()) return;
            const share = done / total;
            els.progressBar.value = share;
            timeLeft.step(performance.now());
            const left = timeLeft.seconds(total - done);
            const eta = left ? `, about ${formatTime(left).replace(/\.\d$/, '')} left` : '';
            const written = bytes > 0 ? `${formatBytes(bytes)} so far` : 'Reading the video';
            // A boomerang writes its return trip after the last frame is captured.
            els.progressDetail.textContent = done === total ? 'Finishing up…' : `${written}${eta}`;
            status.progress(share, `${Math.round(share * 100)} percent done`);
        };

        try {
            const output = await owner.runCapture(() => {
                job.signal.throwIfAborted();
                return convert({
                    video: owner.capture,
                    source: owner.source,
                    plan,
                    crop: cropRect,
                    size,
                    quality,
                    loop,
                    signal: job.signal,
                    onProgress,
                    onPaused: () => {
                        timeLeft.pause(performance.now());
                        if (isCurrent()) els.progressDetail.textContent = HIDDEN_TAB_MESSAGE;
                    },
                    onResumed: () => timeLeft.resume(performance.now()),
                });
            });
            if (!isCurrent()) return;
            if (output.transparent) showTransparency(owner);
            await result.show(output, owner.file.name);
            if (!isCurrent()) return;
            conversion = null;
            dispatch('converted');
        } catch (error) {
            if (!isCurrent()) return;
            conversion = null;
            editable = true;
            console.error('Conversion failed', error);
            dispatch('convertFailed', { message: convertErrorMessage(error) });
        }
    }

    return {
        // Shows the file as soon as it can, and finishes loading behind that.
        async open(file) {
            closeSession();
            const owner = new VideoSession({ stage: els.stage, file });
            session = owner;
            bindPlayback(owner);
            els.stageLoading.hidden = false;
            els.unblockPanel.hidden = true;
            els.cropLayer.hidden = true;
            controls.setConvertEnabled(false);
            controls.showNoEstimate();
            setPlaying(false);
            owner.preview.addEventListener('loadedmetadata', () => {
                if (owner === session) applyAspectRatio(owner.preview);
            }, { once: true });

            try {
                await owner.open();
                afterOpen(owner);
            } catch (error) {
                if (owner !== session) return;
                if (error.reason === 'blocked') {
                    els.stageLoading.hidden = true;
                    els.unblockPanel.hidden = false;
                    dispatch('needsTap');
                    return;
                }
                failLoad(error);
            }
        },

        // From the tap asking to open a video that was blocked.
        async unblock() {
            const owner = session;
            if (!owner) return;
            els.unblockPanel.hidden = true;
            els.stageLoading.hidden = false;
            try {
                await owner.resume();
                afterOpen(owner);
            } catch (error) {
                if (owner === session) failLoad(error);
            }
        },

        cancel() {
            conversion?.abort();
            conversion = null;
            editable = true;
            dispatch('cancel');
            refresh();
        },

        adjust() {
            editable = true;
            dispatch('adjust');
            refresh();
        },

        // After a failed conversion, once the error is dismissed.
        resume() {
            if (session && settings) refresh();
        },
    };
}
