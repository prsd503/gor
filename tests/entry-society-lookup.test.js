'use strict';
// The Add vehicle page (entry.html) needs one society: its flat list and its
// vehicle limits. It used to ask for the list of every society (a read of each
// one) and pick its own out of it. It now asks for that one society, by the id
// the society screen saved when it can (one document read), else by the name
// it shows, and then names the society by its id in every later request.
//
// First half: what the page asks for, against a stand-in API.
// Second half: the real page against the real API, with its read cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { createLocalStore } = require('../server/lib/local-store');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'entry.html'), 'utf8');
const pageScript = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1])
    .filter(source => source.includes('getAuthHeaders'))
    .map(source => source.replace(/^\s*import .*$/gm, ''))
    .join('\n');
const silent = () => ({ log() {}, warn() {}, error() {}, info() {} });
const delay = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));
const MINUTE = 60 * 1000;

async function until(condition, what) {
    for (let waited = 0; waited < 3000; waited += 10) {
        if (condition()) return;
        await delay();
    }
    assert.fail(`timed out waiting for ${what}`);
}

/* Loads entry.html for `society` (the ?societyId= the society screen links
 * with). `saved` is the session the home page left in localStorage. `api`
 * answers each request: (method, URL, body) -> [status, body]. */
function openEntry(t, { society = 'Cedar Court', saved, idToken, api }) {
    const dom = new JSDOM(html, {
        url: `https://owlwatcher.test/entry.html?societyId=${encodeURIComponent(society)}`,
        runScripts: 'outside-only',
        virtualConsole: new VirtualConsole()
    });
    const { window } = dom;
    t.after(() => window.close());
    if (saved) {
        window.localStorage.setItem('savedSocietyName', saved.name);
        window.localStorage.setItem('savedSocietyId', saved.id);
        window.localStorage.setItem('societyLoginTime', String(Date.now()));
    }
    if (idToken) window.OWL_GET_ID_TOKEN = async () => idToken;
    window.OWL_API_BASE = 'https://api.test/api';
    const calls = [];
    window.fetch = async (url, init = {}) => {
        const parsed = new URL(String(url));
        const call = { method: init.method || 'GET', url: parsed, headers: { ...(init.headers || {}) }, body: init.body ? JSON.parse(init.body) : null };
        calls.push(call);
        const [status, body] = await api(call);
        return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
    };
    window.eval('var Device={getId:async()=>({identifier:"dev-1"})};');
    // jsdom fires DOMContentLoaded itself, after this script has run.
    window.eval(pageScript);
    const doc = window.document;
    return {
        window, doc, calls,
        requests: () => calls.map(call => `${call.method} ${call.url.pathname}`),
        find: suffix => calls.filter(call => call.url.pathname.endsWith(suffix)),
        flatOptions: () => [...doc.getElementById('flatSelect').options].map(option => option.value).filter(Boolean),
        async chooseFlat(flat) {
            const select = doc.getElementById('flatSelect');
            select.value = flat;
            select.dispatchEvent(new window.Event('change'));
            await until(() => doc.querySelectorAll('.dynamic-vehicle-input').length > 0 || doc.getElementById('restrictionNote').style.display === 'block', 'the flat to load');
        },
        async submit(plate) {
            doc.getElementById('mobileNumber').value = '9000000000';
            doc.getElementById('residentTypeSelect').value = 'Owner';
            const field = doc.querySelector('.dynamic-vehicle-input');
            field.value = plate;
            field.dispatchEvent(new window.Event('input'));
            doc.getElementById('vehicleForm').dispatchEvent(new window.Event('submit'));
            await until(() => /registered successfully|Error|could not/i.test(doc.getElementById('modalMessage').textContent), 'the submission');
        }
    };
}

const CEDAR = { id: 'cedar-court', name: 'Cedar Court', flatList: ['A-101', 'A-102'], flats: ['A-101', 'A-102'], max2Wheeler: 1, max4Wheeler: 1 };

// A stand-in API that knows Cedar Court by its id and its name.
function standIn(call) {
    const { pathname, searchParams } = call.url;
    if (pathname.endsWith('/societies/verify')) {
        return ['cedar-court', 'cedar court'].includes(String(searchParams.get('name')).trim().toLowerCase())
            ? [200, CEDAR] : [404, { error: 'Society not found' }];
    }
    if (pathname.endsWith('/admin-contact')) return [200, { societyId: 'cedar-court', society: 'Cedar Court', phone: '919000000001' }];
    if (pathname.endsWith('/auth/token')) return [200, { token: 'api-token' }];
    if (pathname.endsWith('/vehicles') && call.method === 'POST') return [200, { success: true }];
    if (pathname.endsWith('/vehicles')) return [200, []];
    return [404, {}];
}

const loaded = page => until(() => page.flatOptions().length > 0 && page.find('/admin-contact').length > 0, 'the society to load');

