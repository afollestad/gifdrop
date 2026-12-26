import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TimeLeft } from '../../scripts/app/time-left.js';

// Takes each step's length in milliseconds.
function after(...steps) {
    const timeLeft = new TimeLeft();
    let now = 5000;
    for (const length of steps) timeLeft.step(now += length);
    return timeLeft;
}

test('the time left follows the pace, once there is a second to go by', () => {
    assert.equal(after(100, 100, 100).seconds(50), null);
    assert.equal(after(...Array(12).fill(100)).seconds(50), 5);
    assert.equal(after(...Array(12).fill(100)).seconds(0), 0);
});

test('the time left ignores one-off waits, in the first step and once after it', () => {
    assert.equal(after(10000, 5000).seconds(50), null);
    assert.equal(after(10000, 5000, ...Array(10).fill(100)).seconds(50), 5);
});

test('the time left ignores time spent paused', () => {
    // The long step is the one left out as the slowest, so the pause can't be.
    const timeLeft = after(100, 5000, ...Array(9).fill(100));
    const paused = 5000 + 100 + 5000 + 900 + 50;
    timeLeft.pause(paused);
    timeLeft.resume(paused + 60000);
    timeLeft.step(paused + 60050);
    assert.equal(timeLeft.seconds(50), 5);
});
