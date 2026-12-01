'use strict';
// A resident's page names a society by its id (the id /societies/verify
// returns) or, from an older copy of the page, by its display name. A name
// used to cost a read of every society on each request. It now costs one read
// of an index of names an hour, and the society itself is read by id. These
// tests pin what each lookup costs, and that the answers stay as fresh as
// before: the API's own writes at once, hand edits in the console within a
// minute.
//
// The second half covers the data layer's sharing of identical reads that
// overlap: the society screen sends three requests at once, and all of them
// need the same society document.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalStore } = require('../server/lib/local-store');
const { createDbLayer } = require('../server/lib/db-layer');
const { createAuthorization } = require('../server/lib/authorization');

const silent = () => ({ log() {}, warn() {}, error() {}, info() {} });
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const NAMES = ['Aangan', 'Bloom', 'Cedar Court', 'Delta', 'Elm Park', 'Fern Villa', 'Galaxy', 'Harmony', 'Ivy Homes', 'Jasmine'];

async function setup(t, { cacheTtlMs = 60000 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-society-lookup-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const raw = createLocalStore({ file: path.join(dir, 'db.json'), logger: silent() });
    for (const name of NAMES) {
        await raw.collection('societies').doc(name.toLowerCase().replace(/\s+/g, '-')).set({ name, activeGuardName: `${name} Guard` });
    }
    await raw.collection('societies').doc('harmony').set({ legacyNames: ['Harmony Heights'], aliases: ['HH'] }, { merge: true });

    let clock = 1_000_000;
    const layer = createDbLayer(raw, { ttlMs: cacheTtlMs, now: () => clock });
    const authorization = createAuthorization({ db: layer.db, authMode: 'firebase', now: () => clock });
    return {
        raw, layer, authorization,
        advance(ms) { clock += ms; },
        async cost(identifier) {
            const before = layer.counters.reads;
            const society = await authorization.resolveSociety(identifier);
            return { society, reads: layer.counters.reads - before };
        }
    };
}

test('a society named by its id costs one read, then nothing for a minute', async t => {
    const env = await setup(t);
    const first = await env.cost('cedar-court');
    assert.equal(first.society.name, 'Cedar Court');
    assert.equal(first.reads, 1, 'societies/cedar-court only');
    assert.equal((await env.cost('cedar-court')).reads, 0);
    env.advance(61 * SECOND);
    assert.equal((await env.cost('cedar-court')).reads, 1);
});

test('a society named by its display name reads every society once an hour, not on every request', async t => {
    const env = await setup(t);

    // The first lookup costs what it always did: the name tried as an id
    // (missing) and every society.
    const first = await env.cost('Cedar Court');
    assert.equal(first.society.id, 'cedar-court');
    assert.equal(first.reads, 1 + NAMES.length);

    // Within the minute the societies read for the index stand in for a read
    // by id, as the cached collection read used to.
    env.advance(6 * SECOND);
    assert.equal((await env.cost('Cedar Court')).reads, 0);
    assert.equal((await env.cost('  CEDAR court ')).society.id, 'cedar-court', 'names still match ignoring case and outer spaces');

    // After that, one read: the society by id. This used to be 11 reads a minute.
    for (let minute = 1; minute <= 5; minute += 1) {
        env.advance(MINUTE);
        const later = await env.cost('Cedar Court');
        assert.equal(later.society.id, 'cedar-court');
        assert.equal(later.reads, 1, `minute ${minute}: societies/cedar-court only`);
    }

    // Other names share the same index.
    const other = await env.cost('Jasmine');
    assert.equal(other.society.id, 'jasmine');
    assert.equal(other.reads, 2, 'the name tried as an id (missing), then societies/jasmine');

    // After the hour the index is built again.
    env.advance(61 * MINUTE);
    assert.equal((await env.cost('Cedar Court')).reads, 1 + NAMES.length);
});

test('legacy names and aliases still resolve, and a name two societies share still fails closed', async t => {
    const env = await setup(t);
    assert.equal((await env.cost('Harmony Heights')).society.id, 'harmony');
    assert.equal((await env.cost('hh')).society.id, 'harmony');
    assert.equal((await env.cost('JASMINE')).society.id, 'jasmine');
    assert.equal((await env.cost('Nowhere')).society, null);
    assert.equal((await env.cost('a/b')).society, null);

    const shared = await setup(t);
    await shared.raw.collection('societies').doc('bloom').set({ aliases: ['Twin'] }, { merge: true });
    await shared.raw.collection('societies').doc('delta').set({ aliases: ['Twin'] }, { merge: true });
    assert.equal((await shared.cost('Twin')).society, null);
    assert.equal((await shared.cost('Bloom')).society.id, 'bloom');
});

test("the API's own writes are seen at once, as before", async t => {
    const env = await setup(t);
    await env.cost('Aangan');

    // A guard taking a shift writes through the API: a lookup by name must
    // show the new guard straight away, not the copy read for the index.
    await env.layer.db.collection('societies').doc('aangan').set({ activeGuardName: 'Suresh' }, { merge: true });
    const after = await env.cost('Aangan');
    assert.equal(after.society.data.activeGuardName, 'Suresh');
    assert.equal(after.reads, 2, 'the name tried as an id (its cached miss went with the write), then societies/aangan');
});

test('a society added, renamed or removed by hand in the console is noticed within a minute', async t => {
    const env = await setup(t);
    assert.equal((await env.cost('Aangan')).society.id, 'aangan');

    // Added: found once the index is a minute old.
    await env.raw.collection('societies').doc('kiwi-court').set({ name: 'Kiwi Court' });
    assert.equal((await env.cost('Kiwi Court')).society, null, 'the index was built moments ago');
    env.advance(61 * SECOND);
    const added = await env.cost('Kiwi Court');
    assert.equal(added.society.id, 'kiwi-court');
    assert.equal(added.reads, NAMES.length + 1, 'one rebuild of the index (now eleven societies)');

    // Renamed: the old name stops working once the cached society expires,
    // and the new name is found. (A society always answers to its own id, so
    // the rename uses one whose id is not its name.)
    assert.equal((await env.cost('Cedar Court')).society.id, 'cedar-court');
    await env.raw.collection('societies').doc('cedar-court').set({ name: 'Cedar Towers' }, { merge: true });
    env.advance(61 * SECOND);
    assert.equal((await env.cost('Cedar Court')).society, null);
    env.advance(61 * SECOND);
    assert.equal((await env.cost('Cedar Towers')).society.id, 'cedar-court');
    assert.equal((await env.cost('cedar-court')).society.name, 'Cedar Towers');

    // Removed.
    await env.raw.collection('societies').doc('delta').delete();
    env.advance(61 * SECOND);
    assert.equal((await env.cost('Delta')).society, null);
    assert.equal((await env.cost('delta')).society, null);
});

test('unknown names rebuild the index at most once a minute', async t => {
    const env = await setup(t);
    await env.cost('Aangan');
    env.advance(2 * MINUTE);

    const typo = await env.cost('Aangn');
    assert.equal(typo.society, null);
    assert.equal(typo.reads, 1 + NAMES.length, 'the name tried as an id, then one rebuild');
    let more = 0;
    for (const name of ['Aangn', 'Blom', 'Cedar Curt', 'Dleta']) more += (await env.cost(name)).reads;
    assert.equal(more, 3, 'only the three new names tried as ids; no further rebuild');
});

test('with the read cache off every lookup reads afresh, as before', async t => {
    const env = await setup(t, { cacheTtlMs: 0 });
    assert.equal((await env.cost('Cedar Court')).reads, 1 + NAMES.length);
    await env.raw.collection('societies').doc('cedar-court').set({ activeGuardName: 'Hand Edit' }, { merge: true });
    const again = await env.cost('Cedar Court');
    assert.equal(again.reads, 1 + NAMES.length);
    assert.equal(again.society.data.activeGuardName, 'Hand Edit');
});

// --- identical reads that overlap share one database call ---------------------

async function layerOnly(t, options = { ttlMs: 60000 }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-read-sharing-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const raw = createLocalStore({ file: path.join(dir, 'db.json'), logger: silent() });
    await raw.collection('societies').doc('aangan').set({ name: 'Aangan', activeGuardName: 'Ramesh' });
    await raw.collection('notices').doc('aangan').set({ societyId: 'aangan', todayMessage: 'Hi' });
    return { raw, layer: createDbLayer(raw, options) };
}

test('reads of the same document that overlap cost one read', async t => {
    const { layer } = await layerOnly(t);
    const db = layer.db;
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => db.collection('societies').doc('aangan').get()));
    assert.equal(layer.counters.reads, 1);
    for (const snapshot of [a, b, c]) assert.equal(snapshot.data().activeGuardName, 'Ramesh');
    // Cached as usual afterwards.
    await db.collection('societies').doc('aangan').get();
    assert.equal(layer.counters.reads, 1);

    // Queries are shared the same way; different documents are not.
    await Promise.all([1, 2].map(() => db.collection('notices').where('societyId', '==', 'aangan').get()));
    assert.equal(layer.counters.reads, 2);
    await Promise.all([db.collection('societies').doc('bloom').get(), db.collection('notices').doc('aangan').get()]);
    assert.equal(layer.counters.reads, 4);
});

