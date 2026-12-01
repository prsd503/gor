'use strict';
// The guard portal fetches as little as possible: signing in asks only for the
// guard's own record, the society's guard list is fetched when "Start your
// shift" is opened, and requests name the society by id.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

function loadGuardPage(t, { profile = { id: 'ramesh@owl.test', email: 'ramesh@owl.test', name: 'Ramesh', phone: '9000000001', society: 'Aangan', societyId: 'aangan' } } = {}) {
    const html = fs.readFileSync(path.join(root, 'guard.html'), 'utf8');
    const dom = new JSDOM(html, {
        url: 'https://owlwatcher.test/guard.html',
        runScripts: 'outside-only',
        beforeParse(win) { win.HTMLCanvasElement.prototype.getContext = () => null; }
    });
    const { window } = dom;
    const calls = [];
    const failing = new Map();   // path suffix -> status
    const state = {
        guards: [
            { id: 'ramesh@owl.test', name: 'Ramesh', phone: '9000000001', society: 'Aangan', societyId: 'aangan' },
            { id: 'suresh@owl.test', name: 'Suresh <b>Night</b>', phone: '9000000002', society: 'Aangan', societyId: 'aangan' }
        ],
        vehicles: [{ vehicleNumber: 'GJ01AB1234', flatNumber: 'A-101 <img src=x onerror=alert(1)>', mobileNumber: '98765 43210' }]
    };
    window.OWL_API_BASE = 'https://api.test/api';
    window.fetch = async (url, options = {}) => {
        const parsed = new URL(String(url), window.location.href);
        const method = options.method || 'GET';
        const pathname = decodeURIComponent(parsed.pathname);
        calls.push({ method, pathname, query: parsed.searchParams, body: options.body ? JSON.parse(options.body) : null, label: `${method} ${pathname}?${parsed.searchParams}` });
        const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
        for (const [suffix, status] of failing) if (pathname.endsWith(suffix)) return reply({ error: 'nope' }, status);
        if (pathname.endsWith('/auth/staff-role')) return reply({ success: true, role: 'guard' });
        if (pathname.endsWith('/guards') && parsed.searchParams.get('email')) return reply([profile]);
        if (pathname.endsWith('/guards')) return reply(state.guards);
        if (pathname.endsWith('/active-guard')) return reply({ success: true });
        if (pathname.endsWith('/vehicles')) return reply(state.vehicles);
        return reply([]);
    };
    const source = fs.readFileSync(path.join(root, 'guard-logic.js'), 'utf8')
        .replace(/^import .*$/gm, '')
        .replace(/^const API_BASE = .*$/m, 'var API_BASE = window.OWL_API_BASE;');
    window.eval(`
        var authenticatedFetch = function () { return window.fetch.apply(window, arguments); };
        var auth = { currentUser: null };
        var signInWithEmailAndPassword = async () => {};
        var signOut = async () => { auth.currentUser = null; await window.__authChanged(null); };
        var onAuthStateChanged = (a, callback) => { window.__authChanged = callback; };
        var sendPasswordResetEmail = async () => {};
        ${source}
    `);
    t.after(async () => {
        await settle(40);
        window.close();
    });
    const doc = window.document;
    const toggle = doc.getElementById('shiftToggle');
    return {
        window, doc, calls, failing, state, toggle,
        isOpen: () => toggle.getAttribute('aria-expanded') === 'true' && !doc.getElementById('shiftBody').hidden,
        since: mark => calls.slice(mark).map(call => call.label),
        options: () => [...doc.querySelectorAll('#guardSelect option')].map(option => option.textContent),
        async signIn() {
            const user = { email: 'ramesh@owl.test', getIdToken: async () => 't' };
            window.auth.currentUser = user;
            await window.__authChanged(user);
            await settle();
        },
        async click(element) {
            element.click();
            await settle();
        }
    };
}

test('signing in asks only for the guard\'s own record, and the shift card starts closed', async t => {
    const page = loadGuardPage(t);
    await page.signIn();
    assert.deepEqual(page.since(0), ['GET /api/guards?email=ramesh%40owl.test']);
    assert.equal(page.doc.getElementById('portalSection').style.display, 'block');
    assert.equal(page.isOpen(), false);
    assert.equal(page.toggle.tagName, 'BUTTON');
    assert.equal(page.doc.getElementById('activateBtn').disabled, true, 'nothing to activate before the list loads');
});

test('opening Start your shift fetches the guard list once, by society id', async t => {
    const page = loadGuardPage(t);
    await page.signIn();
    let mark = page.calls.length;
    await page.click(page.toggle);
    assert.equal(page.isOpen(), true);
    assert.deepEqual(page.since(mark), ['GET /api/guards?societyId=aangan']);
    assert.deepEqual(page.options(), ['Ramesh', 'Suresh <b>Night</b>'], 'names are text, not markup');
    assert.equal(page.doc.querySelector('#guardSelect option b'), null);
    assert.equal(page.doc.getElementById('guardSelect').disabled, false);
    assert.equal(page.doc.getElementById('activateBtn').disabled, false);

    await page.click(page.toggle);
    assert.equal(page.isOpen(), false);
    mark = page.calls.length;
    await page.click(page.toggle);
    assert.deepEqual(page.since(mark), [], 'reopening does not fetch again');
});

