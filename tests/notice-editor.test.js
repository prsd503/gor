'use strict';
// The admin page's notice editor reports what really happened: a refused save
// or clear shows the server's reason (never "updated successfully"), a lost
// connection says so, and the boxes stop at 5,000 characters. Across midnight
// the boxes move on exactly like the notice board - tomorrow's notice becomes
// today's - so yesterday's notices are never saved as the new day's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { NOTICE_MAX_LENGTH } = require('../server/lib/notices');

const root = path.join(__dirname, '..');
const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
// 3 Dec 2026, noon in India.
const NOON_3_DEC = Date.parse('2026-12-03T12:00:00+05:30');

function loadAdmin(t, { notice = { date: '2026-12-03', todayMessage: 'Water cut', tomorrowMessage: 'Lift maintenance' } } = {}) {
    const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
    const dom = new JSDOM(html, {
        url: 'https://owlwatcher.test/admin.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole(),
        beforeParse(win) { win.HTMLCanvasElement.prototype.getContext = () => null; }
    });
    const { window } = dom;
    let now = NOON_3_DEC;
    window.Date.now = () => now;
    // Timers longer than an hour are the editor's midnight move: keep them so
    // that a test can run one at "midnight" instead of waiting for it.
    const longTimers = [];
    const setTimeoutReal = window.setTimeout.bind(window);
    window.setTimeout = (fn, delay, ...args) => {
        if (delay > 60 * 60 * 1000) longTimers.push({ fn, delay, at: now });
        return setTimeoutReal(fn, delay, ...args);
    };
    const calls = [];
    const sent = [];
    // Answers for POST/DELETE, in order: [status, body], or 'offline'.
    const answers = [];
    window.OWL_API_BASE = 'https://api.test/api';
    window.fetch = async (url, options = {}) => {
        const parsed = new URL(String(url), window.location.href);
        const method = options.method || 'GET';
        const pathname = decodeURIComponent(parsed.pathname);
        calls.push(`${method} ${pathname}`);
        const reply = (body, status = 200) => ({
            ok: status < 400, status,
            json: async () => { if (body === undefined) throw new SyntaxError('no JSON'); return body; }
        });
        if (pathname.endsWith('/config')) return reply({ teamPhone: '917567184961' });
        if (pathname.endsWith('/admins')) return reply({ society: 'Aangan', societyId: 'aangan', isMaster: false });
        if (/\/notices\/[^/]+$/.test(pathname)) {
            if (method === 'GET') return notice ? reply(notice) : reply({ error: 'Notice not found', date: '2026-12-03' }, 404);
            sent.push({ method, body: options.body ? JSON.parse(options.body) : null });
            const answer = answers.shift() || [200, { success: true, date: '2026-12-03' }];
            if (answer === 'offline') throw new TypeError('Failed to fetch');
            return reply(answer[1], answer[0]);
        }
        return reply([]);
    };
    window.eval(fs.readFileSync(path.join(root, 'request-context.js'), 'utf8'));
    const source = fs.readFileSync(path.join(root, 'admin-logic.js'), 'utf8')
        .replace(/^import .*$/gm, '')
        .replace(/^const API_BASE_URL = .*$/m, 'var API_BASE_URL = window.OWL_API_BASE;')
        .replace(/^const NG_HEADERS = .*$/m, 'var NG_HEADERS = {};');
    window.eval(`
        var authenticatedFetch = function () { return window.fetch.apply(window, arguments); };
        var auth = { currentUser: null };
        var signInWithEmailAndPassword = async () => {};
        var signOut = async () => { auth.currentUser = null; if (window.__authChanged) await window.__authChanged(null); };
        var onAuthStateChanged = (a, callback) => { window.__authChanged = callback; };
        var sendPasswordResetEmail = async () => {};
        var Filesystem = {}; var Directory = {}; var Encoding = {}; var Share = { share: async () => {} };
        ${source}
    `);
    const ready = window.document.readyState === 'loading'
        ? new Promise(resolve => window.document.addEventListener('DOMContentLoaded', () => setTimeout(resolve, 0), { once: true }))
        : Promise.resolve();
    t.after(async () => {
        await settle(60);
        window.close();
    });
    const doc = window.document;
    const today = doc.getElementById('todayMsg');
    const tomorrow = doc.getElementById('tomorrowMsg');
    return {
        window, doc, calls, sent, answers, longTimers,
        setClock(iso) { now = Date.parse(iso); },
        boxes: () => [today.value, tomorrow.value],
        type(todayText, tomorrowText) {
            if (todayText !== undefined) today.value = todayText;
            if (tomorrowText !== undefined) tomorrow.value = tomorrowText;
        },
        modal: () => doc.getElementById('modalMessage').textContent,
        // Signs in as Aangan's admin and opens the Notice board card.
        async open() {
            await ready;
            await settle();
            const user = { email: 'admin@aangan.in', getIdToken: async () => 't' };
            window.auth.currentUser = user;
            await window.__authChanged(user);
            await settle();
            assert.equal(await window.OwAdminSections.openSection('notices'), true, 'the notices card loaded');
        },
        async press(id) {
            doc.getElementById(id).click();
            await settle();
        }
    };
}