test('a read never joins one that started before a write to its collection', async t => {
    const { layer } = await layerOnly(t);
    const db = layer.db;
    const before = db.collection('societies').doc('aangan').get();
    await db.collection('societies').doc('aangan').set({ activeGuardName: 'Suresh' }, { merge: true });
    const after = await db.collection('societies').doc('aangan').get();
    await before;
    assert.equal(after.data().activeGuardName, 'Suresh');
    assert.equal(layer.counters.reads, 2);
    // The pre-write answer was not cached either.
    assert.equal((await db.collection('societies').doc('aangan').get()).data().activeGuardName, 'Suresh');
});

test('fresh reads, and every read with the cache off, still go to the database', async t => {
    const { layer } = await layerOnly(t);
    await Promise.all([1, 2].map(() => layer.db.collection('societies').doc('aangan').get({ fresh: true })));
    assert.equal(layer.counters.reads, 2);

    const off = await layerOnly(t, { ttlMs: 0 });
    await Promise.all([1, 2].map(() => off.layer.db.collection('societies').doc('aangan').get()));
    await Promise.all([1, 2].map(() => off.layer.db.collection('societies').doc('aangan').get({ ttlMs: 60000 })));
    assert.equal(off.layer.counters.reads, 4);
});

test('a failed read fails every caller that joined it and is not cached', async t => {
    const { raw, layer } = await layerOnly(t);
    const realCollection = raw.collection.bind(raw);
    let failures = 1;
    raw.collection = name => {
        const collection = realCollection(name);
        const realDoc = collection.doc.bind(collection);
        collection.doc = id => {
            const ref = realDoc(id);
            const realGet = ref.get.bind(ref);
            ref.get = async () => {
                if (failures > 0) { failures -= 1; throw new Error('unavailable'); }
                return realGet();
            };
            return ref;
        };
        return collection;
    };
    const results = await Promise.allSettled([1, 2].map(() => layer.db.collection('societies').doc('aangan').get()));
    assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
    const retried = await layer.db.collection('societies').doc('aangan').get();
    assert.equal(retried.data().name, 'Aangan');
});
