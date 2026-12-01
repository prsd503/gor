'use strict';
// Admin portal cards open on demand: every card starts closed, signing in
// fetches only the membership, and a card fetches its own data the first time
// it is opened (again only after the society changes or a load failed).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));

const ALL_CARDS = ['masterControls', 'maintenance', 'spins', 'search', 'vehicleForm', 'notices',
    'guards', 'facilityNames', 'booking', 'bulk', 'danger'];

function loadAdmin(t, { isMaster = false } = {}) {
    const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
    const dom = new JSDOM(html, {
        url: 'https://owlwatcher.test/admin.html',
        runScripts: 'outside-only',
        beforeParse(win) { win.HTMLCanvasElement.prototype.getContext = () => null; }
    });
    const { window } = dom;
    const calls = [];
    const failing = new Set();
    // "METHOD /suffix" -> [status, body]: a test's own answer for one request.
    const replies = new Map();
    let vehicles = [];
    window.OWL_API_BASE = 'https://api.test/api';
    window.fetch = async (url, options = {}) => {
        const parsed = new URL(String(url), window.location.href);
        const method = options.method || 'GET';
        const pathname = decodeURIComponent(parsed.pathname);
        calls.push({ method, pathname, query: parsed.searchParams, label: `${method} ${pathname}` });
        const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
        if ([...failing].some(suffix => pathname.endsWith(suffix))) return reply({ error: 'Unavailable' }, 503);
        for (const [key, [status, body]] of replies) {
            const [replyMethod, suffix] = key.split(' ');
            if (method === replyMethod && pathname.endsWith(suffix)) return reply(body, status);
        }
        if (pathname.endsWith('/config')) return reply({ teamPhone: '917567184961' });
        if (pathname.endsWith('/admins')) return reply({ society: 'Aangan', societyId: 'aangan', isMaster });
        if (pathname.endsWith('/admins/verify-society')) {
            const society = parsed.searchParams.get('society');
            return reply({ exists: true, id: society.toLowerCase() });
        }
        let match = /\/notices\/([^/]+)$/.exec(pathname);
        if (match) return reply({ todayMessage: `Water cut in ${match[1]}`, tomorrowMessage: '' });
        match = /\/facilities\/([^/]+)$/.exec(pathname);
        if (match) return reply({ F1: `${match[1]} Clubhouse`, F2: 'Gym' });
        if (pathname.endsWith('/bookings')) return reply([]);
        if (pathname.endsWith('/flats')) return reply({ flats: ['A1-101', 'A1-102'] });
        if (/\/societies\/[^/]+$/.test(pathname)) return reply({ flatList: ['A1-101', 'A1-102'], max4Wheeler: 1, max2Wheeler: 2, maxTotalVehicles: 40 });
        if (pathname.endsWith('/vehicles') && method === 'POST') return reply({ success: true });
        if (pathname.endsWith('/vehicles')) return reply(vehicles);
        return reply([]);
    };
    window.eval(fs.readFileSync(path.join(root, 'request-context.js'), 'utf8'));
    const source = fs.readFileSync(path.join(root, 'admin-logic.js'), 'utf8')
        .replace(/^import .*$/gm, '')
        .replace(/^const API_BASE_URL = .*$/m, 'var API_BASE_URL = window.OWL_API_BASE;')
        .replace(/^const NG_HEADERS = .*$/m, 'var NG_HEADERS = {};');
    // The real sign-in flow runs: the auth listener is captured and called with
    // a user, exactly as the Firebase SDK would.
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
    // jsdom fires DOMContentLoaded by itself once parsing is done, as a browser
    // does. Dispatching another one would run every start-up handler twice and
    // bind each button's listener twice, so wait for the real one instead.
    const ready = window.document.readyState === 'loading'
        ? new Promise(resolve => window.document.addEventListener('DOMContentLoaded', () => setTimeout(resolve, 0), { once: true }))
        : Promise.resolve(window.document.dispatchEvent(new window.Event('DOMContentLoaded')));
    t.after(async () => {
        await settle(60);
        window.close();
    });
    const doc = window.document;
    const card = name => doc.querySelector(`[data-section="${name}"]`);
    const toggle = name => card(name).querySelector('.section-toggle');
    const body = name => doc.getElementById(toggle(name).getAttribute('aria-controls'));
    return {
        window, doc, calls, failing, replies, card, toggle, body,
        setVehicles(list) { vehicles = list; },
        isOpen: name => toggle(name).getAttribute('aria-expanded') === 'true' && !body(name).hidden,
        // Requests made after `mark`, as "METHOD /path" (config is the page's
        // own contact-number lookup on load, not part of any card).
        since: mark => calls.slice(mark).map(call => call.label),
        ready,
        async signIn() {
            await ready;
            await settle();
            const user = { email: 'admin@aangan.in', getIdToken: async () => 't' };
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

test('every card title is a button that controls a hidden body in its own card', () => {
    const doc = new JSDOM(fs.readFileSync(path.join(root, 'admin.html'), 'utf8')).window.document;
    const cards = [...doc.querySelectorAll('[data-section]')];
    assert.deepEqual(cards.map(card => card.dataset.section), ALL_CARDS);
    for (const card of cards) {
        const toggles = card.querySelectorAll('.section-toggle');
        assert.equal(toggles.length, 1, `${card.dataset.section} has one toggle`);
        const toggle = toggles[0];
        assert.equal(toggle.tagName, 'BUTTON');
        assert.equal(toggle.getAttribute('type'), 'button');
        assert.equal(toggle.getAttribute('aria-expanded'), 'false', `${card.dataset.section} starts closed`);
        assert.ok(toggle.closest('h2'), 'the toggle is the card heading');
        const body = doc.getElementById(toggle.getAttribute('aria-controls'));
        assert.ok(body && card.contains(body), `${card.dataset.section} controls its own body`);
        assert.equal(body.hidden, true, `${card.dataset.section} body starts hidden`);
    }
    // Logout stays visible while the search card is closed.
    assert.equal(doc.getElementById('searchBody').contains(doc.getElementById('logoutBtn')), false);
});

for (const isMaster of [false, true]) {
    test(`${isMaster ? 'master' : 'admin'} sign-in fetches only the membership and leaves every card closed`, async (t) => {
        const page = loadAdmin(t, { isMaster });
        await page.ready;
        await settle();
        const mark = page.calls.length;
        await page.signIn();
        assert.deepEqual(page.since(mark), ['GET /api/admins']);
        assert.equal(page.doc.getElementById('data-section').style.display, 'block', 'the cards are shown');
        for (const name of ALL_CARDS) assert.equal(page.isOpen(name), false, `${name} is closed`);
        assert.equal(page.doc.getElementById('master-admin-panel').style.display, isMaster ? 'block' : 'none');
    });
}

test('each card fetches only its own data when opened, and reopening it fetches nothing', async (t) => {
    const page = loadAdmin(t, { isMaster: true });
    await page.signIn();
    const expected = {
        masterControls: [],
        maintenance: [],
        spins: [],
        search: [],
        vehicleForm: ['GET /api/societies/Aangan/flats'],
        notices: ['GET /api/notices/Aangan'],
        guards: [],
        facilityNames: ['GET /api/facilities/Aangan'],
        // One facility-names request serves the picker and the bookings list.
        booking: ['GET /api/facilities/Aangan', 'GET /api/bookings'],
        bulk: ['GET /api/societies/Aangan', 'GET /api/societies/Aangan'],
        danger: []
    };
    for (const name of ALL_CARDS) {
        let mark = page.calls.length;
        await page.click(page.toggle(name));
        assert.equal(page.isOpen(name), true, `${name} opens`);
        assert.deepEqual(page.since(mark), expected[name], `${name} fetches only its own data`);

        await page.click(page.toggle(name));
        assert.equal(page.isOpen(name), false, `${name} closes`);
        mark = page.calls.length;
        await page.click(page.toggle(name));
        assert.equal(page.isOpen(name), true);
        assert.deepEqual(page.since(mark), [], `${name} reopens without fetching again`);
    }

    // What the cards show came from those requests.
    const { doc } = page;
    assert.deepEqual([...doc.querySelectorAll('#flatNumberOptions option')].map(option => option.value), ['A1-101', 'A1-102']);
    assert.equal(doc.getElementById('todayMsg').value, 'Water cut in Aangan');
    assert.equal(doc.getElementById('name_F1').value, 'Aangan Clubhouse');
    assert.equal(doc.getElementById('facilitySelect').options.length, 5);
    assert.match(doc.getElementById('active-bookings-list').textContent, /No active bookings/);
    assert.equal(doc.getElementById('max4WheelerInput').value, '1');
    assert.equal(doc.getElementById('maxTotalVehiclesInput').value, '40');
    assert.equal(doc.getElementById('flatsInput').disabled, false, 'the flat editor is ready');
});

test("a society admin's bulk card has nothing to fetch", async (t) => {
    const page = loadAdmin(t, { isMaster: false });
    await page.signIn();
    const mark = page.calls.length;
    await page.click(page.toggle('bulk'));
    assert.equal(page.isOpen('bulk'), true);
    assert.deepEqual(page.since(mark), []);
});

test('a card whose load failed fetches again the next time it is opened', async (t) => {
    const page = loadAdmin(t);
    await page.signIn();
    page.failing.add('/notices/Aangan');
    let mark = page.calls.length;
    await page.click(page.toggle('notices'));
    assert.deepEqual(page.since(mark), ['GET /api/notices/Aangan']);
    assert.equal(page.doc.getElementById('todayMsg').value, '');

    page.failing.clear();
    await page.click(page.toggle('notices'));
    mark = page.calls.length;
    await page.click(page.toggle('notices'));
    assert.deepEqual(page.since(mark), ['GET /api/notices/Aangan'], 'retried after the failure');
    assert.equal(page.doc.getElementById('todayMsg').value, 'Water cut in Aangan');

    await page.click(page.toggle('notices'));
    mark = page.calls.length;
    await page.click(page.toggle('notices'));
    assert.deepEqual(page.since(mark), [], 'loaded once it succeeded');
});

test('a master switching society reloads the open cards and clears the closed ones until opened', async (t) => {
    const page = loadAdmin(t, { isMaster: true });
    const { doc } = page;
    await page.signIn();
    await page.click(page.toggle('masterControls'));
    await page.click(page.toggle('notices'));
    await page.click(page.toggle('facilityNames'));
    await page.click(page.toggle('facilityNames'));            // loaded, then closed
    assert.equal(doc.getElementById('name_F1').value, 'Aangan Clubhouse');

    const mark = page.calls.length;
    doc.getElementById('masterSocietyInput').value = 'Bloom';
    await page.click(doc.getElementById('masterSaveSocietyBtn'));
    assert.deepEqual(page.since(mark), ['GET /api/admins/verify-society', 'GET /api/notices/Bloom'],
        'only the open notice card reloads');
    assert.equal(doc.getElementById('todayMsg').value, 'Water cut in Bloom');
    assert.equal(doc.getElementById('name_F1').value, '', 'the closed card no longer shows the old society');

    const reopen = page.calls.length;
    await page.click(page.toggle('facilityNames'));
    assert.deepEqual(page.since(reopen), ['GET /api/facilities/Bloom']);
    assert.equal(doc.getElementById('name_F1').value, 'Bloom Clubhouse');
    assert.ok(doc.getElementById('masterControlsBody').contains(doc.getElementById('master-society-data')),
        'the switch summary sits inside the master card');
});

test('Edit on a search result opens the add/edit card and keeps the stored flat selectable', async (t) => {
    const page = loadAdmin(t);
    const { doc } = page;
    await page.signIn();
    page.setVehicles([{ id: 'v1', vehicleNumber: 'GJ01AB1234', flatNumber: 'Old Wing 9', residentType: 'Owner', vehicleType: '4-Wheeler', mobileNumber: '9000000000' }]);
    await page.click(page.toggle('search'));
    doc.getElementById('adminSearch').value = 'GJ01AB1234';
    await page.click(doc.getElementById('adminSearchBtn'));
    assert.equal(page.isOpen('vehicleForm'), false);

    const mark = page.calls.length;
    doc.querySelector('[data-action="edit"]').click();
    assert.equal(page.isOpen('vehicleForm'), true, 'the form card opens');
    assert.equal(doc.getElementById('vNum').value, 'GJ01AB1234');
    assert.equal(doc.getElementById('fNum').value, 'Old Wing 9');
    await settle();
    assert.deepEqual(page.since(mark), ['GET /api/societies/Aangan/flats']);
    assert.deepEqual([...doc.querySelectorAll('#flatNumberOptions option')].map(option => option.value),
        ['A1-101', 'A1-102', 'Old Wing 9'], 'the loaded list keeps the stored flat');
});

test('saving a vehicle does not download the flat list again', async (t) => {
    const page = loadAdmin(t);
    const { doc } = page;
    await page.signIn();
    await page.click(page.toggle('vehicleForm'));
    doc.getElementById('vNum').value = 'GJ01AB1234';
    doc.getElementById('fNum').value = 'A1-101';
    const mark = page.calls.length;
    await page.click(doc.getElementById('saveBtn'));
    assert.deepEqual(page.since(mark), ['GET /api/vehicles', 'POST /api/vehicles']);
    assert.match(doc.getElementById('modalMessage').textContent, /was added/);
    assert.deepEqual([...doc.querySelectorAll('#flatNumberOptions option')].map(option => option.value), ['A1-101', 'A1-102']);
});

test('signing out closes every card, and the next sign-in fetches nothing until a card is opened', async (t) => {
    const page = loadAdmin(t);
    await page.signIn();
    await page.click(page.toggle('notices'));
    await page.click(page.toggle('booking'));
    await page.click(page.doc.getElementById('logoutBtn'));
    for (const name of ALL_CARDS) assert.equal(page.isOpen(name), false, `${name} is closed after logout`);

    let mark = page.calls.length;
    await page.signIn();
    assert.deepEqual(page.since(mark), ['GET /api/admins']);
    mark = page.calls.length;
    await page.click(page.toggle('notices'));
    assert.deepEqual(page.since(mark), ['GET /api/notices/Aangan'], 'loaded fresh for the new session');
});

test('Speed up reads with no society name opens the spin counts card to ask for one', async (t) => {
    const page = loadAdmin(t, { isMaster: true });
    const { doc } = page;
    await page.signIn();
    await page.click(page.toggle('maintenance'));
    const mark = page.calls.length;
    await page.click(doc.getElementById('btnMigrateLegacy'));
    assert.equal(page.isOpen('spins'), true);
    assert.match(doc.getElementById('maintenanceStatus').textContent, /Society spin counts/);
    assert.deepEqual(page.since(mark), []);
});

test('saving a guard reports the server\'s refusal instead of "saved"', async t => {
    const page = loadAdmin(t);
    const { doc } = page;
    await page.signIn();
    await page.click(page.toggle('guards'));
    doc.getElementById('gEmail').value = 'admin2@aangan.in';
    doc.getElementById('gName').value = 'Ramesh';
    doc.getElementById('gPhone').value = '9000000001';
    page.replies.set('POST /guards', [409, { error: 'This email belongs to a society admin. Use a different email for the guard.', code: 'email-is-admin' }]);
    await page.click(doc.getElementById('addGuardBtn'));
    assert.equal(doc.getElementById('modalMessage').textContent, 'This email belongs to a society admin. Use a different email for the guard.');

    page.replies.set('POST /guards', [200, { success: true }]);
    await page.click(doc.getElementById('addGuardBtn'));
    assert.equal(doc.getElementById('modalMessage').textContent, 'Guard saved successfully!');

    page.replies.set('POST /guards', [500, {}]);
    await page.click(doc.getElementById('addGuardBtn'));
    assert.equal(doc.getElementById('modalMessage').textContent, 'Failed to save guard details.');
});
