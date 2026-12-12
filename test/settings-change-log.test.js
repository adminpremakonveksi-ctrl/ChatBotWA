import './setup.js';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { app } from '../src/index.js';
import { logger } from '../src/logger.js';
import { currentSettings, updateSettings } from '../src/settings.js';

test('saving the active hours writes the old and the new value to the log, so a changed window is provable from bot.log', async (t) => {
    const original = currentSettings();
    const lines = [];
    t.mock.method(logger, 'info', (...args) => { lines.push(args); });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
        const url = `http://127.0.0.1:${server.address().port}/settings`;
        const send = (body) => fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

        await send({ activeFrom: '08:30', activeUntil: '22:30' });
        const line = lines.find((args) => args[1] === 'pengaturan diubah dari konsol');
        assert.ok(line, 'the save is logged');
        assert.deepEqual(line[0].perubahan.activeFrom, { dari: original.activeFrom, ke: '08:30' });
        assert.deepEqual(line[0].perubahan.activeUntil, { dari: original.activeUntil, ke: '22:30' });

        lines.length = 0;
        await send({ activeFrom: '08:30' });
        assert.deepEqual(lines.find((args) => args[1] === 'pengaturan diubah dari konsol')[0].perubahan, {}, 'a save that changes nothing says so');
    } finally {
        updateSettings({ activeFrom: original.activeFrom, activeUntil: original.activeUntil });
        server.close();
    }
});
