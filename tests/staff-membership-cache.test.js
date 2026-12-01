'use strict';
// Staff membership checks run on every staff request. A guard's check used to
// read the whole `admins` collection each time (to rule out an older admin
// record saved under a mixed-case key). An email is never both an admin and a
// guard, so a record keyed by the lowercase email now decides at once, and
// older records are searched only when neither collection has one. These tests
// pin what each check costs, and that revoking access is still quick.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalStore } = require('../server/lib/local-store');
const { createDbLayer } = require('../server/lib/db-layer');
const { createAuthorization } = require('../server/lib/authorization');

const silent = () => ({ log() {}, warn() {}, error() {}, info() {} });
const SECOND = 1000;
const MINUTE = 60 * SECOND;

async function setup(t, { cacheTtlMs = 60000 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-membership-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const raw = createLocalStore({ file: path.join(dir, 'db.json'), logger: silent() });
    await raw.collection('societies').doc('aangan').set({ name: 'Aangan' });
    await raw.collection('societies').doc('bloom').set({ name: 'Bloom' });
    // Ten admins across societies, all keyed by their lowercase email.
    await raw.collection('admins').doc('master@owl.test').set({ email: 'master@owl.test', uid: 'uid-master', isMaster: true });
    for (let i = 0; i < 9; i += 1) {
        await raw.collection('admins').doc(`admin${i}@owl.test`).set({ email: `admin${i}@owl.test`, uid: `uid-admin-${i}`, societyId: i % 2 ? 'bloom' : 'aangan' });
    }
    await raw.collection('guards').doc('ramesh@owl.test').set({ email: 'ramesh@owl.test', uid: 'uid-ramesh', name: 'Ramesh', societyId: 'aangan', society: 'Aangan' });
    // An older guard record, saved under the email exactly as it was first typed.
    await raw.collection('guards').doc('Suresh.Patel@Owl.test').set({ uid: 'uid-suresh', name: 'Suresh', society: 'Aangan' });

    let clock = 1_000_000;
    const layer = createDbLayer(raw, { ttlMs: cacheTtlMs, now: () => clock });
    const authorization = createAuthorization({ db: layer.db, authMode: 'firebase', now: () => clock });
    const user = (email, uid) => ({ email, uid, emailVerified: true });
    return {
        raw, layer, authorization, user,
        advance(ms) { clock += ms; },
        async readsFor(work) {
            const before = layer.counters.reads;
            const result = await work();
            return { result, reads: layer.counters.reads - before };
        }
    };
}

test("a guard's checks never read the admins collection", async t => {
    const env = await setup(t);
    const ramesh = env.user('ramesh@owl.test', 'uid-ramesh');

    // First check on a fresh server: admins/ramesh (missing), guards/ramesh
    // (found, so it decides) and the society. It used to read the 10 admin
    // records as well.
    const first = await env.readsFor(() => env.authorization.resolveMembership(ramesh));
    assert.equal(first.result.role, 'guard');
    assert.equal(first.result.societyId, 'aangan');
    assert.equal(first.reads, 3, 'admins/ramesh (missing), guards/ramesh and the society');

    // Six seconds later the membership TTL has passed: only the guard's own
    // record is read again (it used to be 2 + the whole admins collection).
    env.advance(6 * SECOND);
    const later = await env.readsFor(() => env.authorization.resolveMembership(ramesh));
    assert.equal(later.result.role, 'guard');
    assert.equal(later.reads, 1, 'only guards/ramesh is read again');

    // A minute on, the "no admin record" answer and the society are read again;
    // the admins collection never is.
    env.advance(MINUTE);
    const minuteLater = await env.readsFor(() => env.authorization.resolveMembership(ramesh));
    assert.equal(minuteLater.result.role, 'guard');
    assert.equal(minuteLater.reads, 3, 'admins/ramesh, guards/ramesh and the society');

    // The sign-in pre-check finds records the same way.
    const role = await env.readsFor(() => env.authorization.lookupStaffRole('Ramesh@Owl.test'));
    assert.equal(role.result, 'guard');
    assert.equal(role.reads, 0, 'answered from what the membership check just read');
});

test('the sign-in check costs one or two reads for staff; only an unknown email looks for older records', async t => {
    const env = await setup(t);
    assert.deepEqual(await env.readsFor(() => env.authorization.lookupStaffRole('admin3@owl.test')), { result: 'admin', reads: 1 });
    assert.deepEqual(await env.readsFor(() => env.authorization.lookupStaffRole('master@owl.test')), { result: 'master', reads: 1 });
    assert.deepEqual(await env.readsFor(() => env.authorization.lookupStaffRole('ramesh@owl.test')), { result: 'guard', reads: 2 });

    // An email that is neither: both direct reads miss, so older records are
    // searched (10 admin records, 2 guard records), once...
    const stranger = await env.readsFor(() => env.authorization.lookupStaffRole('nobody@owl.test'));
    assert.equal(stranger.result, null);
    assert.equal(stranger.reads, 1 + 1 + 10 + 2);
    // ...and the index of older records is reused for the next one.
    const another = await env.readsFor(() => env.authorization.lookupStaffRole('typo@owl.test'));
    assert.equal(another.result, null);
    assert.equal(another.reads, 2, 'only its two direct reads');
});

test('a record keyed by the lowercase email decides; older records are searched only when there is none', async t => {
    const env = await setup(t);
    // An older admin record saved under the email as first typed is still
    // found: neither collection has a record keyed by the lowercase email.
    await env.raw.collection('admins').doc('Old.Admin@Owl.test').set({ uid: 'uid-old-admin', societyId: 'bloom' });
    const oldAdmin = env.user('old.admin@owl.test', 'uid-old-admin');
    const found = await env.authorization.resolveMembership(oldAdmin);
    assert.equal(found.role, 'admin');
    assert.equal(found.societyId, 'bloom');
    assert.equal(await env.authorization.lookupStaffRole('OLD.ADMIN@owl.test'), 'admin');

    // The portal refuses a guard with an admin's email, so an email is never
    // both. Were a guard record keyed by the lowercase email added anyway (by
    // hand in the console), it would decide, without searching older records.
    await env.layer.db.collection('guards').doc('old.admin@owl.test').set({ email: 'old.admin@owl.test', uid: 'uid-old-admin', name: 'X', societyId: 'aangan' });
    assert.equal((await env.authorization.resolveMembership(oldAdmin)).role, 'guard');
    assert.equal(await env.authorization.lookupStaffRole('old.admin@owl.test'), 'guard');
});

test('hasAdminRecord finds any admin record for an email, including older and disabled ones', async t => {
    const env = await setup(t);
    await env.raw.collection('admins').doc('Old.Admin@Owl.test').set({ uid: 'uid-old-admin', societyId: 'bloom' });
    await env.raw.collection('admins').doc('off@owl.test').set({ email: 'off@owl.test', uid: 'uid-off', societyId: 'aangan', disabled: true });
    assert.equal(await env.authorization.hasAdminRecord('Admin3@Owl.test'), true);
    assert.equal(await env.authorization.hasAdminRecord('master@owl.test'), true);
    assert.equal(await env.authorization.hasAdminRecord('old.admin@owl.test'), true);
    assert.equal(await env.authorization.hasAdminRecord('off@owl.test'), true);
    assert.equal(await env.authorization.hasAdminRecord('ramesh@owl.test'), false);
    assert.equal(await env.authorization.hasAdminRecord('nobody@owl.test'), false);
});

test('an older guard record saved under a mixed-case email is still found, and revoking it is still quick', async t => {
    const env = await setup(t);
    const suresh = env.user('suresh.patel@owl.test', 'uid-suresh');

    const first = await env.authorization.resolveMembership(suresh);
    assert.equal(first.role, 'guard');
    assert.equal(first.membershipId, 'Suresh.Patel@Owl.test');
    assert.equal(await env.authorization.lookupStaffRole('suresh.patel@owl.test'), 'guard');

    // With the index reused, two documents are read again (the lowercase key,
    // still missing, and the older record itself), not the whole collection.
    env.advance(6 * SECOND);
    const later = await env.readsFor(() => env.authorization.resolveMembership(suresh));
    assert.equal(later.result.role, 'guard');
    assert.equal(later.reads, 2, 'guards/suresh.patel@owl.test (missing) and the older record');

    // Disabled by hand in the console (no API write, so no cache is cleared):
    // it stops working once the 5-second membership TTL passes.
    await env.raw.collection('guards').doc('Suresh.Patel@Owl.test').update({ disabled: true });
    env.advance(6 * SECOND);
    assert.equal(await env.authorization.resolveMembership(suresh), null);
    assert.equal(await env.authorization.lookupStaffRole('suresh.patel@owl.test'), null);

    // Deleted by hand: same.
    await env.raw.collection('guards').doc('Suresh.Patel@Owl.test').update({ disabled: false });
    env.advance(6 * SECOND);
    assert.equal((await env.authorization.resolveMembership(suresh)).role, 'guard');
    await env.raw.collection('guards').doc('Suresh.Patel@Owl.test').delete();
    env.advance(6 * SECOND);
    assert.equal(await env.authorization.resolveMembership(suresh), null);
});

test('records added through the portal count at once; hand-added older-keyed records within ten minutes', async t => {
    const env = await setup(t);
    const ramesh = env.user('ramesh@owl.test', 'uid-ramesh');
    assert.equal((await env.authorization.resolveMembership(ramesh)).role, 'guard');

    // Promoted to admin through the API (a write through the db layer): the
    // cached "no admin record" answer is dropped at once.
    await env.layer.db.collection('admins').doc('ramesh@owl.test').set({ email: 'ramesh@owl.test', uid: 'uid-ramesh', societyId: 'aangan' });
    assert.equal((await env.authorization.resolveMembership(ramesh)).role, 'admin');
    await env.layer.db.collection('admins').doc('ramesh@owl.test').delete();
    assert.equal((await env.authorization.resolveMembership(ramesh)).role, 'guard');

    // A new guard added by hand in the console under a mixed-case key, with no
    // API write, after the guards index was built (an older-keyed guard signed
    // in): found once the ten-minute index expires.
    assert.equal((await env.authorization.resolveMembership(env.user('suresh.patel@owl.test', 'uid-suresh'))).role, 'guard');
    await env.raw.collection('guards').doc('New.Guard@Owl.test').set({ uid: 'uid-new', name: 'New', societyId: 'aangan' });
    const newcomer = env.user('new.guard@owl.test', 'uid-new');
    assert.equal(await env.authorization.resolveMembership(newcomer), null);
    env.advance(10 * MINUTE + SECOND);
    assert.equal((await env.authorization.resolveMembership(newcomer)).role, 'guard');

    // A guard added through the API is found immediately, whatever its key.
    await env.layer.db.collection('guards').doc('Another.Guard@Owl.test').set({ uid: 'uid-another', name: 'Another', societyId: 'bloom' });
    assert.equal((await env.authorization.resolveMembership(env.user('another.guard@owl.test', 'uid-another'))).societyId, 'bloom');
});

test('with the read cache off, every check reads its documents again', async t => {
    const env = await setup(t, { cacheTtlMs: 0 });
    const ramesh = env.user('ramesh@owl.test', 'uid-ramesh');
    for (let i = 0; i < 2; i += 1) {
        const check = await env.readsFor(() => env.authorization.resolveMembership(ramesh));
        assert.equal(check.result.role, 'guard');
        assert.equal(check.reads, 3);
    }
    // ...so a record added by hand is seen on the next check.
    await env.raw.collection('guards').doc('New.Guard@Owl.test').set({ uid: 'uid-new', name: 'New', societyId: 'aangan' });
    assert.equal((await env.authorization.resolveMembership(env.user('new.guard@owl.test', 'uid-new'))).role, 'guard');
});

test('a missing document can be cached longer than a found one, and a write still clears it', async t => {
    const env = await setup(t);
    const missing = () => env.layer.db.collection('admins').doc('nobody@owl.test').get({ ttlMs: 5000, missTtlMs: 60000 });
    const found = () => env.layer.db.collection('admins').doc('admin0@owl.test').get({ ttlMs: 5000, missTtlMs: 60000 });
    assert.equal((await env.readsFor(missing)).reads, 1);
    assert.equal((await env.readsFor(found)).reads, 1);
    env.advance(30 * SECOND);
    assert.equal((await env.readsFor(missing)).reads, 0, 'the miss is still cached');
    assert.equal((await env.readsFor(found)).reads, 1, 'a found document keeps its 5 s TTL');
    await env.layer.db.collection('admins').doc('nobody@owl.test').set({ email: 'nobody@owl.test' });
    const after = await env.readsFor(missing);
    assert.equal(after.reads, 1);
    assert.equal(after.result.exists, true, 'the write dropped the cached miss');
});