test('opened from the society screen, the page asks for its one society by the saved id', async t => {
    const page = openEntry(t, { saved: { name: 'Cedar Court', id: 'cedar-court' }, api: standIn });
    await loaded(page);

    assert.deepEqual(page.find('/societies/verify').map(call => call.url.searchParams.get('name')), ['cedar-court']);
    assert.ok(!page.requests().some(request => request.endsWith('/api/societies')), 'the list of all societies is not requested');
    assert.equal(page.find('/admin-contact')[0].url.pathname, '/api/societies/cedar-court/admin-contact');
    assert.deepEqual(page.flatOptions(), ['A-101', 'A-102']);

    // What the resident reads still names the society as before.
    assert.equal(page.doc.getElementById('societyNameLabel').innerText, 'Cedar Court');
    await page.chooseFlat('A-102');
    assert.match(decodeURIComponent(page.doc.getElementById('adminWhatsAppLink').href), /Flat A-102 in Cedar Court/);
    // The limits came with the society: one 2-wheeler and one 4-wheeler.
    assert.deepEqual([...page.doc.querySelectorAll('.dynamic-vehicle-input')].map(input => input.dataset.type), ['2-Wheeler', '4-Wheeler']);

    const flatLookup = page.find('/vehicles')[0];
    assert.equal(flatLookup.url.searchParams.get('society'), 'cedar-court');
    assert.equal(flatLookup.url.searchParams.get('flatNumber'), 'A-102');

    await page.submit('GJ01AB1234');
    const duplicateCheck = page.calls.find(call => call.method === 'GET' && call.url.searchParams.get('vehicleNumber') === 'GJ01AB1234');
    assert.equal(duplicateCheck.url.searchParams.get('society'), 'cedar-court');
    const post = page.calls.find(call => call.method === 'POST' && call.url.pathname.endsWith('/vehicles'));
    assert.equal(post.body.societyId, 'cedar-court');
    assert.equal(post.body.societyName, 'Cedar Court');
    assert.equal(post.body.flatNumber, 'A-102');
    assert.match(page.doc.getElementById('modalMessage').textContent, /registered successfully/);
});

test('without a saved session it asks by the name it shows, then uses the id the API returned', async t => {
    const page = openEntry(t, { api: standIn });
    await loaded(page);
    assert.deepEqual(page.find('/societies/verify').map(call => call.url.searchParams.get('name')), ['Cedar Court']);
    assert.equal(page.find('/admin-contact')[0].url.pathname, '/api/societies/Cedar%20Court/admin-contact');

    await page.chooseFlat('A-101');
    assert.equal(page.find('/vehicles')[0].url.searchParams.get('society'), 'cedar-court');
    await page.submit('GJ01AB1234');
    assert.equal(page.calls.find(call => call.method === 'POST').body.societyId, 'cedar-court');
});

test("a saved session for another society is not used, and an old one (the name in both keys) still works", async t => {
    const other = openEntry(t, { saved: { name: 'Bloom', id: 'bloom' }, api: standIn });
    await loaded(other);
    assert.deepEqual(other.find('/societies/verify').map(call => call.url.searchParams.get('name')), ['Cedar Court']);
    assert.deepEqual(other.flatOptions(), ['A-101', 'A-102']);

    const old = openEntry(t, { saved: { name: 'cedar court ', id: 'Cedar Court' }, api: standIn });
    await loaded(old);
    assert.deepEqual(old.find('/societies/verify').map(call => call.url.searchParams.get('name')), ['Cedar Court']);
    assert.deepEqual(old.flatOptions(), ['A-101', 'A-102']);
});

test('a society the API does not know says so instead of offering flats', async t => {
    const page = openEntry(t, { society: 'Nowhere', api: standIn });
    await until(() => page.find('/societies/verify').length === 1 && page.find('/admin-contact').length === 1, 'the lookups');
    await until(() => /Could not load society details/.test(page.doc.getElementById('flatInputHint').textContent), 'the error hint');
    assert.deepEqual(page.flatOptions(), []);
});

test('the society lookup needs no sign-in token', async t => {
    // A signed-in build exchanges its Firebase token before private requests.
    // The society's details are public, so loading the page does not.
    const page = openEntry(t, { saved: { name: 'Cedar Court', id: 'cedar-court' }, idToken: 'firebase-id-token', api: standIn });
    await loaded(page);
    await delay(30);
    assert.equal(page.find('/auth/token').length, 0);
    assert.equal(page.find('/societies/verify')[0].headers.Authorization, undefined);
    // The flat lookup still sends it, as before.
    await page.chooseFlat('A-101');
    assert.equal(page.find('/auth/token').length, 1);
    assert.equal(page.find('/vehicles')[0].headers.Authorization, 'Bearer api-token');
});

// --- the real API -------------------------------------------------------------

const SOCIETIES = ['Aangan', 'Bloom', 'Cedar Court', 'Delta', 'Elm Park', 'Fern Villa', 'Galaxy', 'Harmony', 'Ivy Homes', 'Jasmine'];
const idOf = name => name.toLowerCase().replace(/\s+/g, '-');

