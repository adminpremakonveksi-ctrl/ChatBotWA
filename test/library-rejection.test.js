import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

process.env.DB_PATH = ':memory:';

const { handleLibraryRejection, isLibraryRetryRejection } = await import('../src/library-rejection.js');
const { resetQuietLog } = await import('../src/quiet-log.js');

const baileysStack = [
    'Error: bad-request',
    '    at assertNodeErrorFree (file:///C:/bot/node_modules/baileys/lib/WABinary/generic-utils.js:46:15)',
    '    at async assertSessions (file:///C:/bot/node_modules/baileys/lib/Socket/messages-send.js:176:28)',
    '    at async sendPeerDataOperationMessage (file:///C:/bot/node_modules/baileys/lib/Socket/messages-send.js:211:23)',
    '    at async sendRetryRequest (file:///C:/bot/node_modules/baileys/lib/Socket/messages-recv.js:100:27)',
].join('\n');

const rejection = (message = 'bad-request', stack = baileysStack) => Object.assign(new Error(message), { stack });

const fakeLog = () => {
    const lines = [];

    return { lines, warn: (fields, text) => lines.push({ fields, text }) };
};

beforeEach(() => resetQuietLog());

test('bad-request dari permintaan kirim ulang Baileys dikenali dan tidak mematikan bot', () => {
    const log = fakeLog();

    assert.equal(handleLibraryRejection(rejection(), log), true);
    assert.equal(log.lines.length, 1);
    assert.match(log.lines[0].text, /bot tetap berjalan/);
    assert.equal(log.lines[0].fields.quiet, true);
    assert.ok(log.lines[0].fields.rincian);
});

test('pengulangan dalam sepuluh menit hanya satu baris log', () => {
    const log = fakeLog();

    handleLibraryRejection(rejection(), log, 1000);
    handleLibraryRejection(rejection(), log, 2000);
    handleLibraryRejection(rejection(), log, 3000);

    assert.equal(log.lines.length, 1);
});

test('galat lain tetap dianggap fatal', () => {
    const log = fakeLog();

    assert.equal(isLibraryRetryRejection(rejection('boom')), false);
    assert.equal(isLibraryRetryRejection(rejection('bad-request', 'Error: bad-request\n    at src/session.js:10:1')), false);
    assert.equal(isLibraryRetryRejection(new TypeError('x is not a function')), false);
    assert.equal(isLibraryRetryRejection(null), false);
    assert.equal(handleLibraryRejection(rejection('boom'), log), false);
    assert.equal(log.lines.length, 0);
});

test('penolakan beruntun melewati batas memicu restart bersih', async () => {
    const { createRejectionPolicy } = await import('../src/library-rejection.js');
    const shouldExit = createRejectionPolicy({ limit: 3, windowMs: 1000 });

    assert.equal(shouldExit(0), false);
    assert.equal(shouldExit(100), false);
    assert.equal(shouldExit(200), true);
    assert.equal(shouldExit(5000), false);
});
