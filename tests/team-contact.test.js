'use strict';
// The menu's Contact link opens WhatsApp with the Owl Watcher team number kept
// in Firestore (configs/owlwatcher.teamPhone, served by GET /api/config).
// team-contact.js keeps that link right on every page that has it: from the
// number this device saved last time, from one /config answer otherwise, and
// a tap that comes before the very first answer waits for it instead of
// opening the built-in number. The admin page's master controls use the same
// number.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { normalisePhone, FALLBACK_PHONE, STORAGE_KEY, FRESH_MS, TAP_WAIT_MS } = require('../team-contact.js');
const { isPublicPath } = require('../server/lib/public-files');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const script = read('team-contact.js');
const PAGES = ['index.html', 'admin.html', 'guard.html', 'notice.html', 'studio.html'];
const TEAM = '917567184961';
const MINUTE = 60 * 1000;
const delay = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition, what) {
    for (let waited = 0; waited < 3000; waited += 10) {
        if (condition()) return;
        await delay();
    }
    assert.fail(`timed out waiting for ${what}`);
}

function domReady(window) {
    return new Promise(resolve => {
        if (window.document.readyState !== 'loading') return resolve();
        window.document.addEventListener('DOMContentLoaded', () => setTimeout(resolve, 0), { once: true });
    });
}

function saveNumber(window, phone, minutesAgo) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ phone, at: Date.now() - minutesAgo * MINUTE }));
}

// A page with only team-contact.js running, as its <head> loads it, against a
// scripted /api/config. `reply` returns [status, body], an Error to throw, or
// a promise of either.
function openPage(t, { page = 'guard.html', reply = () => [200, { teamPhone: TEAM }], saved, fastTimers = false } = {}) {
    const dom = new JSDOM(read(page), {
        url: `https://prsd503.github.io/gor/${page}`,
        runScripts: 'outside-only',
        // jsdom cannot navigate; following a link only logs that.
        virtualConsole: new VirtualConsole()
    });
    const { window } = dom;
    t.after(() => window.close());
    if (saved) saveNumber(window, saved.phone, saved.minutesAgo);
    if (fastTimers) {
        const realTimeout = window.setTimeout.bind(window);
        window.setTimeout = (fn, ms, ...rest) => realTimeout(fn, Math.min(ms || 0, 20), ...rest);
    }
    const calls = [];
    window.OWL_API_BASE = 'https://api.owlwatcher.tech/api';
    window.fetch = async url => {
        calls.push(String(url));
        const answer = await reply(String(url));
        if (answer instanceof Error) throw answer;
        const [status, body] = answer;
        return { ok: status >= 200 && status < 300, status, json: async () => body };
    };
    window.eval(script);
    // Each click on the Contact link as the browser would see it: after the
    // page's own handler (registered first), with the address it would open.
    const followed = [];
    window.document.addEventListener('click', event => {
        const link = event.target.closest && event.target.closest('a[data-team-contact]');
        if (!link) return;
        followed.push({ href: link.getAttribute('href'), prevented: event.defaultPrevented, target: link.getAttribute('target') });
    });
    const link = () => window.document.querySelector('a[data-team-contact]');
    return {
        window, calls, followed, link,
        ready: domReady(window),
        href: () => link().getAttribute('href'),
        saved: () => JSON.parse(window.localStorage.getItem(STORAGE_KEY) || 'null')
    };
}

function deferred() {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
}

// --- the number ---------------------------------------------------------------

test('a stored number becomes the digits wa.me needs, with the country code', () => {
    assert.equal(normalisePhone('917567184961'), TEAM);
    assert.equal(normalisePhone('+91 75671 84961'), TEAM);
    assert.equal(normalisePhone('+91-75671-84961'), TEAM);
    assert.equal(normalisePhone('7567184961'), TEAM, 'a 10-digit number is Indian');
    assert.equal(normalisePhone('07567184961'), TEAM, 'the trunk 0 is dropped');
    assert.equal(normalisePhone('0091 75671 84961'), TEAM, 'so is an international 00');
    assert.equal(normalisePhone('+1 (415) 555-0100'), '14155550100');
    for (const unusable of ['12345', '', null, undefined, 'call us', '1234567890123456']) {
        assert.equal(normalisePhone(unusable), '', `${JSON.stringify(unusable)} is not a WhatsApp number`);
    }
    assert.equal(FALLBACK_PHONE, '919033406816');
    assert.equal(FRESH_MS, 10 * MINUTE);
    assert.ok(TAP_WAIT_MS <= 4000, 'a waiting tap still counts as the tap for a new-tab link');
});

// --- the pages ----------------------------------------------------------------

