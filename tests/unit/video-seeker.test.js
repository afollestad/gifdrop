// The retry against a fake video, since a real one can't be made to miss a paint on demand.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { canSeekNearEnd, VideoSeeker } from '../../scripts/app/video-seeker.js';

// `paint` says what frame time a seek ends up showing, by its position and its place in
// the order, or null for one that never paints.
class FakeVideo extends EventTarget {
    readyState = 2;
    seeking = false;
    duration = 20;
    seeks = [];
    #time;
    #paint;
    #seekedAfterMs;
    #callback = null;
    #initialFrame;

    constructor({ at = 0, initialFrame = null, paint = () => null, seekedAfterMs = () => 0 } = {}) {
        super();
        this.#time = at;
        this.#initialFrame = initialFrame;
        this.#paint = paint;
        this.#seekedAfterMs = seekedAfterMs;
    }

    get currentTime() {
        return this.#time;
    }

    set currentTime(position) {
        this.#time = position;
        const mediaTime = this.#paint(position, this.seeks.length);
        const delayMs = this.#seekedAfterMs(this.seeks.length);
        this.seeks.push(position);
        this.seeking = true;
        const land = () => {
            this.seeking = false;
            this.dispatchEvent(new Event('seeked'));
            if (mediaTime !== null) this.#callback?.(0, { mediaTime });
        };
        if (delayMs > 0) setTimeout(land, delayMs);
        else queueMicrotask(land);
    }

    requestVideoFrameCallback(callback) {
        if (this.#initialFrame !== null) {
            const mediaTime = this.#initialFrame;
            this.#initialFrame = null;
            queueMicrotask(() => callback(0, { mediaTime }));
        }
        this.#callback = callback;
        return 1;
    }

    cancelVideoFrameCallback() {
        this.#callback = null;
    }
}

let now;

// Runs the mocked clock until the promise settles, so waits take no real time.
async function settled(promise) {
    let done = false;
    const finish = () => {
        done = true;
    };
    promise.then(finish, finish);
    while (!done) {
        await new Promise(setImmediate);
        now += 50;
        mock.timers.tick(50);
    }
    return promise;
}

beforeEach(() => {
    now = 0;
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    mock.method(performance, 'now', () => now);
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
});

afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
    delete globalThis.document;
});

test('a long seek that paints goes straight there', async () => {
    const video = new FakeVideo({ paint: () => 10 });
    assert.equal(await settled(new VideoSeeker(video).seek(10.001)), true);
    assert.deepEqual(video.seeks, [10.001]);
});

test('the first long miss goes somewhere nearby and tries again', async () => {
    const video = new FakeVideo({ paint: (position, index) => (index === 2 ? 10 : null) });
    assert.equal(await settled(new VideoSeeker(video).seek(10)), true);
    assert.deepEqual(video.seeks, [10, 9.5, 10]);
});

test('passing through the waypoint needs no frame and counts as nothing', async () => {
    const misses = [];
    const video = new FakeVideo();
    const seeker = new VideoSeeker(video, { onMiss: (miss) => misses.push(miss) });
    assert.equal(await settled(seeker.seek(10)), false);
    const reported = misses.map(({ target, before, first, earlierLongMisses }) => [target, before, first, earlierLongMisses]);
    assert.deepEqual(reported, [[10, 0, true, 0], [10, 9.5, false, 1]]);
});

test('a first seek that misses is reported however short, and later short ones are not', async () => {
    const misses = [];
    const video = new FakeVideo({ at: 0.05 });
    const seeker = new VideoSeeker(video, { onMiss: (miss) => misses.push(miss) });
    assert.equal(await settled(seeker.seek(0.001)), false);
    assert.equal(await settled(seeker.seek(0.068)), false);
    assert.deepEqual(misses.map(({ target, first, shownMediaTime }) => [target, first, shownMediaTime]), [[0.001, true, null]]);
});

test('a missed first seek back from the warm-up frame retries before capture', async () => {
    const video = new FakeVideo({ at: 0.05, initialFrame: 1 / 30, paint: (position, index) => (index === 2 ? 0 : null) });
    const seeker = new VideoSeeker(video);
    assert.equal(await settled(seeker.seek(0.001)), true);
    assert.deepEqual(video.seeks, [0.001, 0.05, 0.001]);
});

