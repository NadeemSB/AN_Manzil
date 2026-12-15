#!/usr/bin/env node
/*
 * Local test bench for the Packd backend. Nothing here is deployed.
 *
 * It runs the real apps-script/Code.gs in Node against an in-memory "sheet" and serves
 * the site, so you can try the page and the Gemini suggestions on your own machine
 * without touching your Google Sheet or redeploying Apps Script.
 *
 *   GEMINI_KEY=your-key node apps-script/dev-server.js           # open the page locally
 *   GEMINI_KEY=your-key node apps-script/dev-server.js --check   # one request, prints the result
 *
 * Passcode for the local page: test123. Data lives in memory and vanishes when you stop it.
 * The key is read from the environment only; it is never written to a file or printed.
 * Needs Node 18+ and curl (already on macOS).
 */
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 8770;
const KEY = process.env.GEMINI_KEY || '';
const CHECK = process.argv.includes('--check');

/* ---------- Fake spreadsheet (just enough of SpreadsheetApp for Code.gs) ---------- */

const sheets = {};
function Sheet(name) { this.name = name; this.rows = []; }
Sheet.prototype = {
    getLastRow() { let n = this.rows.length; while (n && this.rows[n - 1].every(v => v === '' || v == null)) n--; return n; },
    getLastColumn() { return this.rows.reduce((m, r) => Math.max(m, r.length), 0); },
    getMaxRows() { return Math.max(1000, this.rows.length); },
    setFrozenRows() {},
    getRange(r, c, nr = 1, nc = 1) {
        const sh = this;
        return {
            getValues() {
                const out = [];
                for (let i = 0; i < nr; i++) {
                    const row = sh.rows[r - 1 + i] || [];
                    const o = [];
                    for (let j = 0; j < nc; j++) o.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]);
                    out.push(o);
                }
                return out;
            },
            setValues(v) {
                for (let i = 0; i < nr; i++) {
                    sh.rows[r - 1 + i] = sh.rows[r - 1 + i] || [];
                    for (let j = 0; j < nc; j++) sh.rows[r - 1 + i][c - 1 + j] = v[i][j];
                }
                return this;
            },
            setValue(v) { sh.rows[r - 1] = sh.rows[r - 1] || []; sh.rows[r - 1][c - 1] = v; return this; },
            clearContent() { for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (sh.rows[r - 1 + i]) sh.rows[r - 1 + i][c - 1 + j] = ''; return this; },
            setFontWeight() { return this; }, setNumberFormat() { return this; }
        };
    },
    appendRow(v) { const n = this.getLastRow(); this.rows.splice(n, 0, v.slice()); },
    deleteRow(i) { this.rows.splice(i - 1, 1); }
};

/* ---------- Apps Script globals ---------- */

const props = { PASSCODE: 'test123' };
if (KEY) props.GEMINI_KEY = KEY;
if (process.env.GEMINI_MODEL) props.GEMINI_MODEL = process.env.GEMINI_MODEL;

// UrlFetchApp.fetch is synchronous in Apps Script, so shell out to curl.
// The key goes in on stdin as a curl config, so it never shows up in `ps`.
function fetchSync(url, opt) {
    const cfg = ['silent', 'show-error', 'max-time = 90', 'request = "POST"', 'url = "' + url + '"',
        'write-out = "\\n%{http_code}"', 'data-binary = @-'];
    Object.keys(opt.headers || {}).forEach(h => cfg.push('header = "' + h + ': ' + opt.headers[h] + '"'));
    cfg.push('header = "Content-Type: application/json"');
    // payload goes through a temp file; the key is only in the config on stdin
    const tmp = path.join(require('os').tmpdir(), 'packd-' + process.pid + '.json');
    fs.writeFileSync(tmp, opt.payload, { mode: 0o600 });
    cfg[cfg.indexOf('data-binary = @-')] = 'data-binary = "@' + tmp + '"';
    try {
        const out = execFileSync('curl', ['--config', '-'], { input: cfg.join('\n'), encoding: 'utf8', maxBuffer: 20e6 });
        const i = out.lastIndexOf('\n');
        const code = Number(out.slice(i + 1));
        return { getResponseCode: () => code, getContentText: () => out.slice(0, i) };
    } catch (e) {
        throw new Error('network: ' + String(e.message).split('\n')[0]);
    } finally {
        try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    }
}

const ctx = {
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => sheets[n], insertSheet: n => (sheets[n] = new Sheet(n)) }) },
    PropertiesService: { getScriptProperties: () => ({
        getProperty: k => (k in props ? props[k] : null),
        setProperty: (k, v) => { props[k] = v; },
        setProperties: o => Object.assign(props, o),
        deleteProperty: k => { delete props[k]; }
    }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Session: { getScriptTimeZone: () => 'Asia/Kolkata' },
    Utilities: {
        getUuid: () => require('crypto').randomUUID(),
        formatDate: (d, tz, f) => (f === 'yyyy-MM-dd' ? d.toISOString().slice(0, 10) : d.toISOString())
    },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => ({ s, setMimeType() { return this; } }) },
    UrlFetchApp: { fetch: fetchSync },
    console
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'Code.gs'), 'utf8'), ctx);
// GEMINI_URL_OVERRIDE is only for testing this script against a stand-in server
if (process.env.GEMINI_URL_OVERRIDE) vm.runInContext('GEMINI_URL = ' + JSON.stringify(process.env.GEMINI_URL_OVERRIDE), ctx);

