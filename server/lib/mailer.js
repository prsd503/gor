'use strict';

/* Outgoing email over SMTP, for the forgot-password codes (password-reset.js).
 *
 * Firebase Authentication can only send its own templates (the old reset
 * link), so the codes go out through an ordinary mailbox. Configure it in
 * server/.env:
 *
 *   SMTP_HOST=smtp.gmail.com        the mail server
 *   SMTP_PORT=465                   465 = TLS from the start (default); 587 = STARTTLS
 *   SMTP_USER=team@example.com      the mailbox login
 *   SMTP_PASS=...                   its password (Gmail: the 16-letter app password; spaces are ignored)
 *   MAIL_FROM="Owl Watcher <team@example.com>"   optional; defaults to SMTP_USER
 *
 * With none of these set, `configured` is false and the forgot-password routes
 * answer "not set up yet" instead of failing halfway. Mail is never sent in
 * clear text unless SMTP_REQUIRE_TLS=0 is set explicitly (a local test server).
 */

const REQUIRED = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'];
const ALL_KEYS = [...REQUIRED, 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_REQUIRE_TLS', 'MAIL_FROM'];

function text(value) {
    return String(value == null ? '' : value).trim();
}

function flag(value, fallback) {
    const normalized = text(value).toLowerCase();
    if (!normalized) return fallback;
    return ['1', 'true', 'yes', 'on'].includes(normalized);
}

function isGmail(host) {
    return /(^|\.)(gmail|googlemail)\.com$/i.test(text(host));
}

// Why the mail settings cannot work, or null when they can (or are absent
// altogether, which mailSetupWarning reports instead). Never echoes a value.
function mailConfigProblem(env) {
    const present = REQUIRED.filter(key => text(env[key]));
    const anyMailKey = ALL_KEYS.some(key => text(env[key]));
    if (!anyMailKey) return null;
    if (present.length !== REQUIRED.length) {
        const missing = REQUIRED.filter(key => !present.includes(key));
        return `Set ${missing.join(', ')} as well: forgot-password codes need SMTP_HOST, SMTP_USER and SMTP_PASS together.`;
    }
    if (/^REPLACE_WITH_/i.test(text(env.SMTP_PASS))) return 'Replace the SMTP_PASS placeholder with the mailbox password (Gmail: an app password).';
    if (text(env.SMTP_PORT)) {
        const port = Number(text(env.SMTP_PORT));
        if (!Number.isInteger(port) || port < 1 || port > 65535) return 'SMTP_PORT must be a port number such as 465 or 587.';
        if (port === 25) return 'SMTP_PORT=25 is blocked on Google Cloud; use 465 or 587.';
    }
    const from = text(env.MAIL_FROM);
    if (from && !/@/.test(from)) return 'MAIL_FROM must contain an email address, e.g. "Owl Watcher <team@example.com>".';
    return null;
}

// Google shows an app password in four groups ("abcd efgh ijkl mnop") and
// people paste it that way; the password itself never contains spaces.
function smtpPassword(env) {
    const pass = String(env.SMTP_PASS == null ? '' : env.SMTP_PASS);
    return isGmail(env.SMTP_HOST) ? pass.replace(/\s+/g, '') : pass;
}

function mailSetupWarning(env) {
    if (ALL_KEYS.some(key => text(env[key]))) return null;
    return 'SMTP_HOST, SMTP_USER and SMTP_PASS are not set, so Forgot password on the admin and guard pages will say that codes cannot be emailed yet. See docs/password-reset.md.';
}

function createMailer(env = process.env, options = {}) {
    const problem = mailConfigProblem(env);
    const configured = !problem && REQUIRED.every(key => text(env[key]));
    const host = text(env.SMTP_HOST);
    const port = Number(text(env.SMTP_PORT)) || 465;
    const secure = flag(env.SMTP_SECURE, port === 465);
    const requireTLS = !secure && flag(env.SMTP_REQUIRE_TLS, true);
    const user = text(env.SMTP_USER);
    const from = text(env.MAIL_FROM) || user;
    let transport = null;

    function getTransport() {
        if (!transport) {
            const createTransport = options.createTransport || require('nodemailer').createTransport;
            transport = createTransport({
                host,
                port,
                secure,
                requireTLS,
                auth: { user, pass: smtpPassword(env) },
                // The Function's whole request budget is 30 s.
                connectionTimeout: 10000,
                greetingTimeout: 10000,
                socketTimeout: 15000
            });
        }
        return transport;
    }

    return {
        configured,
        problem,
        from,
        async send(message) {
            if (!configured) throw new Error('Outgoing email is not configured.');
            return getTransport().sendMail({ from, ...message });
        },
        close() {
            if (transport && typeof transport.close === 'function') transport.close();
            transport = null;
        }
    };
}

module.exports = { createMailer, mailConfigProblem, mailSetupWarning };
