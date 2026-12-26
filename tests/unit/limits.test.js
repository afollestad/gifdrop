import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkOutput, QUALITY_PRESETS } from '../../scripts/app/limits.js';

const MB = 1024 * 1024;
const OK = { width: 480, height: 270, frames: 75, fps: 15, loop: 'forever' };

test('checkOutput says nothing about ordinary settings', () => {
    assert.deepEqual(checkOutput(OK), { errors: [], warnings: [] });
});

test('checkOutput rejects too many frames, counting the return trip', () => {
    assert.equal(checkOutput({ ...OK, frames: 1000 }).errors.length, 0);
    assert.equal(checkOutput({ ...OK, frames: 1001 }).errors.length, 1);
    assert.equal(checkOutput({ ...OK, frames: 600, loop: 'boomerang' }).errors.length, 1);
});

test('checkOutput rejects too many pixels in total', () => {
    assert.equal(checkOutput({ ...OK, width: 1280, height: 720, frames: 500 }).errors.length, 1);
});

test('checkOutput rejects a boomerang too large to store', () => {
    assert.equal(checkOutput({ ...OK, width: 1000, height: 1000, frames: 150, loop: 'forever' }).errors.length, 0);
    assert.equal(checkOutput({ ...OK, width: 1000, height: 1000, frames: 300, loop: 'boomerang' }).errors.length, 1);
});

test('checkOutput gives only its most useful warning', () => {
    const { warnings } = checkOutput({ ...OK, width: 1000, height: 562, fps: 30, frames: 150, estimate: { low: 12 * MB, high: 20 * MB } });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /width to 707/);
});

test('checkOutput warns when even a low estimate is over the limit', () => {
    const warning = (low, high) => checkOutput({ ...OK, width: 1000, height: 400, frames: 900, estimate: { low: low * MB, high: high * MB } });
    assert.match(warning(255, 326).warnings[0], /very large/);
    const { errors, warnings } = warning(257, 328);
    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /too large to finish.*width to 707/);
});

test('checkOutput warns about width and FPS on their own', () => {
    assert.match(checkOutput({ ...OK, width: 801 }).warnings[0], /480/);
    assert.match(checkOutput({ ...OK, fps: 25 }).warnings[0], /20 FPS/);
});

test('checkOutput warns only beyond the size a video started at', () => {
    const start = { width: 1234, height: 853 };
    const big = { ...OK, width: 1234, height: 853, start };
    assert.deepEqual(checkOutput(big).warnings, []);
    assert.match(checkOutput({ ...big, width: 1236, height: 854, frames: 30 }).warnings[0], /1234 is plenty/);
    assert.match(checkOutput({ ...big, frames: 90 }).warnings[0], /a lot of pixels/);
});

test('every palette leaves room for the transparent entry', () => {
    for (const { colors } of Object.values(QUALITY_PRESETS)) assert.ok(colors <= 255);
});
