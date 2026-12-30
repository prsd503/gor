/* The Owl Watcher team's WhatsApp number, for the Contact link in the menu.
 *
 * The number is kept in Firestore (configs/owlwatcher.teamPhone) and the API
 * serves it publicly at GET /api/config. Each page whose menu has a Contact
 * link loads this file and marks that link with data-team-contact; this file
 * points it at https://wa.me/<that number>.
 *
 *  - This device keeps the last answer (localStorage "owl:teamPhone"), so the
 *    link is right as soon as a page opens, also while the API is starting up
 *    or stopped. For ten minutes after an answer no page asks again (the API
 *    itself keeps configs/owlwatcher for ten minutes).
 *  - Otherwise the page asks /api/config once. index.html and admin-logic.js
 *    take the number from here (window.OwTeamContact) instead of asking again.
 *  - A tap on Contact before this device has ever had an answer waits for it,
 *    up to four seconds, rather than opening the built-in number.
 *  - The built-in number is used only when the API has never answered on this
 *    device and does not answer now.
 *
 * window.OwTeamContact
 *   phone()      the number to use now (digits, with the country code)
 *   url(text)    https://wa.me/<number>, with an optional prefilled message
 *   ready        a promise of the number once this page has its answer
 *   set(number)  use a number the master admin has just saved
 *   apply()      point every data-team-contact link at the number again
 */
(function (global) {
    'use strict';

    var FALLBACK_PHONE = '919033406816';
    var STORAGE_KEY = 'owl:teamPhone';
    var FRESH_MS = 10 * 60 * 1000;
    var TAP_WAIT_MS = 4000;
    var LINKS = 'a[data-team-contact]';

    // wa.me wants the full international number as digits only: no +, spaces,
    // leading 0 or 00. A 10-digit number is an Indian mobile and gets 91.
    function normalisePhone(value) {
        var digits = String(value == null ? '' : value).replace(/\D/g, '').replace(/^0+/, '');
        if (digits.length === 10) return '91' + digits;
        return digits.length >= 11 && digits.length <= 15 ? digits : '';
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { normalisePhone: normalisePhone, FALLBACK_PHONE: FALLBACK_PHONE, STORAGE_KEY: STORAGE_KEY, FRESH_MS: FRESH_MS, TAP_WAIT_MS: TAP_WAIT_MS };
    }

    var doc = global.document;
    if (!doc || global.OwTeamContact) return;

    function readSaved() {
        try {
            var saved = JSON.parse(global.localStorage.getItem(STORAGE_KEY) || 'null');
            var phone = normalisePhone(saved && saved.phone);
            var at = Number(saved && saved.at);
            return phone && isFinite(at) ? { phone: phone, at: at } : null;
        } catch (error) {
            return null; // no storage (private mode) or an unreadable value
        }
    }

    function save(phone) {
        try {
            global.localStorage.setItem(STORAGE_KEY, JSON.stringify({ phone: phone, at: Date.now() }));
        } catch (error) { /* private mode or storage full: this page still has it */ }
    }

    var saved = readSaved();
    var current = saved ? saved.phone : FALLBACK_PHONE;
    var known = !!saved; // `current` came from Firestore, now or earlier on this device
    var asking = false; // the /api/config request is on its way
    var following = false; // the click below that follows a link after waiting

    function linkUrl(link) {
        // Keep a prefilled message (?text=...) the link may carry.
        var query = '';
        try { query = new URL(link.getAttribute('href') || '', 'https://wa.me/').search; } catch (error) { /* none */ }
        return 'https://wa.me/' + current + query;
    }

    function apply() {
        var links = doc.querySelectorAll(LINKS);
        for (var i = 0; i < links.length; i++) links[i].setAttribute('href', linkUrl(links[i]));
    }

    function use(phone) {
        current = phone;
        known = true;
        save(phone);
        apply();
    }

    function ask() {
        if (typeof global.fetch !== 'function') return Promise.resolve();
        var base = String(global.OWL_API_BASE || 'https://api.owlwatcher.tech/api').replace(/\/+$/, '');
        asking = true;
        return Promise.resolve()
            .then(function () { return global.fetch(base + '/config'); })
            .then(function (response) { return response && response.ok ? response.json() : null; })
            .then(function (data) {
                var phone = normalisePhone(data && data.teamPhone);
                if (phone) use(phone);
            })
            .catch(function () { /* offline, or the API is stopped: keep the number this page has */ })
            .then(function () { asking = false; });
    }

    var age = saved ? Date.now() - saved.at : -1;
    var ready = (age >= 0 && age < FRESH_MS ? Promise.resolve() : ask()).then(function () { return current; });

    // A tap before this device has ever had the number waits for the answer
    // (at most TAP_WAIT_MS), then follows the link with the number it got.
    doc.addEventListener('click', function (event) {
        var target = event.target;
        var link = target && typeof target.closest === 'function' ? target.closest(LINKS) : null;
        if (!link || event.defaultPrevented) return;
        if (known || !asking || following) {
            link.setAttribute('href', linkUrl(link));
            return; // the browser follows the link as usual
        }
        // Opening it in a new tab or window: leave that to the browser.
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (link.getAttribute('aria-busy') === 'true') return;
        link.setAttribute('aria-busy', 'true');
        var waited = new Promise(function (resolve) { setTimeout(resolve, TAP_WAIT_MS); });
        Promise.race([ready, waited]).then(function () {
            link.removeAttribute('aria-busy');
            following = true;
            try { link.click(); } finally { following = false; }
        });
    });

    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', apply);
    else apply();

    global.OwTeamContact = {
        FALLBACK_PHONE: FALLBACK_PHONE,
        ready: ready,
        phone: function () { return current; },
        url: function (text) {
            return 'https://wa.me/' + current + (text ? '?text=' + encodeURIComponent(text) : '');
        },
        set: function (value) {
            var phone = normalisePhone(value);
            if (phone) use(phone);
            return phone;
        },
        apply: apply,
        normalisePhone: normalisePhone
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
