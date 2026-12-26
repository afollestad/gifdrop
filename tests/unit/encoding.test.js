// The encoding modules together, checked by reading their bytes back with the
// separately written parser in tests/gif-parse.js.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUALITY_PRESETS } from '../../scripts/app/limits.js';
import { GifWriter } from '../../scripts/worker/gif-writer.js';
import { buildPalette, ColorHistogram, TRANSPARENT_INDEX } from '../../scripts/worker/palette.js';
import { ditherAmplitude, FrameRemapper } from '../../scripts/worker/remap.js';
import { compositeFrames, parseGif } from '../gif-parse.js';

const WIDTH = 64;
const HEIGHT = 48;

function makeFrame(paint) {
    const rgba = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            const [r, g, b, a = 255] = paint(x, y);
            const i = 4 * (y * WIDTH + x);
            rgba[i] = r;
            rgba[i + 1] = g;
            rgba[i + 2] = b;
            rgba[i + 3] = a;
        }
    }
    return rgba;
}

const gradient = (x, y) => [x * 4, y * 5, 128];

// A white square moving over a gradient.
function movingSquare(step) {
    return makeFrame((x, y) => (x >= step * 4 && x < step * 4 + 12 && y >= 10 && y < 22 ? [255, 255, 255] : gradient(x, y)));
}

// Like EncoderJob, reading alpha only when the samples had transparency.
function encode(frames, { loop = 'forever', colors = 255, tolerance = 5, delay = 7 } = {}) {
    const histogram = new ColorHistogram();
    for (const frame of frames) histogram.addFrame(frame, WIDTH, HEIGHT, 1);
    const { palette, rmsError } = buildPalette(histogram, colors);
    const remapper = new FrameRemapper({ width: WIDTH, height: HEIGHT, palette, rmsError, ditherScale: 2, tolerance, alpha: histogram.transparent });
    const writer = new GifWriter({ width: WIDTH, height: HEIGHT, palette, loop });
    const pictures = [];
    const clears = [];
    for (const frame of frames) {
        const changed = remapper.remap(frame);
        writer.addFrame(remapper.indices, remapper.composite, delay, changed, remapper.clears);
        pictures.push(remapper.composite.slice());
        clears.push(remapper.clears);
    }
    const chunks = writer.finish();
    const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let at = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
    }
    assert.equal(writer.bytesWritten, bytes.length);
    return { gif: parseGif(bytes), palette, rmsError, pictures, clears, writer };
}

test('buildPalette reserves its first entry and stays within the limit', () => {
    const histogram = new ColorHistogram();
    histogram.addFrame(makeFrame(gradient), WIDTH, HEIGHT, 1);
    const { palette } = buildPalette(histogram, 16);
    assert.ok(palette.length <= 17);
    assert.ok(palette.length >= 2);
    assert.deepEqual(palette[TRANSPARENT_INDEX], [0, 0, 0]);
});

test('buildPalette handles fewer colors than it could use', () => {
    const histogram = new ColorHistogram();
    histogram.addFrame(makeFrame((x) => (x < 32 ? [10, 20, 30] : [200, 100, 50])), WIDTH, HEIGHT, 1);
    const { palette, rmsError } = buildPalette(histogram, 255);
    assert.equal(palette.length, 3);
    assert.deepEqual(palette.slice(1).sort(), [[10, 20, 30], [200, 100, 50]].sort());
    assert.equal(rmsError, 0);
});

test('buildPalette keeps pure black and white from gray averages', () => {
    const histogram = new ColorHistogram();
    histogram.addFrame(makeFrame((x, y) => {
        if (y < 6) return [0, 0, 0];
        if (y > 41) return [255, 255, 255];
        return [x * 4, (x * 4 + y * 5) % 256, y * 5];
    }), WIDTH, HEIGHT, 1);
    const { palette } = buildPalette(histogram, 8);
    assert.ok(palette.slice(1).some(([r, g, b]) => r + g + b === 0), JSON.stringify(palette));
    assert.ok(palette.slice(1).some(([r, g, b]) => r + g + b === 765), JSON.stringify(palette));
});