test('both notice boxes stop at the length the server accepts', () => {
    const doc = new JSDOM(fs.readFileSync(path.join(root, 'admin.html'), 'utf8')).window.document;
    for (const id of ['todayMsg', 'tomorrowMsg']) {
        assert.equal(doc.getElementById(id).getAttribute('maxlength'), String(NOTICE_MAX_LENGTH), id);
    }
});

test('a successful save says so, and tells the server which day the boxes are for', async (t) => {
    const page = loadAdmin(t);
    await page.open();
    assert.deepEqual(page.boxes(), ['Water cut', 'Lift maintenance']);
    page.type(undefined, 'Lift maintenance at 11am');
    const button = page.doc.getElementById('postNoticeBtn');
    button.click();
    assert.equal(button.disabled, true, 'no second save while one is on its way');
    await settle();
    assert.equal(button.disabled, false);
    assert.deepEqual(page.sent, [{ method: 'POST', body: {
        todayMessage: 'Water cut', tomorrowMessage: 'Lift maintenance at 11am', forDate: '2026-12-03'
    } }]);
    assert.equal(page.modal(), 'Notices updated successfully!');
});

test('a society with no notice yet: the boxes are for the day the server names', async (t) => {
    const page = loadAdmin(t, { notice: null });
    await page.open();
    assert.deepEqual(page.boxes(), ['', '']);
    page.type('First notice', '');
    await page.press('postNoticeBtn');
    assert.equal(page.sent[0].body.forDate, '2026-12-03');
    assert.equal(page.modal(), 'Notices updated successfully!');
});

test('a refused save shows the server\'s reason, never success, and keeps what was typed', async (t) => {
    const page = loadAdmin(t);
    await page.open();
    page.type('Water cut 10am-2pm', 'Lift maintenance');
    const cases = [
        [[400, { code: 'notice-too-long', error: 'Each notice can be at most 5,000 characters.' }],
            'The notices were not saved. Each notice can be at most 5,000 characters.'],
        [[403, { code: 'society-scope-forbidden', error: 'Your staff account is not assigned to this society.' }],
            'The notices were not saved. Your staff account is not assigned to this society.'],
        [[401, { code: 'auth-required', error: 'Authentication is required.' }],
            'The notices were not saved. Your sign-in has expired: sign out, sign in again and retry.'],
        [[429, { error: 'Too many requests, please try again later.' }],
            'The notices were not saved. Too many requests, please try again later.'],
        [[500, { error: 'Could not update the notice.' }],
            'The notices were not saved. Could not update the notice.'],
        [[502, undefined], 'The notices were not saved. The server answered with error 502.']
    ];
    for (const [answer, message] of cases) {
        page.answers.push(answer);
        await page.press('postNoticeBtn');
        assert.equal(page.modal(), message, `HTTP ${answer[0]}`);
        assert.deepEqual(page.boxes(), ['Water cut 10am-2pm', 'Lift maintenance'], 'the typed text stays');
        assert.equal(page.doc.getElementById('postNoticeBtn').disabled, false);
    }
});

test('no connection: the admin is told the notices may not have been saved', async (t) => {
    const page = loadAdmin(t);
    await page.open();
    page.answers.push('offline');
    await page.press('postNoticeBtn');
    assert.match(page.modal(), /^Could not reach the server, so the notices may not have been saved\./);
    assert.equal(page.doc.getElementById('postNoticeBtn').disabled, false);
});

