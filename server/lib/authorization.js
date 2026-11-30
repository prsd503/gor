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

    async function resolveSociety(identifier) {
        const target = normalize(identifier);
        if (!target || target.length > 160 || target.includes('/')) return null;

        try {
            const direct = await db.collection('societies').doc(String(identifier).trim()).get();
            if (direct.exists) return societyResult(direct.id, direct.data());
        } catch (_) {
            // A legacy display-name identifier is not a valid document path.
        }

        const snapshot = await db.collection('societies').get();
        const matches = snapshot.docs.filter(doc => {
            const data = doc.data() || {};
            const aliases = [doc.id, data.name, ...strings(data.legacyNames), ...strings(data.aliases)];
            return aliases.some(alias => normalize(alias) === target);
        });
        if (matches.length !== 1) return null;
        return societyResult(matches[0].id, matches[0].data());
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
            return { role: 'admin', uid: user.uid, email, membershipId: record.id, societyId: society.id, societyName: society.name };
        }

        if (guards.length !== 1) return null;
        const record = guards[0];
        const data = record.data() || {};
        if (data.disabled === true || data.active === false) return null;
        const society = await resolveSociety(data.societyId || data.society || data.societyName);
        if (!society) return null;
        return { role: 'guard', uid: user.uid, email, membershipId: record.id, societyId: society.id, societyName: society.name };
    }

    // Which staff role does an address have? Used by the sign-in pages to reject
    // a non-admin / non-guard email before the password is even attempted.
    // This is look-up only: it proves nothing, and the token-backed
    // resolveMembership() above stays the real gate after sign-in. Records that
    // are disabled or inactive never count, and an email with ambiguous legacy
    // admin records fails closed. It finds records the same way as the
    // membership check (staffRecords), so the two always agree.
    async function lookupStaffRole(rawEmail) {
        const email = normalize(rawEmail);
        if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;

        const records = await staffRecords(email, () => true);
        const active = docs => docs.filter(doc => {
            const data = doc.data() || {};
            return data.disabled !== true && data.active !== false;
        });

        const admins = active(records.admins);
        const master = admins.find(doc => (doc.data() || {}).isMaster === true);
        if (master) return 'master';
        if (admins.length === 1) return 'admin';
        if (admins.length > 1) return null;

        const guards = active(records.guards);
        return guards.length === 1 ? 'guard' : null;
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

    return { resolveSociety, resolveMembership, lookupStaffRole, hasAdminRecord, requireStaff, requireMaster, requireSociety };
}

module.exports = { createAuthorization, normalize };