test('every menu with a Contact link marks it and loads team-contact.js after api-config.js', () => {
    const withContact = [];
    for (const file of fs.readdirSync(root).filter(name => name.endsWith('.html'))) {
        const html = read(file);
        const nav = new JSDOM(html).window.document.getElementById('navLinks');
        const contacts = nav ? [...nav.querySelectorAll('a')].filter(a => a.textContent.trim() === 'Contact') : [];
        if (!contacts.length) continue;
        withContact.push(file);
        assert.equal(contacts.length, 1, `${file} has one Contact link`);
        assert.equal(contacts[0].hasAttribute('data-team-contact'), true, `${file}: the Contact link is kept by team-contact.js`);
        assert.match(contacts[0].getAttribute('href'), /^https:\/\/wa\.me\/\d+$/, `${file}: the built-in link still works without scripts`);
        const config = html.indexOf('<script src="api-config.js"></script>');
        const contact = html.indexOf('<script src="team-contact.js"></script>');
        assert.ok(config > 0 && contact > config, `${file} loads team-contact.js after api-config.js`);
    }
    assert.deepEqual(withContact.sort(), [...PAGES].sort());
    assert.equal(isPublicPath('team-contact.js'), true, 'the MacBook copy serves it too');
});

test("the studio page no longer loads Firebase for a contact document that does not exist", () => {
    const html = read('studio.html');
    assert.doesNotMatch(html, /firebase-(app|firestore)-compat\.js/);
    assert.doesNotMatch(html, /YOUR_FIREBASE_API_KEY|loadDynamicContact|settings"\)\.doc\("contact/);
    const link = new JSDOM(html).window.document.querySelector('a[data-team-contact]');
    assert.equal(link.getAttribute('target'), '_blank', 'it still opens beside the editor');
    assert.equal(link.getAttribute('rel'), 'noopener');
});

// --- the link -----------------------------------------------------------------

test('first visit: the built-in number until /config answers, then the Firestore number, saved for next time', async t => {
    const answer = deferred();
    const page = openPage(t, { reply: () => answer.promise });
    await page.ready;
    assert.equal(page.href(), `https://wa.me/${FALLBACK_PHONE}`);
    assert.deepEqual(page.calls, ['https://api.owlwatcher.tech/api/config']);
    answer.release([200, { teamPhone: '+91 75671 84961' }]);
    await until(() => page.href() === `https://wa.me/${TEAM}`, 'the Firestore number');
    assert.equal(await page.window.OwTeamContact.ready, TEAM);
    assert.equal(page.window.OwTeamContact.phone(), TEAM);
    assert.equal(page.saved().phone, TEAM);
    assert.ok(Math.abs(page.saved().at - Date.now()) < 5000);
});

test('a number this device saved within ten minutes is used at once, without asking again', async t => {
    const page = openPage(t, { saved: { phone: TEAM, minutesAgo: 9 } });
    await page.ready;
    assert.equal(page.href(), `https://wa.me/${TEAM}`);
    assert.equal(await page.window.OwTeamContact.ready, TEAM);
    await delay(30);
    assert.deepEqual(page.calls, []);
});

test('an older saved number is used at once, and one request brings the latest', async t => {
    const answer = deferred();
    const page = openPage(t, { saved: { phone: '919876543210', minutesAgo: 11 }, reply: () => answer.promise });
    await page.ready;
    assert.equal(page.href(), 'https://wa.me/919876543210', 'no flash of the built-in number');
    assert.equal(page.calls.length, 1);
    answer.release([200, { teamPhone: TEAM }]);
    await until(() => page.href() === `https://wa.me/${TEAM}`, 'the changed number');
    assert.equal(page.saved().phone, TEAM);
});

test('while the API is stopped or unreachable, the saved number stays, otherwise the built-in one', async t => {
    const failures = [() => [503, { error: 'Service Unavailable' }], () => new TypeError('Failed to fetch')];
    for (const reply of failures) {
        const fresh = openPage(t, { reply });
        await fresh.ready;
        assert.equal(await fresh.window.OwTeamContact.ready, FALLBACK_PHONE);
        assert.equal(fresh.href(), `https://wa.me/${FALLBACK_PHONE}`);
        assert.equal(fresh.saved(), null, 'nothing is saved without an answer');

        const returning = openPage(t, { reply, saved: { phone: TEAM, minutesAgo: 60 * 24 } });
        await returning.ready;
        assert.equal(await returning.window.OwTeamContact.ready, TEAM);
        assert.equal(returning.href(), `https://wa.me/${TEAM}`);
        assert.equal(returning.calls.length, 1, 'it did try');
    }
});

