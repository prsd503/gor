'use strict';

/* Forgot password on the admin and guard sign-in pages: a 6-digit code is
 * emailed to the address, and a matching code unlocks "choose a new password".
 * This replaced Firebase's emailed reset link.
 *
 *   POST /api/auth/password-reset/request   { email, portal: 'admin' | 'guard' }
 *     The address must have an active record in `admins` (admin page) or
 *     `guards` (guard page), found the same way as the sign-in check, and a
 *     Firebase sign-in account. Otherwise no code is created and the reply
 *     says why ("No such email id exists." for an unknown address). The code
 *     is saved on that record as
 *         passwordResetOtp: { codeHash, challengeId, sentAt, expiresAt, attempts }
 *     and emailed. Only a keyed hash of the code is stored (HMAC with a key
 *     derived from JWT_SECRET), so the six digits cannot be read back from
 *     Firestore or a copy of it. The reply carries a signed `challenge` that
 *     names the record, so the later steps read one document, not a lookup.
 *   POST /api/auth/password-reset/verify    { challenge, otp }
 *     A matching, unexpired code is deleted at once (it works only once) and
 *     answered with a `resetToken` that allows one password change within
 *     10 minutes. Five wrong codes delete the code.
 *   POST /api/auth/password-reset/complete  { resetToken, password }
 *     Sets the password with the Admin SDK, marks the email verified (the code
 *     proved the address) and signs out every other session.
 *   POST /api/auth/password-reset/cancel    { challenge }
 *     Deletes the code that this challenge created, if it is still there. The
 *     page calls it when its 2-minute timer ends and when the dialog is closed.
 *
 * A code is valid for 2 minutes and is refused after that in every case. It is
 * deleted (nothing on Cloud Run runs on a timer, so these are the moments):
 *   - when it is used, when it expires on an open page, or when the dialog is closed;
 *   - when five wrong codes are tried, or a newer code is requested;
 *   - when anyone next asks for a code (expired codes in both collections);
 *   - when that person signs in (dropExpiredCode, from the membership check).
 * Firestore TTL policies cannot do this: they delete whole documents (here,
 * the staff record itself) and may run up to a day late.
 */

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

const FIELD = 'passwordResetOtp';
const CODE_TTL_MS = 2 * 60 * 1000;
const RESEND_AFTER_MS = 30 * 1000;
const MAX_ATTEMPTS = 5;
const RESET_WINDOW_MS = 10 * 60 * 1000;
// The challenge outlives its code so that "cancel" and "expired" still find
// the record after the 2 minutes are up.
const CHALLENGE_TTL_MS = CODE_TTL_MS + 10 * 60 * 1000;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const SWEEP_LIMIT = 25;
const TOKEN_AUDIENCE = 'owl-password-reset';
const COLLECTIONS = { admin: 'admins', guard: 'guards' };

const MESSAGES = {
    invalidEmail: 'Please enter a valid email id.',
    notRegistered: 'No such email id exists.',
    guardOnAdminPage: 'This email is registered as a guard, not a society admin. Use Forgot password on the Guard portal.',
    adminOnGuardPage: 'This email is registered as a society admin, not a guard. Use Forgot password on the Admin portal.',
    noAccount: 'This email is registered, but its sign-in account has not been created yet. Please contact the Owl Watcher team.',
    disabled: 'This sign-in account is disabled. Please contact the Owl Watcher team.',
    notConfigured: 'Password reset codes cannot be emailed yet: the server has no mailbox set up. Please contact the Owl Watcher team.',
    unavailable: 'Password reset is not available right now. Please try again later or contact the Owl Watcher team.',
    emailFailed: 'The code could not be emailed. Please try again in a minute.',
    challengeInvalid: 'This code request is no longer valid. Close this window and use Forgot password again.',
    otpFormat: 'Enter the 6-digit code from the email.',
    otpReplaced: 'This code no longer works: a newer code was sent, or it was already used. Use the newest code, or ask for a new one.',
    otpExpired: 'This code has expired: codes are valid for 2 minutes. Ask for a new code.',
    otpLocked: 'Too many wrong codes, so this code has been cancelled. Ask for a new code.',
    resetExpired: 'This password reset has expired. Close this window and use Forgot password again.',
    resetUsed: 'This password reset was already used. Sign in with your new password, or use Forgot password again.',
    passwordShort: `Use at least ${PASSWORD_MIN} characters for the new password.`,
    passwordLong: `Use at most ${PASSWORD_MAX} characters for the new password.`,
    passwordRejected: 'Firebase did not accept this password. Choose a longer or different one.'
};

