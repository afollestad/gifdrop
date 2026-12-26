// Runs every case through FrameGrabber in whichever browser opened this page,
// reads each captured frame's barcode, and reports frames that don't match the
// time they were asked for. No gesture is involved, so this also shows whether
// an untouched video paints on iOS.
import { FrameGrabber } from '/scripts/app/frame-grabber.js';
import { FrameReader } from '/scripts/app/frame-reader.js';
import { canSeekNearEnd } from '/scripts/app/video-seeker.js';
import { loadVideo, releaseVideo, resumeBlockedLoad, VideoLoadError } from '/scripts/app/video-source.js';
import { readAlphaBarcode, readBarcode } from '/tests/barcode.js';
import { CAPTURE_CASES, REJECTED_FILES } from '/tests/e2e/capture-cases.js';
import { finishReport } from '/tests/e2e/finish.js';

const reportName = new URLSearchParams(location.search).get('report') ?? 'capture';
const UNSUPPORTED_REASONS = new Set(['undecodable', 'timeout']);

// Object URLs from a File, as the app gets from a drop or the file picker, since
// browsers can load those differently from a video on a server.
async function fixtureUrl(src) {
    const response = await fetch(`/tests/fixtures/${src}`);
    const blob = await response.blob();
    return URL.createObjectURL(new File([blob], src, { type: blob.type }));
}
const frameAt30 = (t) => Math.floor(t * 30);

const MISSES_KEPT = 5;
const READ_AGAIN_AFTER_MS = 1000;
const LONG_MISS_MS = 900;

// Frame callbacks need the page to be rendering, so a slow or missing next frame tells a
// page that had stopped rendering from a seek that never painted. It's asked for only after
// a miss, since keeping the page rendering during the wait could hide what's being looked for.
function missRecorder(misses) {
    return (miss) => {
        const record = { ...miss, hidden: document.hidden, nextPageFrameAfterMs: null };
        misses.push(record);
        const asked = performance.now();
        requestAnimationFrame(() => {
            record.nextPageFrameAfterMs = performance.now() - asked;
        });
    };
}

function log(line) {
    document.getElementById('log').textContent += `${line}\n`;
}

// Throws as Safari 27.2 on GitHub's macOS 26 runners does for any canvas that didn't ask for
// willReadFrequently, counting each refusal so a case can't pass without meeting one.
function refuseAcceleratedReads() {
    const software = new WeakSet();
    const { getContext } = HTMLCanvasElement.prototype;
    const { getImageData } = CanvasRenderingContext2D.prototype;
    const refusals = { count: 0 };
    HTMLCanvasElement.prototype.getContext = function (type, options) {
        const context = getContext.call(this, type, options);
        if (options?.willReadFrequently) software.add(context);
        return context;
    };
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
        if (software.has(this)) return getImageData.apply(this, args);
        refusals.count++;
        throw new DOMException('The object is in an invalid state.', 'InvalidStateError');
    };
    refusals.restore = () => {
        HTMLCanvasElement.prototype.getContext = getContext;
        CanvasRenderingContext2D.prototype.getImageData = getImageData;
    };
    return refusals;
}

function makeVideo() {
    const video = document.createElement('video');
    document.getElementById('stage').append(video);
    return video;
}

function removeVideo(video) {
    releaseVideo(video);
    video.remove();
}

async function startPreview(preview, url) {
    preview.loop = true;
    await loadVideo(preview, url);
    try {
        await preview.play();
        return true;
    } catch (error) {
        return String(error);
    }
}

// barcode-alpha's frames as they look when a browser decodes its color but not its alpha.
function isOpaqueAlphaFrame(alpha) {
    return alpha.value === 0xffff && !alpha.clearTop;
}

// The first wrong frame is read again a moment later, to tell a frame that painted late from
// one that never did. Returns how many frames it captured, and how many of those were right
// but for coming out opaque.
async function captureAll(video, testCase, grabber, wrong, readAgain) {
    const speed = testCase.speed ?? 1;
    const start = testCase.start ?? 0;
    const frameAt = testCase.frameAt ?? frameAt30;
    const step = speed / testCase.fps;
    const duration = (testCase.end ?? Math.floor(video.duration)) - start;
    const count = Math.max(1, Math.round(duration / step));
    let opaque = 0;
    for (let i = 0; i < count; i++) {
        const t = start + i * step;
        const image = await grabber.grab(t);
        const got = readBarcode(image, testCase.axis);
        const expected = frameAt(t + 0.001);
        const alpha = testCase.alpha ? readAlphaBarcode(image) : null;
        if (alpha && got === expected && isOpaqueAlphaFrame(alpha)) {
            opaque++;
            continue;
        }
        if (got !== expected || (alpha && (alpha.value !== expected || !alpha.clearTop))) {
            const frame = { i, t: Number(t.toFixed(4)), expected, got, ...(alpha && { alpha }) };
            if (wrong.length === 0) {
                await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_AFTER_MS));
                frame.later = readAgain();
            }
            wrong.push(frame);
        }
    }
    return { count, opaque };
}

// A browser that can't get frames without playing fails as blocked and takes the tap's
// path. Others have the frame by then, and shouldn't notice.
async function loadWithRefusedPlay(video, url) {
    video.play = () => Promise.reject(new DOMException('Refused', 'NotAllowedError'));
    try {
        return await loadVideo(video, url);
    } catch (error) {
        if (error.reason !== 'blocked') throw error;
        delete video.play;
        return resumeBlockedLoad(video);
    }
}

