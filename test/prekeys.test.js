import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { ensurePreKeys } from '../src/prekeys.js';

const capture = () => {
    const entries = [];
    const log = {
        entries,
        child: () => log,
        debug() {},
        trace() {},
        fatal() {},
        info: (...args) => entries.push(['info', ...args]),
        warn: (...args) => entries.push(['warn', ...args]),
        error: (...args) => entries.push(['error', ...args]),
    };

    return log;
};

const answer = (value) => ({ tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'count', attrs: { value: String(value) } }] });

const fakeSocket = ({ count = 25, query, upload } = {}) => {
    const calls = { queries: [], uploads: [] };
    const socket = {
        generateMessageTag: () => 'TAG-1',
        query: (node) => {
            calls.queries.push(node);
            if (query) return query(node);

            return Promise.resolve(answer(count));
        },
        uploadPreKeys: (size) => {
            calls.uploads.push(size);
            if (upload) return upload(size);

            return Promise.resolve();
        },
    };

    return { socket, calls };
};

test('a healthy number of pre-keys on the server is only reported, never uploaded', async () => {
    const log = capture();
    const { socket, calls } = fakeSocket({ count: 21 });
    const result = await ensurePreKeys({ socket, log });

    assert.deepEqual(result, { ok: true, count: 21, uploaded: 0 });
    assert.equal(calls.uploads.length, 0);
    assert.deepEqual(calls.queries[0], {
        tag: 'iq',
        attrs: { id: 'TAG-1', xmlns: 'encrypt', type: 'get', to: 's.whatsapp.net' },
        content: [{ tag: 'count', attrs: {} }],
    });
    const line = log.entries.find((entry) => entry[0] === 'info' && entry[2] === 'kunci sekali pakai di server');
    assert.ok(line);
    assert.equal(line[1].jumlah, 21);
    assert.equal(log.entries.filter((entry) => entry[0] === 'warn').length, 0);
});

test('at the minimum the bot uploads a fresh batch of thirty and says how many the server had', async () => {
    const log = capture();
    const { socket, calls } = fakeSocket({ count: 20 });
    const result = await ensurePreKeys({ socket, log });

    assert.deepEqual(result, { ok: true, count: 20, uploaded: 30 });
    assert.deepEqual(calls.uploads, [30]);
    assert.ok(log.entries.some((entry) => entry[0] === 'info' && entry[2] === 'kunci sekali pakai diunggah' && entry[1].diunggah === 30));
});

test('a failed count or a failed upload is one quiet warning, and the function never throws', async () => {
    const countLog = capture();
    const broken = fakeSocket({ query: () => Promise.reject(new Error('Connection Closed')) });
    const failedCount = await ensurePreKeys({ socket: broken.socket, log: countLog });

    assert.equal(failedCount.ok, false);
    assert.match(failedCount.error, /Connection Closed/);
    const countWarnings = countLog.entries.filter((entry) => entry[0] === 'warn' && entry[2] === 'gagal memeriksa kunci sekali pakai');
    assert.equal(countWarnings.length, 1);
    assert.equal(countWarnings[0][1].quiet, true);
    assert.match(countWarnings[0][1].err, /Connection Closed/);

    const uploadLog = capture();
    const failing = fakeSocket({ count: 2, upload: () => Promise.reject(new Error('upload refused')) });
    const failedUpload = await ensurePreKeys({ socket: failing.socket, log: uploadLog });
    assert.equal(failedUpload.ok, false);
    assert.equal(uploadLog.entries.filter((entry) => entry[0] === 'warn' && entry[2] === 'gagal memeriksa kunci sekali pakai').length, 1);
});

test('a slow query is bounded by the deadline and reported, not waited on forever', async () => {
    const log = capture();
    const { socket } = fakeSocket({ query: () => new Promise(() => {}) });
    const started = Date.now();
    const result = await ensurePreKeys({ socket, log, deadlineMs: 20 });

    assert.equal(result.ok, false);
    assert.match(result.error, /Timed Out: pre-key count/);
    assert.ok(Date.now() - started < 2000);
    assert.equal(log.entries.filter((entry) => entry[0] === 'warn').length, 1);
});

test('a number that cannot be read from the answer is a warning, not a wrong upload', async () => {
    const log = capture();
    const { socket, calls } = fakeSocket({ query: () => Promise.resolve({ tag: 'iq', attrs: {} }) });
    const result = await ensurePreKeys({ socket, log });

    assert.equal(result.ok, false);
    assert.equal(calls.uploads.length, 0);
    assert.match(result.error, /tidak terbaca/);
});

test('two checks for the same session never run at once', async () => {
    const log = capture();
    let release;
    const { socket, calls } = fakeSocket({ query: () => new Promise((resolve) => { release = resolve; }) });
    const first = ensurePreKeys({ socket, log });
    const second = await ensurePreKeys({ socket, log });

    assert.equal(second.skipped, 'berjalan');
    assert.equal(second.ok, false);
    release(answer(40));
    const done = await first;

    assert.deepEqual(done, { ok: true, count: 40, uploaded: 0 });
    assert.equal(calls.queries.length, 1);
});

test('a socket without the query helpers is skipped quietly, so nothing is logged for a simulation', async () => {
    const log = capture();
    const result = await ensurePreKeys({ socket: {}, log });

    assert.equal(result.skipped, 'socket');
    assert.deepEqual(log.entries, []);
});