test('Set me active sends the chosen guard to the society id and reports failures', async t => {
    const page = loadGuardPage(t);
    const { doc } = page;
    await page.signIn();
    await page.click(page.toggle);
    doc.getElementById('guardSelect').selectedIndex = 1;

    let mark = page.calls.length;
    await page.click(doc.getElementById('activateBtn'));
    const patch = page.calls.slice(mark).find(call => call.method === 'PATCH');
    assert.equal(patch.pathname, '/api/societies/aangan/active-guard');
    assert.deepEqual(patch.body, { activeGuardName: 'Suresh <b>Night</b>', activeGuardPhone: '9000000002' });
    assert.equal(doc.getElementById('modalMessage').textContent, 'Duty activated successfully for Aangan');

    page.failing.set('/active-guard', 400);
    mark = page.calls.length;
    await page.click(doc.getElementById('activateBtn'));
    assert.equal(page.since(mark).length, 1);
    assert.equal(doc.getElementById('modalMessage').textContent, 'Failed to activate duty.', 'a refused request is not reported as success');
});

test('a search is one lookup by society id, and shows resident text as text', async t => {
    const page = loadGuardPage(t);
    const { doc } = page;
    await page.signIn();
    doc.getElementById('vSearch').value = 'gj01ab1234';
    const mark = page.calls.length;
    await page.click(doc.getElementById('searchBtn'));
    assert.deepEqual(page.since(mark), ['GET /api/vehicles?societyId=aangan&vehicleNumber=GJ01AB1234']);
    const result = doc.getElementById('result');
    assert.equal(result.querySelector('img'), null, 'no markup from the record');
    assert.match(result.textContent, /A-101 <img src=x onerror=alert\(1\)>/);
    assert.equal(result.querySelector('a').getAttribute('href'), 'tel:9876543210');

    page.failing.set('/vehicles', 403);
    await page.click(doc.getElementById('searchBtn'));
    assert.equal(doc.getElementById('modalMessage').textContent, 'Search error.', 'an error is not reported as "no vehicle"');
});

test('a guard list that failed to load is fetched again when the card is reopened', async t => {
    const page = loadGuardPage(t);
    const { doc } = page;
    await page.signIn();
    page.failing.set('/guards', 503);
    await page.click(page.toggle);
    assert.match(doc.getElementById('guardListStatus').textContent, /Could not load the guard list/);
    assert.equal(doc.getElementById('activateBtn').disabled, true);

    page.failing.clear();
    await page.click(page.toggle);
    const mark = page.calls.length;
    await page.click(page.toggle);
    assert.deepEqual(page.since(mark), ['GET /api/guards?societyId=aangan']);
    assert.deepEqual(page.options(), ['Ramesh', 'Suresh <b>Night</b>']);
    assert.equal(doc.getElementById('guardListStatus').textContent, '');
});

test('with a server that does not send the society id yet, the page still works by name', async t => {
    const page = loadGuardPage(t, { profile: { id: 'ramesh@owl.test', email: 'ramesh@owl.test', name: 'Ramesh', phone: '1', society: 'Aangan' } });
    const { doc } = page;
    await page.signIn();
    await page.click(page.toggle);
    doc.getElementById('vSearch').value = 'GJ01AB1234';
    await page.click(doc.getElementById('searchBtn'));
    await page.click(doc.getElementById('activateBtn'));
    assert.deepEqual(page.since(1).filter(label => !label.startsWith('PATCH')), [
        'GET /api/guards?society=Aangan',
        'GET /api/vehicles?societyName=Aangan&vehicleNumber=GJ01AB1234'
    ]);
    assert.equal(page.calls.find(call => call.method === 'PATCH').pathname, '/api/societies/Aangan/active-guard');
});

test('signing out closes the card; the next sign-in fetches nothing more until it is opened', async t => {
    const page = loadGuardPage(t);
    await page.signIn();
    await page.click(page.toggle);
    await page.window.signOut();
    await settle();
    assert.equal(page.isOpen(), false);
    assert.equal(page.doc.getElementById('login-section').style.display, 'block');

    let mark = page.calls.length;
    await page.signIn();
    assert.deepEqual(page.since(mark), ['GET /api/guards?email=ramesh%40owl.test']);
    mark = page.calls.length;
    await page.click(page.toggle);
    assert.deepEqual(page.since(mark), ['GET /api/guards?societyId=aangan'], 'loaded fresh for the new session');
});
