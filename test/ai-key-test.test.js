import './setup.js';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

test('per-key test and use routes no longer exist', async () => {
    const { app } = await import('../src/index.js');
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        for (const path of ['/ai/key/1/test', '/ai/key/4/test', '/ai/key/2/use', '/ai/keys/test']) {
            const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            assert.equal(response.status, 404, path);
        }
    } finally {
        server.close();
    }
});