test('buildPalette keeps a near-white page apart from pure white on it', () => {
    // Beside enough colors that they can't all have their own entry.
    const photo = (x, y) => [(x * 37 + y * 11) % 256, (x * 5 + y * 53) % 256, (x * 29 + y * 17) % 256];
    const cases = [240, 245, 250].flatMap((level) => [4, 44].map((whiteRows) => [level, whiteRows]));
    for (const [level, whiteRows] of cases) {
        for (const { colors } of Object.values(QUALITY_PRESETS)) {
            const histogram = new ColorHistogram();
            histogram.addFrame(makeFrame((x, y) => {
                if (x < 32) return photo(x, y);
                return y < whiteRows ? [255, 255, 255] : [level, level, level];
            }), WIDTH, HEIGHT, 1);
            const { palette } = buildPalette(histogram, colors);
            const off = (target) => Math.min(...palette.slice(1).map((color) => Math.max(...color.map((channel) => Math.abs(channel - target)))));
            assert.equal(off(255), 0, 'white stays pure');
            assert.ok(off(level) <= 2, `a page of ${level} under ${whiteRows} white rows is ${off(level)} off with ${colors} colors`);
            assert.ok(palette.length <= colors + 1, 'within the limit');
        }
    }
});

test('buildPalette serves very different scenes, not just the most common colors', () => {
    const scene = (r, g, b) => makeFrame((x, y) => [r + x, g + y, b + ((x + y) % 16)]);
    const histogram = new ColorHistogram();
    // One scene is nearly all of the footage, and two others are brief.
    for (let i = 0; i < 40; i++) histogram.addFrame(scene(10, 10, 10), WIDTH, HEIGHT, 1);
    histogram.addFrame(scene(190, 20, 30), WIDTH, HEIGHT, 1);
    histogram.addFrame(scene(20, 190, 170), WIDTH, HEIGHT, 1);
    const { palette, rmsError } = buildPalette(histogram, 32);
    const near = (target) => palette.slice(1).some(([r, g, b]) => Math.abs(r - target[0]) + Math.abs(g - target[1]) + Math.abs(b - target[2]) < 90);
    assert.ok(near([210, 40, 40]), 'keeps the brief red scene');
    assert.ok(near([40, 210, 180]), 'keeps the brief green scene');
    assert.ok(rmsError < 8, `rms ${rmsError}`);
});

test('dithering breaks up the bands a small palette would leave', () => {
    const ramp = makeFrame((x) => [x * 2 + 60, x * 2 + 60, x * 2 + 60]);
    const histogram = new ColorHistogram();
    histogram.addFrame(ramp, WIDTH, HEIGHT, 1);
    const { palette, rmsError } = buildPalette(histogram, 4);
    const remapper = new FrameRemapper({ width: WIDTH, height: HEIGHT, palette, rmsError, ditherScale: 2, tolerance: 5 });
    remapper.remap(ramp);
    // Without dithering, each row of a horizontal ramp would be the same as the last.
    let rowsDiffering = 0;
    for (let y = 1; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            if (remapper.composite[y * WIDTH + x] !== remapper.composite[(y - 1) * WIDTH + x]) {
                rowsDiffering++;
                break;
            }
        }
    }
    assert.ok(rowsDiffering > HEIGHT / 2, `${rowsDiffering} rows differ`);
});

test('colors the palette already has are not dithered, however strong the dither', () => {
    // Pure black too, where a lookup cell's center is far off in Oklab.
    const frame = makeFrame((x) => (x < 32 ? [100, 100, 100] : [0, 0, 0]));
    const palette = [[0, 0, 0], [100, 100, 100], [0, 0, 0], [8, 8, 8], [106, 106, 106]];
    const remapper = new FrameRemapper({ width: WIDTH, height: HEIGHT, palette, rmsError: 100, ditherScale: 2, tolerance: 5 });
    remapper.remap(frame);
    for (let p = 0; p < WIDTH * HEIGHT; p++) {
        assert.equal(remapper.composite[p], p % WIDTH < 32 ? 1 : 2, `pixel ${p}`);
    }
});

test('a change that lands on the color already showing writes nothing', () => {
    const flat = (level) => makeFrame(() => [level, level, level]);
    const histogram = new ColorHistogram();
    histogram.addFrame(flat(60), WIDTH, HEIGHT, 1);
    histogram.addFrame(flat(220), WIDTH, HEIGHT, 1);
    const { palette } = buildPalette(histogram, 2);
    const remapper = new FrameRemapper({ width: WIDTH, height: HEIGHT, palette, rmsError: 0, ditherScale: 2, tolerance: 1 });
    remapper.remap(flat(60));
    assert.equal(remapper.remap(flat(90)), 0);
});