function normalize(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
}

function validEmail(email) {
    return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Firestore hands back Timestamps, the local JSON store ISO strings.
function millis(value) {
    if (value === null || value === undefined) return NaN;
    if (typeof value === 'number') return value;
    if (value instanceof Date) return value.getTime();
    if (typeof value.toMillis === 'function') return value.toMillis();
    if (typeof value === 'string') return Date.parse(value);
    if (typeof value._seconds === 'number') return value._seconds * 1000 + Math.floor((value._nanoseconds || 0) / 1e6);
    return NaN;
}

function deriveKey(secret, purpose) {
    return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret)), Buffer.from('owl-watcher'), Buffer.from(purpose), 32));
}

function istTime(ms) {
    try {
        // ICU puts a narrow no-break space before "am"; plain text mails better.
        return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })
            .format(new Date(ms)).replace(/[\u202f\u00a0]/g, ' ') + ' IST';
    } catch (_) {
        return new Date(ms).toISOString().slice(11, 16) + ' UTC';
    }
}

function codeEmail({ to, code, expiresAt, portal }) {
    const page = portal === 'guard' ? 'Guard login' : 'Admin login';
    const until = istTime(expiresAt);
    const subject = 'Your Owl Watcher password reset code';
    const text = [
        'Hello,',
        '',
        `Your Owl Watcher password reset code is: ${code}`,
        '',
        `It is valid for 2 minutes, until ${until}. Enter it on the ${page} page to choose a new password. After 2 minutes the code stops working and is deleted, and you will need to ask for a new one.`,
        '',
        'If you did not ask to reset your password, ignore this email: your password stays the same.',
        '',
        'Owl Watcher'
    ].join('\n');
    const html = [
        '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1b1613;max-width:480px">',
        '<p>Hello,</p>',
        '<p>Your Owl Watcher password reset code is:</p>',
        `<p style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:16px 0;font-family:'Courier New',monospace">${code}</p>`,
        `<p>It is valid for <strong>2 minutes</strong>, until ${until}. Enter it on the ${page} page to choose a new password. After 2 minutes the code stops working and is deleted, and you will need to ask for a new one.</p>`,
        '<p style="color:#6b625b">If you did not ask to reset your password, ignore this email: your password stays the same.</p>',
        '<p>Owl Watcher</p>',
        '</div>'
    ].join('');
    return { to, subject, text, html };
}