test('a Firestore value WhatsApp cannot use is ignored', async t => {
    for (const teamPhone of [null, '', '12345']) {
        const page = openPage(t, { reply: () => [200, { teamPhone }] });
        await page.ready;
        assert.equal(await page.window.OwTeamContact.ready, FALLBACK_PHONE);
        assert.equal(page.href(), `https://wa.me/${FALLBACK_PHONE}`);
        assert.equal(page.saved(), null);
    }
    const missing = openPage(t, { reply: () => [404, { error: 'Config not found' }], saved: { phone: TEAM, minutesAgo: 30 } });
    await missing.ready;
    assert.equal(await missing.window.OwTeamContact.ready, TEAM);
});

test('a tap before the first answer waits for it, then opens the Firestore number', async t => {
    const answer = deferred();
    const page = openPage(t, { reply: () => answer.promise });
    await page.ready;
    page.link().click();
    assert.deepEqual(page.followed, [{ href: `https://wa.me/${FALLBACK_PHONE}`, prevented: true, target: null }], 'the built-in number is not opened');
    assert.equal(page.link().getAttribute('aria-busy'), 'true');
    page.link().click();
    assert.equal(page.followed[1].prevented, true, 'a second tap while waiting does nothing more');

    answer.release([200, { teamPhone: TEAM }]);
    await until(() => page.followed.length === 3, 'the link to be followed');
    assert.deepEqual(page.followed[2], { href: `https://wa.me/${TEAM}`, prevented: false, target: null });
    assert.equal(page.link().hasAttribute('aria-busy'), false);
    await delay(30);
    assert.equal(page.followed.length, 3, 'followed once');
});

test('a tap waits only so long: with no answer it opens the built-in number', async t => {
    const page = openPage(t, { reply: () => new Promise(() => {}), fastTimers: true });
    await page.ready;
    page.link().click();
    assert.equal(page.followed[0].prevented, true);
    await until(() => page.followed.length === 2, 'the link to be followed');
    assert.deepEqual(page.followed[1], { href: `https://wa.me/${FALLBACK_PHONE}`, prevented: false, target: null });
});

test('once the number is known, or the API has failed, a tap opens WhatsApp straight away', async t => {
    const known = openPage(t, { saved: { phone: TEAM, minutesAgo: 1 } });
    await known.ready;
    known.link().click();
    assert.deepEqual(known.followed, [{ href: `https://wa.me/${TEAM}`, prevented: false, target: null }]);

    const failed = openPage(t, { reply: () => [503, {}] });
    await failed.ready;
    await failed.window.OwTeamContact.ready;
    failed.link().click();
    assert.deepEqual(failed.followed, [{ href: `https://wa.me/${FALLBACK_PHONE}`, prevented: false, target: null }]);
});

test('opening Contact in a new tab before the answer is left to the browser', async t => {
    const page = openPage(t, { reply: () => new Promise(() => {}) });
    await page.ready;
    page.link().dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    assert.equal(page.followed[0].prevented, false);
    assert.equal(page.link().hasAttribute('aria-busy'), false);
});

test("the studio's Contact link waits the same way and still opens in a new tab", async t => {
    const answer = deferred();
    const page = openPage(t, { page: 'studio.html', reply: () => answer.promise });
    await page.ready;
    page.link().click();
    assert.equal(page.followed[0].prevented, true);
    answer.release([200, { teamPhone: TEAM }]);
    await until(() => page.followed.length === 2, 'the link to be followed');
    assert.deepEqual(page.followed[1], { href: `https://wa.me/${TEAM}`, prevented: false, target: '_blank' });
    assert.equal(page.link().getAttribute('rel'), 'noopener');
});

test('set() switches the links and the saved copy to a newly saved number; url() adds a message', async t => {
    const page = openPage(t, { saved: { phone: TEAM, minutesAgo: 1 } });
    await page.ready;
    const contact = page.window.OwTeamContact;
    assert.equal(contact.set('+91 98765 43210'), '919876543210');
    assert.equal(page.href(), 'https://wa.me/919876543210');
    assert.equal(page.saved().phone, '919876543210');
    assert.equal(contact.set('12345'), '', 'an unusable number changes nothing');
    assert.equal(page.href(), 'https://wa.me/919876543210');
    assert.equal(contact.url(), 'https://wa.me/919876543210');
    assert.equal(contact.url('Hi team & co'), 'https://wa.me/919876543210?text=Hi%20team%20%26%20co');
});

// --- the admin page -----------------------------------------------------------

