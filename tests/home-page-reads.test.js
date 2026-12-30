'use strict';
// The home page (index.html) and the society screen it opens after a search.
//
// First half: what the page asks the API for, in a browser-like DOM. The
// society screen names the society by the id /societies/verify returned, so
// the API reads that one document instead of matching a display name against
// every society.
//
// Second half: what those requests cost in Firestore reads, against the real
// API with its read cache, on a clock the test controls. Before this change a
// sample day of twelve visits and twelve re-opens cost 564 reads; it now costs
// under 200 (docs/firebase-cost-reduction.md has the breakdown).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { createLocalStore } = require('../server/lib/local-store');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
// Loaded in <head> before that script: the Contact link's team number.
const teamContactScript = fs.readFileSync(path.join(root, 'team-contact.js'), 'utf8');
const MINUTE = 60 * 1000;
const silent = () => ({ log() {}, warn() {}, error() {}, info() {} });
const delay = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition, what) {
    for (let waited = 0; waited < 3000; waited += 10) {
        if (condition()) return;
        await delay();
    }
    assert.fail(`timed out waiting for ${what}`);
}

// --- the page ---------------------------------------------------------------

function defaultReply(pathname) {
    if (pathname.endsWith('/config')) return [200, { teamPhone: '919000000000' }];
    if (pathname.endsWith('/ads/global')) return [200, []];
    if (pathname.endsWith('/societies/verify')) return [200, { id: 'cedar-court', name: 'Cedar Court', flatList: [] }];
    if (pathname.endsWith('/active-guard')) return [200, { id: 'cedar-court', name: 'Cedar Court', activeGuardName: 'Ramesh Kumar', activeGuardPhone: '9000000001' }];
    if (pathname.includes('/ads/local/')) return [200, []];
    if (pathname.includes('/notices/')) return [200, { todayMessage: 'Water cut 2-4 pm', date: '2026-11-28' }];
    if (pathname.endsWith('/vehicles')) return [200, [{ vehicleNumber: 'GJ01AB1234', flatNumber: 'A-101' }]];
    return [404, {}];
}

function openPage(t, { saved, fail = [], teamPhoneSaved } = {}) {
    // Quiet: without a signed-in user the page logs that it has no session.
    const dom = new JSDOM(html, { url: 'https://prsd503.github.io/gor/index.html', runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
    const { window } = dom;
    // The page schedules its notice refresh and session end hours ahead.
    t.after(() => window.close());
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: (target, key) => target[key] || (() => {}), set: (target, key, value) => { target[key] = value; return true; } });
    if (saved) {
        window.localStorage.setItem('savedSocietyName', saved.name);
        window.localStorage.setItem('savedSocietyId', saved.id);
        window.localStorage.setItem('societyLoginTime', String(Date.now()));
    }
    if (teamPhoneSaved) {
        window.localStorage.setItem('owl:teamPhone', JSON.stringify({ phone: teamPhoneSaved.phone, at: Date.now() - teamPhoneSaved.minutesAgo * MINUTE }));
    }
    const calls = [];
    window.fetch = async url => {
        const parsed = new URL(url);
        calls.push(parsed);
        const [status, body] = fail.some(suffix => parsed.pathname.endsWith(suffix)) ? [503, {}] : defaultReply(parsed.pathname);
        return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
    };
    // As the page does: team-contact.js first, then the page script. jsdom
    // fires DOMContentLoaded itself, after both have run.
    window.eval(teamContactScript);
    window.eval(script);
    const doc = window.document;
    const paths = () => calls.map(call => call.pathname);
    return {
        window, doc, calls, paths,
        count: suffix => paths().filter(p => p.endsWith(suffix)).length,
        async search(name) {
            doc.getElementById('societyInput').value = name;
            doc.getElementById('verifyBtn').click();
            await until(() => ['/active-guard', '/ads/local/', '/notices/'].every(part => paths().some(p => p.includes(part))), 'the society screen requests');
            await delay(30);
        }
    };
}

test('opening the home page asks only for the team phone and the global ads', async t => {
    const page = openPage(t);
    await until(() => page.count('/ads/global') === 1, 'the global ads');
    await delay(30);
    assert.deepEqual(page.paths(), ['/api/config', '/api/ads/global']);
});

