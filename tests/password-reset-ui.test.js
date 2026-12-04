'use strict';
// Forgot password on the admin and guard sign-in pages: the 6-digit code
// dialog (password-reset.js) against a scripted API. It says the code is valid
// for 2 minutes and counts down, lets a matching code choose a new password,
// shows "No such email id exists." for an unregistered address, and deletes
// the code (cancel) when the time runs out or the dialog is closed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '..');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const PORTALS = { 'admin.html': 'admin', 'guard.html': 'guard' };

// The scripted API: replies[step](body, calls) -> { status, body } or 'offline'.
function defaultReplies() {
    let challenges = 0;
    return {
        request: () => ({ status: 200, body: { success: true, challenge: `challenge-${++challenges}`, expiresInSeconds: 120, resendInSeconds: 30 } }),
        verify: body => (body.otp === '123456'
            ? { status: 200, body: { success: true, resetToken: 'reset-token-1', expiresInSeconds: 600 } }
            : { status: 400, body: { code: 'otp-invalid', error: 'That code is not correct. 4 tries left.', attemptsLeft: 4 } }),
        complete: () => ({ status: 200, body: { success: true } }),
        cancel: () => ({ status: 200, body: { success: true, deleted: true } })
    };
}

async function loadPage(t, page, replies = {}) {
    const html = fs.readFileSync(path.join(root, page), 'utf8');
    const dom = new JSDOM(html, {
        url: 'https://owlwatcher.test/' + page,
        runScripts: 'outside-only',
        virtualConsole: new VirtualConsole(),
        beforeParse(win) { win.HTMLCanvasElement.prototype.getContext = () => null; }
    });
    const { window } = dom;
    const script = { ...defaultReplies(), ...replies };
    const calls = [];
    window.OWL_API_BASE = 'https://api.test/api';
    window.fetch = async (url, options = {}) => {
        const parsed = new URL(String(url), window.location.href);
        const match = /\/api\/auth\/password-reset\/(request|verify|complete|cancel)$/.exec(parsed.pathname);
        if (match) {
            const body = JSON.parse(options.body || '{}');
            calls.push({ step: match[1], body, method: options.method });
            if (options.keepalive) calls[calls.length - 1].keepalive = true;
            const reply = script[match[1]](body, calls);
            if (reply === 'offline') throw new TypeError('Failed to fetch');
            return {
                ok: reply.status >= 200 && reply.status < 300,
                status: reply.status,
                json: async () => { if (reply.body === undefined) throw new SyntaxError('Unexpected token <'); return reply.body; }
            };
        }
        return { ok: true, status: 200, json: async () => [] };
    };
    const logic = fs.readFileSync(path.join(root, page === 'admin.html' ? 'admin-logic.js' : 'guard-logic.js'), 'utf8')
        .replace(/^import .*$/gm, '')
        .replace(/^const API_BASE_URL = .*$/m, 'var API_BASE_URL = window.OWL_API_BASE;')
        .replace(/^const API_BASE = .*$/m, 'var API_BASE = window.OWL_API_BASE;')
        .replace(/^const NG_HEADERS = .*$/m, 'var NG_HEADERS = {};');
    const prelude = `
        var authenticatedFetch = function () { return window.fetch.apply(window, arguments); };
        var auth = { currentUser: null };
        var signInWithEmailAndPassword = async () => { throw new Error('no sign-in in this test'); };
        var signOut = async () => {};
        var onAuthStateChanged = () => {};
        var Filesystem = {}; var Directory = {}; var Encoding = {}; var Share = { share: async () => {} };
    `;
    // The page loads password-reset.js as a classic script before its module.
    window.eval(fs.readFileSync(path.join(root, 'password-reset.js'), 'utf8'));
    window.eval(prelude + logic);
    // jsdom fires DOMContentLoaded itself once parsing is done; firing it
    // again here would run the page's setup twice, as no browser does.
    if (window.document.readyState === 'loading') {
        await new Promise(resolve => window.document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    } else {
        window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
    }
    t.after(async () => {
        if (window.OwPasswordReset && window.OwPasswordReset.isOpen()) window.OwPasswordReset.close();
        await wait(30);
        window.close();
    });
    const doc = window.document;
    const $ = id => doc.getElementById(id);
    return {
        window, doc, $, calls,
        steps: () => calls.map(call => call.step),
        async forgot(email) {
            $('email').value = email;
            $('forgotPasswordBtn').click();
            await wait(20);
        },
        type(id, value) {
            $(id).value = value;
            $(id).dispatchEvent(new window.Event('input', { bubbles: true }));
        },
        async press(id) {
            $(id).click();
            await wait(20);
        },
        dialogOpen: () => Boolean($('passwordResetModal')) && $('passwordResetModal').style.display === 'block',
        modalText: () => $('modalMessage').textContent
    };
}

for (const page of Object.keys(PORTALS)) {
    const portal = PORTALS[page];

    test(`${page}: Forgot password emails a code, shows the 2-minute disclaimer, and a matching code sets a new password`, async t => {
        const ui = await loadPage(t, page);
        await ui.forgot('  Someone@Example.COM ');

        assert.deepEqual(ui.calls.map(call => [call.step, call.method, call.body]),
            [['request', 'POST', { email: 'someone@example.com', portal }]], 'asks the API for a code; nothing is sent by Firebase');
        assert.ok(ui.dialogOpen(), 'the code dialog opens');
        assert.equal(ui.$('resetEmail').textContent, 'someone@example.com');
        assert.match(ui.$('resetDisclaimer').textContent, /valid for 2 minutes only/);
        assert.match(ui.$('resetDisclaimer').textContent, /deleted/);
        assert.match(ui.$('resetTimer').textContent, /^Code expires in (2:00|1:59)$/);
        const otp = ui.$('resetOtp');
        assert.equal(otp.getAttribute('inputmode'), 'numeric');
        assert.equal(otp.getAttribute('autocomplete'), 'one-time-code');
        assert.equal(otp.getAttribute('maxlength'), '6');
        assert.equal(ui.doc.activeElement, otp, 'the code box has the focus');
        assert.equal(ui.$('resetResendBtn').disabled, true, 'no resend for 30 seconds');
        assert.match(ui.$('resetResendBtn').textContent, /Send a new code in 0:(30|29)/);
        assert.equal(ui.$('resetPasswordStep').hidden, true, 'no password boxes before the code matches');

        // Digits only, and exactly six before anything is sent.
        ui.type('resetOtp', '12a3');
        assert.equal(otp.value, '123');
        await ui.press('resetVerifyBtn');
        assert.equal(ui.$('resetCodeMessage').textContent, 'Enter the 6-digit code from the email.');
        assert.deepEqual(ui.steps(), ['request']);

        ui.type('resetOtp', '654321');
        await ui.press('resetVerifyBtn');
        assert.deepEqual(ui.calls[1].body, { challenge: 'challenge-1', otp: '654321' });
        assert.equal(ui.$('resetCodeMessage').textContent, 'That code is not correct. 4 tries left.');
        assert.equal(ui.$('resetPasswordStep').hidden, true);

        ui.type('resetOtp', '123456');
        await ui.press('resetVerifyBtn');
        assert.equal(ui.$('resetCodeStep').hidden, true, 'the code matched');
        assert.equal(ui.$('resetPasswordStep').hidden, false, 'so the page offers a new password');
        assert.equal(ui.$('resetEmailVerified').textContent, 'someone@example.com');
        assert.equal(ui.doc.activeElement, ui.$('resetNewPass'));

        ui.$('resetNewPass').value = 'short';
        ui.$('resetConfirmPass').value = 'short';
        await ui.press('resetSaveBtn');
        assert.match(ui.$('resetPassMessage').textContent, /at least 8 characters/);
        ui.$('resetNewPass').value = 'a-new-password-1';
        ui.$('resetConfirmPass').value = 'a-new-password-2';
        await ui.press('resetSaveBtn');
        assert.match(ui.$('resetPassMessage').textContent, /do not match/);
        assert.deepEqual(ui.steps(), ['request', 'verify', 'verify'], 'nothing is sent until the passwords agree');

        ui.$('resetConfirmPass').value = 'a-new-password-1';
        await ui.press('resetSaveBtn');
        assert.deepEqual(ui.calls[3], { step: 'complete', method: 'POST', body: { resetToken: 'reset-token-1', password: 'a-new-password-1' } });
        assert.equal(ui.dialogOpen(), false, 'the dialog closes');
        assert.equal(ui.modalText(), 'Your password has been changed. Sign in with your new password.');
        assert.equal(ui.$('resetNewPass').value, '', 'the new password is not left in the page');
        assert.deepEqual(ui.steps(), ['request', 'verify', 'verify', 'complete'], 'no cancel: the used code is already deleted');
    });

    test(`${page}: an unregistered email gets "No such email id exists." and no code dialog`, async t => {
        const ui = await loadPage(t, page, {
            request: () => ({ status: 404, body: { code: 'email-not-registered', error: 'No such email id exists.' } })
        });
        await ui.forgot('stranger@example.com');
        assert.equal(ui.modalText(), 'No such email id exists.');
        assert.equal(ui.dialogOpen(), false);
        assert.deepEqual(ui.steps(), ['request']);
        assert.equal(ui.$('forgotPasswordBtn').disabled, false, 'the button is usable again');
    });

    test(`${page}: Forgot password needs an email first`, async t => {
        const ui = await loadPage(t, page);
        await ui.forgot('');
        assert.equal(ui.modalText(), 'Pls enter email id');
        await ui.forgot('not-an-email');
        assert.equal(ui.modalText(), 'Please enter a valid email id.');
        assert.deepEqual(ui.calls, [], 'no request without a usable address');
        assert.equal(ui.dialogOpen(), false);
    });
}

test('when the 2 minutes run out the code box locks, says so, and the code is deleted at once', async t => {
    const ui = await loadPage(t, 'guard.html', {
        request: () => ({ status: 200, body: { success: true, challenge: 'challenge-short', expiresInSeconds: 1, resendInSeconds: 0 } })
    });
    await ui.forgot('ramesh@aangan.in');
    assert.match(ui.$('resetTimer').textContent, /^Code expires in 0:01$/);
    await wait(1400);
    assert.equal(ui.$('resetTimer').textContent, 'Code expired');
    assert.ok(ui.$('resetTimer').classList.contains('is-expired'));
    assert.equal(ui.$('resetCodeMessage').textContent, 'This code has expired. Ask for a new code.');
    assert.equal(ui.$('resetVerifyBtn').disabled, true);
    assert.equal(ui.$('resetOtp').disabled, true);
    assert.equal(ui.$('resetResendBtn').disabled, false, 'a new code can be requested');
    assert.deepEqual(ui.calls.slice(1), [{ step: 'cancel', method: 'POST', body: { challenge: 'challenge-short' }, keepalive: true }]);

    await ui.press('resetVerifyBtn'); // disabled: nothing happens
    ui.$('passwordResetModal').querySelector('[data-reset-cancel]').click();
    await wait(20);
    assert.deepEqual(ui.steps(), ['request', 'cancel'], 'deleted once, not again on close');
});

test('closing the dialog deletes the code and gives the focus back; Escape closes it too', async t => {
    const ui = await loadPage(t, 'admin.html');
    await ui.forgot('admin@aangan.in');
    assert.ok(ui.dialogOpen());
    ui.$('passwordResetModal').querySelector('[data-reset-cancel]').click();
    await wait(20);
    assert.equal(ui.dialogOpen(), false);
    assert.deepEqual(ui.calls[1], { step: 'cancel', method: 'POST', body: { challenge: 'challenge-1' }, keepalive: true });
    assert.equal(ui.doc.activeElement, ui.$('forgotPasswordBtn'));

    await ui.forgot('admin@aangan.in');
    assert.ok(ui.dialogOpen(), 'it opens again');
    assert.equal(ui.$('resetOtp').value, '', 'with an empty code box');
    ui.$('resetOtp').dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(20);
    assert.equal(ui.dialogOpen(), false);
    assert.deepEqual(ui.calls.map(call => [call.step, call.body.challenge || call.body.email]),
        [['request', 'admin@aangan.in'], ['cancel', 'challenge-1'], ['request', 'admin@aangan.in'], ['cancel', 'challenge-2']]);
});

test('leaving the page deletes the code; hiding it (to read the email) does not', async t => {
    const ui = await loadPage(t, 'guard.html');
    await ui.forgot('ramesh@aangan.in');
    Object.defineProperty(ui.doc, 'visibilityState', { configurable: true, get: () => 'hidden' });
    ui.doc.dispatchEvent(new ui.window.Event('visibilitychange'));
    await wait(20);
    assert.ok(ui.dialogOpen(), 'still open after switching to the email app');
    assert.deepEqual(ui.steps(), ['request']);

    ui.window.dispatchEvent(new ui.window.Event('pagehide'));
    await wait(20);
    assert.equal(ui.dialogOpen(), false);
    assert.deepEqual(ui.calls[1], { step: 'cancel', method: 'POST', body: { challenge: 'challenge-1' }, keepalive: true },
        'sent so that it survives the page closing');
});

test('"Send a new code" replaces the code, and only the newest one is checked', async t => {
    let requests = 0;
    const ui = await loadPage(t, 'guard.html', {
        request: () => {
            requests += 1;
            return { status: 200, body: { success: true, challenge: `challenge-${requests}`, expiresInSeconds: 120, resendInSeconds: requests === 1 ? 0 : 30 } };
        }
    });
    await ui.forgot('ramesh@aangan.in');
    assert.equal(ui.$('resetResendBtn').disabled, false);
    await ui.press('resetResendBtn');
    assert.deepEqual(ui.calls[1], { step: 'request', method: 'POST', body: { email: 'ramesh@aangan.in', portal: 'guard' } });
    assert.equal(ui.$('resetCodeMessage').textContent, 'A new code has been emailed. Only the newest code works.');
    assert.equal(ui.$('resetResendBtn').disabled, true, 'and the 30-second wait starts again');
    ui.type('resetOtp', '123456');
    await ui.press('resetVerifyBtn');
    assert.deepEqual(ui.calls[2].body, { challenge: 'challenge-2', otp: '123456' });
    assert.equal(ui.$('resetPasswordStep').hidden, false);
});

test('a code the server has already deleted cannot be retried, and closing then sends nothing more', async t => {
    const ui = await loadPage(t, 'admin.html', {
        verify: () => ({ status: 410, body: { code: 'otp-expired', error: 'This code has expired: codes are valid for 2 minutes. Ask for a new code.' } })
    });
    await ui.forgot('admin@aangan.in');
    ui.type('resetOtp', '123456');
    await ui.press('resetVerifyBtn');
    assert.match(ui.$('resetCodeMessage').textContent, /codes are valid for 2 minutes/);
    assert.equal(ui.$('resetOtp').disabled, true);
    assert.equal(ui.$('resetVerifyBtn').disabled, true);
    assert.equal(ui.$('resetResendBtn').disabled, false, 'asking for a new code is the way on');
    ui.$('passwordResetModal').querySelector('[data-reset-cancel]').click();
    await wait(20);
    assert.deepEqual(ui.steps(), ['request', 'verify'], 'nothing left to cancel');
});

test('two overlapping starts send one code request, and a start while open just returns to the dialog', async t => {
    const ui = await loadPage(t, 'guard.html');
    const options = { email: 'ramesh@aangan.in', portal: 'guard', apiBase: 'https://api.test/api', fetch: ui.window.fetch, showModal: ui.window.showModal };
    const [first, second] = await Promise.all([ui.window.OwPasswordReset.start(options), ui.window.OwPasswordReset.start(options)]);
    assert.deepEqual([first, second], [true, false]);
    assert.deepEqual(ui.steps(), ['request'], 'a second request would have replaced the first code');
    assert.equal(await ui.window.OwPasswordReset.start(options), false);
    assert.deepEqual(ui.steps(), ['request']);
    assert.equal(ui.doc.activeElement, ui.$('resetOtp'));
});

test('an API without email codes, or no connection, is explained instead of failing silently', async t => {
    const old = await loadPage(t, 'guard.html', { request: () => ({ status: 404, body: undefined }) });
    await old.forgot('ramesh@aangan.in');
    assert.match(old.modalText(), /not available on the server yet/);
    assert.equal(old.dialogOpen(), false);

    const offline = await loadPage(t, 'admin.html', { request: () => 'offline' });
    await offline.forgot('admin@aangan.in');
    assert.match(offline.modalText(), /Could not reach the server/);

    const unconfigured = await loadPage(t, 'admin.html', {
        request: () => ({ status: 503, body: { code: 'reset-email-not-configured', error: 'Password reset codes cannot be emailed yet: the server has no mailbox set up. Please contact the Owl Watcher team.' } })
    });
    await unconfigured.forgot('admin@aangan.in');
    assert.match(unconfigured.modalText(), /cannot be emailed yet/);
});

test('the reset session expiring on the password step is explained and stops further saves', async t => {
    const ui = await loadPage(t, 'guard.html', {
        complete: () => ({ status: 410, body: { code: 'reset-session-used', error: 'This password reset was already used. Sign in with your new password, or use Forgot password again.' } })
    });
    await ui.forgot('ramesh@aangan.in');
    ui.type('resetOtp', '123456');
    await ui.press('resetVerifyBtn');
    ui.$('resetNewPass').value = 'a-new-password-1';
    ui.$('resetConfirmPass').value = 'a-new-password-1';
    await ui.press('resetSaveBtn');
    assert.match(ui.$('resetPassMessage').textContent, /already used/);
    assert.equal(ui.$('resetSaveBtn').disabled, true);
    assert.ok(ui.dialogOpen(), 'the message stays readable');
});

test('both sign-in pages load the dialog before their own code, and every copy of the site serves it', () => {
    const { isPublicPath } = require('../server/lib/public-files');
    for (const [page, logic] of [['admin.html', 'admin-logic.js'], ['guard.html', 'guard-logic.js']]) {
        const html = fs.readFileSync(path.join(root, page), 'utf8');
        const dialog = html.indexOf('<script src="password-reset.js"></script>');
        assert.ok(dialog > 0, `${page} loads password-reset.js`);
        assert.ok(dialog < html.indexOf(`src="${logic}"`), `${page} loads it before ${logic}`);
        const source = fs.readFileSync(path.join(root, logic), 'utf8');
        assert.doesNotMatch(source, /sendPasswordResetEmail/, `${logic} no longer sends Firebase reset links`);
    }
    assert.equal(isPublicPath('password-reset.js'), true, 'the MacBook copy (SERVE_STATIC=1) serves it too');
});
