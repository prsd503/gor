'use strict';
// Choosing a flat - on the Add vehicle page, in the admin's flat search, and in
// the registration itself - asks only for the chosen society's vehicles of
// that flat, not for every society's vehicles that share the flat number.
// The bulk import now writes the `flatLower` key those lookups use, and the
// one-off migration ("Speed up reads") repairs imported vehicles without it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalStore } = require('../server/lib/local-store');

const silent = () => ({ log() {}, warn() {}, error() {}, info() {} });
const SOCIETIES = ['Aangan', 'Bloom', 'Cedar Court', 'Delta', 'Elm Park', 'Fern Villa', 'Galaxy', 'Harmony', 'Ivy Homes', 'Jasmine'];
const idOf = name => name.toLowerCase().replace(/\s+/g, '-');
const plateOf = (societyIndex, n) => `GJ01AA${1000 + societyIndex * 10 + n}`;

// Ten societies with the same flat names. Every society has two two-wheelers
// in A-101 (Bloom only one), so A-101 holds 19 vehicles across the societies.
async function startApi(t, { migrated = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-flat-scope-'));
    const file = path.join(dir, 'db.json');
    const seed = createLocalStore({ file, logger: silent() });
    for (const [index, name] of SOCIETIES.entries()) {
        const id = idOf(name);
        await seed.collection('societies').doc(id).set({ name, flatList: ['A-101', 'A-102'], max2Wheeler: 2, max4Wheeler: 1 });
        if (migrated) await seed.collection('societyFlags').doc(id).set({ legacyVehiclesMigrated: true, legacyAdminsMigrated: true });
        for (let n = 1; n <= (id === 'bloom' ? 1 : 2); n += 1) {
            await seed.collection('vehicles').doc(`${id}-${n}`).set({
                societyId: id, societyName: name, flatNumber: 'A-101', flatLower: 'a-101',
                vehicleNumber: plateOf(index, n), vehicleType: '2-Wheeler', residentType: 'Owner',
                mobileNumber: '9876543210', deviceId: null
            });
        }
    }
    Object.assign(process.env, {
        ENV_FILE: path.join(dir, 'no-env'), JWT_SECRET: 'flat-lookup-scope-secret-'.repeat(2),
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
    const send = async (method, pathname, body, signedIn) => {
        const headers = { 'Content-Type': 'application/json' };
        if (signedIn) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    return {
        app,
        db: app.dataLayer.db,
        reads: () => app.dataLayer.counters.reads,
        get: pathname => send('GET', pathname),
        post: (pathname, body) => send('POST', pathname, body),
        adminGet: pathname => send('GET', pathname, null, true),
        adminPost: (pathname, body) => send('POST', pathname, body, true)
    };
}

// What the Add vehicle page asks when a flat is chosen.
const residentLookup = (api, societyId, flat, deviceId = 'dev-new') =>
    api.get(`/api/vehicles?societyId=${societyId}&flatNumber=${flat}&deviceId=${deviceId}`);
const summary = (flat, twoWheelers, fourWheelers) => [{
    flatNumber: flat, registrationSummary: true, totalRegisteredCount: twoWheelers + fourWheelers,
    registered2WheelerCount: twoWheelers, registered4WheelerCount: fourWheelers
}];
const register = (api, societyId, flat, plate, vehicleType, deviceId) => api.post('/api/vehicles', {
    societyId, flatNumber: flat, residentType: 'Owner', mobileNumber: '9876543210', deviceId,
    vehicles: [{ vehicleNumber: plate, vehicleType }]
});
const stored = async (api, plate) => (await api.db.collection('vehicles').where('vehicleNumber', '==', plate).get({ fresh: true }))
    .docs.map(doc => doc.data());

test('choosing a flat reads that society\'s vehicles of the flat, not every society\'s', async t => {
    const api = await startApi(t);
    // Warm up what every lookup shares (the society, its flags, this device's
    // link) with the other flat, so only the A-101 query itself is counted.
    assert.deepEqual((await residentLookup(api, 'aangan', 'A-102')).body, []);

    const before = api.reads();
    const res = await residentLookup(api, 'aangan', 'A-101');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, summary('A-101', 2, 0), 'Aangan\'s own two vehicles are counted, nobody else\'s');
    const reads = api.reads() - before;
    // Aangan's two vehicles. Asking every society for A-101 read all 19.
    assert.equal(reads, 2, `choosing A-101 read ${reads} documents`);
});

test('the admin\'s flat search reads only that society\'s vehicles of the flat', async t => {
    const api = await startApi(t);
    await api.adminGet('/api/vehicles?societyId=aangan&flatNumber=A-102');

    const before = api.reads();
    const res = await api.adminGet('/api/vehicles?societyId=aangan&flatNumber=A-101');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map(vehicle => vehicle.vehicleNumber).sort(), [plateOf(0, 1), plateOf(0, 2)]);
    const reads = api.reads() - before;
    assert.equal(reads, 2, `the admin's A-101 search read ${reads} documents`);
});

test('a registration counts only its own society\'s vehicles of the flat, and reads only those', async t => {
    const api = await startApi(t);
    // Aangan's A-101 already has its two two-wheelers (max2Wheeler 2).
    const full = await register(api, 'aangan', 'A-101', 'GJ01ZZ9001', '2-Wheeler', 'dev-a');
    assert.equal(full.status, 409);
    assert.equal(full.body.code, 'vehicle-limit-reached');

    // Bloom's A-101 has one: the 17 other A-101 vehicles in other societies
    // neither count against it nor get read.
    const before = api.reads();
    const added = await register(api, 'bloom', 'A-101', 'GJ01ZZ9002', '2-Wheeler', 'dev-b');
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const reads = api.reads() - before;
    // The society and its flags, then in the transaction the society, the
    // registration lock, Bloom's one A-101 vehicle, the device link and the
    // plate check. Asking every society for A-101 made it 25.
    assert.equal(reads, 7, `the registration read ${reads} documents`);

    const [vehicle] = await stored(api, 'GJ01ZZ9002');
    assert.equal(vehicle.societyId, 'bloom');
    assert.equal(vehicle.flatLower, 'a-101');
    // The next lookup sees it at once: the write dropped the cached flat query.
    const mine = await residentLookup(api, 'bloom', 'A-101', 'dev-b');
    assert.deepEqual(mine.body.map(row => row.vehicleNumber).sort(), [plateOf(1, 1), 'GJ01ZZ9002']);
});

test('a society not yet sped up still finds its older records', async t => {
    const api = await startApi(t, { migrated: false });
    // An old record: no society id, no flatLower, the flat in another case.
    await api.db.collection('vehicles').doc('legacy-1').set({
        societyName: 'Aangan', flatNumber: 'a-101', vehicleNumber: 'GJ01LG0001', vehicleType: '4-Wheeler', deviceId: null
    });
    const res = await residentLookup(api, 'aangan', 'A-101');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, summary('A-101', 2, 1));
    const blocked = await register(api, 'aangan', 'A-101', 'GJ01ZZ9003', '4-Wheeler', 'dev-new');
    assert.equal(blocked.status, 409, 'the old four-wheeler still fills the flat\'s one slot');
});

test('imported vehicles carry the flat key, so the flat lookups count them', async t => {
    const api = await startApi(t);
    const imported = await api.adminPost('/api/vehicles/import', {
        societyId: 'aangan',
        rows: [
            // A new vehicle, its flat typed in another case.
            { vehicleNumber: 'GJ01IM0001', flatNumber: 'a-102', vehicleType: '4-Wheeler' },
            // An existing vehicle (no device link) moved from A-101 to A-102.
            { vehicleNumber: plateOf(0, 1), flatNumber: 'A-102', vehicleType: '2-Wheeler' }
        ]
    });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal(imported.body.added, 1);
    assert.equal(imported.body.updated, 1);

    const [created] = await stored(api, 'GJ01IM0001');
    assert.equal(created.flatNumber, 'A-102');
    assert.equal(created.flatLower, 'a-102');
    const [moved] = await stored(api, plateOf(0, 1));
    assert.equal(moved.flatNumber, 'A-102');
    assert.equal(moved.flatLower, 'a-102', 'the moved vehicle no longer answers to its old flat');

    assert.deepEqual((await residentLookup(api, 'aangan', 'A-102')).body, summary('A-102', 1, 1));
    assert.deepEqual((await residentLookup(api, 'aangan', 'A-101')).body, summary('A-101', 1, 0));
    // The imported four-wheeler fills A-102's one four-wheeler slot.
    const blocked = await register(api, 'aangan', 'A-102', 'GJ01ZZ9004', '4-Wheeler', 'dev-new');
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'vehicle-limit-reached');
});

