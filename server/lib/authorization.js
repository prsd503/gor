'use strict';

function normalize(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
}

function strings(value) {
    if (Array.isArray(value)) return value.filter(item => typeof item === 'string' && item.trim());
    if (typeof value === 'string' && value.trim()) return [value];
    return [];
}

// Membership records change rarely but are read on every staff request (and
// several times per request). A short cache makes repeat requests nearly free
// while keeping revocation bound to a few seconds. Reads that must observe a
// brand-new write pass `ttlMs: 0`.
const MEMBERSHIP_CACHE_MS = 5000;

// Staff records written by this API are keyed by the lowercase email, so one
// direct read finds them. Older records can sit under another key (the email as
// first typed, in mixed case, or an `email` field that differs from the key),
// and finding those needs the whole collection. That whole-collection read is
// kept as an index of such records only, and reused until this API writes to
// the collection or STAFF_INDEX_CACHE_MS passes. A reused index only names
// candidates: each is read again with the membership TTL, so disabling or
// deleting a record still takes effect within seconds. A record added by hand
// in the Firebase console under a non-lowercase key can take up to this long to
// be recognised; records added through the portals are found at once.
const STAFF_INDEX_CACHE_MS = 10 * 60 * 1000;

// "This email has no admin record" may be reused for a minute (the API's normal
// read-cache time), so a guard's requests do not each pay for a missing admin
// document. A found admin record keeps the short membership TTL, and adding an
// admin through the portal clears this at once.
const ADMIN_MISS_CACHE_MS = 60000;

// A society named by its display name (or an alias) instead of its document
// id. One read of the `societies` collection builds an index of names to ids,
// reused for an hour; the society itself is then read by id, and must still
// answer to the name, so its data is exactly as fresh as an id lookup. A name
// the index does not know, or that no longer matches, rebuilds the index at
// most once a minute, so a society added or renamed in the Firebase console is
// found within a minute, as before. (Only a name that a second society takes
// on by hand keeps pointing at the first one until the hour is up.)
const SOCIETY_NAMES_CACHE_MS = 60 * 60 * 1000;
const SOCIETY_NAMES_REBUILD_MS = 60000;