test('buildPalette copes with an empty histogram', () => {
    assert.ok(buildPalette(new ColorHistogram(), 255).palette.length >= 2);
});

test('ditherAmplitude scales with palette error within bounds', () => {
    assert.equal(ditherAmplitude(0, 2), 4);
    assert.equal(ditherAmplitude(5, 2), 10);
    assert.equal(ditherAmplitude(100, 2), 16);
});

test('the first frame is complete and never uses the transparent entry', () => {
    const { gif } = encode([movingSquare(0), movingSquare(1)]);
    assert.equal(gif.frames[0].transparentIndex, null);
    assert.ok(gif.frames[0].indices.every((index) => index !== TRANSPARENT_INDEX));
});

test('later frames keep what is under them, with no local palettes', () => {
    const { gif } = encode([movingSquare(0), movingSquare(1), movingSquare(2)]);
    assert.equal(gif.frames.length, 3);
    for (const frame of gif.frames) {
        assert.equal(frame.disposal, 1);
        assert.equal(frame.localPalette, null);
        assert.equal(frame.x, 0);
        assert.equal(frame.width, WIDTH);
    }
    assert.equal(gif.frames[1].transparentIndex, TRANSPARENT_INDEX);
});

test('parsing the GIF gives back exactly the pictures the remapper tracked', () => {
    const frames = [0, 1, 2, 3, 4].map(movingSquare);
    const { gif, pictures } = encode(frames);
    const decoded = compositeFrames(gif);
    assert.equal(decoded.length, pictures.length);
    decoded.forEach((picture, i) => assert.deepEqual(picture, pictures[i], `frame ${i}`));
});

test('later frames only write what changed', () => {
    const { gif } = encode([movingSquare(0), movingSquare(1)]);
    const written = gif.frames[1].indices.filter((index) => index !== TRANSPARENT_INDEX).length;
    assert.ok(written > 0);
    assert.ok(written < WIDTH * HEIGHT / 4, `wrote ${written}`);
});

test('changes under the tolerance are skipped, and over it are written', () => {
    const shifted = (level) => makeFrame((x, y) => [x * 4 + level, y * 5 + level, 128 + level]);
    assert.equal(encode([shifted(0), shifted(1)], { tolerance: 5 }).gif.frames.length, 1);
    const lowTolerance = encode([shifted(0), shifted(12)], { tolerance: 1 }).gif;
    assert.equal(lowTolerance.frames.length, 2);
});

test('a small change after a big one is measured from the big one', () => {
    const flat = (level) => makeFrame(() => [level, level, level]);
    const { gif } = encode([flat(20), flat(200), flat(201)], { tolerance: 5 });
    assert.equal(gif.frames.length, 2);
});

test('tiny changes do not add up unnoticed', () => {
    // Drifts one level a frame, always under the tolerance from the frame before,
    // so comparing with only that frame would never write anything after the first.
    const frames = Array.from({ length: 40 }, (_, level) => makeFrame(() => [100 + level, 100 + level, 100 + level]));
    const { gif, palette } = encode(frames, { colors: 64 });
    const last = compositeFrames(gif).at(-1);
    const [r] = palette[last[0]];
    assert.ok(Math.abs(r - 139) <= 12, `shows ${r}, source is 139`);
    assert.ok(gif.frames.length > 1);
});

test('unchanged frames extend the one before instead of adding to the file', () => {
    const same = movingSquare(0);
    const { gif } = encode([same, same, same, movingSquare(1)], { delay: 5 });
    assert.equal(gif.frames.length, 2);
    assert.equal(gif.frames[0].delay, 15);
    assert.equal(gif.frames[1].delay, 5);
});

test('static frames at the end still count toward the last delay', () => {
    const same = movingSquare(0);
    const { gif } = encode([same, same, same], { delay: 4 });
    assert.equal(gif.frames.length, 1);
    assert.equal(gif.frames[0].delay, 12);
});

