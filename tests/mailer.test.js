'use strict';
// The SMTP mailbox that sends forgot-password codes (server/lib/mailer.js), and
// how the deploy preflight treats its settings: absent = a warning (Forgot
// password says codes cannot be emailed yet); half-set = the deploy stops.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMailer, mailConfigProblem, mailSetupWarning } = require('../server/lib/mailer');
const { checkApiDeploy, deployWarnings } = require('../scripts/check-api-deploy');

const root = path.join(__dirname, '..');
const SECRET_PASS = 'abcd efgh ijkl mnop';
const GMAIL = { SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'owlwatcherteam@gmail.com', SMTP_PASS: SECRET_PASS };

function recordingTransport() {
    const made = [];
    const sent = [];
    return {
        made, sent,
        createTransport(options) {
            made.push(options);
            return { sendMail: async message => { sent.push(message); return { messageId: 'x' }; }, close() { made.closed = (made.closed || 0) + 1; } };
        }
    };
}

test('mail settings: absent is allowed (with a warning), incomplete or invalid settings are named without echoing secrets', () => {
    assert.equal(mailConfigProblem({}), null);
    assert.match(mailSetupWarning({}), /SMTP_HOST, SMTP_USER and SMTP_PASS are not set/);
    assert.equal(mailSetupWarning(GMAIL), null);
    assert.equal(mailConfigProblem(GMAIL), null);
    assert.equal(mailConfigProblem({ ...GMAIL, SMTP_PORT: '587', MAIL_FROM: 'Owl Watcher <owlwatcherteam@gmail.com>' }), null);

    const problems = [
        [{ SMTP_HOST: 'smtp.gmail.com' }, /Set SMTP_USER, SMTP_PASS as well/],
        [{ SMTP_USER: 'a@b.c', SMTP_PASS: SECRET_PASS }, /Set SMTP_HOST as well/],
        [{ MAIL_FROM: 'Owl <a@b.c>' }, /Set SMTP_HOST, SMTP_USER, SMTP_PASS as well/],
        [{ ...GMAIL, SMTP_PASS: 'REPLACE_WITH_THE_16_LETTER_APP_PASSWORD' }, /Replace the SMTP_PASS placeholder/],
        [{ ...GMAIL, SMTP_PORT: 'smtp' }, /SMTP_PORT must be a port number/],
        [{ ...GMAIL, SMTP_PORT: '25' }, /blocked on Google Cloud/],
        [{ ...GMAIL, MAIL_FROM: 'Owl Watcher' }, /MAIL_FROM must contain an email address/]
    ];
    for (const [env, pattern] of problems) {
        const problem = mailConfigProblem(env);
        assert.match(problem || '', pattern, JSON.stringify(Object.keys(env)));
        assert.ok(!problem.includes(SECRET_PASS), 'never prints the password');
        const mailer = createMailer(env, { createTransport: () => assert.fail('no transport for a broken setting') });
        assert.equal(mailer.configured, false);
        assert.equal(mailer.problem, problem);
    }
});

test('the mailer sends over TLS: 465 from the start, 587 with STARTTLS required; a Gmail app password may be pasted with spaces', async () => {
    const gmail = recordingTransport();
    const mailer = createMailer(GMAIL, { createTransport: gmail.createTransport });
    assert.equal(mailer.configured, true);
    assert.equal(mailer.from, 'owlwatcherteam@gmail.com', 'From defaults to the mailbox');
    await mailer.send({ to: 'ramesh@aangan.in', subject: 's', text: 't' });
    await mailer.send({ to: 'admin@aangan.in', subject: 's', text: 't' });
    assert.equal(gmail.made.length, 1, 'one transport is reused');
    const options = gmail.made[0];
    assert.deepEqual([options.host, options.port, options.secure, options.requireTLS], ['smtp.gmail.com', 465, true, false]);
    assert.deepEqual(options.auth, { user: 'owlwatcherteam@gmail.com', pass: 'abcdefghijklmnop' });
    assert.ok(options.connectionTimeout <= 10000 && options.socketTimeout <= 15000, 'fits in the 30-second request budget');
    assert.deepEqual(gmail.sent.map(message => [message.from, message.to]), [
        ['owlwatcherteam@gmail.com', 'ramesh@aangan.in'], ['owlwatcherteam@gmail.com', 'admin@aangan.in']
    ]);
    mailer.close();
    assert.equal(gmail.made.closed, 1);

    const other = recordingTransport();
    const starttls = createMailer({ SMTP_HOST: 'smtp.example.in', SMTP_PORT: '587', SMTP_USER: 'team@example.in', SMTP_PASS: 'pass with spaces', MAIL_FROM: 'Owl Watcher <team@example.in>' }, { createTransport: other.createTransport });
    await starttls.send({ to: 'x@y.z', subject: 's', text: 't' });
    assert.deepEqual([other.made[0].port, other.made[0].secure, other.made[0].requireTLS], [587, false, true]);
    assert.equal(other.made[0].auth.pass, 'pass with spaces', 'only Gmail app passwords lose their spaces');
    assert.equal(other.sent[0].from, 'Owl Watcher <team@example.in>');

    const local = recordingTransport();
    await createMailer({ SMTP_HOST: 'localhost', SMTP_PORT: '1025', SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_REQUIRE_TLS: '0' }, { createTransport: local.createTransport })
        .send({ to: 'x@y.z', subject: 's', text: 't' });
    assert.equal(local.made[0].requireTLS, false, 'plain text only when switched off explicitly');

    await assert.rejects(createMailer({}).send({ to: 'x@y.z' }), /not configured/);
});

function preflight(t, extra) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-mail-preflight-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'server'));
    const contents = fs.readFileSync(path.join(root, 'server/.env.firebase.example'), 'utf8')
        .replace('REPLACE_WITH_A_RANDOM_SECRET_AT_LEAST_32_CHARACTERS', 'a-private-test-only-secret-'.repeat(3));
    fs.writeFileSync(path.join(dir, 'server/.env'), contents + (extra || ''));
    return dir;
}

test('deploy preflight: no mailbox deploys with a warning, half a mailbox stops the deploy, a full one passes quietly', t => {
    const template = fs.readFileSync(path.join(root, 'server/.env.firebase.example'), 'utf8');
    for (const key of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM']) {
        assert.match(template, new RegExp(`^#${key}=`, 'm'), `${key} is in the template, commented out`);
    }

    const none = preflight(t);
    assert.deepEqual(checkApiDeploy(none, {}), { project: 'finder-owl', profile: 'firebase-full' });
    assert.equal(deployWarnings(none).length, 1);
    assert.match(deployWarnings(none)[0], /Forgot password/);

    const half = preflight(t, '\nSMTP_HOST=smtp.gmail.com\nSMTP_PASS=abcd efgh ijkl mnop\n');
    assert.throws(() => checkApiDeploy(half, {}), error => /Set SMTP_USER as well/.test(error.message) && !error.message.includes('abcd efgh'));

    const full = preflight(t, '\nSMTP_HOST=smtp.gmail.com\nSMTP_PORT=465\nSMTP_USER=owlwatcherteam@gmail.com\nSMTP_PASS=abcd efgh ijkl mnop\nMAIL_FROM="Owl Watcher <owlwatcherteam@gmail.com>"\n');
    assert.deepEqual(checkApiDeploy(full, {}), { project: 'finder-owl', profile: 'firebase-full' });
    assert.deepEqual(deployWarnings(full), []);
});
