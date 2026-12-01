'use strict';
// What a guard's session costs in Firestore reads, measured on the real API
// with the production read cache (60 s) and the same requests the guard portal
// makes. Before this change, signing in cost 23 reads here (sign-in check 11,
// own record 12) and every search after the 5-second membership cache 19,
// mostly from reading every admin record and every society on each request.
// Now a guard's record decides at once (an email is never both an admin and a
// guard), so no step reads the admins collection.
const test = require('node:test');
const assert = require('node:assert/strict');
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

async function startApi(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-guard-reads-'));
    const db = createLocalStore({ file: path.join(dir, 'db.json'), logger: silent() });
    // Five societies, nine admin records, eight guards (four in Aangan), forty vehicles.
    for (const [id, name] of [['aangan', 'Aangan'], ['bloom', 'Bloom'], ['cedar', 'Cedar'], ['delta', 'Delta'], ['Guest', 'Guest']]) {
        await db.collection('societies').doc(id).set({ name, flatList: ['A-101', 'A-102'] });
    }
    await db.collection('admins').doc('master@owl.test').set({ email: 'master@owl.test', uid: 'uid-master', isMaster: true });
    for (let i = 0; i < 8; i += 1) {
        await db.collection('admins').doc(`admin${i}@owl.test`).set({ email: `admin${i}@owl.test`, uid: `uid-admin-${i}`, societyId: ['aangan', 'bloom', 'cedar', 'delta'][i % 4] });
    }
    for (let i = 0; i < 8; i += 1) {
        const societyId = i < 4 ? 'aangan' : 'bloom';
        const email = i === 0 ? 'ramesh@owl.test' : `guard${i}@owl.test`;
        await db.collection('guards').doc(email).set({
            email, uid: i === 0 ? 'uid-ramesh' : `uid-guard-${i}`, name: i === 0 ? 'Ramesh' : `Guard ${i}`, name_lower: i === 0 ? 'ramesh' : `guard ${i}`,
            phone: `90000000${10 + i}`, societyId, society: societyId === 'aangan' ? 'Aangan' : 'Bloom'
        });
    }
    for (let i = 0; i < 40; i += 1) {
        await db.collection('vehicles').doc(`v${i}`).set({
            societyId: 'aangan', societyName: 'Aangan', flatNumber: i % 2 ? 'A-101' : 'A-102', flatLower: i % 2 ? 'a-101' : 'a-102',
            vehicleNumber: `GJ01AB${1000 + i}`, vehicleType: '2-Wheeler', mobileNumber: '9876543210'
        });
    }
    // An older guard record in Bloom, saved under the email as first typed and
    // naming its society only by name.
    await db.collection('guards').doc('Suresh.Patel@Owl.test').set({ uid: 'uid-suresh', name: 'Suresh', phone: '9000000099', society: 'Bloom' });
    // The master has run "Speed up reads" for Aangan, as recommended.
    await db.collection('societyFlags').doc('aangan').set({ legacyVehiclesMigrated: true, legacyGuardsMigrated: true });

    Object.assign(process.env, {
        ENV_FILE: path.join(dir, 'no-env'), JWT_SECRET: 'guard-reads-secret-'.repeat(3), NODE_ENV: 'development',
        DATA_BACKEND: 'firestore', AUTH_MODE: 'firebase', FIREBASE_PROJECT_ID: 'finder-owl',
        APP_CHECK_MODE: 'off', QUOTA_ACTION: 'off', QUOTA_SOURCE: 'local', SERVE_STATIC: '0',
        ENABLE_CRON: '0', QUOTA_STATE_FILE: '', TUNNEL_PREVIEW: '0', READ_CACHE_TTL_MS: '60000'
    });
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.SERVICE_ACCOUNT_JSON;
    const identities = {
        [firebaseToken('uid-ramesh')]: { uid: 'uid-ramesh', email: 'ramesh@owl.test', email_verified: true },
        [firebaseToken('uid-suresh')]: { uid: 'uid-suresh', email: 'suresh.patel@owl.test', email_verified: true },
        [firebaseToken('uid-admin-0')]: { uid: 'uid-admin-0', email: 'admin0@owl.test', email_verified: true }
    };

    // The cache and the membership index both read Date.now(); shifting it lets
    // the test step past the 5-second and 1-minute windows.
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    t.after(() => { Date.now = realNow; });

    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function (name, ...args) {
        if (name === 'firebase-admin/app') return { initializeApp: () => ({}), applicationDefault: () => ({ getAccessToken: async () => ({ access_token: 'mock-only' }) }) };
        if (name === 'firebase-admin/firestore') return { getFirestore: () => db, FieldValue: createFieldValue() };
        if (name === 'firebase-admin/auth') return {
            getAuth: () => ({
                verifyIdToken: async idToken => {
                    if (!identities[idToken]) throw new Error('invalid mocked ID token');
                    return identities[idToken];
                }
            })
        };
        return originalLoad.call(this, name, ...args);
    };
    for (const key of Object.keys(require.cache)) {
        if (key.includes(`${path.sep}server${path.sep}`)) delete require.cache[key];
    }
    const app = require('../server/index');
    const server = app.listen(0, '0.0.0.0');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => {
        app.quota.close();
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        Module._load = originalLoad;
        for (const key of Object.keys(require.cache)) {
            if (key.includes(`${path.sep}server${path.sep}`)) delete require.cache[key];
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const headersFor = uid => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${firebaseToken(uid)}` });
    return {
        db,
        advance(ms) { offset += ms; },
        // Reads one request costs, and its reply.
        async measure(pathname, { method = 'GET', body, signedIn = true, as = 'uid-ramesh' } = {}) {
            const before = app.dataLayer.counters.reads;
            const res = await fetch(base + pathname, {
                method,
                headers: signedIn ? headersFor(as) : { 'Content-Type': 'application/json' },
                ...(body ? { body: JSON.stringify(body) } : {})
            });
            const reply = await res.json().catch(() => null);
            return { status: res.status, body: reply, reads: app.dataLayer.counters.reads - before };
        }
    };
}

test("a guard's session reads a few documents per step, not every admin and every society", async t => {
    const api = await startApi(t);

    // Sign-in check (before the password is sent): admins/ramesh (missing) and
    // guards/ramesh. It used to read all 9 admin records too.
    const role = await api.measure('/api/auth/staff-role', { method: 'POST', body: { email: 'ramesh@owl.test' }, signedIn: false });
    assert.equal(role.body.role, 'guard');
    assert.ok(role.reads <= 2, `sign-in check cost ${role.reads}`);

    // Own record: answered from the membership check, plus the society by id.
    const profile = await api.measure('/api/guards?email=ramesh%40owl.test');
    assert.equal(profile.status, 200);
    assert.deepEqual(profile.body.map(guard => [guard.name, guard.society, guard.societyId]), [['Ramesh', 'Aangan', 'aangan']]);
    assert.ok(profile.reads <= 1, `own record cost ${profile.reads}`);

    // A search right after signing in: one targeted lookup.
    const search = await api.measure('/api/vehicles?societyId=aangan&vehicleNumber=GJ01AB1005');
    assert.equal(search.body.length, 1);
    assert.equal(search.body[0].mobileNumber, '9876543210', 'a guard sees the contact number');
    assert.ok(search.reads <= 1, `search cost ${search.reads}`);

    // Opening Start your shift: the society's four guards and its flags.
    const list = await api.measure('/api/guards?societyId=aangan');
    assert.deepEqual(list.body.map(guard => guard.name).sort(), ['Guard 1', 'Guard 2', 'Guard 3', 'Ramesh']);
    assert.ok(list.reads <= 4 + 1, `guard list cost ${list.reads}`);

    const activate = await api.measure('/api/societies/aangan/active-guard', { method: 'PATCH', body: { activeGuardName: 'Guard 2', activeGuardPhone: '9000000012' } });
    assert.equal(activate.status, 200, JSON.stringify(activate.body));
    assert.ok(activate.reads <= 1, `activation cost ${activate.reads}`);

    // Later in the shift. Six seconds on (membership TTL passed): the guard's
    // own record, the society (its cache was cleared by the activation), and
    // the vehicle. This used to include all 9 admin records and all 5 societies.
    api.advance(6000);
    const later = await api.measure('/api/vehicles?societyId=aangan&vehicleNumber=GJ01AB1007');
    assert.equal(later.body.length, 1);
    assert.ok(later.reads <= 3, `a search 6 s later cost ${later.reads}`);

    // A minute on: also the "no admin record" answer, but still no collection.
    api.advance(60000);
    const minuteLater = await api.measure('/api/vehicles?societyId=aangan&vehicleNumber=GJ01AB1009');
    assert.equal(minuteLater.body.length, 1);
    assert.ok(minuteLater.reads <= 4, `a search a minute later cost ${minuteLater.reads}`);
    t.diagnostic(`reads: sign-in check ${role.reads}, own record ${profile.reads}, search ${search.reads}, guard list ${list.reads}, activate ${activate.reads}, search +6 s ${later.reads}, search +1 min ${minuteLater.reads}`);
});

test('a guard whose record was saved under a mixed-case email still signs in and gets their own record', async t => {
    const api = await startApi(t);
    const role = await api.measure('/api/auth/staff-role', { method: 'POST', body: { email: 'Suresh.Patel@owl.test' }, signedIn: false });
    assert.equal(role.body.role, 'guard');
    const own = await api.measure('/api/guards?email=suresh.patel%40owl.test', { as: 'uid-suresh' });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual(own.body.map(guard => [guard.id, guard.name, guard.society, guard.societyId]),
        [['Suresh.Patel@Owl.test', 'Suresh', 'Bloom', 'bloom']]);
    // ...and only for themselves.
    const other = await api.measure('/api/guards?email=ramesh%40owl.test', { as: 'uid-suresh' });
    assert.equal(other.status, 403);
    const list = await api.measure('/api/guards?societyId=bloom', { as: 'uid-suresh' });
    assert.deepEqual(list.body.map(guard => guard.name).sort(), ['Guard 4', 'Guard 5', 'Guard 6', 'Guard 7', 'Suresh']);
    const elsewhere = await api.measure('/api/guards?societyId=aangan', { as: 'uid-suresh' });
    assert.equal(elsewhere.status, 403, 'not another society');
});

test("saving a guard with an admin's email is refused; other guards save as before", async t => {
    const api = await startApi(t);
    // An older admin record, saved under the email as first typed.
    await api.db.collection('admins').doc('Old.Admin@Owl.test').set({ uid: 'uid-old-admin', societyId: 'bloom' });
    const save = email => api.measure('/api/guards', {
        method: 'POST', as: 'uid-admin-0',
        body: { society: 'aangan', email, name: 'New Guard', phone: '9000000050' }
    });
    for (const email of ['admin1@owl.test', 'Master@Owl.test', 'old.admin@owl.test']) {
        const refused = await save(email);
        assert.equal(refused.status, 409, `${email}: ${JSON.stringify(refused.body)}`);
        assert.equal(refused.body.code, 'email-is-admin');
        assert.match(refused.body.error, /belongs to a society admin/);
    }
    const saved = await save('new.guard@owl.test');
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const role = await api.measure('/api/auth/staff-role', { method: 'POST', body: { email: 'new.guard@owl.test' }, signedIn: false });
    assert.equal(role.body.role, 'guard', 'the new guard can sign in at once');
});