test('delays pass through in hundredths of a second', () => {
    const { gif } = encode([movingSquare(0), movingSquare(1)], { delay: 3 });
    assert.deepEqual(gif.frames.map((frame) => frame.delay), [3, 3]);
});

test('loop modes write the right block', () => {
    const frames = [movingSquare(0), movingSquare(1)];
    assert.equal(encode(frames, { loop: 'forever' }).gif.loop, 0);
    assert.equal(encode(frames, { loop: 'once' }).gif.loop, null);
    assert.equal(encode(frames, { loop: 'boomerang' }).gif.loop, 0);
});

test('a boomerang returns through the same pictures without repeating the ends', () => {
    const frames = [0, 1, 2, 3].map(movingSquare);
    const { gif, pictures } = encode(frames, { loop: 'boomerang' });
    assert.equal(gif.frames.length, 6);
    const decoded = compositeFrames(gif);
    [0, 1, 2, 3, 2, 1].forEach((source, i) => assert.deepEqual(decoded[i], pictures[source], `position ${i}`));
});

test('a boomerang return trip reuses the outbound delays', () => {
    const frames = [0, 1, 2, 3].map(movingSquare);
    const { gif } = encode(frames, { loop: 'boomerang', delay: 6 });
    assert.deepEqual(gif.frames.map((frame) => frame.delay), [6, 6, 6, 6, 6, 6]);
});

test('a boomerang with merged frames holds them on both trips', () => {
    const held = movingSquare(1);
    const { gif } = encode([movingSquare(0), held, held, movingSquare(2), movingSquare(3)], { loop: 'boomerang', delay: 5 });
    assert.deepEqual(gif.frames.map((frame) => frame.delay), [5, 10, 5, 5, 5, 10]);
});

test('a boomerang return trip only writes what changed', () => {
    const { gif } = encode([0, 1, 2, 3].map(movingSquare), { loop: 'boomerang' });
    for (const frame of gif.frames.slice(4)) {
        const written = frame.indices.filter((index) => index !== TRANSPARENT_INDEX).length;
        assert.ok(written > 0 && written < WIDTH * HEIGHT / 4, `wrote ${written}`);
    }
});

test('boomerangs of one or two distinct frames have no return trip to add', () => {
    assert.equal(encode([movingSquare(0)], { loop: 'boomerang' }).gif.frames.length, 1);
    assert.equal(encode([movingSquare(0), movingSquare(1)], { loop: 'boomerang' }).gif.frames.length, 2);
});

test('small palettes still produce a valid GIF', () => {
    const { gif, pictures } = encode([makeFrame(() => [50, 60, 70]), makeFrame((x) => (x < 32 ? [50, 60, 70] : [200, 10, 10]))]);
    assert.ok(gif.frames[0].minCodeSize >= 2);
    assert.deepEqual(compositeFrames(gif)[1], pictures[1]);
});

// A white square over a transparent background, at `left`, `width` wide. What's
// under the transparency is a color that mustn't show.
function squareOnClear(left, width = 12) {
    return makeFrame((x, y) => (x >= left && x < left + width && y >= 10 && y < 22 ? [255, 255, 255] : [250, 0, 0, 0]));
}

test('transparent pixels are not counted as colors', () => {
    const histogram = new ColorHistogram();
    histogram.addFrame(squareOnClear(0), WIDTH, HEIGHT, 1);
    assert.equal(histogram.transparent, true);
    const { palette } = buildPalette(histogram, 255);
    assert.deepEqual(palette.slice(1), [[255, 255, 255]]);
});

test('an opaque histogram has no transparency', () => {
    const histogram = new ColorHistogram();
    histogram.addFrame(movingSquare(0), WIDTH, HEIGHT, 1);
    assert.equal(histogram.transparent, false);
});

test('a first frame with transparency writes it', () => {
    const { gif, writer } = encode([squareOnClear(0)]);
    assert.equal(gif.frames[0].transparentIndex, TRANSPARENT_INDEX);
    const transparent = gif.frames[0].indices.filter((index) => index === TRANSPARENT_INDEX).length;
    assert.equal(transparent, WIDTH * HEIGHT - 12 * 12);
    assert.equal(writer.transparent, true);
});

test('an opaque GIF reports no transparency', () => {
    assert.equal(encode([movingSquare(0), movingSquare(1)]).writer.transparent, false);
});