test('Clear all notices empties the boxes only when the server agrees', async (t) => {
    const page = loadAdmin(t);
    await page.open();
    page.answers.push([403, { code: 'staff-membership-required', error: 'An active, verified staff membership is required.' }]);
    await page.press('deleteNoticeBtn');
    assert.equal(page.modal(), 'The notices were not cleared. An active, verified staff membership is required.');
    assert.deepEqual(page.boxes(), ['Water cut', 'Lift maintenance'], 'still shown: they still exist');

    page.answers.push('offline');
    await page.press('deleteNoticeBtn');
    assert.match(page.modal(), /^Could not reach the server, so the notices may not have been cleared\./);
    assert.deepEqual(page.boxes(), ['Water cut', 'Lift maintenance']);

    page.answers.push([200, { success: true, date: '2026-12-03' }]);
    await page.press('deleteNoticeBtn');
    assert.equal(page.modal(), 'Notice deleted.');
    assert.deepEqual(page.boxes(), ['', '']);
    assert.deepEqual(page.sent.map(s => s.method), ['DELETE', 'DELETE', 'DELETE']);
});

test('untouched boxes move on at midnight by themselves, without a request', async (t) => {
    const page = loadAdmin(t);
    await page.open();
    const timer = page.longTimers.at(-1);
    // Armed for just after 12:00 am IST: 12 hours from noon, plus a margin.
    assert.equal(timer.delay, 12 * 60 * 60 * 1000 + 2000);
    const before = page.calls.length;
    page.setClock('2026-12-04T00:00:02+05:30');
    timer.fn();
    assert.deepEqual(page.boxes(), ['Lift maintenance', ''], 'tomorrow\'s notice is today\'s, as on the notice board');
    assert.deepEqual(page.calls.slice(before), [], 'no request was needed');

    page.answers.push([200, { success: true, date: '2026-12-04' }]);
    await page.press('postNoticeBtn');
    assert.equal(page.sent[0].body.forDate, '2026-12-04', 'saved for the new day');
    assert.equal(page.sent[0].body.todayMessage, 'Lift maintenance');
});

test('a phone that slept through midnight moves the boxes on when it wakes; boxes being typed in are left alone', async (t) => {
    const page = loadAdmin(t);
    await page.open();
    page.setClock('2026-12-05T07:00:00+05:30');
    page.doc.dispatchEvent(new page.window.Event('visibilitychange'));
    assert.deepEqual(page.boxes(), ['', ''], 'two days on, both notices have ended, as on the notice board');

    const typing = loadAdmin(t);
    await typing.open();
    typing.type('Water cut 10am-2pm');
    typing.setClock('2026-12-04T00:00:30+05:30');
    typing.doc.dispatchEvent(new typing.window.Event('visibilitychange'));
    assert.deepEqual(typing.boxes(), ['Water cut 10am-2pm', 'Lift maintenance'], 'unsaved typing is never moved or lost');
});

test('midnight while typing: nothing is saved, tomorrow\'s notice moves into today\'s, and the next press saves it for the new day', async (t) => {
    const page = loadAdmin(t);
    await page.open();
    page.type(undefined, 'Lift maintenance at 11am');
    page.setClock('2026-12-04T00:05:00+05:30');
    page.answers.push([409, {
        code: 'notice-day-changed', date: '2026-12-04',
        error: 'Midnight has passed since these notices were opened. Check them and save again.'
    }]);
    await page.press('postNoticeBtn');
    assert.equal(page.sent[0].body.forDate, '2026-12-03', 'the boxes were for 3 Dec');
    assert.deepEqual(page.boxes(), ['Lift maintenance at 11am', ''], 'moved on a day, as the notice board did');
    assert.match(page.modal(), /past midnight/);
    assert.match(page.modal(), /Nothing was saved yet/);

    await page.press('postNoticeBtn');
    assert.deepEqual(page.sent[1].body, { todayMessage: 'Lift maintenance at 11am', tomorrowMessage: '', forDate: '2026-12-04' });
    assert.equal(page.modal(), 'Notices updated successfully!');
});
