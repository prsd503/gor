'use strict';
// Forgot password by an emailed 6-digit code, on the real API in Firebase
// mode: Firestore is the local store, Firebase Authentication and the SMTP
// mailbox are fakes. The code is saved (hashed) on the staff record in
// `admins` or `guards`, works for 2 minutes and is deleted when it is used,
// expires, is replaced or cancelled, and a matching code allows one password
// change. An address with no staff record gets "No such email id exists."
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalStore, createFieldValue } = require('../server/lib/local-store');

const silent = () => ({ log() {}, warn() {}, error() {}, info() {} });
const firebaseToken = sub => [
    Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url'),
    Buffer.from(JSON.stringify({ aud: 'finder-owl', iss: 'https://securetoken.google.com/finder-owl', sub })).toString('base64url'),
    'signature'
].join('.');
const MAIL_ENV = {
    SMTP_HOST: 'smtp.example.test', SMTP_PORT: '465', SMTP_USER: 'owlwatcherteam@example.test',
    SMTP_PASS: 'test-app-password', MAIL_FROM: 'Owl Watcher <owlwatcherteam@example.test>'
};
// Like prsd1's guard record: saved under an automatic id, not the email.
const AUTO_ID = '34QRQvC8NKfCq7CjYLkZ';

async function startApi(t, { mail = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-password-reset-'));
    const db = createLocalStore({ file: path.join(dir, 'db.json'), logger: silent() });
    await db.collection('societies').doc('aangan').set({ name: 'Aangan', flatList: ['A-101'] });
    await db.collection('admins').doc('master@owl.test').set({ email: 'master@owl.test', isMaster: true, phone: '9000000001', society: 'Aangan', societyId: 'aangan' });
    await db.collection('admins').doc('admin@aangan.in').set({ email: 'admin@aangan.in', phone: '9000000002', society: 'Aangan', societyId: 'aangan' });
    await db.collection('admins').doc('second@aangan.in').set({ email: 'second@aangan.in', society: 'Aangan', societyId: 'aangan' });
    await db.collection('admins').doc('gone@aangan.in').set({ email: 'gone@aangan.in', society: 'Aangan', disabled: true });
    await db.collection('guards').doc(AUTO_ID).set({ email: 'ramesh@aangan.in', uid: 'uid-ramesh', name: 'Ramesh', name_lower: 'ramesh', phone: '9000000003', society: 'Aangan', societyId: 'aangan' });
    await db.collection('guards').doc('suresh@aangan.in').set({ email: 'suresh@aangan.in', name: 'Suresh', society: 'Aangan', societyId: 'aangan' });
    await db.collection('guards').doc('nologin@aangan.in').set({ email: 'nologin@aangan.in', name: 'No Login', society: 'Aangan', societyId: 'aangan' });
    await db.collection('guards').doc('blocked@aangan.in').set({ email: 'blocked@aangan.in', name: 'Blocked', society: 'Aangan', societyId: 'aangan' });

    const users = new Map();
    let revocations = 0;
    const addUser = (uid, email, extra = {}) => users.set(uid, {
        uid, email, emailVerified: false, disabled: false, password: 'old-password',
        tokensValidAfterTime: 'Thu, 01 Jan 2026 00:00:00 GMT', ...extra
    });
    addUser('uid-master', 'master@owl.test');
    addUser('uid-admin', 'admin@aangan.in', { emailVerified: true });
    addUser('uid-second', 'second@aangan.in');
    addUser('uid-ramesh', 'ramesh@aangan.in', { emailVerified: true });
    addUser('uid-suresh', 'suresh@aangan.in');
    addUser('uid-blocked', 'blocked@aangan.in', { disabled: true });
    const view = user => ({ uid: user.uid, email: user.email, emailVerified: user.emailVerified, disabled: user.disabled, tokensValidAfterTime: user.tokensValidAfterTime });
    const notFound = () => Object.assign(new Error('There is no user record corresponding to the provided identifier.'), { code: 'auth/user-not-found' });
    const identities = {
        [firebaseToken('uid-ramesh')]: { uid: 'uid-ramesh', email: 'ramesh@aangan.in', email_verified: true }
    };
    const authApi = {
        verifyIdToken: async idToken => {
            if (!identities[idToken]) throw new Error('invalid mocked ID token');
            return identities[idToken];
        },
        getUserByEmail: async email => {
            const user = [...users.values()].find(candidate => candidate.email === email);
            if (!user) throw notFound();
            return view(user);
        },
        getUser: async uid => {
            if (!users.has(uid)) throw notFound();
            return view(users.get(uid));
        },
        updateUser: async (uid, properties) => {
            if (!users.has(uid)) throw notFound();
            Object.assign(users.get(uid), properties);
            return view(users.get(uid));
        },
        revokeRefreshTokens: async uid => {
            if (!users.has(uid)) throw notFound();
            revocations += 1;
            users.get(uid).tokensValidAfterTime = `revoked ${revocations}`;
        }
    };

    const outbox = { sent: [], transports: [], fail: false };
    const nodemailer = {
        createTransport(options) {
            outbox.transports.push(options);
            return {
                async sendMail(message) {
                    if (outbox.fail) throw Object.assign(new Error('Invalid login: 535-5.7.8 Username and Password not accepted'), { responseCode: 535 });
                    outbox.sent.push(message);
                    return { messageId: `<m${outbox.sent.length}@example.test>` };
                },
                close() {}
            };
        }
    };

    Object.assign(process.env, {
        ENV_FILE: path.join(dir, 'no-env'), JWT_SECRET: 'password-reset-secret-'.repeat(3), NODE_ENV: 'development',
        DATA_BACKEND: 'firestore', AUTH_MODE: 'firebase', FIREBASE_PROJECT_ID: 'finder-owl',
        APP_CHECK_MODE: 'off', QUOTA_ACTION: 'off', QUOTA_SOURCE: 'local', SERVE_STATIC: '0',
        ENABLE_CRON: '0', QUOTA_STATE_FILE: '', TUNNEL_PREVIEW: '0', READ_CACHE_TTL_MS: '60000'
    });
    for (const key of [...Object.keys(MAIL_ENV), 'SMTP_SECURE', 'SMTP_REQUIRE_TLS']) delete process.env[key];
    if (mail) Object.assign(process.env, MAIL_ENV);
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.SERVICE_ACCOUNT_JSON;

    // The codes, tokens and caches all read Date.now(); shifting it steps the
    // test past the 2-minute code and the 30-second resend wait.
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;

    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function (name, ...args) {
        if (name === 'firebase-admin/app') return { initializeApp: () => ({}), applicationDefault: () => ({ getAccessToken: async () => ({ access_token: 'mock-only' }) }) };
        if (name === 'firebase-admin/firestore') return { getFirestore: () => db, FieldValue: createFieldValue() };
        if (name === 'firebase-admin/auth') return { getAuth: () => authApi };
        if (name === 'nodemailer') return nodemailer;
        return originalLoad.call(this, name, ...args);
    };
    for (const key of Object.keys(require.cache)) {
        if (key.includes(`${path.sep}server${path.sep}`)) delete require.cache[key];
    }
    const logs = [];
    const realWarn = console.warn;
    const realError = console.error;
    console.warn = (...parts) => logs.push(['warn', parts.join(' ')]);
    console.error = (...parts) => logs.push(['error', parts.join(' ')]);
    const app = require('../server/index');
    const server = app.listen(0, '0.0.0.0');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => {
        app.quota.close();
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        Module._load = originalLoad;
        Date.now = realNow;
        console.warn = realWarn;
        console.error = realError;
        for (const key of Object.keys(require.cache)) {
            if (key.includes(`${path.sep}server${path.sep}`)) delete require.cache[key];
        }
        for (const key of Object.keys(MAIL_ENV)) delete process.env[key];
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${server.address().port}`;
    async function call(pathname, { method = 'POST', body, token } = {}) {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(base + pathname, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: res.status, body: await res.json().catch(() => null), cache: res.headers.get('cache-control') };
    }
    const reset = (step, body) => call(`/api/auth/password-reset/${step}`, { body });
    return {
        db, users, outbox, logs, call, reset,
        advance(ms) { offset += ms; },
        request: (email, portal) => reset('request', { email, portal }),
        verify: (challenge, otp) => reset('verify', { challenge, otp }),
        complete: (resetToken, password) => reset('complete', { resetToken, password }),
        cancel: challenge => reset('cancel', { challenge }),
        async stored(collection, id) {
            const snapshot = await db.collection(collection).doc(id).get();
            return snapshot.exists ? (snapshot.data() || {}).passwordResetOtp : undefined;
        },
        lastCode() {
            const message = outbox.sent[outbox.sent.length - 1];
            const match = message && /code is: (\d{6})/.exec(message.text);
            return match ? match[1] : null;
        }
    };
}

// Every saved reset code in both collections, as "collection/id".
async function codesOnFile(db) {
    const found = [];
    for (const collection of ['admins', 'guards']) {
        const snapshot = await db.collection(collection).get();
        snapshot.forEach(doc => { if ((doc.data() || {}).passwordResetOtp) found.push(`${collection}/${doc.id}`); });
    }
    return found.sort();
}

const otherCode = code => String((Number(code) + 1) % 1000000).padStart(6, '0');

test('a guard gets a 6-digit code by email, saved only as a hash on their guards record, and a matching code sets a new password', async t => {
    const api = await startApi(t);

    const sent = await api.request('  Ramesh@Aangan.IN ', 'guard');
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.match(sent.cache, /no-store/);
    assert.equal(sent.body.success, true);
    // Valid for 2 minutes from when it was saved; the reply counts what is
    // left after sending the email, rounded down so the page never outlasts it.
    assert.ok([119, 120].includes(sent.body.expiresInSeconds), `expiresInSeconds ${sent.body.expiresInSeconds}`);
    assert.equal(sent.body.resendInSeconds, 30);
    assert.equal(typeof sent.body.challenge, 'string');

    // The email: to the address that asked, with the code and the 2-minute rule.
    assert.equal(api.outbox.sent.length, 1);
    const message = api.outbox.sent[0];
    assert.equal(message.to, 'ramesh@aangan.in');
    assert.equal(message.from, 'Owl Watcher <owlwatcherteam@example.test>');
    assert.equal(message.subject, 'Your Owl Watcher password reset code');
    const code = api.lastCode();
    assert.match(code, /^\d{6}$/);
    assert.ok(message.html.includes(code));
    assert.match(message.text, /valid for 2 minutes, until \d{1,2}:\d{2} (am|pm) IST/);
    assert.match(message.text, /Guard login page/);
    assert.deepEqual(api.outbox.transports.map(options => [options.host, options.port, options.secure, options.auth.user]),
        [['smtp.example.test', 465, true, 'owlwatcherteam@example.test']]);

    // Saved on the guard's own record (an automatic id), as a keyed hash.
    const saved = await api.stored('guards', AUTO_ID);
    assert.deepEqual(Object.keys(saved).sort(), ['attempts', 'challengeId', 'codeHash', 'expiresAt', 'sentAt']);
    assert.match(saved.codeHash, /^[0-9a-f]{64}$/);
    assert.ok(!Object.values(saved).includes(code), 'the six digits are not stored');
    assert.notEqual(saved.codeHash, crypto.createHash('sha256').update(code).digest('hex'), 'not a plain hash anyone could reverse');
    assert.notEqual(saved.codeHash, crypto.createHash('sha256').update(`${saved.challengeId}:${code}`).digest('hex'));
    assert.equal(saved.attempts, 0);
    assert.equal(Date.parse(saved.expiresAt) - Date.parse(saved.sentAt), 120000);
    assert.deepEqual(await codesOnFile(api.db), [`guards/${AUTO_ID}`], 'nothing else was written');
    const record = (await api.db.collection('guards').doc(AUTO_ID).get()).data();
    assert.equal(record.name, 'Ramesh', 'the rest of the guard record is untouched');
    assert.equal(record.phone, '9000000003');

    // A wrong code counts an attempt and says how many are left.
    const wrong = await api.verify(sent.body.challenge, otherCode(code));
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, 'otp-invalid');
    assert.equal(wrong.body.attemptsLeft, 4);
    assert.equal((await api.stored('guards', AUTO_ID)).attempts, 1);
    assert.equal((await api.verify(sent.body.challenge, '12345')).body.code, 'otp-format');

    // The right code is deleted at once and unlocks one password change.
    const matched = await api.verify(sent.body.challenge, ` ${code} `);
    assert.equal(matched.status, 200, JSON.stringify(matched.body));
    assert.match(matched.cache, /no-store/);
    assert.equal(typeof matched.body.resetToken, 'string');
    assert.equal(matched.body.expiresInSeconds, 600);
    assert.equal(await api.stored('guards', AUTO_ID), undefined, 'a used code is deleted');
    assert.equal((await api.verify(sent.body.challenge, code)).body.code, 'otp-replaced', 'a code works only once');

    assert.equal((await api.complete(matched.body.resetToken, 'short')).body.code, 'weak-password');
    assert.equal(api.users.get('uid-ramesh').password, 'old-password');
    const done = await api.complete(matched.body.resetToken, 'a-new-password-1');
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.deepEqual(done.body, { success: true });
    assert.equal(api.users.get('uid-ramesh').password, 'a-new-password-1');
    assert.equal(api.users.get('uid-ramesh').emailVerified, true);
    assert.equal(api.users.get('uid-ramesh').tokensValidAfterTime, 'revoked 1', 'other sessions are signed out');

    const again = await api.complete(matched.body.resetToken, 'another-password-2');
    assert.equal(again.status, 410);
    assert.equal(again.body.code, 'reset-session-used', 'a reset token changes the password once');
    assert.equal(api.users.get('uid-ramesh').password, 'a-new-password-1');
});

test('an admin and the master admin reset on the admin page; the email names the admin page', async t => {
    const api = await startApi(t);
    for (const [email, uid] of [['admin@aangan.in', 'uid-admin'], ['master@owl.test', 'uid-master']]) {
        const sent = await api.request(email, 'admin');
        assert.equal(sent.status, 200, `${email}: ${JSON.stringify(sent.body)}`);
        assert.match(api.outbox.sent[api.outbox.sent.length - 1].text, /Admin login page/);
        assert.ok(await api.stored('admins', email), `${email}: saved on admins/${email}`);
        const matched = await api.verify(sent.body.challenge, api.lastCode());
        assert.equal(matched.status, 200);
        assert.equal((await api.complete(matched.body.resetToken, `new-password-for-${uid}`)).status, 200);
        assert.equal(api.users.get(uid).password, `new-password-for-${uid}`);
        // An unverified sign-in account is verified by the emailed code.
        assert.equal(api.users.get(uid).emailVerified, true);
    }
    assert.deepEqual(await codesOnFile(api.db), []);
});

test('an address that is not registered gets "No such email id exists." and no code is created or emailed', async t => {
    const api = await startApi(t);

    for (const [email, portal] of [['stranger@aangan.in', 'admin'], ['stranger@aangan.in', 'guard'], ['gone@aangan.in', 'admin']]) {
        const reply = await api.request(email, portal);
        assert.equal(reply.status, 404, `${email} on ${portal}`);
        assert.deepEqual(reply.body, { code: 'email-not-registered', error: 'No such email id exists.' });
    }
    // Registered, but for the other portal (the sign-in check says the same).
    const adminOnGuardPage = await api.request('admin@aangan.in', 'guard');
    assert.equal(adminOnGuardPage.status, 409);
    assert.equal(adminOnGuardPage.body.code, 'wrong-portal');
    assert.match(adminOnGuardPage.body.error, /registered as a society admin, not a guard/);
    const guardOnAdminPage = await api.request('ramesh@aangan.in', 'admin');
    assert.equal(guardOnAdminPage.status, 409);
    assert.match(guardOnAdminPage.body.error, /registered as a guard, not a society admin/);
    // A record whose sign-in account was never created, or is disabled.
    assert.equal((await api.request('nologin@aangan.in', 'guard')).body.code, 'no-sign-in-account');
    const blocked = await api.request('blocked@aangan.in', 'guard');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'account-disabled');
    // Bad input.
    assert.equal((await api.request('not-an-email', 'guard')).body.code, 'invalid-email');
    assert.equal((await api.request('ramesh@aangan.in', 'resident')).body.code, 'portal-required');
    assert.equal((await api.reset('request', null)).status, 400);

    assert.equal(api.outbox.sent.length, 0, 'no email was sent');
    assert.deepEqual(await codesOnFile(api.db), [], 'no code was saved anywhere');
});

test('a code stops working after 2 minutes and is deleted: on use, on the next request by anyone, and when its owner signs in', async t => {
    const api = await startApi(t);

    // 1. Used after it expired: refused and deleted.
    const first = await api.request('ramesh@aangan.in', 'guard');
    const firstCode = api.lastCode();
    api.advance(119 * 1000);
    assert.ok(await api.stored('guards', AUTO_ID), 'still there just before 2 minutes');
    api.advance(2 * 1000);
    const late = await api.verify(first.body.challenge, firstCode);
    assert.equal(late.status, 410);
    assert.equal(late.body.code, 'otp-expired');
    assert.equal(await api.stored('guards', AUTO_ID), undefined, 'the expired code is deleted');

    // 2. Never used: the next request by anyone deletes expired codes in both collections.
    assert.equal((await api.request('admin@aangan.in', 'admin')).status, 200);
    assert.equal((await api.request('suresh@aangan.in', 'guard')).status, 200);
    assert.deepEqual(await codesOnFile(api.db), ['admins/admin@aangan.in', 'guards/suresh@aangan.in']);
    api.advance(121 * 1000);
    assert.equal((await api.request('second@aangan.in', 'admin')).status, 200);
    assert.deepEqual(await codesOnFile(api.db), ['admins/second@aangan.in'], 'only the live code remains');

    // 3. Its owner signs in after it expired: the membership check deletes it.
    assert.equal((await api.request('ramesh@aangan.in', 'guard')).status, 200);
    api.advance(121 * 1000);
    assert.ok(await api.stored('guards', AUTO_ID), 'expired but not yet deleted');
    const profile = await api.call('/api/guards?email=ramesh%40aangan.in', { method: 'GET', token: firebaseToken('uid-ramesh') });
    assert.equal(profile.status, 200, JSON.stringify(profile.body));
    for (let i = 0; i < 20 && await api.stored('guards', AUTO_ID); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(await api.stored('guards', AUTO_ID), undefined, 'deleted when its owner signed in');

    // A code that is still valid is never deleted by a sign-in.
    assert.equal((await api.request('ramesh@aangan.in', 'guard')).status, 200);
    api.advance(6 * 1000); // past the 5-second membership cache
    assert.equal((await api.call('/api/guards?email=ramesh%40aangan.in', { method: 'GET', token: firebaseToken('uid-ramesh') })).status, 200);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(await api.stored('guards', AUTO_ID));
});

test('only the newest code works: a resend waits 30 seconds, replaces the old code, and five wrong codes cancel it', async t => {
    const api = await startApi(t);

    const first = await api.request('ramesh@aangan.in', 'guard');
    const firstCode = api.lastCode();
    const tooSoon = await api.request('ramesh@aangan.in', 'guard');
    assert.equal(tooSoon.status, 429);
    assert.equal(tooSoon.body.code, 'otp-recently-sent');
    assert.equal(tooSoon.body.retryAfterSeconds, 30);
    assert.equal(api.outbox.sent.length, 1, 'no second email');

    api.advance(31 * 1000);
    const second = await api.request('ramesh@aangan.in', 'guard');
    assert.equal(second.status, 200);
    const secondCode = api.lastCode();
    assert.equal(api.outbox.sent.length, 2);
    const replaced = await api.verify(first.body.challenge, firstCode);
    assert.equal(replaced.status, 410);
    assert.equal(replaced.body.code, 'otp-replaced', 'the first code no longer works');

    for (let left = 4; left >= 1; left -= 1) {
        const wrong = await api.verify(second.body.challenge, otherCode(secondCode));
        assert.equal(wrong.body.attemptsLeft, left);
    }
    const locked = await api.verify(second.body.challenge, otherCode(secondCode));
    assert.equal(locked.status, 429);
    assert.equal(locked.body.code, 'otp-too-many-attempts');
    assert.equal(await api.stored('guards', AUTO_ID), undefined, 'five wrong codes delete the code');
    assert.equal((await api.verify(second.body.challenge, secondCode)).body.code, 'otp-replaced', 'the right code is too late now');

    // Closing the dialog deletes the code it asked for, never a newer one.
    const third = await api.request('ramesh@aangan.in', 'guard');
    assert.equal(third.status, 200);
    assert.deepEqual((await api.cancel(second.body.challenge)).body, { success: true, deleted: false });
    assert.ok(await api.stored('guards', AUTO_ID), 'an old dialog cannot delete the newer code');
    assert.deepEqual((await api.cancel(third.body.challenge)).body, { success: true, deleted: true });
    assert.equal(await api.stored('guards', AUTO_ID), undefined);
    assert.deepEqual((await api.cancel('not-a-challenge')).body, { success: true, deleted: false });
});

test('the reset tokens are not sign-in tokens and cannot be swapped for each other', async t => {
    const api = await startApi(t);
    const sent = await api.request('ramesh@aangan.in', 'guard');
    const code = api.lastCode();

    assert.equal((await api.complete(sent.body.challenge, 'a-new-password-1')).body.code, 'reset-session-invalid', 'a code request is not a verified reset');
    assert.equal((await api.verify('forged.token.value', code)).body.code, 'reset-session-invalid');
    const matched = await api.verify(sent.body.challenge, code);
    assert.equal(matched.status, 200);
    assert.equal((await api.verify(matched.body.resetToken, code)).body.code, 'reset-session-invalid');

    for (const token of [sent.body.challenge, matched.body.resetToken]) {
        const directory = await api.call('/api/guards?email=ramesh%40aangan.in', { method: 'GET', token });
        assert.equal(directory.status, 401, 'never accepted as an API session');
    }

    // The reset expires after 10 minutes.
    api.advance(10 * 60 * 1000 + 1000);
    assert.equal((await api.complete(matched.body.resetToken, 'a-new-password-1')).body.code, 'reset-session-invalid');
    assert.equal(api.users.get('uid-ramesh').password, 'old-password');
});

test('without a mailbox the server says codes cannot be emailed yet, and a failed email leaves no code behind', async t => {
    const off = await startApi(t, { mail: false });
    const reply = await off.request('ramesh@aangan.in', 'guard');
    assert.equal(reply.status, 503);
    assert.equal(reply.body.code, 'reset-email-not-configured');
    assert.deepEqual(await codesOnFile(off.db), []);
    assert.ok(off.logs.some(([, line]) => /No SMTP mailbox is configured/.test(line)), 'the server logs why at start-up');
    const health = await off.call('/api/health', { method: 'GET' });
    assert.equal(health.body.passwordResetEmail, false);
});

test('a mailbox that refuses to send leaves no code behind and is logged without the code', async t => {
    const api = await startApi(t);
    assert.equal((await api.call('/api/health', { method: 'GET' })).body.passwordResetEmail, true);
    api.outbox.fail = true;
    const reply = await api.request('ramesh@aangan.in', 'guard');
    assert.equal(reply.status, 503);
    assert.equal(reply.body.code, 'otp-email-failed');
    assert.deepEqual(await codesOnFile(api.db), [], 'the unsent code was deleted');
    const line = api.logs.find(([, text]) => /Emailing the code/.test(text));
    assert.ok(line, 'the failure is logged');
    assert.match(line[1], /535/);

    // Once mail works again, a new code is sent at once (no 30-second wait).
    api.outbox.fail = false;
    assert.equal((await api.request('ramesh@aangan.in', 'guard')).status, 200);
});
