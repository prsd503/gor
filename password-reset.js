/* Forgot password on the admin and guard sign-in pages.
 *
 * "Forgot password?" emails a 6-digit code to the address in the email box
 * (server: server/lib/password-reset.js). This dialog says the code is valid
 * for 2 minutes, counts down, checks the code, and once it matches lets the
 * person choose a new password. admin-logic.js and guard-logic.js call
 *
 *   window.OwPasswordReset.start({ email, portal: 'admin' | 'guard', apiBase, fetch, showModal, returnFocus })
 *
 * which resolves once the code is sent (the dialog is open) or the reason it
 * was not is shown with showModal ("No such email id exists." and so on).
 * Closing the dialog, or the 2 minutes running out, deletes the code from the
 * staff record at once instead of leaving it for the next clean-up.
 */
(function (global) {
    'use strict';

    var doc = global.document;
    var CODE_SECONDS = 120;
    var RESEND_SECONDS = 30;
    var PASSWORD_MIN = 8;
    var PASSWORD_MAX = 128;
    var NETWORK_ERROR = 'Could not reach the server. Check your connection and try again.';
    var NOT_ON_SERVER = 'Password reset by email code is not available on the server yet. Please try again later or contact the Owl Watcher team.';
    var EXPIRED = 'This code has expired. Ask for a new code.';
    // Server answers after which this code (or this reset) cannot be used again.
    var CODE_FINISHED = ['otp-expired', 'otp-replaced', 'otp-too-many-attempts', 'reset-session-invalid', 'email-not-registered', 'no-sign-in-account', 'account-disabled'];
    var RESET_FINISHED = ['reset-session-invalid', 'reset-session-used', 'email-not-registered', 'no-sign-in-account', 'account-disabled'];

    var ui = null;         // the dialog's elements, built on first use
    var session = null;    // the reset in progress, while the dialog is open
    var starting = false;  // a code request from start() is on its way

    function make(tag, attributes, children) {
        var node = doc.createElement(tag);
        Object.keys(attributes || {}).forEach(function (name) {
            var value = attributes[name];
            if (value === null || value === undefined || value === false) return;
            if (name === 'text') node.textContent = value;
            else if (name === 'className') node.className = value;
            else node.setAttribute(name, value === true ? '' : String(value));
        });
        (children || []).forEach(function (child) {
            node.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
        });
        return node;
    }

    function eyeIcon() {
        var ns = 'http://www.w3.org/2000/svg';
        var svg = doc.createElementNS(ns, 'svg');
        [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2'],
            ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']].forEach(function (pair) {
            svg.setAttribute(pair[0], pair[1]);
        });
        var path = doc.createElementNS(ns, 'path');
        path.setAttribute('d', 'M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6z');
        var circle = doc.createElementNS(ns, 'circle');
        circle.setAttribute('cx', '12');
        circle.setAttribute('cy', '12');
        circle.setAttribute('r', '2.5');
        svg.appendChild(path);
        svg.appendChild(circle);
        return svg;
    }

    // A password box with the same show/hide button as the sign-in card
    // (menu.js handles every [data-pw-toggle] button on the page).
    function passwordField(id, label) {
        var input = make('input', { type: 'password', id: id, autocomplete: 'new-password', maxlength: PASSWORD_MAX, spellcheck: 'false' });
        var toggle = make('button', { type: 'button', className: 'pw-toggle', 'data-pw-toggle': id, 'aria-label': 'Show password', 'aria-pressed': 'false' }, [eyeIcon()]);
        return { label: make('label', { for: id, text: label }), wrap: make('div', { className: 'reset-field' }, [input, toggle]), input: input, toggle: toggle };
    }

    function build() {
        if (ui) return ui;
        var email = make('strong', { id: 'resetEmail' });
        var timer = make('p', { className: 'reset-timer', id: 'resetTimer', role: 'timer', 'aria-live': 'off' });
        var otp = make('input', {
            type: 'text', id: 'resetOtp', className: 'reset-otp', inputmode: 'numeric', autocomplete: 'one-time-code',
            maxlength: 6, pattern: '[0-9]*', placeholder: '000000', 'aria-describedby': 'resetDisclaimer resetTimer'
        });
        var codeMessage = make('p', { className: 'reset-message', id: 'resetCodeMessage', role: 'alert' });
        var verify = make('button', { type: 'button', id: 'resetVerifyBtn', text: 'Verify code' });
        var resend = make('button', { type: 'button', id: 'resetResendBtn', className: 'btn-ghost reset-resend', text: 'Send a new code' });
        var codeStep = make('div', { id: 'resetCodeStep' }, [
            make('p', { className: 'reset-lead' }, ['We have emailed a 6-digit code to ', email, '.']),
            make('p', {
                className: 'note note-warning reset-disclaimer', id: 'resetDisclaimer',
                text: 'The code is valid for 2 minutes only. After that it stops working and is deleted, and you will need to ask for a new code.'
            }),
            timer,
            make('label', { for: 'resetOtp', text: '6-digit code' }),
            otp,
            codeMessage,
            make('div', { className: 'dialog-actions' }, [
                make('button', { type: 'button', className: 'btn-secondary', 'data-reset-cancel': true, text: 'Cancel' }),
                verify
            ]),
            resend
        ]);

        var verifiedEmail = make('strong', { id: 'resetEmailVerified' });
        var newPass = passwordField('resetNewPass', 'New password');
        var confirmPass = passwordField('resetConfirmPass', 'Confirm new password');
        var passMessage = make('p', { className: 'reset-message', id: 'resetPassMessage', role: 'alert' });
        var save = make('button', { type: 'button', id: 'resetSaveBtn', text: 'Save new password' });
        var passwordStep = make('div', { id: 'resetPasswordStep', hidden: true }, [
            make('p', { className: 'reset-lead' }, ['Code verified. Choose a new password for ', verifiedEmail, '.']),
            newPass.label, newPass.wrap,
            confirmPass.label, confirmPass.wrap,
            make('p', { className: 'reset-hint', text: 'At least ' + PASSWORD_MIN + ' characters. Save it within 10 minutes.' }),
            passMessage,
            make('div', { className: 'dialog-actions' }, [
                make('button', { type: 'button', className: 'btn-secondary', 'data-reset-cancel': true, text: 'Cancel' }),
                save
            ])
        ]);

        var modal = make('div', { id: 'passwordResetModal', className: 'modal reset-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'resetTitle' }, [
            make('div', { className: 'dialog reset-dialog' }, [
                make('h2', { id: 'resetTitle', className: 'reset-title', text: 'Reset your password' }),
                codeStep,
                passwordStep
            ])
        ]);
        modal.style.display = 'none';
        doc.body.appendChild(modal);

        ui = {
            modal: modal, codeStep: codeStep, passwordStep: passwordStep, email: email, verifiedEmail: verifiedEmail,
            timer: timer, otp: otp, codeMessage: codeMessage, verify: verify, resend: resend,
            newPass: newPass.input, confirmPass: confirmPass.input, toggles: [newPass.toggle, confirmPass.toggle],
            passMessage: passMessage, save: save
        };

        verify.addEventListener('click', verifyCode);
        resend.addEventListener('click', sendNewCode);
        save.addEventListener('click', savePassword);
        modal.addEventListener('click', function (event) {
            var target = event.target;
            if (target && typeof target.closest === 'function' && target.closest('[data-reset-cancel]')) close(false);
        });
        modal.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
                event.preventDefault();
                close(false);
            }
        });
        otp.addEventListener('input', function () {
            var digits = otp.value.replace(/\D/g, '').slice(0, 6);
            if (digits !== otp.value) otp.value = digits;
        });
        otp.addEventListener('keydown', function (event) {
            if (event.key === 'Enter') {
                event.preventDefault();
                verifyCode();
            }
        });
        ui.confirmPass.addEventListener('keydown', function (event) {
            if (event.key === 'Enter') {
                event.preventDefault();
                savePassword();
            }
        });
        return ui;
    }

    async function post(context, step, body, keepalive) {
        var response;
        try {
            response = await context.fetch(context.apiBase + '/auth/password-reset/' + step, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                // Lets the request finish even if the page is being closed.
                keepalive: keepalive === true
            });
        } catch (error) {
            return { ok: false, status: 0, data: { error: NETWORK_ERROR } };
        }
        var data = null;
        try { data = await response.json(); } catch (error) { data = null; }
        return { ok: Boolean(response.ok), status: response.status, data: data && typeof data === 'object' ? data : {} };
    }

    function errorText(result, fallback) {
        // A 404 without our JSON: the API in use predates email codes.
        if (result.status === 404 && !result.data.code) return NOT_ON_SERVER;
        return result.data.error || fallback;
    }

    function say(element, text, kind) {
        element.textContent = text || '';
        element.classList.toggle('is-info', kind === 'info');
    }

    function clock(ms) {
        var seconds = Math.max(0, Math.ceil(ms / 1000));
        return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    }

    function showStep(step) {
        session.step = step;
        ui.codeStep.hidden = step !== 'code';
        ui.passwordStep.hidden = step !== 'password';
    }

    function setBusy(busy) {
        session.busy = busy;
        ui.modal.setAttribute('aria-busy', busy ? 'true' : 'false');
        ui.verify.disabled = busy || session.expired;
        ui.save.disabled = busy || session.resetFinished;
        tick();
    }

    // Deletes this request's code from the staff record now (fire and forget).
    function dropCode() {
        if (!session || !session.challenge) return;
        var challenge = session.challenge;
        session.challenge = null;
        post(session.context, 'cancel', { challenge: challenge }, true);
    }

    function startCode(data) {
        var now = Date.now();
        var seconds = Number(data.expiresInSeconds);
        var resend = Number(data.resendInSeconds);
        session.challenge = data.challenge;
        session.deadline = now + (seconds >= 0 ? seconds : CODE_SECONDS) * 1000;
        session.resendAt = now + (resend >= 0 ? resend : RESEND_SECONDS) * 1000;
        session.expired = false;
        ui.otp.value = '';
        ui.otp.disabled = false;
        ui.verify.disabled = false;
        ui.timer.classList.remove('is-expired');
        say(ui.codeMessage, '');
        showStep('code');
        tick();
        ui.otp.focus();
    }

    function finishCode(timerText, message) {
        session.expired = true;
        ui.timer.textContent = timerText;
        ui.timer.classList.add('is-expired');
        ui.verify.disabled = true;
        ui.otp.disabled = true;
        say(ui.codeMessage, message);
    }

    function tick() {
        if (!session || session.step !== 'code') return;
        var now = Date.now();
        if (!session.expired && now >= session.deadline) {
            finishCode('Code expired', EXPIRED);
            dropCode();
        }
        if (!session.expired) ui.timer.textContent = 'Code expires in ' + clock(session.deadline - now);
        var waiting = !session.expired && now < session.resendAt;
        ui.resend.disabled = session.busy || waiting;
        ui.resend.textContent = waiting ? 'Send a new code in ' + clock(session.resendAt - now) : 'Send a new code';
    }

    async function verifyCode() {
        if (!session || session.busy || session.step !== 'code') return;
        if (session.expired || !session.challenge) {
            say(ui.codeMessage, EXPIRED);
            return;
        }
        var code = ui.otp.value.replace(/\D/g, '');
        if (code.length !== 6) {
            say(ui.codeMessage, 'Enter the 6-digit code from the email.');
            ui.otp.focus();
            return;
        }
        var current = session;
        setBusy(true);
        var result = await post(current.context, 'verify', { challenge: current.challenge, otp: code });
        if (session !== current) return; // closed meanwhile
        if (result.ok && result.data.resetToken) {
            current.challenge = null; // the server deleted the code: it works once
            current.resetToken = result.data.resetToken;
            setBusy(false);
            showPasswordStep();
            return;
        }
        if (CODE_FINISHED.indexOf(result.data.code) !== -1) {
            current.challenge = null; // nothing left on the record to delete
            current.resendAt = 0;
            finishCode('Ask for a new code', errorText(result, EXPIRED));
        } else {
            say(ui.codeMessage, errorText(result, 'Could not check the code. Please try again.'));
            ui.otp.focus();
            ui.otp.select();
        }
        setBusy(false);
    }

    async function sendNewCode() {
        if (!session || session.busy || session.step !== 'code') return;
        var current = session;
        setBusy(true);
        var result = await post(current.context, 'request', { email: current.context.email, portal: current.context.portal });
        if (session !== current) return;
        if (result.ok && result.data.challenge) {
            setBusy(false);
            startCode(result.data); // the server replaced the old code
            say(ui.codeMessage, 'A new code has been emailed. Only the newest code works.', 'info');
            return;
        }
        if (Number(result.data.retryAfterSeconds) > 0) current.resendAt = Date.now() + Number(result.data.retryAfterSeconds) * 1000;
        say(ui.codeMessage, errorText(result, 'Could not send a new code. Please try again.'));
        setBusy(false);
    }

    function showPasswordStep() {
        if (session.timer) {
            global.clearInterval(session.timer);
            session.timer = null;
        }
        session.resetFinished = false;
        showStep('password');
        ui.newPass.value = '';
        ui.confirmPass.value = '';
        ui.save.disabled = false;
        say(ui.passMessage, '');
        ui.newPass.focus();
    }

    async function savePassword() {
        if (!session || session.busy || session.step !== 'password' || session.resetFinished) return;
        var password = ui.newPass.value;
        if (password.length < PASSWORD_MIN || !password.trim()) {
            say(ui.passMessage, 'Use at least ' + PASSWORD_MIN + ' characters for the new password.');
            ui.newPass.focus();
            return;
        }
        if (password.length > PASSWORD_MAX) {
            say(ui.passMessage, 'Use at most ' + PASSWORD_MAX + ' characters for the new password.');
            ui.newPass.focus();
            return;
        }
        if (password !== ui.confirmPass.value) {
            say(ui.passMessage, 'The two passwords do not match.');
            ui.confirmPass.focus();
            return;
        }
        var current = session;
        setBusy(true);
        var result = await post(current.context, 'complete', { resetToken: current.resetToken, password: password });
        if (session !== current) return;
        if (result.ok && result.data.success) {
            close(true);
            var passField = doc.getElementById('pass');
            if (passField) passField.value = '';
            current.context.showModal('Your password has been changed. Sign in with your new password.');
            return;
        }
        if (RESET_FINISHED.indexOf(result.data.code) !== -1) current.resetFinished = true;
        say(ui.passMessage, errorText(result, 'Could not change the password. Please try again.'));
        setBusy(false);
    }

    function close(completed) {
        if (!session) return;
        var current = session;
        if (current.timer) global.clearInterval(current.timer);
        if (!completed) dropCode();
        session = null;
        ui.modal.style.display = 'none';
        ui.modal.removeAttribute('aria-busy');
        ui.otp.value = '';
        ui.newPass.value = '';
        ui.confirmPass.value = '';
        [ui.newPass, ui.confirmPass].forEach(function (input) { input.type = 'password'; });
        ui.toggles.forEach(function (toggle) {
            toggle.setAttribute('aria-pressed', 'false');
            toggle.setAttribute('aria-label', 'Show password');
            toggle.classList.remove('is-on');
        });
        var back = current.returnFocus;
        if (back && typeof back.focus === 'function') back.focus();
    }

    function focusDialog() {
        if (!session) return;
        var target = session.step === 'password' ? ui.newPass : (ui.otp.disabled ? ui.resend : ui.otp);
        target.focus();
    }

    async function start(options) {
        var settings = options || {};
        if (session) {
            focusDialog();
            return false;
        }
        // One code request at a time: a second would replace the first code.
        if (starting) return false;
        starting = true;
        try {
            return await openDialog(settings);
        } finally {
            starting = false;
        }
    }

    async function openDialog(settings) {
        var context = {
            email: String(settings.email || '').trim().toLowerCase(),
            portal: settings.portal === 'guard' ? 'guard' : 'admin',
            apiBase: String(settings.apiBase || '').replace(/\/+$/, ''),
            fetch: typeof settings.fetch === 'function' ? settings.fetch : global.fetch.bind(global),
            showModal: typeof settings.showModal === 'function' ? settings.showModal : global.showModal
        };
        var result = await post(context, 'request', { email: context.email, portal: context.portal });
        if (!result.ok || !result.data.challenge) {
            context.showModal(errorText(result, 'Could not send the code. Please try again.'));
            return false;
        }
        build();
        session = {
            context: context, challenge: null, deadline: 0, resendAt: 0, expired: false, busy: false,
            step: 'code', resetToken: null, resetFinished: false, timer: null,
            returnFocus: settings.returnFocus || null
        };
        ui.email.textContent = context.email;
        ui.verifiedEmail.textContent = context.email;
        ui.modal.style.display = 'block';
        startCode(result.data);
        // A quarter-second tick keeps the countdown on the real second.
        session.timer = global.setInterval(tick, 250);
        return true;
    }

    // Leaving the page (closing the tab, going elsewhere) ends the reset and
    // deletes the code. Switching to the email app to read the code does not:
    // that only hides the page, and pagehide does not fire.
    global.addEventListener('pagehide', function () {
        if (session) close(false);
    });

    global.OwPasswordReset = {
        start: start,
        close: function () { close(false); },
        isOpen: function () { return Boolean(session); }
    };
})(window);