test('the Contact link and the global ad link both use the team phone from that one answer', async t => {
    const page = openPage(t);
    await until(() => page.count('/ads/global') === 1, 'the global ads');
    assert.equal(page.count('/config'), 1, 'asked once, for both');
    assert.equal(page.doc.querySelector('a[data-team-contact]').getAttribute('href'), 'https://wa.me/919000000000');
    assert.ok(page.doc.getElementById('globalAdLink').href.startsWith('https://wa.me/919000000000?text='));
});

test('opened again within ten minutes, the home page asks only for the global ads', async t => {
    const page = openPage(t, { teamPhoneSaved: { phone: '919000000000', minutesAgo: 4 } });
    await until(() => page.count('/ads/global') === 1, 'the global ads');
    await delay(30);
    assert.deepEqual(page.paths(), ['/api/ads/global'], 'the team phone this device saved 4 minutes ago is used');
    assert.equal(page.doc.querySelector('a[data-team-contact]').getAttribute('href'), 'https://wa.me/919000000000');
    assert.ok(page.doc.getElementById('globalAdLink').href.startsWith('https://wa.me/919000000000?text='));
});

test('a society search keeps the id, and the society screen asks by id', async t => {
    const page = openPage(t);
    await until(() => page.count('/ads/global') === 1, 'the home page');
    await page.search('cedar court');

    const { localStorage } = page.window;
    assert.equal(localStorage.getItem('savedSocietyId'), 'cedar-court');
    assert.equal(localStorage.getItem('savedSocietyName'), 'Cedar Court');
    const screen = page.paths().filter(p => /active-guard|ads\/local|notices/.test(p));
    assert.deepEqual(screen.sort(), ['/api/ads/local/cedar-court', '/api/notices/cedar-court', '/api/societies/cedar-court/active-guard']);

    // Everything a resident reads still shows the society's name. (The page
    // sets innerText, which jsdom keeps as a plain property.)
    assert.equal(page.doc.getElementById('displaySocietyName').innerText, 'Cedar Court');
    assert.match(page.doc.getElementById('localAdLink').innerText, /Cedar Court/);
    assert.match(page.doc.getElementById('guard-container').textContent, /Ramesh Kumar/);
    assert.equal(page.doc.getElementById('notice-content').innerText, 'Water cut 2-4 pm');
    // entry.html shows its parameter as the society name, so it gets the name;
    // the notice page only passes its parameter to the API, so it gets the id.
    assert.equal(page.doc.getElementById('addVehiclePageBtn').getAttribute('href'), 'entry.html?societyId=Cedar%20Court');
    assert.equal(page.doc.getElementById('readMoreNoticeLink').getAttribute('href'), 'notice.html?id=cedar-court');

    page.doc.getElementById('vehicleInput').value = 'gj01ab1234';
    page.doc.getElementById('searchBtn').click();
    await until(() => page.count('/vehicles') === 1, 'the vehicle search');
    const search = page.calls.find(call => call.pathname.endsWith('/vehicles'));
    assert.equal(search.searchParams.get('societyId'), 'cedar-court');
    assert.equal(search.searchParams.get('vehicleNumber'), 'GJ01AB1234');
    assert.equal(search.searchParams.has('societyName'), false);
    await until(() => page.doc.getElementById('result').textContent.includes('GJ01AB1234'), 'the search result');
});

test('a session saved by the older page (the name in both keys) still opens the screen', async t => {
    const page = openPage(t, { saved: { name: 'Aangan', id: 'Aangan' } });
    await until(() => page.count('/notices/Aangan') === 1, 'the society screen');
    await delay(30);
    assert.equal(page.count('/societies/verify'), 0);
    assert.equal(page.count('/ads/global'), 0, 'the global ads belong to the search screen only');
    assert.equal(page.count('/societies/Aangan/active-guard'), 1);
    assert.equal(page.count('/ads/local/Aangan'), 1);
    assert.equal(page.doc.getElementById('vehicle-search').style.display, 'block');

    page.doc.getElementById('vehicleInput').value = 'GJ01AB1234';
    page.doc.getElementById('searchBtn').click();
    await until(() => page.count('/vehicles') === 1, 'the vehicle search');
    assert.equal(page.calls.find(call => call.pathname.endsWith('/vehicles')).searchParams.get('societyId'), 'Aangan');
});

test('a failed guard request is not sent again by name', async t => {
    const page = openPage(t, { fail: ['/active-guard'] });
    await until(() => page.count('/ads/global') === 1, 'the home page');
    await page.search('cedar court');
    await delay(50);
    assert.equal(page.count('/active-guard'), 1);
    assert.equal(page.doc.getElementById('guard-container').innerHTML, '');
});