test('Speed up reads repairs imported vehicles that lack the flat key or carry an old one', async t => {
    const api = await startApi(t);
    // As an import made before this change left them.
    await api.db.collection('vehicles').doc('old-import').set({
        societyId: 'aangan', societyName: 'Aangan', flatNumber: 'A-102',
        vehicleNumber: 'GJ01OL0001', vehicleType: '4-Wheeler', deviceId: null
    });
    await api.db.collection('vehicles').doc('old-move').set({
        societyId: 'aangan', societyName: 'Aangan', flatNumber: 'A-102', flatLower: 'a-101',
        vehicleNumber: 'GJ01OL0002', vehicleType: '2-Wheeler', deviceId: null
    });
    assert.deepEqual((await residentLookup(api, 'aangan', 'A-102')).body, [], 'before the repair, A-102 looks empty');

    const repaired = await api.adminPost('/api/maintenance/migrate-society', { societyId: 'aangan' });
    assert.equal(repaired.status, 200, JSON.stringify(repaired.body));
    assert.equal(repaired.body.updated.vehicles, 2);
    assert.equal((await stored(api, 'GJ01OL0001'))[0].flatLower, 'a-102');
    assert.equal((await stored(api, 'GJ01OL0002'))[0].flatLower, 'a-102');

    assert.deepEqual((await residentLookup(api, 'aangan', 'A-102')).body, summary('A-102', 1, 1));
    assert.deepEqual((await residentLookup(api, 'aangan', 'A-101')).body, summary('A-101', 2, 0));
    // Running it again changes nothing.
    const again = await api.adminPost('/api/maintenance/migrate-society', { societyId: 'aangan' });
    assert.equal(again.body.updated.vehicles, 0);
});