function openAdmin(t, { isMaster = true } = {}) {
    const dom = new JSDOM(read('admin.html'), {
        url: 'https://prsd503.github.io/gor/admin.html',
        runScripts: 'outside-only',
        virtualConsole: new VirtualConsole(),
        beforeParse(win) { win.HTMLCanvasElement.prototype.getContext = () => null; }
    });
    const { window } = dom;
    const calls = [];
    // "METHOD /suffix" -> [status, body]: a test's own answer for one request.
    const replies = new Map();
    window.OWL_API_BASE = 'https://api.test/api';
    window.fetch = async (url, options = {}) => {
        const parsed = new URL(String(url), window.location.href);
        const method = options.method || 'GET';
        calls.push({ label: `${method} ${parsed.pathname}`, body: options.body ? JSON.parse(options.body) : null });
        const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
        for (const [key, [status, body]] of replies) {
            const [replyMethod, suffix] = key.split(' ');
            if (method === replyMethod && parsed.pathname.endsWith(suffix)) return reply(body, status);
        }
        if (parsed.pathname.endsWith('/config')) return reply(method === 'POST' ? { success: true } : { teamPhone: TEAM });
        if (parsed.pathname.endsWith('/admins')) return reply({ society: 'Aangan', societyId: 'aangan', isMaster });
        return reply([]);
    };
    // The page's plain scripts, in its order, then its module with the
    // Firebase imports replaced by stand-ins.
    window.eval(read('request-context.js'));
    window.eval(script);
    const source = read('admin-logic.js')
        .replace(/^import .*$/gm, '')
        .replace(/^const API_BASE_URL = .*$/m, 'var API_BASE_URL = window.OWL_API_BASE;')
        .replace(/^const NG_HEADERS = .*$/m, 'var NG_HEADERS = {};');
    window.eval(`
        var authenticatedFetch = function () { return window.fetch.apply(window, arguments); };
        var auth = { currentUser: null };
        var signInWithEmailAndPassword = async () => {};
        var signOut = async () => {};
        var onAuthStateChanged = (a, callback) => { window.__authChanged = callback; };
        var Filesystem = {}; var Directory = {}; var Encoding = {}; var Share = { share: async () => {} };
        ${source}
    `);
    const ready = domReady(window);
    t.after(async () => {
        await delay(60);
        window.close();
    });
    const doc = window.document;
    return {
        window, doc, calls, replies,
        message: () => doc.getElementById('modalMessage').textContent,
        contact: () => doc.querySelector('a[data-team-contact]').getAttribute('href'),
        async signIn() {
            await ready;
            const user = { email: 'master@owl.test', getIdToken: async () => 't' };
            window.auth.currentUser = user;
            await window.__authChanged(user);
            await delay(30);
        },
        async save(phone) {
            doc.getElementById('masterPhoneInput').value = phone;
            doc.getElementById('masterSavePhoneBtn').click();
            await delay(30);
        }
    };
}

test("the admin page asks for the team phone once, and the master's phone box shows the Firestore number", async t => {
    const admin = openAdmin(t);
    await admin.signIn();
    assert.equal(admin.calls.filter(call => call.label.endsWith('/config')).length, 1, 'team-contact.js asked; the page itself did not ask again');
    assert.equal(admin.contact(), `https://wa.me/${TEAM}`);
    assert.equal(admin.doc.getElementById('masterPhoneInput').value, TEAM, 'not the built-in number');
});

test('a saved team phone switches the Contact link at once; a refused save leaves it', async t => {
    const admin = openAdmin(t);
    await admin.signIn();
    await admin.save('+91 98765 43210');
    const post = admin.calls.filter(call => call.label === 'POST /api/config');
    assert.deepEqual(post.map(call => call.body), [{ teamPhone: '+91 98765 43210' }]);
    assert.match(admin.message(), /saved to database: \+91 98765 43210/);
    assert.equal(admin.contact(), 'https://wa.me/919876543210');
    assert.equal(JSON.parse(admin.window.localStorage.getItem(STORAGE_KEY)).phone, '919876543210', 'the next pages opened use it too');

    admin.replies.set('POST /config', [403, { error: 'Master administrator access is required.' }]);
    await admin.save('+91 90000 00001');
    assert.equal(admin.message(), 'The team phone was not saved. Master administrator access is required.');
    assert.equal(admin.contact(), 'https://wa.me/919876543210', 'the link keeps the number that is really saved');
});

test('a number WhatsApp cannot use is refused before anything is saved', async t => {
    const admin = openAdmin(t);
    await admin.signIn();
    await admin.save('12345');
    assert.equal(admin.calls.filter(call => call.label === 'POST /api/config').length, 0);
    assert.match(admin.message(), /with its country code/);
    assert.equal(admin.contact(), `https://wa.me/${TEAM}`);
});