// --- what it costs ----------------------------------------------------------

const SOCIETIES = ['Aangan', 'Bloom', 'Cedar Court', 'Delta', 'Elm Park', 'Fern Villa', 'Galaxy', 'Harmony', 'Ivy Homes', 'Jasmine'];
const idOf = name => name.toLowerCase().replace(/\s+/g, '-');

async function startApi(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-home-reads-'));
    const file = path.join(dir, 'db.json');
    const seed = createLocalStore({ file, logger: silent() });
    for (const name of SOCIETIES) {
        await seed.collection('societies').doc(idOf(name)).set({ name, flatList: ['A-101'], activeGuardName: `${name} Guard`, activeGuardPhone: '9000000001' });
    }
    await seed.collection('configs').doc('owlwatcher').set({ teamPhone: '919033406816' });
    await seed.collection('ads').doc('global').set({ items: [{ imageUrl: 'https://img.test/g.png' }] });
    // As greet.html writes it: keyed by the display name, not the id.
    await seed.collection('ads').doc('Aangan').set({ items: [{ imageUrl: 'https://img.test/a.png', title: 'Diwali' }] });
    // Keyed by a display name with a space.
    await seed.collection('ads').doc('Fern Villa').set({ items: [{ imageUrl: 'https://img.test/f.png' }] });
    // Keyed by the id, as intended.
    await seed.collection('ads').doc('harmony').set({ items: [{ imageUrl: 'https://img.test/h.png' }] });
    await seed.collection('ads').doc('galaxy-old').set({ items: [] });
    const today = require('../server/lib/notices').istDate();
    for (const id of ['aangan', 'harmony']) {
        await seed.collection('notices').doc(id).set({ societyId: id, date: today, todayMessage: `Notice for ${id}`, tomorrowMessage: '' });
    }
    await seed.collection('vehicles').doc('v1').set({ societyId: 'aangan', societyName: 'Aangan', flatNumber: 'A-101', flatLower: 'a-101', vehicleNumber: 'GJ01AB1234', vehicleType: '2-Wheeler' });

    Object.assign(process.env, {
        ENV_FILE: path.join(dir, 'no-env'), JWT_SECRET: 'home-page-reads-secret-'.repeat(2),
        DATA_BACKEND: 'local', AUTH_MODE: 'local', LOCAL_ADMIN_EMAIL: 'admin@local.test', LOCAL_ADMIN_PASSWORD: 'a-long-testing-password',
        LOCAL_DB_FILE: file, QUOTA_STATE_FILE: '', QUOTA_ACTION: 'off', QUOTA_SOURCE: 'local',
        APP_CHECK_MODE: 'off', SERVE_STATIC: '0', ENABLE_CRON: '0', READ_CACHE_TTL_MS: '60000'
    });
    // Every cache in the API reads Date.now(), so moving it moves them all.
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    t.after(() => { Date.now = realNow; });

    // Keep the server's own store, to make edits the API does not see - the
    // same as an edit by hand in the Firebase console.
    const Module = require('node:module');
    const original = Module._load;
    let store = null;
    Module._load = function (name, ...args) {
        if (name.startsWith('firebase-admin')) throw new Error('Firebase must not load locally');
        const loaded = original.call(this, name, ...args);
        if (name === './lib/local-store') {
            return { ...loaded, createLocalStore: options => (store = loaded.createLocalStore(options)) };
        }
        return loaded;
    };
    for (const key of Object.keys(require.cache)) if (key.includes(`${path.sep}server${path.sep}`)) delete require.cache[key];
    let app;
    try { app = require('../server/index'); } finally { Module._load = original; }
    assert.ok(store, "the server's store was captured");
    const server = app.listen(0, '0.0.0.0');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => {
        app.quota.close();
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        for (const key of Object.keys(require.cache)) if (key.includes(`${path.sep}server${path.sep}`)) delete require.cache[key];
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
        app, console: store,
        advance(ms) { offset += ms; },
        // The requests run together, as the page sends them.
        async measure(...pathnames) {
            const before = app.dataLayer.counters.reads;
            const replies = await Promise.all(pathnames.map(async p => {
                const res = await fetch(base + p);
                return { status: res.status, body: await res.json().catch(() => null) };
            }));
            return { reads: app.dataLayer.counters.reads - before, replies };
        }
    };
}

