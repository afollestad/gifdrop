import assert from 'node:assert/strict';
import { test } from 'node:test';
import { durationTimeoutMs } from '../../scripts/app/video-source.js';

const MB = 1e6;

test('a long recording gets longer to have its length worked out', () => {
    assert.equal(durationTimeoutMs(0), 10000);
    assert.equal(durationTimeoutMs(50 * MB), 10000);
    assert.equal(durationTimeoutMs(273 * MB), 27300);
    assert.equal(durationTimeoutMs(2000 * MB), 200000);
});
