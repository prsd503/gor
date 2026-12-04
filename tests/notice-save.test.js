'use strict';
// Saving notices: a refused save comes back with its reason, and the admin
// page's boxes can never save yesterday's notices as the new day's - the page
// says which day its boxes are for (`forDate`), and after midnight the server
// refuses that save instead of storing it. Older pages, which send no
// `forDate` (some send the phone's own date as `date`), save exactly as before.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalStore } = require('../server/lib/local-store');
const { istDate, NOTICE_MAX_LENGTH } = require('../server/lib/notices');

const silent = () => ({ log() {}, warn() {}, error() {}, info() {} });

async function startApi(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-notice-save-'));
    const file = path.join(dir, 'db.json');
    const seed = createLocalStore({ file, logger: silent() });
    await seed.collection('societies').doc('aangan').set({ name: 'Aangan', flatList: ['A-101'] });
    await seed.collection('societies').doc('bloom').set({ name: 'Bloom', flatList: ['B-101'] });
    Object.assign(process.env, {
        ENV_FILE: path.join(dir, 'no-env'), JWT_SECRET: 'notice-save-test-secret-'.repeat(2),
        DATA_BACKEND: 'local', AUTH_MODE: 'local', LOCAL_ADMIN_EMAIL: 'admin@local.test', LOCAL_ADMIN_PASSWORD: 'a-long-testing-password',
        LOCAL_DB_FILE: file, QUOTA_STATE_FILE: '', QUOTA_ACTION: 'off', QUOTA_SOURCE: 'local',
        APP_CHECK_MODE: 'off', SERVE_STATIC: '0', ENABLE_CRON: '0', READ_CACHE_TTL_MS: '60000'
    });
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
    // The local admin is the master: it may use the admin routes of any society.
    const login = await fetch(base + '/api/auth/token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@local.test', password: 'a-long-testing-password' })
    });
    const { token } = await login.json();
    const send = async (method, pathname, body, signedIn = true) => {
        const headers = { 'Content-Type': 'application/json' };
        if (signedIn) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const stored = async id => {
        const doc = await app.dataLayer.db.collection('notices').doc(id).get({ fresh: true });
        return doc.exists ? doc.data() : null;
    };
    return { send, stored };
}

test('a notice longer than 5,000 characters is refused with that reason, and nothing is saved', async (t) => {
    const api = await startApi(t);
    assert.equal(NOTICE_MAX_LENGTH, 5000);
    for (const field of ['todayMessage', 'tomorrowMessage']) {
        const res = await api.send('POST', '/api/notices/aangan', { [field]: 'x'.repeat(5001) });
        assert.equal(res.status, 400, field);
        assert.deepEqual(res.body, { code: 'notice-too-long', error: 'Each notice can be at most 5,000 characters.' });
    }
    assert.equal(await api.stored('aangan'), null, 'nothing was written');

    const longest = await api.send('POST', '/api/notices/aangan', { todayMessage: 'x'.repeat(5000), tomorrowMessage: 'y'.repeat(5000) });
    assert.equal(longest.status, 200, 'exactly 5,000 characters still fits');
    assert.equal((await api.stored('aangan')).todayMessage.length, 5000);

    const wrongType = await api.send('POST', '/api/notices/aangan', { todayMessage: 42 });
    assert.deepEqual([wrongType.status, wrongType.body], [400, { error: 'Invalid notice fields.' }]);
});

test('boxes filled before midnight are refused once the day has changed; the current day saves', async (t) => {
    const api = await startApi(t);
    const today = istDate();
    const yesterday = istDate(new Date(Date.now() - 24 * 60 * 60 * 1000));
    await api.send('POST', '/api/notices/aangan', { todayMessage: 'Water cut', tomorrowMessage: 'Lift maintenance' });

    const stale = await api.send('POST', '/api/notices/aangan', {
        todayMessage: 'Water cut', tomorrowMessage: 'Lift maintenance at 11am', forDate: yesterday
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'notice-day-changed');
    assert.equal(stale.body.date, today, 'the reply names the day it is now');
    assert.ok(stale.body.error);
    assert.equal((await api.stored('aangan')).tomorrowMessage, 'Lift maintenance', 'the stale save stored nothing');

    const current = await api.send('POST', '/api/notices/aangan', {
        todayMessage: 'Lift maintenance at 11am', tomorrowMessage: '', forDate: today
    });
    assert.deepEqual([current.status, current.body], [200, { success: true, date: today }]);
    const saved = await api.stored('aangan');
    assert.equal(saved.todayMessage, 'Lift maintenance at 11am');
    assert.equal(saved.noticeCycle, today);

    const malformed = await api.send('POST', '/api/notices/aangan', { todayMessage: 'x', forDate: '3 Dec' });
    assert.deepEqual([malformed.status, malformed.body], [400, { error: 'Invalid notice fields.' }]);
});

test('older pages save exactly as before: no forDate, or only the phone\'s own date', async (t) => {
    const api = await startApi(t);
    const today = istDate();
    const plain = await api.send('POST', '/api/notices/aangan', { todayMessage: 'From an older page', tomorrowMessage: '' });
    assert.deepEqual([plain.status, plain.body], [200, { success: true, date: today }]);
    // Old admin pages sent the phone's date (any zone, any clock): still ignored.
    const phoneDate = await api.send('POST', '/api/notices/aangan', { todayMessage: 'Phone date', tomorrowMessage: '', date: '2026-11-21' });
    assert.equal(phoneDate.status, 200);
    const saved = await api.stored('aangan');
    assert.equal(saved.todayMessage, 'Phone date');
    assert.equal(saved.date, today, 'the server stamps its own day, not the phone\'s');
});

test('replies name the server\'s day: a society with no notice yet, and a cleared notice', async (t) => {
    const api = await startApi(t);
    const today = istDate();
    const none = await api.send('GET', '/api/notices/bloom', null, false);
    assert.equal(none.status, 404, 'still a 404 for the notice board');
    assert.deepEqual(none.body, { error: 'Notice not found', date: today });

    await api.send('POST', '/api/notices/aangan', { todayMessage: 'Water cut', tomorrowMessage: '' });
    const cleared = await api.send('DELETE', '/api/notices/aangan');
    assert.deepEqual([cleared.status, cleared.body], [200, { success: true, date: today }]);
    assert.equal(await api.stored('aangan'), null);

    const signedOut = await api.send('POST', '/api/notices/aangan', { todayMessage: 'x' }, false);
    assert.equal(signedOut.status, 401, 'a refusal the page must not call a success');
    assert.ok(signedOut.body.error);
});