const call = o => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(Object.assign({ passcode: 'test123' }, o)) } }).s);

/* ---------- Sample data for --check ---------- */

function seedSample() {
    const w = (id, name, category, warmth, qty, wears) => ({ id, name, category, warmth, qty, wears, notes: '' });
    call({ action: 'saveMany', table: 'wardrobe', records: [
        w('w-under', 'Underwear', 'innerwear', 2, 7, 1), w('w-socks', 'Socks', 'socks', 2, 7, 1),
        w('w-tee', 'T-shirts', 'top', 1, 6, 1), w('w-sweater', 'Sweater', 'top', 3, 2, 4),
        w('w-jeans', 'Jeans', 'bottom', 2, 2, 4), w('w-light', 'Light jacket', 'outer', 1, 1, 99),
        w('w-puffer', 'Winter jacket', 'outer', 3, 1, 99), w('w-shoes', 'Sneakers', 'footwear', 2, 1, 99)
    ] });
    call({ action: 'save', table: 'trips', record: {
        id: 'trip-1', name: 'Manali', destination: 'Manali, Himachal Pradesh, India', country: 'IN',
        startDate: '2026-12-20', endDate: '2026-12-26', purpose: 'trek', laundry: 'no',
        climate: JSON.stringify({ tmin: -4, tmax: 11, rain: 60, src: 'sample' })
    } });
    call({ action: 'saveMany', table: 'packing', records: [
        { id: 'trip-1:w-under', tripId: 'trip-1', key: 'w-under', name: 'Underwear', category: 'innerwear', kind: 'item', need: 7 },
        { id: 'trip-1:w-sweater', tripId: 'trip-1', key: 'w-sweater', name: 'Sweater', category: 'top', kind: 'item', need: 1 },
        { id: 'trip-1:w-puffer', tripId: 'trip-1', key: 'w-puffer', name: 'Winter jacket', category: 'outer', kind: 'item', need: 1 }
    ] });
}

const ERR = {
    ai_not_configured: 'GEMINI_KEY is not set. Run with: GEMINI_KEY=your-key node apps-script/dev-server.js',
    ai_key_rejected: 'Gemini rejected the key (401/403). Check it was copied in full and the project is active.',
    ai_rate_limited: 'Gemini returned 429: rate limit or free quota used up. Wait a minute and retry.',
    ai_unreachable: 'Could not reach Gemini. Check your internet connection.',
    ai_bad_reply: 'Gemini answered, but not in the expected format.',
    ai_failed: 'Gemini returned an error.'
};

if (CHECK) {
    seedSample();
    console.log('Asking Gemini about a sample 7-day Manali trek…');
    const started = Date.now();
    const r = call({ action: 'aiSuggest', tripId: 'trip-1' });
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (!r.ok) {
        console.error('\nFAILED (' + r.error + (r.detail ? ': ' + r.detail : '') + ')\n' + (ERR[r.error] || ''));
        process.exit(1);
    }
    console.log('\nOK in ' + secs + 's with model ' + r.model + '\n');
    console.log('Summary: ' + r.summary + '\n');
    if (!r.suggestions.length) console.log('(no changes suggested)');
    r.suggestions.forEach(s => console.log('  ' + s.action.toUpperCase().padEnd(6) + s.name + (s.qty ? ' x' + s.qty : '') + '  - ' + s.reason));
    console.log('\nThe key, model name, request format and reply parsing all work.');
    process.exit(0);
}

/* ---------- Local server ---------- */

const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png' };
http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/exec') {
        let body = '';
        req.on('data', d => { body += d; });
        req.on('end', () => {
            let out;
            try { out = ctx.doPost({ postData: { contents: body } }).s; }
            catch (e) { out = JSON.stringify({ ok: false, error: String(e.message || e) }); }
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(out);
        });
        return;
    }
    let p = path.join(ROOT, decodeURIComponent(u.pathname));
    if (!p.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    if (p.endsWith(path.sep)) p += 'index.html';
    fs.readFile(p, (e, d) => {
        if (e) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'application/octet-stream' });
        res.end(d);
    });
}).listen(PORT, '127.0.0.1', () => {
    const api = encodeURIComponent('http://localhost:' + PORT + '/exec');
    console.log('Packd local bench running. Gemini: ' + (KEY ? 'REAL key set' : 'no key (AI panel will say it is not set up)'));
    console.log('Open: http://localhost:' + PORT + '/luggage/?api=' + api);
    console.log('Passcode: test123   (data is in memory only; Ctrl+C to stop)');
});
