import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, test } from 'node:test';
import { startServer } from '../e2e/server.mjs';

let server;

before(async () => {
    server = await startServer();
});

after(() => server.close());

// Node's `fetch` doesn't let a test set `Host`.
function statusOf(path, { method = 'GET', headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        request({ host: '127.0.0.1', port: server.port, path, method, headers }, (response) => {
            response.resume();
            resolve(response.statusCode);
        }).on('error', reject).end();
    });
}

test('a folder is not found, and the server carries on', async () => {
    assert.equal(await statusOf('/tests'), 404);
    assert.equal(await statusOf('/index.html'), 200);
});

test('only this machine\'s own names are answered', async () => {
    assert.equal(await statusOf('/index.html', { headers: { Host: `localhost:${server.port}` } }), 200);
    assert.equal(await statusOf('/index.html', { headers: { Host: `example.com:${server.port}` } }), 403);
    assert.equal(await statusOf('/index.html', { headers: { Host: 'localhost:1' } }), 403);
});

test('another site can\'t send a report', async () => {
    const report = { method: 'POST', headers: { Origin: 'https://example.com' } };
    assert.equal(await statusOf('/report?name=foreign', report), 403);
});