const screen = key => [
    `/api/societies/${encodeURIComponent(key)}/active-guard`,
    `/api/ads/local/${encodeURIComponent(key)}`,
    `/api/notices/${encodeURIComponent(key)}`
];

test('the home page costs two reads, then nothing for five minutes', async t => {
    const api = await startApi(t);
    const home = () => api.measure('/api/config', '/api/ads/global');
    const first = await home();
    assert.equal(first.reads, 2);
    assert.equal(first.replies[0].body.teamPhone, '919033406816');
    assert.equal(first.replies[1].body.length, 1);
    for (const minutes of [1, 3]) {
        api.advance(minutes * MINUTE);
        assert.equal((await home()).reads, 0, `${minutes} more minute(s)`);
    }
    api.advance(2 * MINUTE); // 6 minutes: the global ads are read again
    assert.equal((await home()).reads, 1);
    api.advance(4.5 * MINUTE); // 10.5 minutes: the team phone is read again
    assert.equal((await home()).reads, 1);
});

test('the society screen costs one read per document it shows, and its requests share the society read', async t => {
    const api = await startApi(t);
    // Harmony: its ads document is keyed by its id, and it has a notice.
    const first = await api.measure(...screen('harmony'));
    assert.deepEqual(first.replies.map(r => r.status), [200, 200, 200]);
    assert.equal(first.replies[0].body.activeGuardName, 'Harmony Guard');
    assert.equal(first.replies[1].body.length, 1);
    assert.equal(first.replies[2].body.todayMessage, 'Notice for harmony');
    assert.equal(first.reads, 3, 'societies/harmony once for both requests that need it, ads/harmony, notices/harmony');

    assert.equal((await api.measure(...screen('harmony'))).reads, 0, 'within the minute');
    api.advance(2 * MINUTE);
    assert.equal((await api.measure(...screen('harmony'))).reads, 3);

    // The plate search on the same screen: the society is cached, so only the
    // vehicle query is read.
    const search = await api.measure('/api/vehicles?societyId=harmony&vehicleNumber=GJ01AB9999');
    assert.equal(search.replies[0].status, 200);
    assert.equal(search.reads, 1);
});

test('ads saved under a display name are found from the society id, without reading every ad each visit', async t => {
    const api = await startApi(t);
    // "Aangan", as greet.html saves it, for the society whose id is "aangan".
    const first = await api.measure(...screen('aangan'));
    assert.equal(first.replies[1].body.length, 1);
    assert.equal(first.replies[1].body[0].title, 'Diwali');
    // The first visit builds the index of ad document ids (five documents).
    assert.ok(first.reads <= 3 + 1 + 5, `first visit: ${first.reads} reads`);
    // Then the society, ads/Aangan by id and the notice - plus, once every
    // ten minutes, one read to check that ads/aangan still does not exist.
    for (const [minutes, reads] of [[2, 3], [15, 4], [40, 4]]) {
        api.advance(minutes * MINUTE);
        const later = await api.measure(...screen('aangan'));
        assert.equal(later.replies[1].body[0].title, 'Diwali');
        assert.equal(later.reads, reads, `${minutes} minutes later`);
    }

    // "Fern Villa" is found from the id "fern-villa" too (the old page sent
    // the name; a lookup by id would have missed it before).
    assert.equal((await api.measure('/api/ads/local/fern-villa')).replies[0].body.length, 1);
    // And the older page, which sends names, still gets the same ads.
    assert.equal((await api.measure('/api/ads/local/Aangan')).replies[0].body[0].title, 'Diwali');
    assert.equal((await api.measure('/api/ads/local/Fern%20Villa')).replies[0].body.length, 1);
    // Anything else is simply "no ads".
    assert.deepEqual((await api.measure('/api/ads/local/nowhere')).replies[0].body, []);
    assert.deepEqual((await api.measure('/api/ads/local/a%2Fb')).replies[0].body, []);
});

test('ads added by hand in the console appear within ten minutes, and the lower-case document still comes first', async t => {
    const api = await startApi(t);
    assert.deepEqual((await api.measure('/api/ads/local/bloom')).replies[0].body, []);
    await api.console.collection('ads').doc('Bloom').set({ items: [{ imageUrl: 'https://img.test/b.png' }] });
    assert.deepEqual((await api.measure('/api/ads/local/bloom')).replies[0].body, [], 'not yet');
    api.advance(11 * MINUTE);
    assert.equal((await api.measure('/api/ads/local/bloom')).replies[0].body.length, 1);

    // As before: a document whose id is the lower-case identifier wins over
    // one that matches it only ignoring case.
    await api.console.collection('ads').doc('aangan').set({ items: [{ imageUrl: 'https://img.test/new.png', title: 'Lower case' }] });
    api.advance(11 * MINUTE);
    assert.equal((await api.measure('/api/ads/local/Aangan')).replies[0].body[0].title, 'Lower case');
});