function createAuthorization(options) {
    const db = options.db;
    const authMode = options.authMode || 'firebase';
    const membershipTtlMs = options.membershipTtlMs !== undefined ? options.membershipTtlMs : MEMBERSHIP_CACHE_MS;
    const staffIndexTtlMs = options.staffIndexTtlMs !== undefined ? options.staffIndexTtlMs : STAFF_INDEX_CACHE_MS;
    const adminMissTtlMs = options.adminMissTtlMs !== undefined
        ? options.adminMissTtlMs
        : (membershipTtlMs > 0 ? ADMIN_MISS_CACHE_MS : 0);
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    if (!db) throw new Error('createAuthorization requires a database handle.');
    // Told about the record that signed a staff member in (the forgot-password
    // code deletes an expired code left on it). It can never change the answer.
    const onStaffRecord = typeof options.onStaffRecord === 'function' ? options.onStaffRecord : null;
    function noticeStaffRecord(collectionName, doc) {
        if (!onStaffRecord) return;
        try { onStaffRecord(collectionName, doc); } catch (_) { /* never affects authorization */ }
    }
    const societyNamesOption = options.societyNamesTtlMs !== undefined ? options.societyNamesTtlMs : SOCIETY_NAMES_CACHE_MS;
    // The name index is kept only while the read cache is on (as the staff
    // index); with it off, every lookup reads afresh, as before.
    const societiesVersion = () => (typeof db.collectionVersion === 'function' ? db.collectionVersion('societies') : null);
    const societyNamesTtl = () => (typeof db.collectionVersion === 'function' && societiesVersion() === null
        ? 0
        : societyNamesOption);

    // The direct, lowercase-email read of one staff record.
    function directRecord(collectionName, email) {
        const readOptions = { ttlMs: membershipTtlMs };
        if (collectionName === 'admins' && adminMissTtlMs > 0) readOptions.missTtlMs = adminMissTtlMs;
        return db.collection(collectionName).doc(email).get(readOptions);
    }

    // Records for `email` that the direct read cannot find (see
    // STAFF_INDEX_CACHE_MS). The index is per collection: email -> ids of the
    // records stored under some other key.
    const staffIndexes = new Map();
    async function otherKeyedRecords(collectionName, email) {
        const version = typeof db.collectionVersion === 'function' ? db.collectionVersion(collectionName) : null;
        const cached = staffIndexes.get(collectionName);
        if (cached && version !== null && cached.version === version && cached.expires > now()) {
            const ids = cached.byEmail.get(email) || [];
            const docs = await Promise.all(ids.map(id => db.collection(collectionName).doc(id).get({ ttlMs: membershipTtlMs })));
            return docs.filter(doc => doc.exists);
        }
        const snapshot = await db.collection(collectionName).get({ ttlMs: membershipTtlMs });
        const byEmail = new Map();
        const matches = [];
        snapshot.forEach(doc => {
            const data = doc.data() || {};
            const key = normalize(data.email || doc.id);
            if (!key || doc.id === key) return; // the direct read finds this one
            if (!byEmail.has(key)) byEmail.set(key, []);
            byEmail.get(key).push(doc.id);
            if (key === email) matches.push(doc);
        });
        // The version was taken before the read, so a write that lands while
        // the read is in flight makes the next lookup rebuild the index.
        if (staffIndexTtlMs > 0 && version !== null) {
            staffIndexes.set(collectionName, { version, expires: now() + staffIndexTtlMs, byEmail });
        }
        return matches;
    }

    // See SOCIETY_NAMES_CACHE_MS. Name (normalised) -> ids of the societies
    // that answer to it; more than one id means the name is ambiguous.
    let societyNames = null;
    async function societyNameIndex(rebuild) {
        const ttl = societyNamesTtl();
        const age = societyNames ? now() - societyNames.builtAt : Infinity;
        if (societyNames && !rebuild && age < ttl) return { index: societyNames, built: false };
        const version = societiesVersion();
        const snapshot = await db.collection('societies').get();
        const byName = new Map();
        const docs = new Map();
        snapshot.docs.forEach(doc => {
            docs.set(doc.id, doc);
            const data = doc.data() || {};
            for (const alias of [doc.id, data.name, ...strings(data.legacyNames), ...strings(data.aliases)]) {
                const key = normalize(alias);
                if (!key) continue;
                if (!byName.has(key)) byName.set(key, new Set());
                byName.get(key).add(doc.id);
            }
        });
        const index = { builtAt: now(), version, byName, docs };
        societyNames = ttl > 0 ? index : null;
        return { index, built: true };
    }

    // The societies read to build the index stand in for reads by id exactly
    // as long as that collection read would itself have come from the cache:
    // within the data layer's cache time, and only until the API writes to
    // `societies` (a guard taking a shift, say). The lookup that built the
    // index uses them in any case, as the old full-collection match did.
    function indexedSocietyDocs(index, built) {
        if (built) return index.docs;
        const cacheMs = typeof db.cacheTtlMs === 'number' ? db.cacheTtlMs : 0;
        if (index.version === null || index.version !== societiesVersion()) return null;
        return now() - index.builtAt < cacheMs ? index.docs : null;
    }

    async function resolveSociety(identifier) {
        const target = normalize(identifier);
        if (!target || target.length > 160 || target.includes('/')) return null;

        try {
            // A name is usually not a document id, so "no such document" is
            // remembered as long as the name index; a write to `societies`
            // through the API forgets it, and the index finds new ids anyway.
            const missTtlMs = societyNamesTtl();
            const direct = await db.collection('societies').doc(String(identifier).trim()).get(
                missTtlMs > 0 ? { missTtlMs } : undefined);
            if (direct.exists) return societyResult(direct.id, direct.data());
        } catch (_) {
            // A legacy display-name identifier is not a valid document path.
        }

        const fromIndex = async ({ index, built }) => {
            const ids = index.byName.get(target);
            if (!ids || ids.size !== 1) return null; // unknown, or ambiguous (fails closed)
            const [id] = ids;
            const docs = indexedSocietyDocs(index, built);
            if (docs) return societyResult(id, docs.get(id).data());
            const doc = await db.collection('societies').doc(id).get();
            if (!doc.exists) return null;
            const society = societyResult(doc.id, doc.data());
            // The index can be older than the document: the name must still match.
            return society.aliases.some(alias => normalize(alias) === target) ? society : null;
        };
        const first = await societyNameIndex(false);
        const found = await fromIndex(first);
        // A just-built index is final; an older one is rebuilt at most once a
        // minute when it does not know the name (new or renamed society).
        if (found || first.built || now() - first.index.builtAt < SOCIETY_NAMES_REBUILD_MS) return found;
        return fromIndex(await societyNameIndex(true));
    }

    function societyResult(id, rawData) {
        const data = rawData || {};
        const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : id;
        return {
            id,
            name,
            data,
            aliases: [...new Set([id, name, ...strings(data.legacyNames), ...strings(data.aliases)].map(s => s.trim()).filter(Boolean))]
        };
    }

    function identityMatches(doc, email, uid) {
        const data = doc.data() || {};
        const recordEmail = normalize(data.email || doc.id);
        if (!email || recordEmail !== email) return false;
        const boundUid = data.uid || data.userId || data.firebaseUid || null;
        return !boundUid || String(boundUid) === String(uid || '');
    }

    // The staff records for one email. An email is never both an admin and a
    // guard (POST /api/guards refuses an admin's email), so the first record
    // found decides and the other collection is not searched:
    //   1. admins/{email}, then guards/{email}: one document read each;
    //   2. only when neither exists, older records saved under another key
    //      (the email as first typed, in mixed case), admins first.
    // So a guard's checks never read the admins collection, and nobody whose
    // record is keyed by the lowercase email causes a collection read.
    // `accept` filters records (identity binding for the membership check).
    async function staffRecords(email, accept) {
        const direct = async collectionName => {
            try {
                const doc = await directRecord(collectionName, email);
                return doc.exists && accept(doc) ? [doc] : [];
            } catch (_) {
                return []; // Continue through the compatibility lookup.
            }
        };
        const admins = await direct('admins');
        if (admins.length) return { admins, guards: [] };
        const guards = await direct('guards');
        if (guards.length) return { admins: [], guards };
        const olderAdmins = (await otherKeyedRecords('admins', email)).filter(accept);
        if (olderAdmins.length) return { admins: olderAdmins, guards: [] };
        return { admins: [], guards: (await otherKeyedRecords('guards', email)).filter(accept) };
    }

    // Does any admin record (active or not) use this email? A write-path check,
    // so the direct read is never served from the cache.
    async function hasAdminRecord(rawEmail) {
        const email = normalize(rawEmail);
        if (!email) return false;
        const direct = await db.collection('admins').doc(email).get({ fresh: true });
        if (direct.exists) return true;
        return (await otherKeyedRecords('admins', email)).length > 0;
    }

    async function resolveMembership(user) {
        if (!user) return null;

        // This development-only identity is minted only by AUTH_MODE=local,
        // which the server refuses to start in production.
        if (authMode === 'local' && user.type === 'backend_jwt' &&
            user.claims && user.claims.authVersion === 2 && user.claims.role === 'admin' &&
            String(user.uid || '').startsWith('local:')) {
            return { role: 'master', uid: user.uid, email: normalize(user.email), societyId: null, local: true };
        }

        // Membership is bound to a verified Firebase email; when the record has
        // a UID field it must also match. Never authorize from client role claims.
        if (user.emailVerified !== true) return null;
        const email = normalize(user.email);
        if (!email || !user.uid) return null;

        const { admins, guards } = await staffRecords(email, doc => identityMatches(doc, email, user.uid));
        const master = admins.find(doc => {
            const data = doc.data() || {};
            return data.isMaster === true && data.disabled !== true && data.active !== false;
        });
        if (master) {
            const data = master.data() || {};
            const reference = data.societyId || data.society || data.societyName;
            const society = reference ? await resolveSociety(reference) : null;
            noticeStaffRecord('admins', master);
            return {
                role: 'master', uid: user.uid, email, membershipId: master.id,
                societyId: society ? society.id : null,
                societyName: society ? society.name : ''
            };
        }

        if (admins.length > 1) return null; // Ambiguous legacy memberships fail closed.
        if (admins.length === 1) {
            const record = admins[0];
            const data = record.data() || {};
            if (data.disabled === true || data.active === false) return null;
            const society = await resolveSociety(data.societyId || data.society || data.societyName);
            if (!society) return null;
            noticeStaffRecord('admins', record);
            return { role: 'admin', uid: user.uid, email, membershipId: record.id, societyId: society.id, societyName: society.name };
        }

        if (guards.length !== 1) return null;
        const record = guards[0];
        const data = record.data() || {};
        if (data.disabled === true || data.active === false) return null;
        const society = await resolveSociety(data.societyId || data.society || data.societyName);
        if (!society) return null;
        noticeStaffRecord('guards', record);
        return { role: 'guard', uid: user.uid, email, membershipId: record.id, societyId: society.id, societyName: society.name };
    }

    // The record that gives an address its staff role, as
    // { role: 'master' | 'admin' | 'guard', collection, doc }, or null. Used by
    // the sign-in pre-check (lookupStaffRole below) and by forgot password,
    // which saves its code on this record. This is look-up only: it proves
    // nothing, and the token-backed resolveMembership() above stays the real
    // gate after sign-in. Records that are disabled or inactive never count,
    // and an email with ambiguous legacy admin records fails closed. It finds
    // records the same way as the membership check (staffRecords), so the two
    // always agree.
    async function findStaffRecord(rawEmail) {
        const email = normalize(rawEmail);
        if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;

        const records = await staffRecords(email, () => true);
        const active = docs => docs.filter(doc => {
            const data = doc.data() || {};
            return data.disabled !== true && data.active !== false;
        });

        const admins = active(records.admins);
        const master = admins.find(doc => (doc.data() || {}).isMaster === true);
        if (master) return { role: 'master', collection: 'admins', doc: master };
        if (admins.length === 1) return { role: 'admin', collection: 'admins', doc: admins[0] };
        if (admins.length > 1) return null;

        const guards = active(records.guards);
        return guards.length === 1 ? { role: 'guard', collection: 'guards', doc: guards[0] } : null;
    }

    // Which staff role does an address have? Used by the sign-in pages to reject
    // a non-admin / non-guard email before the password is even attempted.
    async function lookupStaffRole(rawEmail) {
        const found = await findStaffRecord(rawEmail);
        return found ? found.role : null;
    }

    function getMembership(req) {
        if (!req._membershipPromise) req._membershipPromise = resolveMembership(req.user);
        return req._membershipPromise;
    }

    function reject(res, status, code, error) {
        return res.status(status).json({ error, code });
    }

    function requireStaff(req, res, next) {
        if (!req.user) return reject(res, 401, 'auth-required', 'Authentication is required.');
        return getMembership(req).then(membership => {
            if (!membership) return reject(res, 403, 'staff-membership-required', 'An active, verified staff membership is required.');
            req.membership = membership;
            return next();
        }).catch(() => reject(res, 503, 'authorization-unavailable', 'Authorization could not be verified.'));
    }

    function requireMaster(req, res, next) {
        return requireStaff(req, res, () => {
            if (req.membership.role !== 'master') return reject(res, 403, 'master-admin-required', 'Master administrator privileges are required.');
            return next();
        });
    }

    function requireSociety(allowedRoles, identifier) {
        return async (req, res, next) => {
            if (!req.user) return reject(res, 401, 'auth-required', 'Authentication is required.');
            try {
                const membership = await getMembership(req);
                if (!membership) return reject(res, 403, 'staff-membership-required', 'An active, verified staff membership is required.');
                if (membership.role !== 'master' && !allowedRoles.includes(membership.role)) {
                    return reject(res, 403, 'role-forbidden', 'This operation is not allowed for your staff role.');
                }
                const requested = typeof identifier === 'function' ? identifier(req) : identifier;
                if (requested === undefined || requested === null || String(requested).trim() === '') {
                    return reject(res, 400, 'society-required', 'A society identifier is required.');
                }
                const society = await resolveSociety(requested);
                if (!society) return reject(res, 404, 'society-not-found', 'Society not found.');
                if (membership.role !== 'master' && membership.societyId !== society.id) {
                    return reject(res, 403, 'society-scope-forbidden', 'Your staff account is not assigned to this society.');
                }
                req.membership = membership;
                req.authorizedSociety = society;
                return next();
            } catch (_) {
                return reject(res, 503, 'authorization-unavailable', 'Authorization could not be verified.');
            }
        };
    }

    return { resolveSociety, resolveMembership, findStaffRecord, lookupStaffRole, hasAdminRecord, requireStaff, requireMaster, requireSociety };
}

module.exports = { createAuthorization, normalize };
