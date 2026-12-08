import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { NON_CHANNEL_MEX, fixDeviceCacheNotifications, fixMexNotifications, isNonChannelMex, makePlaceholderCache } from '../src/baileys-fixes.js';

const linkedProfiles = () => ({
    tag: 'notification',
    attrs: { from: '28067997159547@lid', type: 'mex', id: '1541249863', offline: '0', t: '1792248640' },
    content: [{ tag: 'update', attrs: { op_name: 'NotificationLinkedProfilesUpdatesSideSub' }, content: Buffer.from('{"data":{"xwa2_notify_linked_profiles_side_sub":{"hash":"xTbe"}}}') }],
});
const channel = () => ({ tag: 'notification', attrs: { from: '120363@newsletter', type: 'mex', id: '77' }, content: [{ tag: 'mex', attrs: {}, content: Buffer.from('{}') }] });
const group = () => ({ tag: 'notification', attrs: { from: '123@g.us', type: 'w:gp2', id: '88' }, content: [] });

test('a linked-profiles mex notification reaches Baileys under its own type; channel ones are untouched', () => {
    assert.ok(isNonChannelMex(linkedProfiles()));
    assert.ok(!isNonChannelMex(channel()));
    assert.ok(!isNonChannelMex(group()));

    const ws = new EventEmitter();
    const seen = [];
    ws.on('CB:notification', (node) => seen.push(`${node.attrs.id}:${node.attrs.type}`));

    assert.equal(fixMexNotifications({ ws }), true);

    ws.emit('CB:notification', linkedProfiles());
    ws.emit('CB:notification', channel());
    ws.emit('CB:notification', group());

    assert.deepEqual(seen, [`1541249863:${NON_CHANNEL_MEX}`, '77:mex', '88:w:gp2']);
});

test('without a socket to fix nothing is changed', () => {
    assert.equal(fixMexNotifications({}), false);
});

test('device notifications invalidate both shop aliases without changing server notifications', () => {
    const cache = makePlaceholderCache();
    cache.set('628999999999', ['old admin']);
    cache.set('999', ['old admin']);
    cache.set('628111111111', ['customer']);
    const socket = { ws: new EventEmitter(), user: { id: '628999999999:12@s.whatsapp.net', lid: '999:12@lid' } };
    const node = { tag: 'notification', attrs: { type: 'devices' }, content: [{ tag: 'devices', attrs: { jid: '999@lid' }, content: [] }] };
    const original = structuredClone(node);
    assert.equal(fixDeviceCacheNotifications(socket, cache), true);
    socket.ws.emit('CB:notification', node);
    assert.equal(cache.get('628999999999'), undefined);
    assert.equal(cache.get('999'), undefined);
    assert.deepEqual(cache.get('628111111111'), ['customer']);
    assert.deepEqual(node, original);
});

test('a customer device change invalidates only that customer cache', () => {
    const cache = makePlaceholderCache();
    const socket = { ws: new EventEmitter(), user: { id: '628999999999:12@s.whatsapp.net', lid: '999:12@lid' } };
    cache.set('628999999999', ['owner']);
    cache.set('628111111111', ['old customer device']);
    fixDeviceCacheNotifications(socket, cache);
    socket.ws.emit('CB:notification', { attrs: { type: 'devices' }, content: [{ attrs: { jid: '628111111111@s.whatsapp.net' } }] });
    assert.equal(cache.get('628111111111'), undefined);
    assert.deepEqual(cache.get('628999999999'), ['owner']);
});