async function runCase(testCase) {
    const url = await fixtureUrl(testCase.src);
    const video = makeVideo();
    const preview = testCase.withPreview ? makeVideo() : null;
    const result = { name: testCase.name };
    const misses = [];
    const onMiss = missRecorder(misses);
    // Shadows the method on this element, as a browser without it would have.
    if (testCase.noFrameCallback) video.requestVideoFrameCallback = undefined;
    const refusals = testCase.refuseAcceleratedReads ? refuseAcceleratedReads() : null;
    try {
        const source = await (testCase.refusePlay ? loadWithRefusedPlay(video, url) : loadVideo(video, url));
        const { videoWidth, videoHeight } = source;
        result.size = [videoWidth, videoHeight];
        const sizeOk = !testCase.expectSize || (videoWidth === testCase.expectSize[0] && videoHeight === testCase.expectSize[1]);

        if (preview) result.previewPlaying = await startPreview(preview, url);

        // Checked first where it decides whether the frames mean anything, and after
        // capturing otherwise, so the first capture still follows a fresh load.
        if (testCase.mayNotSeek || testCase.mustNotSeek) {
            const reachable = await canSeekNearEnd(video, { onMiss });
            if (!reachable) {
                result.status = 'flagged';
                result.error = 'Flagged as not readable to the end';
                return result;
            }
            if (testCase.mustNotSeek) {
                result.status = 'FAIL';
                result.error = 'Not flagged, though the file stops partway';
                return result;
            }
        }

        const outputWidth = testCase.outputWidth ?? 320;
        const frameSize = {
            source,
            crop: { x: 0, y: 0, width: videoWidth, height: videoHeight },
            width: outputWidth,
            height: Math.round(outputWidth * videoHeight / videoWidth),
            alpha: testCase.alpha,
        };
        const makeGrabber = () => new FrameGrabber(video, { ...frameSize, onMiss });
        const readAgain = () => readBarcode(new FrameReader(frameSize).read(video), testCase.axis);

        const wrong = [];
        const grabber = makeGrabber();
        const began = performance.now();
        const missesBefore = misses.length;
        const captured = await captureAll(video, testCase, grabber, wrong, readAgain);
        const elapsed = performance.now() - began;
        const longMiss = testCase.noLongMiss && misses.slice(missesBefore).some(({ waitedMs, seekedAfterMs }) => waitedMs - seekedAfterMs > LONG_MISS_MS);
        let frames = captured.count;
        if (testCase.rerun) frames += (await captureAll(video, testCase, makeGrabber(), wrong, readAgain)).count;

        // Some opaque frames among transparent ones are wrong, where all of them is a format
        // whose alpha this browser doesn't decode.
        const alphaDropped = captured.opaque > 0 && captured.opaque === frames;
        if (captured.opaque > 0 && !alphaDropped) wrong.push({ opaqueFrames: captured.opaque });

        result.frames = frames;
        result.wrong = wrong.length;
        result.wrongSample = wrong.slice(0, 8);
        result.capturedPerSecond = Number((grabber.stats.frames / (elapsed / 1000)).toFixed(1));
        result.stats = grabber.stats;
        const flaggedWrongly = !testCase.mayNotSeek && !testCase.mayWarn && !(await canSeekNearEnd(video, { onMiss }));
        if (flaggedWrongly) result.error = 'Flagged as not readable to the end';
        if (longMiss) result.error = 'Waited for a new frame that never came';
        const unrefused = refusals?.count === 0;
        if (unrefused) result.error = 'No read was refused';
        if (alphaDropped) result.error ??= 'Every frame came out opaque';
        const ok = wrong.length === 0 && sizeOk && !flaggedWrongly && !longMiss && !unrefused;
        result.status = ok && alphaDropped ? 'unsupported' : ok ? 'pass' : 'FAIL';
    } catch (error) {
        const unsupported = testCase.optionalCodec && error instanceof VideoLoadError && UNSUPPORTED_REASONS.has(error.reason);
        result.status = unsupported ? 'unsupported' : 'ERROR';
        result.error = String(error);
    } finally {
        refusals?.restore();
        if (misses.length > 0) {
            result.missCount = misses.length;
            result.misses = misses.slice(0, MISSES_KEPT);
        }
        removeVideo(video);
        if (preview) removeVideo(preview);
        URL.revokeObjectURL(url);
    }
    return result;
}

async function checkRejected({ name, src }) {
    const url = await fixtureUrl(src);
    const video = makeVideo();
    try {
        await loadVideo(video, url);
        return { name, status: 'FAIL', error: 'Loaded as if playable' };
    } catch (error) {
        const rejected = error instanceof VideoLoadError;
        return { name, status: rejected ? 'pass' : 'ERROR', error: rejected ? `rejected: ${error.reason}` : String(error) };
    } finally {
        removeVideo(video);
        URL.revokeObjectURL(url);
    }
}

async function post(name, payload) {
    await fetch(`/report?name=${encodeURIComponent(name)}`, { method: 'POST', body: JSON.stringify(payload, null, 2) });
}

const results = [];
for (const testCase of CAPTURE_CASES) {
    log(`Running ${testCase.name}...`);
    const result = await runCase(testCase);
    results.push(result);
    log(`  ${result.status} ${result.error ?? `${result.wrong}/${result.frames} wrong`}`);
    await post(`${reportName}-progress`, { userAgent: navigator.userAgent, hidden: document.hidden, results });
}
for (const file of REJECTED_FILES) results.push(await checkRejected(file));

const alphaCases = new Set(CAPTURE_CASES.filter((testCase) => testCase.alpha).map((testCase) => testCase.name));
if (!results.some((result) => alphaCases.has(result.name) && result.status === 'pass')) {
    results.push({ name: 'alpha kept by some format', status: 'FAIL', error: 'No alpha video kept its transparency' });
}

log('Done.');
await finishReport(reportName, JSON.stringify({ userAgent: navigator.userAgent, hidden: document.hidden, results }, null, 2));
