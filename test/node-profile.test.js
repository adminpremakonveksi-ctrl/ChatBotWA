import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { addProfile, profileMessageNode } from '../src/node-profile.js';

const node = (attrs, enc = ['pkmsg']) => ({ tag: 'message', attrs, content: enc.map((type) => ({ tag: 'enc', attrs: { type } })) });

test('a message node is described by origin, sender device, queue and encryption type, never by content or full number', () => {
    const live = profileMessageNode(node({ from: '168814411010209@lid', id: 'A' }));
    assert.deepEqual(live, { asal: 'lid', perangkat: 'utama', antrean: 'langsung', isi: 'pkmsg' });

    const replay = profileMessageNode(node({ from: '6281234567890@s.whatsapp.net', participant: '6281234567890:78@s.whatsapp.net', offline: '3' }, ['msg']));
    assert.deepEqual(replay, { asal: 'nomor', perangkat: 'tertaut', antrean: 'antrean-lama', isi: 'msg' });

    assert.equal(profileMessageNode(node({ from: 'status@broadcast' }, [])).asal, 'status');
    assert.equal(profileMessageNode(node({ from: '1203@g.us', participant: '62811:0@s.whatsapp.net' }, ['skmsg'])).asal, 'grup');
    assert.equal(profileMessageNode({ tag: 'message' }).perangkat, 'tidak-diketahui');
    assert.doesNotMatch(JSON.stringify(live), /\d{8,}/);
});

test('tallies count labels and never throw on a broken frame', () => {
    const tally = {};
    addProfile(tally, node({ from: '1@lid' }));
    addProfile(tally, node({ from: '2@lid' }));
    addProfile(tally, null);

    assert.equal(tally['lid/utama/langsung/pkmsg'], 2);
    assert.equal(Object.values(tally).reduce((sum, value) => sum + value, 0), 3);
});