test('a color turning transparent clears the frame before, and is written whole', () => {
    const frames = [0, 4, 8].map((left) => squareOnClear(left));
    const { gif, pictures, clears } = encode(frames, { loop: 'once' });
    assert.deepEqual(clears, [false, true, true]);
    assert.deepEqual(gif.frames.map((frame) => frame.disposal), [2, 2, 1]);
    const written = gif.frames[1].indices.filter((index) => index !== TRANSPARENT_INDEX).length;
    assert.equal(written, 12 * 12);
    compositeFrames(gif).forEach((picture, i) => assert.deepEqual(picture, pictures[i], `frame ${i}`));
});

test('transparency only being covered needs no clear', () => {
    const frames = [12, 16, 20].map((width) => squareOnClear(0, width));
    const { gif, pictures, clears } = encode(frames, { loop: 'once' });
    assert.deepEqual(clears, [false, false, false]);
    assert.deepEqual(gif.frames.map((frame) => frame.disposal), [1, 1, 1]);
    const written = gif.frames[1].indices.filter((index) => index !== TRANSPARENT_INDEX).length;
    assert.equal(written, 4 * 12);
    compositeFrames(gif).forEach((picture, i) => assert.deepEqual(picture, pictures[i], `frame ${i}`));
});

test('unchanged colors are written as they were after a clear', () => {
    // The left square stays put, within the tolerance, while the right one leaves.
    const frame = (level, right) => makeFrame((x, y) => {
        if (y < 10 || y >= 22) return [0, 0, 0, 0];
        if (x < 12) return [100 + level, 120, 140];
        if (right && x >= 40 && x < 52) return [255, 255, 255];
        return [0, 0, 0, 0];
    });
    const { gif, pictures, clears } = encode([frame(0, true), frame(1, false)], { loop: 'once', tolerance: 5 });
    assert.deepEqual(clears, [false, true]);
    assert.deepEqual(pictures[1].subarray(10 * WIDTH, 10 * WIDTH + 12), pictures[0].subarray(10 * WIDTH, 10 * WIDTH + 12));
    compositeFrames(gif).forEach((picture, i) => assert.deepEqual(picture, pictures[i], `frame ${i}`));
});

test('looping back to a first frame with transparency clears the last', () => {
    const frames = [0, 4].map((left) => squareOnClear(left, 20));
    assert.equal(encode(frames, { loop: 'forever' }).gif.frames.at(-1).disposal, 2);
    assert.equal(encode(frames, { loop: 'once' }).gif.frames.at(-1).disposal, 1);
});

test('looping back to an opaque first frame needs no clear', () => {
    // Transparency that only appears later is covered again by the first frame.
    const later = makeFrame((x, y) => (x < 8 ? [0, 0, 0, 0] : gradient(x, y)));
    const { gif, writer } = encode([movingSquare(0), later], { loop: 'forever' });
    assert.equal(gif.frames[0].transparentIndex, null);
    assert.deepEqual(gif.frames.map((frame) => frame.disposal), [2, 1]);
    assert.equal(writer.transparent, true);
});

test('a boomerang with transparency returns through the same pictures', () => {
    const frames = [0, 4, 8, 12].map((left) => squareOnClear(left));
    const { gif, pictures } = encode(frames, { loop: 'boomerang' });
    assert.equal(gif.frames.length, 6);
    // Each move uncovers pixels both ways, so every frame clears before the next,
    // and the last before the loop.
    assert.ok(gif.frames.every((frame) => frame.disposal === 2));
    const decoded = compositeFrames(gif);
    [0, 1, 2, 3, 2, 1].forEach((source, i) => assert.deepEqual(decoded[i], pictures[source], `position ${i}`));
});

test('a boomerang return trip that only uncovers transparency needs no clear', () => {
    // Growing on the way out means shrinking, and clearing, on the way back.
    const frames = [12, 16, 20, 24].map((width) => squareOnClear(0, width));
    const { gif, pictures } = encode(frames, { loop: 'boomerang' });
    assert.deepEqual(gif.frames.map((frame) => frame.disposal), [1, 1, 1, 2, 2, 2]);
    const decoded = compositeFrames(gif);
    [0, 1, 2, 3, 2, 1].forEach((source, i) => assert.deepEqual(decoded[i], pictures[source], `position ${i}`));
});