function createPasswordReset(options = {}) {
    const { db, FieldValue, authorization, mailer } = options;
    if (!db || !FieldValue || !authorization || !mailer) throw new Error('createPasswordReset needs db, FieldValue, authorization and mailer.');
    if (!options.secret || String(options.secret).length < 32) throw new Error('createPasswordReset needs the JWT secret.');
    const getAuthAdmin = typeof options.getAuthAdmin === 'function' ? options.getAuthAdmin : null;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const logger = options.logger || console;
    const codeKey = deriveKey(options.secret, 'password-reset-code');
    // A separate key, so these tokens can never pass as API session tokens.
    const tokenKey = deriveKey(options.secret, 'password-reset-token');

    const reply = (status, body) => ({ status, body });
    const fail = (status, code, error, extra) => reply(status, { code, error, ...(extra || {}) });

    function hashCode(challengeId, code) {
        return crypto.createHmac('sha256', codeKey).update(`${challengeId}:${code}`).digest('hex');
    }

    function sameHash(left, right) {
        const a = Buffer.from(String(left || ''), 'utf8');
        const b = Buffer.from(String(right || ''), 'utf8');
        return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
    }

    function signToken(purpose, claims, ttlMs) {
        const iat = Math.floor(now() / 1000);
        return jwt.sign({ ...claims, purpose, iat, exp: iat + Math.round(ttlMs / 1000) }, tokenKey, {
            algorithm: 'HS256', audience: TOKEN_AUDIENCE
        });
    }

    function readToken(purpose, token) {
        if (typeof token !== 'string' || !token || token.length > 4096) return null;
        try {
            const claims = jwt.verify(token, tokenKey, {
                algorithms: ['HS256'], audience: TOKEN_AUDIENCE, clockTimestamp: Math.floor(now() / 1000)
            });
            if (!claims || claims.purpose !== purpose) return null;
            if (!Object.values(COLLECTIONS).includes(claims.col)) return null;
            if (typeof claims.rid !== 'string' || !claims.rid || claims.rid.includes('/') || claims.rid.length > 1500) return null;
            const email = normalize(claims.email);
            if (!validEmail(email)) return null;
            return { ...claims, email };
        } catch (_) {
            return null;
        }
    }

    function input(body) {
        return body && typeof body === 'object' ? body : {};
    }

    // The record still belongs to this address and still counts for sign-in.
    function recordUsable(snapshot, email) {
        if (!snapshot || !snapshot.exists) return false;
        const data = snapshot.data() || {};
        return normalize(data.email || snapshot.id) === email && data.disabled !== true && data.active !== false;
    }

    function authAdmin() {
        if (!getAuthAdmin) {
            const error = new Error('Firebase Authentication is off (AUTH_MODE=local).');
            error.code = 'owl/auth-mode-local';
            throw error;
        }
        return getAuthAdmin();
    }

    function authFailure(step, error) {
        const code = error && error.code;
        if (code === 'auth/user-not-found') return fail(404, 'no-sign-in-account', MESSAGES.noAccount);
        if (code === 'owl/auth-mode-local') {
            logger.warn('[password-reset] Password reset needs AUTH_MODE=firebase.');
        } else {
            logger.error(`[password-reset] Firebase Authentication ${step} failed (${code || (error && error.message) || 'unknown error'}). ` +
                'The runtime service account needs the "Firebase Authentication Admin" role (docs/password-reset.md).');
        }
        return fail(503, 'reset-unavailable', MESSAGES.unavailable);
    }

    // Deletes the code on `ref`: only the one this challenge created when
    // `challengeId` is given, and only an expired one when `onlyIfExpired`.
    function removeCode(ref, challengeId, onlyIfExpired) {
        return db.runTransaction(async tx => {
            const snapshot = await tx.get(ref);
            if (!snapshot.exists) return false;
            const current = (snapshot.data() || {})[FIELD];
            if (!current) return false;
            if (challengeId && current.challengeId !== challengeId) return false;
            if (onlyIfExpired && millis(current.expiresAt) > now()) return false;
            tx.update(ref, { [FIELD]: FieldValue.delete() });
            return true;
        });
    }

    // Expired codes anywhere in `admins` and `guards`. Each query reads only
    // the records that hold one (Firestore indexes map fields automatically),
    // so with nothing to delete it costs one read per collection. Never throws.
    async function sweepExpired() {
        let removed = 0;
        const cutoff = new Date(now());
        for (const collection of Object.values(COLLECTIONS)) {
            try {
                const snapshot = await db.collection(collection)
                    .where(`${FIELD}.expiresAt`, '<=', cutoff)
                    .limit(SWEEP_LIMIT)
                    .get({ fresh: true });
                for (const doc of snapshot.docs) {
                    if (await removeCode(db.collection(collection).doc(doc.id), null, true)) removed += 1;
                }
            } catch (error) {
                logger.warn(`[password-reset] Could not clear expired codes in ${collection}: ${error && error.message}`);
            }
        }
        return removed;
    }

    // Called by the membership check with the record that signed a staff
    // member in. Deletes an expired code left on it; a valid code stays (it
    // may be in use on another device). Costs nothing when there is no code.
    const pendingDrops = new Set();
    function dropExpiredCode(collection, doc) {
        if (!Object.values(COLLECTIONS).includes(collection) || !doc || typeof doc.data !== 'function') return;
        const current = (doc.data() || {})[FIELD];
        if (!current || millis(current.expiresAt) > now()) return;
        const key = `${collection}/${doc.id}`;
        if (pendingDrops.has(key)) return;
        pendingDrops.add(key);
        removeCode(db.collection(collection).doc(doc.id), null, true)
            .catch(error => logger.warn(`[password-reset] Could not delete an expired code: ${error && error.message}`))
            .finally(() => pendingDrops.delete(key));
    }

    async function request(body) {
        const data = input(body);
        const portal = normalize(data.portal);
        if (!COLLECTIONS[portal]) return fail(400, 'portal-required', 'portal must be "admin" or "guard".');
        const email = normalize(data.email);
        if (!validEmail(email)) return fail(400, 'invalid-email', MESSAGES.invalidEmail);
        if (!mailer.configured) return fail(503, 'reset-email-not-configured', MESSAGES.notConfigured);

        await sweepExpired();

        const found = await authorization.findStaffRecord(email);
        if (!found) return fail(404, 'email-not-registered', MESSAGES.notRegistered);
        const role = found.role === 'guard' ? 'guard' : 'admin';
        if (role !== portal) {
            return fail(409, 'wrong-portal', role === 'guard' ? MESSAGES.guardOnAdminPage : MESSAGES.adminOnGuardPage, { role });
        }

        let user;
        try {
            user = await authAdmin().getUserByEmail(email);
        } catch (error) {
            return authFailure('lookup', error);
        }
        if (user.disabled) return fail(403, 'account-disabled', MESSAGES.disabled);

        const collection = found.collection;
        const recordId = found.doc.id;
        const ref = db.collection(collection).doc(recordId);
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        const challengeId = crypto.randomBytes(16).toString('base64url');
        const sentAt = now();
        const expiresAt = sentAt + CODE_TTL_MS;
        const saved = await db.runTransaction(async tx => {
            const snapshot = await tx.get(ref);
            if (!recordUsable(snapshot, email)) return { gone: true };
            const current = (snapshot.data() || {})[FIELD];
            const previous = millis(current && current.sentAt);
            if (current && millis(current.expiresAt) > sentAt && sentAt - previous < RESEND_AFTER_MS) {
                return { waitSeconds: Math.max(1, Math.ceil((RESEND_AFTER_MS - (sentAt - previous)) / 1000)) };
            }
            // Replaces any earlier code: only the newest one works.
            tx.update(ref, {
                [FIELD]: {
                    codeHash: hashCode(challengeId, code),
                    challengeId,
                    sentAt: new Date(sentAt),
                    expiresAt: new Date(expiresAt),
                    attempts: 0
                }
            });
            return { saved: true };
        });
        if (saved.gone) return fail(404, 'email-not-registered', MESSAGES.notRegistered);
        if (saved.waitSeconds) {
            return fail(429, 'otp-recently-sent',
                `A code was emailed less than 30 seconds ago. Check your inbox and spam folder, or ask again in ${saved.waitSeconds} seconds.`,
                { retryAfterSeconds: saved.waitSeconds });
        }

        try {
            await mailer.send(codeEmail({ to: email, code, expiresAt, portal }));
        } catch (error) {
            logger.error(`[password-reset] Emailing the code for ${collection}/${recordId} failed: ${error && (error.responseCode || error.code || error.message)}`);
            // Leave no code behind that nobody received.
            await removeCode(ref, challengeId, false).catch(() => {});
            return fail(503, 'otp-email-failed', MESSAGES.emailFailed);
        }

        const challenge = signToken('code', { email, col: collection, rid: recordId, cid: challengeId }, CHALLENGE_TTL_MS);
        const at = now();
        return reply(200, {
            success: true,
            challenge,
            expiresInSeconds: Math.max(0, Math.floor((expiresAt - at) / 1000)),
            resendInSeconds: Math.max(0, Math.ceil((sentAt + RESEND_AFTER_MS - at) / 1000))
        });
    }

    async function verify(body) {
        const data = input(body);
        const claims = readToken('code', data.challenge);
        if (!claims) return fail(400, 'reset-session-invalid', MESSAGES.challengeInvalid);
        const code = String(data.otp == null ? '' : data.otp).replace(/\s+/g, '');
        if (!/^\d{6}$/.test(code)) return fail(400, 'otp-format', MESSAGES.otpFormat);

        const ref = db.collection(claims.col).doc(claims.rid);
        const outcome = await db.runTransaction(async tx => {
            const snapshot = await tx.get(ref);
            if (!recordUsable(snapshot, claims.email)) return { state: 'gone' };
            const current = (snapshot.data() || {})[FIELD];
            if (!current || current.challengeId !== claims.cid) return { state: 'replaced' };
            if (!(millis(current.expiresAt) > now())) {
                tx.update(ref, { [FIELD]: FieldValue.delete() });
                return { state: 'expired' };
            }
            if (!sameHash(hashCode(claims.cid, code), current.codeHash)) {
                const attempts = (Number(current.attempts) || 0) + 1;
                if (attempts >= MAX_ATTEMPTS) {
                    tx.update(ref, { [FIELD]: FieldValue.delete() });
                    return { state: 'locked' };
                }
                tx.update(ref, { [FIELD]: { ...current, attempts } });
                return { state: 'wrong', left: MAX_ATTEMPTS - attempts };
            }
            tx.update(ref, { [FIELD]: FieldValue.delete() });
            return { state: 'matched' };
        });

        if (outcome.state === 'gone') return fail(404, 'email-not-registered', MESSAGES.notRegistered);
        if (outcome.state === 'replaced') return fail(410, 'otp-replaced', MESSAGES.otpReplaced);
        if (outcome.state === 'expired') return fail(410, 'otp-expired', MESSAGES.otpExpired);
        if (outcome.state === 'locked') return fail(429, 'otp-too-many-attempts', MESSAGES.otpLocked);
        if (outcome.state === 'wrong') {
            return fail(400, 'otp-invalid', `That code is not correct. ${outcome.left} ${outcome.left === 1 ? 'try' : 'tries'} left.`,
                { attemptsLeft: outcome.left });
        }

        let user;
        try {
            user = await authAdmin().getUserByEmail(claims.email);
        } catch (error) {
            return authFailure('lookup', error);
        }
        if (user.disabled) return fail(403, 'account-disabled', MESSAGES.disabled);
        // Bound to the account's current session epoch: changing the password
        // signs out every session, which also makes this token single-use.
        const resetToken = signToken('reset', {
            email: claims.email, col: claims.col, rid: claims.rid,
            uid: user.uid, tva: String(user.tokensValidAfterTime || '')
        }, RESET_WINDOW_MS);
        return reply(200, { success: true, resetToken, expiresInSeconds: RESET_WINDOW_MS / 1000 });
    }

    async function complete(body) {
        const data = input(body);
        const claims = readToken('reset', data.resetToken);
        if (!claims || typeof claims.uid !== 'string' || !claims.uid) return fail(400, 'reset-session-invalid', MESSAGES.resetExpired);
        const password = typeof data.password === 'string' ? data.password : '';
        if (password.length < PASSWORD_MIN || !password.trim()) return fail(400, 'weak-password', MESSAGES.passwordShort);
        if (password.length > PASSWORD_MAX) return fail(400, 'weak-password', MESSAGES.passwordLong);

        const snapshot = await db.collection(claims.col).doc(claims.rid).get({ fresh: true });
        if (!recordUsable(snapshot, claims.email)) return fail(404, 'email-not-registered', MESSAGES.notRegistered);

        let user;
        try {
            user = await authAdmin().getUser(claims.uid);
        } catch (error) {
            return authFailure('lookup', error);
        }
        if (normalize(user.email) !== claims.email) return fail(400, 'reset-session-invalid', MESSAGES.resetExpired);
        if (user.disabled) return fail(403, 'account-disabled', MESSAGES.disabled);
        if (String(user.tokensValidAfterTime || '') !== String(claims.tva || '')) return fail(410, 'reset-session-used', MESSAGES.resetUsed);

        try {
            await authAdmin().updateUser(user.uid, { password, emailVerified: true });
        } catch (error) {
            if (error && ['auth/invalid-password', 'auth/password-does-not-meet-requirements'].includes(error.code)) {
                return fail(400, 'weak-password', MESSAGES.passwordRejected);
            }
            return authFailure('password update', error);
        }
        try {
            await authAdmin().revokeRefreshTokens(user.uid);
        } catch (error) {
            logger.warn(`[password-reset] The password changed, but other sessions could not be signed out (${error && (error.code || error.message)}).`);
        }
        return reply(200, { success: true });
    }

    async function cancel(body) {
        const claims = readToken('code', input(body).challenge);
        if (!claims) return reply(200, { success: true, deleted: false });
        const deleted = await removeCode(db.collection(claims.col).doc(claims.rid), claims.cid, false).catch(() => false);
        return reply(200, { success: true, deleted });
    }

    return { request, verify, complete, cancel, sweepExpired, dropExpiredCode };
}

module.exports = {
    createPasswordReset,
    codeEmail,
    FIELD,
    CODE_TTL_MS,
    RESEND_AFTER_MS,
    MAX_ATTEMPTS,
    RESET_WINDOW_MS,
    PASSWORD_MIN,
    MESSAGES
};
