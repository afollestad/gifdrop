import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const page = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const [, policy] = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(page);

test('the policy allows exactly the inline scripts in the page', () => {
    const allowed = policy.match(/'sha256-[^']*'/g);
    const inline = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
        .map(([, source]) => `'sha256-${createHash('sha256').update(source).digest('base64')}'`);
    assert.deepEqual(allowed, inline);
});

test('the policy allows exactly the other sites the page loads images from', () => {
    const [, sources] = /img-src ([^;]*)/.exec(policy);
    const allowed = sources.split(' ').filter((source) => source.startsWith('https:'));
    const used = [...page.matchAll(/<img [^>]*src="(https:[^"]*)"/g)].map(([, src]) => new URL(src).origin);
    assert.deepEqual(allowed, [...new Set(used)]);
});