async function startApi(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-entry-lookup-'));
    const file = path.join(dir, 'db.json');
    const seed = createLocalStore({ file, logger: silent() });
    for (const name of SOCIETIES) {
        const id = idOf(name);
        await seed.collection('societies').doc(id).set({ name, flatList: ['A-101', 'A-102'], max2Wheeler: 1, max4Wheeler: 1 });
        await seed.collection('admins').doc(`admin@${id}.test`).set({ email: `admin@${id}.test`, uid: `uid-${id}`, societyId: id, phone: '919000000001' });
        await seed.collection('societyFlags').doc(id).set({ legacyVehiclesMigrated: true, legacyAdminsMigrated: true });
    }
    Object.assign(process.env, {
        ENV_FILE: path.join(dir, 'no-env'), JWT_SECRET: 'entry-society-lookup-secret-'.repeat(2),
        DATA_BACKEND: 'local', AUTH_MODE: 'local', LOCAL_ADMIN_EMAIL: 'admin@local.test', LOCAL_ADMIN_PASSWORD: 'a-long-testing-password',
        LOCAL_DB_FILE: file, QUOTA_STATE_FILE: '', QUOTA_ACTION: 'off', QUOTA_SOURCE: 'local',
        APP_CHECK_MODE: 'off', SERVE_STATIC: '0', ENABLE_CRON: '0', READ_CACHE_TTL_MS: '60000'
    });
    // Every cache in the API reads Date.now(), so moving it moves them all.
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    t.after(() => { Date.now = realNow; });
    const Module = require('node:module');
    const original = Module._load;
    Module._load = function (name, ...args) {
        if (name.startsWith('firebase-admin')) throw new Error('Firebase must not load locally');
        return original.call(this, name, ...args);
    };
    for (const key of Object.keys(require.cache)) if (key.includes(`${path.sep}server${path.sep}`)) delete require.cache[key];
    let app;
    try { app = require('../server/index'); } finally { Module._load = original; }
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
        app,
        advance(ms) { offset += ms; },
        reads: () => app.dataLayer.counters.reads,
        // The page's requests, sent to the real server.
        async forward(call) {
            const res = await fetch(base + call.url.pathname + call.url.search, {
                method: call.method,
                headers: { 'Content-Type': 'application/json' },
                body: call.body ? JSON.stringify(call.body) : undefined
            });
            return [res.status, await res.json().catch(() => null)];
        }
    };
}

async function pageLoadReads(t, api, options) {
    const before = api.reads();
    const page = openEntry(t, { ...options, api: call => api.forward(call) });
    await loaded(page);
    await delay(30);
    return { page, reads: api.reads() - before };
}

test('opening the page reads its society once, not every society', async t => {
    const api = await startApi(t);
    const saved = { name: 'Cedar Court', id: 'cedar-court' };
    // The society, its admin's record (for the contact button) and its
    // settings. With the list of all ten societies this was 13.
    const first = await pageLoadReads(t, api, { saved });
    assert.equal(first.reads, 3);
    assert.deepEqual(first.page.flatOptions(), ['A-101', 'A-102']);

    // Again within the minute: nothing new is read.
    api.advance(30 * 1000);
    assert.equal((await pageLoadReads(t, api, { saved })).reads, 0);
    // Later visits pay the same three reads again.
    api.advance(2 * MINUTE);
    assert.equal((await pageLoadReads(t, api, { saved })).reads, 3);
});

test('opened by name, the page costs the same once the server knows the name', async t => {
    const api = await startApi(t);
    // A fresh server learns the names once (every society, once an hour).
    const first = await pageLoadReads(t, api, {});
    assert.deepEqual(first.page.flatOptions(), ['A-101', 'A-102']);
    api.advance(2 * MINUTE);
    assert.equal((await pageLoadReads(t, api, {})).reads, 3);
});

test('a registration through the real API stores the society by its id and name', async t => {
    const api = await startApi(t);
    const page = openEntry(t, { saved: { name: 'Cedar Court', id: 'cedar-court' }, api: call => api.forward(call) });
    await loaded(page);
    await page.chooseFlat('A-101');
    // max2Wheeler 1 and max4Wheeler 1 came with the society.
    assert.equal(page.doc.querySelectorAll('.dynamic-vehicle-input').length, 2);
    await page.submit('GJ01AB4321');
    assert.match(page.doc.getElementById('modalMessage').textContent, /registered successfully/);

    const stored = (await api.app.dataLayer.db.collection('vehicles').where('vehicleNumber', '==', 'GJ01AB4321').get({ fresh: true })).docs.map(doc => doc.data());
    assert.equal(stored.length, 1);
    assert.equal(stored[0].societyId, 'cedar-court');
    assert.equal(stored[0].societyName, 'Cedar Court');
    assert.equal(stored[0].flatNumber, 'A-101');
});