test('a first seek back within the showing frame needs no retry', async () => {
    const video = new FakeVideo({ at: 0.05, initialFrame: 0 });
    assert.equal(await settled(new VideoSeeker(video).seek(0.001)), false);
    assert.deepEqual(video.seeks, [0.001]);
});

test('a miss reports the frame last known to be showing', async () => {
    const misses = [];
    const video = new FakeVideo({ paint: (position, index) => (index === 0 ? 0.0667 : null) });
    const seeker = new VideoSeeker(video, { onMiss: (miss) => misses.push(miss) });
    assert.equal(await settled(seeker.seek(0.068)), true);
    assert.equal(await settled(seeker.seek(10)), false);
    assert.deepEqual(misses.map(({ target, first, shownMediaTime }) => [target, first, shownMediaTime]), [[10, false, 0.0667], [10, false, 0.0667]]);
});

test('only the first long miss is tried again', async () => {
    const video = new FakeVideo();
    const seeker = new VideoSeeker(video);
    assert.equal(await settled(seeker.seek(10)), false);
    assert.equal(await settled(seeker.seek(15)), false);
    assert.deepEqual(video.seeks, [10, 9.5, 10, 15]);
});

test('a later long miss is not tried again after a retry that worked', async () => {
    const video = new FakeVideo({ paint: (position, index) => (index === 2 ? 10 : null) });
    const seeker = new VideoSeeker(video);
    assert.equal(await settled(seeker.seek(10)), true);
    assert.equal(await settled(seeker.seek(15)), false);
    assert.deepEqual(video.seeks, [10, 9.5, 10, 15]);
});

test('a short seek that misses is not tried again, even after a long miss', async () => {
    const video = new FakeVideo();
    const seeker = new VideoSeeker(video);
    assert.equal(await settled(seeker.seek(0.1)), false);
    assert.deepEqual(video.seeks, [0.1]);
    assert.equal(await settled(seeker.seek(10)), false);
    assert.equal(await settled(seeker.seek(10.1)), false);
    assert.deepEqual(video.seeks, [0.1, 10, 9.5, 10, 10.1]);
});

test('without frame callbacks, only the first long seek is tried again', async () => {
    const video = new FakeVideo();
    video.requestVideoFrameCallback = undefined;
    const seeker = new VideoSeeker(video);
    assert.equal(await settled(seeker.seek(10)), false);
    assert.equal(await settled(seeker.seek(15)), false);
    assert.deepEqual(video.seeks, [10, 9.5, 10, 15]);
});

test('nothing is tried again in a hidden tab', async () => {
    const hidden = new FakeVideo();
    globalThis.document.hidden = true;
    await settled(new VideoSeeker(hidden).seek(10));
    assert.deepEqual(hidden.seeks, [10]);
});

test('a cancel while passing through the waypoint stops there', async () => {
    const controller = new AbortController();
    const video = new FakeVideo({
        paint: (position, index) => {
            if (index === 1) queueMicrotask(() => controller.abort());
            return null;
        },
    });
    await assert.rejects(settled(new VideoSeeker(video, { signal: controller.signal }).seek(10)), { name: 'AbortError' });
    assert.deepEqual(video.seeks, [10, 9.5]);
});

test('a same-frame seek after a slow one is not taken for a stall', async () => {
    const video = new FakeVideo({ paint: (position, index) => (index === 0 ? position : null), seekedAfterMs: (index) => (index === 0 ? 4000 : 0) });
    const seeker = new VideoSeeker(video);
    assert.equal(await settled(seeker.seek(0.1)), true);
    assert.equal(await settled(seeker.seek(0.11)), false);
});

test('waiting for a frame after a slow `seeked` is not taken for a stall', async () => {
    const video = new FakeVideo({ seekedAfterMs: () => 12000 });
    assert.equal(await settled(new VideoSeeker(video).seek(10)), false);
});

test('a seek that never finishes is still a stall', async () => {
    const video = new FakeVideo({ seekedAfterMs: () => 60000 });
    await assert.rejects(settled(new VideoSeeker(video).seek(10)), { name: 'SeekStalledError' });
});

test('canSeekNearEnd goes by how the retry ended', async () => {
    const healed = new FakeVideo({ paint: (position, index) => (index === 2 ? position : null) });
    assert.equal(await settled(canSeekNearEnd(healed)), true);

    const cutOff = new FakeVideo();
    assert.equal(await settled(canSeekNearEnd(cutOff)), false);
});