test('a society with no notice costs one notice read a visit after the first, and a new notice shows at once', async t => {
    const api = await startApi(t);
    const first = await api.measure('/api/notices/bloom');
    assert.equal(first.replies[0].status, 404);
    assert.ok(first.reads <= 7, `first visit: ${first.reads} reads`);
    for (const minutes of [2, 20, 30]) {
        api.advance(minutes * MINUTE);
        const later = await api.measure('/api/notices/bloom');
        assert.equal(later.replies[0].status, 404);
        assert.equal(later.reads, 2, `${minutes} minutes later: the society and notices/bloom, not the legacy lookups`);
    }
    // Once an hour the legacy lookups run again (a legacy notice can only be
    // made by hand in the console).
    api.advance(10 * MINUTE);
    assert.equal((await api.measure('/api/notices/bloom')).reads, first.reads);

    // Posted through the API (as the admin portal does): seen at once.
    await api.app.dataLayer.db.collection('notices').doc('bloom').set({ societyId: 'bloom', date: require('../server/lib/notices').istDate(), todayMessage: 'Lift service today', tomorrowMessage: '' });
    const posted = await api.measure('/api/notices/bloom');
    assert.equal(posted.replies[0].status, 200);
    assert.equal(posted.replies[0].body.todayMessage, 'Lift service today');
});

// Cedar Court has no ads and no notice. Fifteen visits two minutes apart (every
// cache older than a minute has expired at each one) cost 325 reads before:
// 21 to 23 a visit, by name. Now a visit costs 2 reads (the society and its
// notice document), and once every ten minutes 6 more to check for new ads.
async function halfHourOfVisits(api, key) {
    const reads = [];
    for (let visit = 0; visit < 15; visit += 1) {
        if (visit) api.advance(2 * MINUTE);
        const shown = await api.measure(...screen(key));
        assert.deepEqual(shown.replies.map(r => r.status), [200, 200, 404]);
        reads.push(shown.reads);
    }
    return reads;
}

test('half an hour of visits to a society costs a sixth of what it did', async t => {
    const byId = await halfHourOfVisits(await startApi(t), 'cedar-court');
    assert.deepEqual(byId.slice(1).filter(reads => reads !== 2), [8, 8], `by id: ${byId.join(', ')}`);
    assert.ok(byId.reduce((a, b) => a + b) <= 55, `by id: ${byId.join(', ')}`);
});

test('the older page, which sends society names, is cheap too once warmed up', async t => {
    const api = await startApi(t);
    const verify = await api.measure('/api/societies/verify?name=Cedar%20Court');
    assert.equal(verify.replies[0].body.id, 'cedar-court');
    const byName = await halfHourOfVisits(api, 'Cedar Court');
    assert.deepEqual(byName.slice(1).filter(reads => reads !== 2), [8, 8], `by name: ${byName.join(', ')}`);
    assert.ok(byName.reduce((a, b) => a + b) <= 65, `by name: ${byName.join(', ')}`);

    // A guard taking a shift through the API shows at once, by name too.
    await api.app.dataLayer.db.collection('societies').doc('cedar-court').set({ activeGuardName: 'Suresh' }, { merge: true });
    const guard = await api.measure('/api/societies/Cedar%20Court/active-guard');
    assert.equal(guard.replies[0].body.activeGuardName, 'Suresh');
});

test('a society added by hand in the console can be searched for within a minute', async t => {
    const api = await startApi(t);
    assert.equal((await api.measure('/api/societies/verify?name=Aangan')).replies[0].status, 200);
    await api.console.collection('societies').doc('kiwi-court').set({ name: 'Kiwi Court' });
    assert.equal((await api.measure('/api/societies/verify?name=Kiwi%20Court')).replies[0].status, 404);
    api.advance(61 * 1000);
    const found = await api.measure('/api/societies/verify?name=Kiwi%20Court');
    assert.equal(found.replies[0].status, 200);
    assert.equal(found.replies[0].body.id, 'kiwi-court');
});