test('the placeholder cache takes an empty key without throwing (NodeCache.del(null): "error in handling message", 2026-10-19)', async () => {
    const { makePlaceholderCache } = await import('../src/baileys-fixes.js');
    let now = 0;
    const cache = makePlaceholderCache(1000, () => now);

    assert.doesNotThrow(() => cache.del(null));
    assert.doesNotThrow(() => cache.del(undefined));
    assert.equal(cache.get(null), undefined);
    assert.equal(cache.set(null, true), false);

    cache.set('A1', true);
    assert.equal(cache.get('A1'), true);
    now = 1001;
    assert.equal(cache.get('A1'), undefined, 'gone after its hour, like the default');
    cache.set('A2', true);
    assert.equal(cache.del('A2'), 1);
    assert.equal(cache.get('A2'), undefined);

    const fs = await import('node:fs');
    assert.match(fs.readFileSync(new URL('../src/session.js', import.meta.url), 'utf8'), /placeholderResendCache: makePlaceholderCache\(\)/);
});

test('Baileys connection errors the session handles go to the log file, not the pop-up (515 "restart required")', async () => {
    const { sessionHandledLog } = await import('../src/baileys-fixes.js');
    const seen = [];
    const fake = (tag) => ({
        level: 'warn',
        info: (...a) => seen.push([tag, 'info', a.find((x) => typeof x === 'string')]),
        warn: (...a) => seen.push([tag, 'warn', a.find((x) => typeof x === 'string')]),
        error: (...a) => seen.push([tag, 'error', a.find((x) => typeof x === 'string')]),
        trace() {}, debug() {}, fatal() {},
        child: () => fake(`${tag}+`),
    });
    const log = sessionHandledLog(fake('baileys'), fake('session'));

    log.error({ node: { tag: 'stream:error', attrs: { code: '515' } } }, 'stream errored out');
    log.child({ class: 'socket' }).error({ err: 'Connection Closed' }, 'error in validating connection');
    log.warn({ msgId: 'A1', type: 17, from: '123@lid' }, 'dropping spoofed self-only protocolMessage from non-self origin');
    log.error({ err: 'x' }, 'failed to decrypt message');
    assert.deepEqual(seen, [
        ['session', 'info', 'stream errored out'],
        ['session+', 'info', 'error in validating connection'],
        ['session', 'info', 'dropping spoofed self-only protocolMessage from non-self origin'],
        ['baileys', 'error', 'failed to decrypt message'],
    ]);
    assert.equal(log.level, 'warn');
});

test('only the Baileys pre-key and identity lines get through the warn-level logger, both string and object first arguments', async () => {
    const { sessionHandledLog } = await import('../src/baileys-fixes.js');
    const seen = [];
    const fake = (tag) => ({
        level: 'warn',
        info: (first, second) => seen.push([tag, typeof first === 'string' ? first : second, first]),
        warn: (first, second) => seen.push([tag, 'warn', typeof first === 'string' ? first : second]),
        error() {}, trace() {}, debug() {}, fatal() {},
        child: () => fake(`${tag}+`),
    });
    const log = sessionHandledLog(fake('baileys'), fake('session'));

    log.info('30 pre-keys found on server');
    log.info({ count: 30 }, 'uploading pre-keys');
    log.info('uploaded pre-keys');
    log.info({ jid: '1@lid' }, 'identity changed');
    log.info({ err: 'x' }, 'unknown encrypt notification from 1@lid');
    log.info('connection open');
    log.info({ msgId: 'A2' }, 'xml recv');
    log.info({ busy: true }, 'something else entirely');
    log.child({ class: 'socket' }).info('11 pre-keys found on server');

    assert.deepEqual(seen.filter(([tag]) => tag.startsWith('session')).map(([tag, message]) => `${tag}|${message}`), [
        'session|30 pre-keys found on server',
        'session|uploading pre-keys',
        'session|uploaded pre-keys',
        'session|identity changed',
        'session|unknown encrypt notification from 1@lid',
        'session+|11 pre-keys found on server',
    ]);
    assert.deepEqual(seen.filter(([tag]) => tag.startsWith('baileys')).map(([, message]) => message), ['connection open', 'xml recv', 'something else entirely'], 'everything else stays with the warn-level logger, which drops it');
    assert.deepEqual(seen.find(([, message]) => message === 'uploading pre-keys')[2], { count: 30 }, 'the object detail is preserved for the log line');
});
