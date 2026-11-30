'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const delay = () => new Promise(resolve => setTimeout(resolve, 15));
const enrollmentMessage = 'Request your society/group to enroll in Owl Watcher Vehicle Management';

function setup(verifyResponse) {
    const dom = new JSDOM(html, { url: 'https://owl.test/index.html', runScripts: 'outside-only' });
    const { window } = dom;
    const calls = [];
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: (target, key) => target[key] || (() => {}), set: (target, key, value) => { target[key] = value; return true; } });
    window.fetch = async (url, options = {}) => {
        const parsed = new URL(url);
        calls.push({ parsed, options });
        if (parsed.pathname.endsWith('/societies/verify')) {
            if (verifyResponse instanceof Error) throw verifyResponse;
            return { ok: verifyResponse.status === 200, status: verifyResponse.status, json: async () => verifyResponse.body || {} };
        }
        if (parsed.pathname.endsWith('/ads/global') || parsed.pathname.includes('/ads/local/')) return { ok: true, status: 200, json: async () => [], text: async () => '[]' };
        if (parsed.pathname.endsWith('/auth/token')) return { ok: false, status: 401, json: async () => ({}) };
        return { ok: false, status: 404, json: async () => ({}) };
    };
    window.eval(script);
    return { window, calls, async submit(value) {
        window.document.getElementById('societyInput').value = value;
        window.document.getElementById('verifyBtn').click();
        await delay();
    } };
}

test('unknown society opens the requested enrollment message without changing the search screen', async () => {
    const page = setup({ status: 404 });
    await page.submit('  Unknown / Group  ');
    assert.equal(page.window.document.getElementById('resultModal').style.display, 'block');
    assert.equal(page.window.document.getElementById('result').textContent, enrollmentMessage);
    assert.notEqual(page.window.document.getElementById('society-verification').style.display, 'none');
    assert.equal(page.window.localStorage.getItem('savedSocietyName'), null);
    const request = page.calls.find(call => call.parsed.pathname.endsWith('/societies/verify'));
    assert.equal(request.parsed.searchParams.get('name'), 'Unknown / Group');
    page.window.close();
});

test('connection failures and server errors are not presented as missing societies', async () => {
    for (const response of [{ status: 503 }, new Error('Network down')]) {
        const page = setup(response);
        await page.submit('Aangan');
        const result = page.window.document.getElementById('result').textContent;
        assert.match(result, /Error connecting to server/);
        assert.notEqual(result, enrollmentMessage);
        page.window.close();
    }
});

// What a resident's phone actually sends: the page's own headers pass through
// api-config.js (loaded first on every page), which drops the ones that would
// only make the browser send a billed CORS pre-check before each read.
test('a resident\'s home-page reads reach the network as simple requests, with no pre-check', async (t) => {
    const dom = new JSDOM(html, { url: 'https://prsd503.github.io/gor/index.html', runScripts: 'outside-only' });
    const { window } = dom;
    // Always close, even when an assertion fails: the page schedules its next
    // notice refresh hours ahead, and that timer would keep the run alive.
    t.after(() => window.close());
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: (target, key) => target[key] || (() => {}), set: (target, key, value) => { target[key] = value; return true; } });
    window.Headers = Headers;
    const sent = [];
    window.fetch = async (url, init = {}) => {
        const parsed = new URL(url);
        sent.push({ path: parsed.pathname, method: String(init.method || 'GET').toUpperCase(), headers: new Headers(init.headers) });
        const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (parsed.pathname.endsWith('/societies/verify')) return json({ id: 'aangan', name: 'Aangan' });
        if (parsed.pathname.includes('/notices/')) return json({ todayMessage: 'Water supply off 2-4 pm', date: '2026-11-29' });
        if (parsed.pathname.endsWith('/active-guard')) return json({ activeGuardName: 'Ramesh' });
        return json([]);
    };
    // Same order as the page's own <script> tags.
    window.eval(fs.readFileSync(path.join(__dirname, '..', 'api-env.js'), 'utf8'));
    window.eval(fs.readFileSync(path.join(__dirname, '..', 'api-config.js'), 'utf8'));
    window.eval(script);

    window.document.getElementById('societyInput').value = 'Aangan';
    window.document.getElementById('verifyBtn').click();
    // Named by the id /societies/verify returned, not the display name.
    const dashboard = ['/api/societies/aangan/active-guard', '/api/ads/local/aangan', '/api/notices/aangan'];
    for (let waited = 0; waited < 2000 && !dashboard.every(p => sent.some(call => call.path === p)); waited += 15) await delay();
    window.document.getElementById('vehicleInput').value = 'GJ01AB1234';
    window.document.getElementById('searchBtn').click();
    for (let waited = 0; waited < 2000 && !sent.some(call => call.path === '/api/vehicles'); waited += 15) await delay();

    const paths = sent.map(call => call.path);
    for (const expected of ['/api/societies/verify', ...dashboard, '/api/vehicles']) {
        assert.ok(paths.includes(expected), `${expected} was requested (sent: ${paths.join(', ')})`);
    }
    const simple = ['accept', 'accept-language', 'content-language'];
    for (const call of sent) {
        assert.equal(call.method, 'GET', `${call.path} is a read`);
        assert.deepEqual([...call.headers.keys()].filter(name => !simple.includes(name)), [], `${call.path} would need a pre-check`);
    }
});

test('empty input still asks for a name and verified societies enter the dashboard', async () => {
    const empty = setup({ status: 404 });
    await empty.submit('   ');
    assert.match(empty.window.document.getElementById('result').textContent, /Please enter a society name/);
    assert.equal(empty.calls.some(call => call.parsed.pathname.endsWith('/societies/verify')), false);
    empty.window.close();

    const found = setup({ status: 200, body: { id: 'aangan', name: 'Aangan' } });
    await found.submit('aangan');
    assert.equal(found.window.localStorage.getItem('savedSocietyName'), 'Aangan');
    assert.equal(found.window.document.getElementById('society-verification').style.display, 'none');
    assert.equal(found.window.document.getElementById('vehicle-search').style.display, 'block');
    found.window.close();
});
