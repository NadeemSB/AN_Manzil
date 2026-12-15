/* ===================================
   PACKD — travel luggage assistant
   Trips, wardrobe and bags live in the same Google Sheet as the tenants dashboard
   (tabs Wardrobe, Trips, Bags, Packing) through the same Apps Script web app and passcode.
   Each bag has a QR label that opens ?bag=<id>: what is in it and what still has to go in.
   Weather comes from Open-Meteo (free, no key). Wardrobe photos are shrunk to a small
   square thumbnail on the device and stored in the sheet.
   =================================== */

(function () {
    'use strict';

    const SCRIPT_URL = (function () {
        const local = ['localhost', '127.0.0.1'].indexOf(location.hostname) !== -1;
        const override = local ? new URLSearchParams(location.search).get('api') : null;
        return override || 'https://script.google.com/macros/s/AKfycbyG6E8g4w-czTAZHuGotmwwSCyIJVQoFZ_gxQnOs1qr5h7vnKGHfZvw-2K7RHYHZz1Ffw/exec';
    })();
    const LUGGAGE_VERSION = 3;                     // must match LUGGAGE_VERSION in apps-script/Code.gs
    const PASS_KEY = 'anmanzil.passcode.v1';       // shared with the tenants dashboard (same site)
    const CACHE_KEY = 'anmanzil.luggage.v1';       // last copy, for reading a bag while offline
    const PHOTO_PX = 320;                          // thumbnail edge in pixels
    const PHOTO_MAX = 45000;                       // characters; must match long.photo in Code.gs

    const P = window.Planner;
    const PURPOSE = { leisure: 'Holiday', business: 'Work', wedding: 'Wedding', trek: 'Trek', beach: 'Beach' };
    const ESS_LABEL = { documents: 'Documents & money', electronics: 'Electronics', toiletries: 'Toiletries & health',
                        weather: 'For the weather', gear: 'Other things' };

    const STARTER = [
        ['Underwear', 'innerwear', 2, 7, 1], ['Socks', 'socks', 2, 7, 1],
        ['T-shirts', 'top', 1, 6, 1], ['Casual shirts', 'top', 2, 4, 2], ['Sweater', 'top', 3, 1, 4],
        ['Jeans', 'bottom', 2, 2, 4], ['Trousers', 'bottom', 2, 2, 3], ['Shorts', 'bottom', 1, 2, 2],
        ['Night wear', 'night', 1, 2, 3],
        ['Light jacket', 'outer', 1, 1, 99], ['Winter jacket', 'outer', 3, 1, 99],
        ['Formal / festive outfit', 'formal', 2, 3, 1],
        ['Sneakers', 'footwear', 2, 1, 99]
    ];

    /* ---------- Icons (inline SVG, stroke = currentColor) ---------- */

    const svg = (d, extra) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"' + (extra || '') + '>' + d + '</svg>';
    const I = {
        sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
        snow: svg('<path d="M12 2v20M4.9 7l14.2 10M4.9 17 19.1 7"/><path d="m9 4 3 2 3-2M9 20l3-2 3 2"/>'),
        rain: svg('<path d="M20 15.5A4.5 4.5 0 0 0 17.5 7a6 6 0 0 0-11.4 1.5A4 4 0 0 0 7 16h10"/><path d="M8 19v2M12 18v3M16 19v2"/>'),
        cloud: svg('<path d="M17.5 19a4.5 4.5 0 1 0-1.4-8.8A6 6 0 0 0 4.5 12 3.5 3.5 0 0 0 6 19z"/>'),
        mild: svg('<path d="M12 3v2M5.6 5.6 7 7M3 12h2M19 12h2M17 7l1.4-1.4"/><path d="M8 12a4 4 0 0 1 7.8-1.2A3.5 3.5 0 1 1 16.5 18H9a3 3 0 0 1-1-5.8"/>'),
        bag: svg('<rect x="4" y="7" width="16" height="13" rx="3"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M9 11v5M15 11v5"/>'),
        plus: svg('<path d="M12 5v14M5 12h14"/>', ' stroke-width="2.4"'),
        check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>', ' stroke-width="2.8"'),
        back: svg('<path d="M15 6l-6 6 6 6"/>', ' width="18" height="18" stroke-width="2.4"'),
        pin: svg('<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>'),
        cal: svg('<rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/>'),
        qr: svg('<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18h2M18 14h2"/>'),
        edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>'),
        refresh: svg('<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/>'),
        trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>'),
        list: svg('<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>', ' stroke-width="2.4"'),
        plane: svg('<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>'),
        doc: svg('<path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>'),
        plug: svg('<path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5"/>'),
        drop: svg('<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>'),
        star: svg('<path d="m12 3 2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.6 6.6 19.5l1.2-6L3.3 9.3l6.1-.7z"/>'),
        tee: svg('<path d="M20.4 6.6 16 4a4 4 0 0 1-8 0L3.6 6.6a1 1 0 0 0-.5 1.2l1.2 3.6a1 1 0 0 0 1.3.6L7 11.5V20a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-8.5l1.4.5a1 1 0 0 0 1.3-.6l1.2-3.6a1 1 0 0 0-.5-1.2z"/>'),
        pants: svg('<path d="M7 3h10l1 18h-4.5L12 10l-1.5 11H6z"/><path d="M7 7h10"/>'),
        sock: svg('<path d="M9 3h6v9l3.5 3.5a3 3 0 0 1-4.2 4.3L9 14.5z"/><path d="M9 7h6"/>'),
        coat: svg('<path d="M8 3 4 6v15h5V11M16 3l4 3v15h-5V11M8 3l4 5 4-5M12 8v13"/>'),
        shoe: svg('<path d="M3 17v-3.5c0-1 .8-1.5 1.7-1.2L9 14l3-6 3 1-1 4 5.5 1.5A3 3 0 0 1 22 17.4V18H3z"/><path d="M3 18h19"/>'),
        moon: svg('<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>'),
        tie: svg('<path d="m10 3 2 2 2-2M10 3h4l-1 4 2 10-3 4-3-4 2-10z"/>'),
        swim: svg('<path d="M3 18c2 0 2-1.5 4.5-1.5S9.5 18 12 18s2-1.5 4.5-1.5S19 18 21 18M3 14c2 0 2-1.5 4.5-1.5S9.5 14 12 14s2-1.5 4.5-1.5S19 14 21 14"/><circle cx="16" cy="6" r="2"/><path d="m6 11 4-4 3 3"/>'),
        brief: svg('<path d="M6 8h12a1 1 0 0 1 1 1v3c0 2-3 4-7 4s-7-2-7-4V9a1 1 0 0 1 1-1z"/><path d="M5 12v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7"/>'),
        gift: svg('<rect x="4" y="9" width="16" height="11" rx="1.5"/><path d="M3 9h18v-0M12 9v11M12 9S10.5 4 8 4.5 7 9 12 9zm0 0s1.5-5 4-4.5S17 9 12 9z"/>'),
        bolt: svg('<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>'),
        spark: svg('<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>')
    };
    const CAT_ICON = { innerwear: I.tee, socks: I.sock, top: I.tee, bottom: I.pants, night: I.moon,
                       outer: I.coat, formal: I.tie, swim: I.swim, footwear: I.shoe };
    const ESS_ICON = { documents: I.doc, electronics: I.plug, toiletries: I.drop, weather: I.sun, gear: I.star };

    const state = {
        passcode: '', loaded: false, blocked: '',
        wardrobe: [], trips: [], bags: [], packing: [],
        view: 'trips', tripId: null, bagId: null, wfilter: 'all',
        editingTrip: null, editingItem: null, place: null, photo: '',
        aiOn: false, ai: {}             // ai[tripId] = { busy, error, summary, suggestions, done: Set }
    };

    const $ = s => document.querySelector(s);
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
    const bagUid = () => {
        const a = new Uint8Array(6); crypto.getRandomValues(a);
        return 'B' + Array.from(a, n => 'abcdefghjkmnpqrstuvwxyz23456789'[n % 31]).join('');
    };
    const isPhoto = s => /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(String(s || ''));
    const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));

    /* ---------- Dates ---------- */

    const pad = n => String(n).padStart(2, '0');
    const isoOf = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    const today = () => isoOf(new Date());
    function addDays(iso, n) { const [y, m, d] = iso.split('-').map(Number); return isoOf(new Date(y, m - 1, d + n)); }
    function addYears(iso, n) { const [y, m, d] = iso.split('-').map(Number); return isoOf(new Date(y + n, m - 1, d)); }
    const fmtDate = iso => {
        const [y, m, d] = String(iso).split('-').map(Number);
        return y ? new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '';
    };
    const daysUntil = iso => {                         // 0 = today, negative = already started
        const [y, m, d] = String(iso).split('-').map(Number);
        const now = new Date();
        return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
    };

    /* ---------- Storage on this device ---------- */

    function readPass() { try { return localStorage.getItem(PASS_KEY) || ''; } catch (e) { return ''; } }
    function writePass(v) { try { if (v) localStorage.setItem(PASS_KEY, v); else localStorage.removeItem(PASS_KEY); } catch (e) { /* ignore */ } }
    function saveCache() {
        try {
            localStorage.setItem(CACHE_KEY, JSON.stringify({
                wardrobe: state.wardrobe, trips: state.trips, bags: state.bags, packing: state.packing
            }));
        } catch (e) {
            // Photos can fill the browser's storage; keep the offline copy without them
            try {
                localStorage.setItem(CACHE_KEY, JSON.stringify({
                    wardrobe: state.wardrobe.map(w => Object.assign({}, w, { photo: '' })),
                    trips: state.trips, bags: state.bags, packing: state.packing
                }));
            } catch (e2) { /* ignore */ }
        }
    }
    function loadCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { return null; } }

    /* ---------- Sheet backend ---------- */

    async function api(action, payload) {
        const res = await fetch(SCRIPT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // no CORS preflight
            body: JSON.stringify(Object.assign({ action, passcode: state.passcode }, payload))
        });
        if (!res.ok) throw new Error('http_' + res.status);
        const data = await res.json();
        if (!data.ok) {
            const err = new Error(data.error || 'failed');
            err.code = data.error || 'failed';
            throw err;
        }
        return data;
    }
    const saveRecord = (table, record) => api('save', { table, record });
    const deleteRecord = (table, id) => api('delete', { table, id });
    const saveMany = (table, records, removeWhere) => api('saveMany', { table, records, removeWhere });

    const AUTH = ['wrong_passcode', 'locked', 'not_configured'];
    function errorMessage(err) {
        const code = err && err.code;
        if (code === 'wrong_passcode') return "Hmm, that passcode isn't right.";
        if (code === 'locked') return 'Too many tries. Take a 15 minute break.';
        if (code === 'not_configured') return 'The PASSCODE script property is not set in Apps Script.';
        if (code === 'busy') return 'The sheet is busy. Try again in a moment.';
        if (code === 'invalid_photo') return 'That photo could not be saved. Try a different one.';
        if (code === 'ai_not_configured') return 'AI is not set up. Add GEMINI_KEY in Apps Script.';
        if (code === 'ai_daily_limit') return "That's today's AI limit. Try again tomorrow.";
        if (code === 'ai_rate_limited') return 'Gemini is busy or out of free quota. Try again in a minute.';
        if (code === 'ai_key_rejected') return 'Gemini rejected the API key. Check GEMINI_KEY.';
        if (code === 'ai_unreachable') return "Couldn't reach Gemini. Try again.";
        if (code === 'ai_bad_reply') return 'Gemini sent a reply we could not read. Try again.';
        if (code === 'ai_failed') return 'Gemini could not answer right now. Try again.';
        if (code === 'unknown_action' || code === 'unknown_table') return 'The sheet script needs updating. Redeploy apps-script/Code.gs.';
        if (err instanceof TypeError || (err && /^http_/.test(err.message))) return "Can't reach the sheet. Check your connection.";
        return 'Could not save (' + (code || (err && err.message) || 'error') + ').';
    }

    let toastTimer = null;
    function toast(msg, isError) {
        const el = $('#toast');
        el.textContent = msg;
        el.className = 'toast' + (isError ? ' err' : '');
        el.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 4500 : 2200);
    }

    function setSync(mode, label) {
        document.body.dataset.sync = mode;
        $('#syncText').textContent = label || ({ syncing: 'Syncing…', online: 'Synced', offline: 'Offline' }[mode]);
    }
    function notice(msg) { $('#notice').textContent = msg || ''; $('#notice').hidden = !msg; }

    function showLock(msg) {
        lockBusy(false);
        $('#lock').hidden = false;
        $('#lockMsg').textContent = msg || '';
        setTimeout(() => $('#lockPass').focus(), 50);
    }

    // Spinner on the unlock button while the sheet checks the passcode
    function lockBusy(on) {
        const btn = $('#lockGo');
        btn.disabled = on;
        btn.classList.toggle('busy', on);
        btn.setAttribute('aria-busy', on ? 'true' : 'false');
        btn.querySelector('.lock-go-text').textContent = on ? 'Checking…' : 'Unlock';
        $('#lockPass').disabled = on;
    }

    function applyData(d) {
        state.wardrobe = Array.isArray(d.wardrobe) ? d.wardrobe : [];
        state.trips = Array.isArray(d.trips) ? d.trips : [];
        state.bags = Array.isArray(d.bags) ? d.bags : [];
        state.packing = Array.isArray(d.packing) ? d.packing : [];
    }

    async function connect() {
        setSync('syncing');
        notice('');
        render();
        try {
            const data = await api('luggageList');
            applyData(data);
            state.aiOn = !!data.ai;
            writePass(state.passcode);
            saveCache();
            state.loaded = true;
            $('#lock').hidden = true;
            if (data.luggage !== LUGGAGE_VERSION) {
                state.blocked = 'Update the sheet script to save changes.';
                setSync('offline', 'Read-only');
                notice('The sheet script is a different version. Redeploy apps-script/Code.gs to save changes.');
            } else {
                state.blocked = '';
                setSync('online');
            }
        } catch (err) {
            if (err && AUTH.indexOf(err.code) !== -1) {
                state.passcode = '';
                writePass('');
                state.loaded = false;
                setSync('offline', 'Locked');
                showLock(errorMessage(err));
                render();
                return;
            }
            const cached = loadCache();
            if (cached) applyData(cached);
            state.loaded = !!cached;
            state.blocked = "You're offline, so changes can't be saved.";
            setSync('offline');
            notice(errorMessage(err) + (cached ? ' Showing your last saved copy.' : ''));
            if (!cached && !$('#lock').hidden) {           // first unlock with no connection
                showLock(errorMessage(err));
                return;
            }
            $('#lock').hidden = true;
        }
        lockBusy(false);
        render();
    }

    function writable() {
        if (!state.blocked) return true;
        toast(state.blocked, true);
        return false;
    }

    function reportError(err) {
        if (err && AUTH.indexOf(err.code) !== -1) {
            state.passcode = '';
            writePass('');
            document.querySelectorAll('dialog[open]').forEach(d => d.close());
            showLock(errorMessage(err));
        } else {
            toast(errorMessage(err), true);
        }
    }

    // Disable a button while the sheet saves; state changes only after the sheet confirms.
    async function saving(button, work) {
        const label = button ? button.innerHTML : '';
        if (button) { button.disabled = true; button.textContent = 'Saving…'; }
        try { await work(); saveCache(); return true; }
        catch (err) { reportError(err); return false; }
        finally { if (button) { button.disabled = false; button.innerHTML = label; } }
    }

    // One-tap changes (ticking a row) show at once and roll back if the sheet refuses.
    async function quick(apply, undo, work) {
        if (!writable()) return;
        apply(); render();
        try { await work(); saveCache(); }
        catch (err) { undo(); render(); reportError(err); }
    }

    /* ---------- In-page dialogs (replace prompt/confirm) ---------- */

    function ask(title, value) {
        return new Promise(resolve => {
            const dlg = $('#askDlg');
            $('#askTitle').textContent = title;
            $('#askInp').value = value || '';
            let done = false;
            const finish = v => { if (!done) { done = true; resolve(v); } };
            $('#askForm').onsubmit = e => { e.preventDefault(); const v = $('#askInp').value.trim(); dlg.close(); finish(v || null); };
            dlg.addEventListener('close', () => finish(null), { once: true });
            dlg.showModal();
            setTimeout(() => { $('#askInp').focus(); $('#askInp').select(); }, 60);
        });
    }

    /* ---------- Weather (Open-Meteo) ---------- */

    async function geocode(name) {
        const url = 'https://geocoding-api.open-meteo.com/v1/search?count=5&language=en&format=json&name=' + encodeURIComponent(name);
        const res = await fetch(url);
        if (!res.ok) throw new Error('geo_' + res.status);
        const data = await res.json();
        return (data.results || []).map(r => ({
            lat: r.latitude, lon: r.longitude, country: r.country_code || '',
            label: [r.name, r.admin1, r.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ')
        }));
    }

    const avg = list => {
        const xs = list.filter(v => typeof v === 'number' && Number.isFinite(v));
        return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
    };

    // Forecast when the whole trip is within the next 15 days, otherwise the same dates in
    // the most recent year with recorded data ("typical" weather).
    async function fetchClimate(trip) {
        if (trip.lat === '' || trip.lat == null || !Number.isFinite(Number(trip.lat))) return null;
        const loc = 'latitude=' + trip.lat + '&longitude=' + trip.lon + '&timezone=auto';
        const now = today();
        let start = trip.startDate, end = trip.endDate;

        if (end >= now && end <= addDays(now, 15)) {
            if (start < now) start = now;
            const res = await fetch('https://api.open-meteo.com/v1/forecast?' + loc +
                '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
                '&start_date=' + start + '&end_date=' + end);
            if (!res.ok) throw new Error('weather_' + res.status);
            const d = (await res.json()).daily || {};
            return pack(d.temperature_2m_min, d.temperature_2m_max, avg(d.precipitation_probability_max || []), 'forecast');
        }

        let years = 0;
        while (addYears(end, -years) > addDays(now, -7)) years++;
        start = addYears(start, -years);
        end = addYears(end, -years);
        const res = await fetch('https://archive-api.open-meteo.com/v1/archive?' + loc +
            '&daily=temperature_2m_max,temperature_2m_min,precipitation_sum' +
            '&start_date=' + start + '&end_date=' + end);
        if (!res.ok) throw new Error('weather_' + res.status);
        const d = (await res.json()).daily || {};
        const rain = (d.precipitation_sum || []).filter(v => typeof v === 'number');
        const wetShare = rain.length ? 100 * rain.filter(v => v >= 1).length / rain.length : NaN;
        return pack(d.temperature_2m_min, d.temperature_2m_max, wetShare, years ? 'typical, from ' + start.slice(0, 4) : 'recorded');

        function pack(mins, maxs, rainPct, src) {
            const tmin = avg(mins || []), tmax = avg(maxs || []);
            if (!Number.isFinite(tmin) || !Number.isFinite(tmax)) return null;
            return { tmin: Math.round(tmin * 10) / 10, tmax: Math.round(tmax * 10) / 10,
                     rain: Number.isFinite(rainPct) ? Math.round(rainPct) : 0, src };
        }
    }

    function climateOf(trip) {
        try { const c = JSON.parse(trip.climate || 'null'); return c && Number.isFinite(c.tmax) ? c : null; }
        catch (e) { return null; }
    }
    function wxIcon(c) {
        if (!c) return I.cloud;
        const w = P.classify(c);
        return w.freezing ? I.snow : w.rainy ? I.rain : w.cold ? I.cloud : w.hot ? I.sun : I.mild;
    }
    const tempText = c => c ? Math.round(c.tmin) + '° – ' + Math.round(c.tmax) + '°C' : 'Weather unknown';

    /* ---------- Packing list for a trip ---------- */

    // Rebuild a trip's list from the planner, keeping what is already packed.
    function planRows(trip) {
        const plan = P.buildPlan(trip, climateOf(trip), state.wardrobe);
        const old = state.packing.filter(r => r.tripId === trip.id);
        const byKey = new Map(old.map(r => [r.key, r]));
        const keys = new Set();
        const rows = plan.rows.map(r => {
            keys.add(r.key);
            return { id: trip.id + ':' + r.key, tripId: trip.id, key: r.key, name: r.name,
                     category: r.category, kind: r.kind, need: r.need, bagId: (byKey.get(r.key) || {}).bagId || '' };
        });
        // Hand-added items stay, and so does anything already packed that the new plan dropped.
        old.forEach(r => {
            if (keys.has(r.key)) return;
            if (r.kind === 'extra') rows.push(r);
            else if (r.bagId) rows.push(Object.assign({}, r, { kind: 'extra' }));
        });
        return rows;
    }

    async function storePlan(trip) {
        const rows = planRows(trip);
        await saveMany('packing', rows, { field: 'tripId', value: trip.id });
        state.packing = state.packing.filter(r => r.tripId !== trip.id).concat(rows);
    }

    const rowsOf = tripId => state.packing.filter(r => r.tripId === tripId);
    const bagsOf = tripId => state.bags.filter(b => b.tripId === tripId);
    const findTrip = id => state.trips.find(t => t.id === id);
    const findBag = id => state.bags.find(b => b.id === id);
    const findItem = id => state.wardrobe.find(w => w.id === id);

    function progress(rows) {
        const done = rows.filter(r => r.bagId).length;
        return { done, total: rows.length, pct: rows.length ? Math.round(100 * done / rows.length) : 0 };
    }
    const bar = pct => '<div class="bar-track" role="progressbar" aria-valuenow="' + pct + '" aria-valuemin="0" aria-valuemax="100"><div class="bar-fill" style="width:' + pct + '%"></div></div>';
    // Square meter that fills from the bottom
    function ring(pct) {
        return '<span class="ring" role="img" aria-label="' + pct + '% packed">' +
            '<span class="ring-fill" style="height:' + pct + '%"></span><span class="ring-num">' + pct + '%</span></span>';
    }

    /* ---------- Navigation ---------- */

    function go(view, id, replace) {
        state.view = view;
        if (view === 'trip') state.tripId = id;
        if (view === 'bag') state.bagId = id;
        const params = new URLSearchParams();
        if (view === 'trip') params.set('trip', id);
        else if (view === 'bag') params.set('bag', id);
        else if (view !== 'trips') params.set('tab', view);
        const testApi = new URLSearchParams(location.search).get('api');   // keep a localhost test backend
        if (testApi) params.set('api', testApi);
        const qs = params.toString();
        history[replace ? 'replaceState' : 'pushState'](null, '', location.pathname + (qs ? '?' + qs : ''));
        render();
        window.scrollTo(0, 0);
    }

    function readUrl() {
        const q = new URLSearchParams(location.search);
        if (q.get('bag')) { state.view = 'bag'; state.bagId = q.get('bag'); }
        else if (q.get('trip')) { state.view = 'trip'; state.tripId = q.get('trip'); }
        else state.view = ['wardrobe', 'bags'].indexOf(q.get('tab')) !== -1 ? q.get('tab') : 'trips';
    }

    /* ---------- Rendering ---------- */

    function render() {
        const tab = state.view === 'trip' ? 'trips' : state.view === 'bag' ? 'bags' : state.view;
        document.querySelectorAll('.nav-btn').forEach(t => t.setAttribute('aria-current', t.dataset.tab === tab ? 'page' : 'false'));
        const main = $('#main');
        if (!state.loaded) {
            main.innerHTML = document.body.dataset.sync === 'syncing'
                ? '<div class="empty"><div class="empty-art">' + I.bag + '</div><h3>Unpacking your data…</h3></div>' : '';
            return;
        }
        main.innerHTML = ({ trips: viewTrips, trip: viewTrip, wardrobe: viewWardrobe, bags: viewBags, bag: viewBag }[state.view] || viewTrips)();
    }

    function tripCard(t, past) {
        const p = progress(rowsOf(t.id));
        const c = climateOf(t);
        return '<button type="button" class="trip-card' + (past ? ' past' : '') + '" data-act="openTrip" data-id="' + esc(t.id) + '">' +
            '<span class="wx">' + wxIcon(c) + '</span>' +
            '<span class="trip-main"><span class="trip-name">' + esc(t.name) + '</span>' +
            '<span class="trip-meta">' + esc(fmtDate(t.startDate)) + ' – ' + esc(fmtDate(t.endDate)) + ' · ' + esc(tempText(c)) + '</span></span>' +
            ring(p.pct) + '</button>';
    }

    function viewTrips() {
        const now = today();
        const trips = state.trips.slice().sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)));
        const upcoming = trips.filter(t => String(t.endDate) >= now);
        const past = trips.filter(t => String(t.endDate) < now).reverse();

        let html = '<div class="page-head"><div><span class="eyebrow">' + I.plane.replace('<svg', '<svg width="14" height="14"') + ' Your trips</span>' +
            '<h2>Where to next?</h2></div>' +
            '<button class="btn btn-hot" data-act="newTrip">' + I.plus + '<span>Trip</span></button></div>';

        if (!state.wardrobe.length) {
            html += '<div class="tip"><span>Add your clothes first. Your packing list is built from what you own.</span>' +
                    '<button class="btn btn-sm btn-hot" data-act="tab" data-tab="wardrobe">Wardrobe</button></div>';
        }

        if (!trips.length) {
            return html + '<div class="empty"><div class="empty-art">' + I.plane + '</div><h3>No trips yet</h3>' +
                '<p>Tell us where and when. We check the weather and work out exactly what to pack.</p>' +
                '<button class="btn btn-hot" data-act="newTrip">' + I.plus + '<span>Plan a trip</span></button></div>';
        }

        const next = upcoming[0];
        if (next) {
            const p = progress(rowsOf(next.id));
            const c = climateOf(next);
            const d = daysUntil(next.startDate);
            const countdown = d > 0 ? '<b>' + d + '</b><span>' + (d === 1 ? 'day' : 'days') + ' to go</span>'
                                    : '<b>' + I.plane.replace('<svg', '<svg width="30" height="30"') + '</b><span>On now</span>';
            html += '<button type="button" class="hero" data-act="openTrip" data-id="' + esc(next.id) + '">' +
                '<div class="hero-top"><div><span class="eyebrow">Up next</span><h2>' + esc(next.name) + '</h2>' +
                '<p class="hero-sub">' + esc(fmtDate(next.startDate)) + ' – ' + esc(fmtDate(next.endDate)) + ' · ' +
                plural(P.tripDays(next.startDate, next.endDate), 'day') + '</p></div>' +
                '<div class="hero-count">' + countdown + '</div></div>' +
                '<div class="chips"><span class="chip">' + wxIcon(c) + esc(tempText(c)) + '</span>' +
                '<span class="chip">' + esc(PURPOSE[next.purpose] || '') + '</span></div>' +
                '<div class="hero-progress">' + bar(p.pct) + '<p>' + p.done + ' of ' + p.total + ' packed</p></div></button>';
        }

        const rest = upcoming.slice(1);
        if (rest.length) html += '<div class="section"><div class="section-head"><h3>Coming up</h3></div><div class="grid cols">' + rest.map(t => tripCard(t)).join('') + '</div></div>';
        if (past.length) html += '<details class="past-list"><summary>Past trips (' + past.length + ')</summary><div class="grid cols">' + past.map(t => tripCard(t, true)).join('') + '</div></details>';
        return html;
    }

    function thumbFor(r) {
        if (r.kind === 'essential') return '<span class="thumb ess">' + (ESS_ICON[r.category] || I.star) + '</span>';
        const item = (r.kind === 'item' || r.kind === 'extra') ? findItem(r.key) : null;   // extras can come from the wardrobe
        if (r.kind === 'extra' && !item) return '<span class="thumb ess">' + I.star + '</span>';
        if (item && isPhoto(item.photo)) return '<span class="thumb"><img src="' + item.photo + '" alt="" loading="lazy"></span>';
        return '<span class="thumb">' + (CAT_ICON[r.category] || I.tee) + '</span>';
    }

    function rowText(r) {
        return '<span class="item-text"><span class="item-name">' + esc(r.name) +
            (r.need > 1 ? '<span class="qty">×' + r.need + '</span>' : '') + '</span>' +
            (r.kind === 'missing' ? '<span class="item-sub"><span class="badge buy">buy or borrow</span></span>' :
             r.kind === 'extra' ? '<span class="item-sub">' + (findItem(r.key) ? 'Added from wardrobe' : 'Added by you') + '</span>' : '') + '</span>';
    }

    function tripRow(r, bags) {
        let control;
        if (bags.length) {
            control = '<select class="inp bag-pick' + (r.bagId ? ' set' : '') + '" data-act="assign" data-id="' + esc(r.id) + '" aria-label="Bag for ' + esc(r.name) + '">' +
                '<option value="">Not packed</option>' +
                bags.map(b => '<option value="' + esc(b.id) + '"' + (b.id === r.bagId ? ' selected' : '') + '>' + esc(b.label) + '</option>').join('') +
                (r.bagId && !bags.some(b => b.id === r.bagId) ? '<option value="' + esc(r.bagId) + '" selected>Removed bag</option>' : '') +
                '</select>';
        } else {
            control = '';
        }
        return '<li class="item' + (r.bagId ? ' packed' : '') + '">' + thumbFor(r) + rowText(r) + control + '</li>';
    }

    function groups(rows) {
        const out = [];
        P.CATEGORIES.forEach(cat => {
            const list = rows.filter(r => r.kind !== 'essential' && r.kind !== 'extra' && r.category === cat);
            if (list.length) out.push([P.LABEL[cat], list]);
        });
        Object.keys(ESS_LABEL).forEach(cat => {
            const list = rows.filter(r => r.kind === 'essential' && r.category === cat);
            if (list.length) out.push([ESS_LABEL[cat], list]);
        });
        const extra = rows.filter(r => r.kind === 'extra');
        if (extra.length) out.push(['Added by you', extra]);
        return out;
    }

    function viewTrip() {
        const t = findTrip(state.tripId);
        if (!t) return '<button class="back" data-act="tab" data-tab="trips">' + I.back + 'Trips</button>' +
            '<div class="empty"><h3>Trip not found</h3><p>It may have been deleted.</p></div>';
        const rows = rowsOf(t.id);
        const bags = bagsOf(t.id);
        const c = climateOf(t);
        const p = progress(rows);
        const plan = P.buildPlan(t, c, state.wardrobe);
        const clothes = rows.filter(r => r.kind !== 'essential');
        const pieces = clothes.reduce((n, r) => n + (Number(r.need) || 0), 0);
        const toBuy = rows.filter(r => r.kind === 'missing').length;

        let html = '<button class="back" data-act="tab" data-tab="trips">' + I.back + 'Trips</button>' +
            '<section class="hero"><div class="hero-top"><div><span class="eyebrow">' + esc(PURPOSE[t.purpose] || 'Trip') + (t.laundry === 'yes' ? ' · Laundry' : '') + '</span>' +
            '<h2>' + esc(t.name) + '</h2>' +
            '<p class="hero-sub">' + esc(fmtDate(t.startDate)) + ' – ' + esc(fmtDate(t.endDate)) + '</p></div>' +
            '<div class="hero-count"><b>' + p.pct + '%</b><span>packed</span></div></div>' +
            '<div class="chips"><span class="chip">' + I.pin + esc(t.destination.split(',')[0]) + '</span>' +
            '<span class="chip">' + wxIcon(c) + esc(tempText(c)) + '</span>' +
            (c ? '<span class="chip">' + esc(c.src) + '</span>' : '') + '</div>' +
            '<div class="hero-progress">' + bar(p.pct) + '<p>' + p.done + ' of ' + p.total + ' things packed</p></div>' +
            '<div class="hero-actions">' +
            '<button class="btn" data-act="rebuild" data-id="' + esc(t.id) + '">' + I.refresh + '<span>Refresh</span></button>' +
            '<button class="btn ghost" data-act="editTrip" data-id="' + esc(t.id) + '">' + I.edit + '<span>Edit</span></button>' +
            '<button class="btn ghost sq" data-act="deleteTrip" data-id="' + esc(t.id) + '" aria-label="Delete trip">' + I.trash + '</button>' +
            '</div></section>' +
            '<div class="stats"><div class="stat"><b>' + plural(plan.days, 'day').split(' ')[0] + '</b><span>' + (plan.days === 1 ? 'day' : 'days') + '</span></div>' +
            '<div class="stat"><b>' + pieces + '</b><span>pieces</span></div>' +
            '<div class="stat"><b>' + toBuy + '</b><span>to buy</span></div></div>' +
            (plan.notes.length > 1 ? '<ul class="notes">' + plan.notes.slice(1).map(n => '<li>' + esc(n) + '</li>').join('') + '</ul>' : '') +
            aiPanel(t);

        html += '<div class="section"><div class="section-head"><h3>Bags</h3></div><div class="scroller bag-strip">' +
            bags.map(b => {
                const n = rows.filter(r => r.bagId === b.id).length;
                return '<button class="bag-chip" data-act="openBag" data-id="' + esc(b.id) + '"><span class="thumb">' + I.bag + '</span>' +
                    '<span><b>' + esc(b.label) + '</b><span>' + plural(n, 'item') + '</span></span></button>';
            }).join('') +
            '<button class="bag-chip add" data-act="newBag" data-trip="' + esc(t.id) + '">' + I.plus.replace('<svg', '<svg width="18" height="18"') + 'Add bag</button></div>' +
            (bags.length ? '' : '<p class="muted small">Add a bag, then pick which bag each thing goes into. Every bag gets its own QR label.</p>') + '</div>';

        if (!rows.length) {
            html += '<div class="section"><div class="empty"><h3>No list yet</h3><p>Tap Refresh to build it.</p></div></div>';
            return html;
        }
        const g = groups(rows);
        const card = x => '<section class="card group"><h3>' + esc(x[0]) + '<small>' + x[1].filter(r => r.bagId).length + '/' + x[1].length + '</small></h3>' +
            '<ul class="items">' + x[1].map(r => tripRow(r, bags)).join('') + '</ul></section>';
        const half = Math.ceil(g.length / 2);
        html += '<div class="section"><div class="section-head"><h3>Packing list</h3></div><div class="split">' +
            '<div class="split-col">' + g.slice(0, half).map(card).join('') + '</div>' +
            '<div class="split-col">' + g.slice(half).map(card).join('') + '</div></div></div>';
        return html;
    }

    function warmDots(n) {
        n = Number(n) || 2;
        return '<span class="warm" aria-label="Warmth ' + n + ' of 3"><i class="on"></i><i' + (n >= 2 ? ' class="on"' : '') + '></i><i' + (n >= 3 ? ' class="on"' : '') + '></i></span>';
    }

    function viewWardrobe() {
        const total = state.wardrobe.reduce((n, i) => n + (Number(i.qty) || 0), 0);
        let html = '<div class="page-head"><div><span class="eyebrow">' + I.tee.replace('<svg', '<svg width="14" height="14"') + ' Your closet</span>' +
            '<h2>Wardrobe</h2>' + (state.wardrobe.length ? '<p>' + plural(total, 'piece') + ' · ' + plural(state.wardrobe.length, 'kind') + '</p>' : '') + '</div>' +
            '<button class="btn btn-hot" data-act="newItem">' + I.plus + '<span>Add</span></button></div>';

        if (!state.wardrobe.length) {
            return html + '<div class="empty"><div class="empty-art">' + I.tee + '</div><h3>Your closet is empty</h3>' +
                '<p>Add what you own, with a photo if you like. The planner picks from these.</p>' +
                '<button class="btn btn-hot" data-act="starter">' + I.bolt + '<span>Add a typical wardrobe</span></button>' +
                '<button class="btn" data-act="newItem">Add one by one</button></div>';
        }

        const counts = {};
        state.wardrobe.forEach(i => { counts[i.category] = (counts[i.category] || 0) + 1; });
        const cats = P.CATEGORIES.filter(c => counts[c]);
        if (state.wfilter !== 'all' && !counts[state.wfilter]) state.wfilter = 'all';
        html += '<div class="scroller" role="toolbar" aria-label="Filter by type">' +
            '<button class="filter" data-act="wfilter" data-cat="all" aria-pressed="' + (state.wfilter === 'all') + '">All<span class="count">' + state.wardrobe.length + '</span></button>' +
            cats.map(c => '<button class="filter" data-act="wfilter" data-cat="' + c + '" aria-pressed="' + (state.wfilter === c) + '">' +
                esc(P.LABEL[c]) + '<span class="count">' + counts[c] + '</span></button>').join('') + '</div>';

        const list = state.wardrobe
            .filter(i => state.wfilter === 'all' || i.category === state.wfilter)
            .sort((a, b) => P.CATEGORIES.indexOf(a.category) - P.CATEGORIES.indexOf(b.category) || String(a.name).localeCompare(String(b.name)));

        html += '<div class="wgrid">' + list.map(i =>
            '<button class="wtile" data-act="editItem" data-id="' + esc(i.id) + '">' +
            '<span class="wpic">' + (isPhoto(i.photo) ? '<img src="' + i.photo + '" alt="" loading="lazy">' : (CAT_ICON[i.category] || I.tee)) +
            '<span class="qty">×' + esc(i.qty) + '</span></span>' +
            '<span class="wbody"><span class="wname">' + esc(i.name) + '</span>' +
            '<span class="wmeta">' + warmDots(i.warmth) + '<span>' + (Number(i.wears) >= 99 ? 'whole trip' : esc(i.wears) + 'd / wash') + '</span></span></span>' +
            '</button>').join('') +
            '<button class="wtile add" data-act="newItem">' + I.plus + '<span>Add clothing</span></button></div>';
        return html;
    }

    function viewBags() {
        let html = '<div class="page-head"><div><span class="eyebrow">' + I.qr.replace('<svg', '<svg width="14" height="14"') + ' Scan &amp; pack</span><h2>Bags</h2></div>' +
            '<button class="btn btn-hot" data-act="newBag">' + I.plus + '<span>Bag</span></button></div>';
        if (!state.bags.length) {
            return html + '<div class="empty"><div class="empty-art">' + I.bag + '</div><h3>No bags yet</h3>' +
                '<p>Add one for each suitcase and stick its QR label on. Scan it any time to see what is inside.</p>' +
                '<button class="btn btn-hot" data-act="newBag">' + I.plus + '<span>Add a bag</span></button></div>';
        }
        return html + '<div class="grid cols">' + state.bags.slice().sort((a, b) => String(a.label).localeCompare(String(b.label))).map(b => {
            const t = findTrip(b.tripId);
            const n = state.packing.filter(r => r.bagId === b.id).length;
            const left = t ? rowsOf(t.id).filter(r => !r.bagId).length : 0;
            return '<button type="button" class="bag-card" data-act="openBag" data-id="' + esc(b.id) + '">' +
                '<span class="bag-icon">' + I.bag + '</span>' +
                '<span class="trip-main"><span class="trip-name">' + esc(b.label) + '</span>' +
                '<span class="trip-meta">' + (t ? esc(t.name) + ' · ' : 'No trip · ') + plural(n, 'item') + ' inside' +
                (t && left ? ' · ' + left + ' to go' : '') + '</span></span></button>';
        }).join('') + '</div>';
    }

    function viewBag() {
        const b = findBag(state.bagId);
        if (!b) return '<button class="back" data-act="tab" data-tab="bags">' + I.back + 'Bags</button>' +
            '<div class="empty"><h3>Bag not found</h3><p>It may have been deleted.</p></div>';
        const t = findTrip(b.tripId);
        const inBag = state.packing.filter(r => r.bagId === b.id);
        const tripRows = t ? rowsOf(t.id) : [];
        const todo = tripRows.filter(r => !r.bagId);
        const elsewhere = tripRows.filter(r => r.bagId && r.bagId !== b.id);
        const p = progress(tripRows);
        const upcoming = state.trips.filter(x => String(x.endDate) >= today() || x.id === b.tripId)
            .sort((x, y) => String(x.startDate).localeCompare(String(y.startDate)));

        const line = (r, packed) => '<li class="item' + (packed ? ' packed' : '') + '">' + thumbFor(r) + rowText(r) +
            '<button class="tick" data-act="' + (packed ? 'unpack' : 'pack') + '" data-id="' + esc(r.id) + '" aria-pressed="' + packed + '" ' +
            'aria-label="' + (packed ? (r.kind === 'extra' ? 'Remove ' : 'Take out ') : 'Pack ') + esc(r.name) + '">' + I.check + '</button></li>';

        let html = '<button class="back" data-act="tab" data-tab="bags">' + I.back + 'Bags</button>' +
            '<section class="hero"><div class="hero-top"><div><span class="eyebrow">Bag</span><h2>' + esc(b.label) + '</h2>' +
            '<p class="hero-sub">' + plural(inBag.length, 'thing') + ' inside' + (t ? ' · ' + todo.length + ' still to pack' : '') + '</p></div>' +
            '<div class="hero-count"><b>' + inBag.length + '</b><span>inside</span></div></div>' +
            '<select class="inp" data-act="bagTrip" data-id="' + esc(b.id) + '" aria-label="Trip for this bag">' +
            '<option value="">Not on a trip</option>' +
            upcoming.map(x => '<option value="' + esc(x.id) + '"' + (x.id === b.tripId ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('') +
            '</select>' +
            (t ? '<div class="hero-progress">' + bar(p.pct) + '<p>Whole trip: ' + p.done + ' of ' + p.total + ' packed</p></div>' : '') +
            '<div class="hero-actions">' +
            '<button class="btn" data-act="qr" data-id="' + esc(b.id) + '">' + I.qr + '<span>QR label</span></button>' +
            (t ? '<button class="btn ghost" data-act="openTrip" data-id="' + esc(t.id) + '">' + I.list + '<span>List</span></button>' : '') +
            '<button class="btn ghost sq" data-act="renameBag" data-id="' + esc(b.id) + '" aria-label="Rename bag">' + I.edit + '</button>' +
            '<button class="btn ghost sq" data-act="deleteBag" data-id="' + esc(b.id) + '" aria-label="Delete bag">' + I.trash + '</button>' +
            '</div></section>';

        html += '<div class="split section"><div class="split-col">';
        if (t) {
            html += '<section class="card group"><h3>Still to pack<small>' + todo.length + '</small></h3>' +
                (todo.length ? '<ul class="items">' + todo.map(r => line(r, false)).join('') + '</ul>'
                             : '<p class="all-done">' + I.check.replace('<svg', '<svg width="22" height="22"') + 'Everything is packed. Have a great trip!</p>') + '</section>';
        } else {
            html += '<div class="empty"><h3>Pick a trip</h3><p>Choose a trip above to see what still needs to go in.</p></div>';
        }
        html += '</div><div class="split-col">';
        html += '<section class="card group"><h3>In this bag<small>' + inBag.length + '</small></h3>' +
            (inBag.length ? '<ul class="items">' + inBag.map(r => line(r, true)).join('') + '</ul>' : '<p class="muted" style="padding:6px 0 12px">Nothing yet. Tick things off as they go in.</p>') +
            (t ? '<button class="btn btn-hot btn-block from-wardrobe" data-act="fromWardrobe" data-id="' + esc(b.id) + '">' +
                 I.tee + '<span>Add from wardrobe</span></button>' +
                 '<form class="add-row" data-act="addExtra" data-id="' + esc(b.id) + '">' +
                 '<input class="inp" name="extra" placeholder="Or type something else…" maxlength="80" required aria-label="Add something else">' +
                 '<button class="btn btn-soft" type="submit" aria-label="Add">' + I.plus + '</button></form>' : '') + '</section>';
        if (elsewhere.length) {
            html += '<section class="card group"><h3>In other bags<small>' + elsewhere.length + '</small></h3><ul class="items">' +
                elsewhere.map(r => '<li class="item packed">' + thumbFor(r) + '<span class="item-text"><span class="item-name">' + esc(r.name) + '</span>' +
                    '<span class="item-sub">' + esc((findBag(r.bagId) || { label: 'Removed bag' }).label) + '</span></span></li>').join('') + '</ul></section>';
        }
        html += '</div></div>';
        return html;
    }

    /* ---------- Trip form ---------- */

    function setPurpose(v) {
        document.querySelectorAll('input[name="tPurpose"]').forEach(r => { r.checked = r.value === v; });
    }
    function getPurpose() {
        const r = document.querySelector('input[name="tPurpose"]:checked');
        return r ? r.value : 'leisure';
    }

    function openTripForm(trip) {
        state.editingTrip = trip || null;
        state.place = trip && trip.lat !== '' ? { lat: trip.lat, lon: trip.lon, country: trip.country, label: trip.destination } : null;
        $('#tripDlgTitle').textContent = trip ? 'Edit trip' : 'New trip';
        $('#tDest').value = trip ? trip.destination : '';
        $('#tName').value = trip && trip.name !== trip.destination ? trip.name : '';
        $('#tStart').value = trip ? trip.startDate : '';
        $('#tEnd').value = trip ? trip.endDate : '';
        setPurpose(trip ? trip.purpose : 'leisure');
        $('#tLaundry').checked = !!trip && trip.laundry === 'yes';
        $('#tPlaces').innerHTML = '';
        $('#tPlace').textContent = state.place ? 'Weather for ' + state.place.label : '';
        $('#tErr').textContent = '';
        $('#tSave').textContent = trip ? 'Save & refresh list' : 'Save & make my list';
        $('#tripDlg').showModal();
    }

    async function findPlaces() {
        const q = $('#tDest').value.trim();
        if (!q) return;
        $('#tPlaces').innerHTML = '<span class="hint">Searching…</span>';
        try {
            const found = await geocode(q);
            if (!found.length) { $('#tPlaces').innerHTML = '<span class="hint">No place found. Try a city name.</span>'; return; }
            $('#tPlaces').found = found;
            $('#tPlaces').innerHTML = found.map((p, i) =>
                '<button type="button" class="place" data-place="' + i + '">' + I.pin + '<span>' + esc(p.label) + '</span></button>').join('');
        } catch (e) {
            $('#tPlaces').innerHTML = '<span class="hint">Could not search places right now.</span>';
        }
    }

    async function submitTrip(e) {
        e.preventDefault();
        if (!writable()) return;
        const dest = $('#tDest').value.trim();
        const start = $('#tStart').value, end = $('#tEnd').value;
        if (!start || !end || end < start) { $('#tErr').textContent = 'The return date must be on or after the start date.'; return; }

        await saving($('#tSave'), async () => {
            if (!state.place) {
                const found = await geocode(dest).catch(() => []);
                if (found[0]) state.place = found[0];
            }
            const old = state.editingTrip;
            const trip = {
                id: old ? old.id : uid(),
                name: $('#tName').value.trim() || dest.split(',')[0],
                destination: state.place ? state.place.label : dest,
                country: state.place ? state.place.country : '',
                lat: state.place ? state.place.lat : '', lon: state.place ? state.place.lon : '',
                startDate: start, endDate: end,
                purpose: getPurpose(), laundry: $('#tLaundry').checked ? 'yes' : 'no',
                climate: ''
            };
            const climate = await fetchClimate(trip).catch(() => null);
            trip.climate = climate ? JSON.stringify(climate) : (old ? old.climate : '');
            await saveRecord('trips', trip);
            state.trips = state.trips.filter(t => t.id !== trip.id).concat(trip);
            await storePlan(trip);
            $('#tripDlg').close();
            toast(climate ? 'Packing list ready' : 'Saved. No weather found, so the list assumes mild weather.');
            go('trip', trip.id, !!old);
        });
    }

    async function rebuildTrip(id, button) {
        if (!writable()) return;
        const t = findTrip(id);
        if (!t) return;
        const ok = await saving(button, async () => {
            const climate = await fetchClimate(t).catch(() => null);
            const updated = Object.assign({}, t, { climate: climate ? JSON.stringify(climate) : t.climate });
            if (updated.climate !== t.climate) {
                await saveRecord('trips', updated);
                state.trips = state.trips.map(x => x.id === id ? updated : x);
            }
            await storePlan(updated);
        });
        render();
        if (ok) toast('List refreshed');
    }

    async function deleteTrip(id) {
        const t = findTrip(id);
        if (!t || !writable()) return;
        if (!confirm('Delete "' + t.name + '" and its packing list? Your bags are kept.')) return;
        const ok = await saving(null, async () => {
            await saveMany('packing', [], { field: 'tripId', value: id });
            const freed = bagsOf(id).map(b => Object.assign({}, b, { tripId: '' }));
            if (freed.length) await saveMany('bags', freed);
            await deleteRecord('trips', id);
            state.packing = state.packing.filter(r => r.tripId !== id);
            state.bags = state.bags.map(b => b.tripId === id ? Object.assign({}, b, { tripId: '' }) : b);
            state.trips = state.trips.filter(x => x.id !== id);
        });
        if (ok) { toast('Trip deleted'); go('trips', null, true); }
    }

    /* ---------- Wardrobe form + photos ---------- */

    function showPhoto(dataUrl) {
        state.photo = dataUrl || '';
        const has = isPhoto(state.photo);
        $('#iPhotoImg').hidden = !has;
        if (has) $('#iPhotoImg').src = state.photo; else $('#iPhotoImg').removeAttribute('src');
        $('#iPhotoEmpty').hidden = has;
        $('#iPhotoBox').classList.toggle('has', has);
        $('#iPhotoRemove').hidden = !has;
    }

    // Centre-crop to a square and shrink until it fits in one sheet cell.
    async function makeThumb(file) {
        let source;
        try {
            source = await createImageBitmap(file, { imageOrientation: 'from-image' });
        } catch (e) {
            source = await new Promise((resolve, reject) => {
                const img = new Image();
                const url = URL.createObjectURL(file);
                img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
                img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad_image')); };
                img.src = url;
            });
        }
        const w = source.width, h = source.height;
        const side = Math.min(w, h);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        for (const px of [PHOTO_PX, 260, 200]) {
            canvas.width = canvas.height = px;
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, px, px);
            ctx.drawImage(source, (w - side) / 2, (h - side) / 2, side, side, 0, 0, px, px);
            for (const q of [0.8, 0.65, 0.5]) {
                let url = canvas.toDataURL('image/webp', q);
                if (url.indexOf('data:image/webp') !== 0) url = canvas.toDataURL('image/jpeg', q);   // Safari
                if (url.length <= PHOTO_MAX) { if (source.close) source.close(); return url; }
            }
        }
        if (source.close) source.close();
        throw new Error('too_big');
    }

    async function pickPhoto(e) {
        const file = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!file) return;
        if (!/^image\//.test(file.type)) { toast('Please choose an image.', true); return; }
        $('#iPhotoBox').classList.add('busy');
        try { showPhoto(await makeThumb(file)); }
        catch (err) { toast('Could not read that photo. Try another one.', true); }
        finally { $('#iPhotoBox').classList.remove('busy'); }
    }

    function openItemForm(item) {
        state.editingItem = item || null;
        $('#itemDlgTitle').textContent = item ? 'Edit clothing' : 'Add clothing';
        $('#iName').value = item ? item.name : '';
        const cat = item ? item.category : (state.wfilter !== 'all' ? state.wfilter : 'top');
        $('#iCat').value = cat;
        $('#iQty').value = item ? item.qty : 1;
        $('#iWears').value = item ? item.wears : P.DEFAULT_WEARS[cat];
        $('#iNotes').value = item ? item.notes : '';
        const warm = String(item ? item.warmth : 2);
        document.querySelectorAll('input[name="iWarm"]').forEach(r => { r.checked = r.value === warm; });
        $('#iDelete').hidden = !item;
        $('#iErr').textContent = '';
        showPhoto(item ? item.photo : '');
        $('#itemDlg').showModal();
    }

    async function submitItem(e) {
        e.preventDefault();
        if (!writable()) return;
        const old = state.editingItem;
        const warm = document.querySelector('input[name="iWarm"]:checked');
        const item = {
            id: old ? old.id : uid(),
            name: $('#iName').value.trim(),
            category: $('#iCat').value,
            warmth: warm ? Number(warm.value) : 2,
            qty: Math.min(99, Math.max(0, Number($('#iQty').value) || 0)),
            wears: Math.min(99, Math.max(1, Number($('#iWears').value) || 1)),
            notes: $('#iNotes').value.trim(),
            photo: isPhoto(state.photo) ? state.photo : ''
        };
        if (!item.name) { $('#iErr').textContent = 'Give it a name.'; return; }
        const ok = await saving($('#iSave'), async () => {
            await saveRecord('wardrobe', item);
            state.wardrobe = state.wardrobe.filter(i => i.id !== item.id).concat(item);
        });
        if (ok) { $('#itemDlg').close(); render(); toast(old ? 'Updated' : 'Added to your wardrobe'); }
    }

    async function deleteItem() {
        const item = state.editingItem;
        if (!item || !writable() || !confirm('Delete "' + item.name + '" from your wardrobe?')) return;
        const ok = await saving($('#iDelete'), async () => {
            await deleteRecord('wardrobe', item.id);
            state.wardrobe = state.wardrobe.filter(i => i.id !== item.id);
        });
        if (ok) { $('#itemDlg').close(); render(); }
    }

    async function addStarter(button) {
        if (!writable()) return;
        const items = STARTER.map(s => ({ id: uid(), name: s[0], category: s[1], warmth: s[2], qty: s[3], wears: s[4], notes: '', photo: '' }));
        const ok = await saving(button, async () => {
            await saveMany('wardrobe', items);
            state.wardrobe = state.wardrobe.concat(items);
        });
        if (ok) { render(); toast('Added. Tap any piece to edit or add a photo.'); }
    }

    /* ---------- Bags ---------- */

    async function newBag(tripId) {
        if (!writable()) return;
        const label = await ask('Name this bag', 'Bag ' + (state.bags.length + 1));
        if (!label) return;
        const bag = { id: bagUid(), label: label.slice(0, 60), tripId: tripId || '' };
        const ok = await saving(null, async () => {
            await saveRecord('bags', bag);
            state.bags = state.bags.concat(bag);
        });
        if (ok) { if (tripId) render(); else go('bag', bag.id); }
    }

    async function updateBag(id, change) {
        const b = findBag(id);
        if (!b || !writable()) { render(); return; }
        const updated = Object.assign({}, b, change);
        await saving(null, async () => {
            await saveRecord('bags', updated);
            state.bags = state.bags.map(x => x.id === id ? updated : x);
        });
        render();
    }

    async function deleteBag(id) {
        const b = findBag(id);
        if (!b || !writable()) return;
        if (!confirm('Delete "' + b.label + '"? Things in it go back to "still to pack". Things you added by hand are removed.')) return;
        const keep = state.packing.filter(r => r.bagId === id && r.kind !== 'extra').map(r => Object.assign({}, r, { bagId: '' }));
        const ok = await saving(null, async () => {
            await saveMany('packing', keep, { field: 'bagId', value: id });
            await deleteRecord('bags', id);
            state.packing = state.packing.filter(r => r.bagId !== id).concat(keep);
            state.bags = state.bags.filter(x => x.id !== id);
        });
        if (ok) { toast('Bag deleted'); go('bags', null, true); }
    }

    function setRowBag(rowId, bagId) {
        const row = state.packing.find(r => r.id === rowId);
        if (!row) return;
        const before = row.bagId;
        const updated = Object.assign({}, row, { bagId: bagId });
        quick(
            () => { state.packing = state.packing.map(r => r.id === rowId ? updated : r); },
            () => { state.packing = state.packing.map(r => r.id === rowId ? Object.assign({}, r, { bagId: before }) : r); },
            () => saveRecord('packing', updated)
        );
    }

    function removeExtra(rowId) {
        const row = state.packing.find(r => r.id === rowId);
        if (!row) return;
        quick(
            () => { state.packing = state.packing.filter(r => r.id !== rowId); },
            () => { state.packing = state.packing.concat(row); },
            () => deleteRecord('packing', rowId)
        );
    }

    function addExtra(bagId, name) {
        const b = findBag(bagId);
        if (!b || !b.tripId || !name) return;
        const key = 'extra-' + uid();
        const row = { id: b.tripId + ':' + key, tripId: b.tripId, key: key, name: name.slice(0, 80),
                      category: 'gear', kind: 'extra', need: 1, bagId: bagId };
        quick(
            () => { state.packing = state.packing.concat(row); },
            () => { state.packing = state.packing.filter(r => r.id !== row.id); },
            () => saveRecord('packing', row)
        );
    }

    /* ---------- AI suggestions (Gemini, via Apps Script) ---------- */

    const AI_VERB = { add: 'Add', remove: 'Drop', more: 'More', fewer: 'Fewer' };

    function aiPanel(t) {
        const a = state.ai[t.id];
        const head = '<div class="ai-head"><h3>' + I.spark + 'AI suggestions</h3>' +
            (a && !a.busy && a.suggestions ? '<button class="btn btn-sm" data-act="aiClose">Hide</button>' : '') + '</div>';

        if (!state.aiOn) {
            return '<section class="card ai-card section">' + head +
                '<p class="key-note">Add a <b>GEMINI_KEY</b> Script property in Apps Script to get personal suggestions from Gemini.</p></section>';
        }
        if (!a) {
            return '<section class="card ai-card section">' + head +
                '<p class="ai-sum">Gemini looks at this trip, the weather, your wardrobe and what you packed before, then suggests changes.</p>' +
                '<div class="ai-foot"><button class="btn btn-hot" data-act="aiAsk" data-id="' + esc(t.id) + '">' + I.spark + '<span>Get AI suggestions</span></button></div></section>';
        }
        if (a.busy) {
            return '<section class="card ai-card section">' + head +
                '<p class="ai-loading"><span class="spin" aria-hidden="true"></span>Thinking about your trip…</p></section>';
        }
        if (a.error) {
            return '<section class="card ai-card section">' + head + '<p class="ai-sum">' + esc(a.error) + '</p>' +
                '<div class="ai-foot"><button class="btn btn-hot" data-act="aiAsk" data-id="' + esc(t.id) + '">' + I.refresh + '<span>Try again</span></button></div></section>';
        }

        const open = a.suggestions.filter((s, i) => !a.done.has(i)).length;
        const rows = a.suggestions.map((s, i) => {
            const item = s.wardrobeId ? findItem(s.wardrobeId) : null;
            const pic = item && isPhoto(item.photo) ? '<span class="thumb"><img src="' + item.photo + '" alt=""></span>'
                      : '<span class="thumb' + (item ? '' : ' ess') + '">' + (item ? (CAT_ICON[item.category] || I.tee) : I.star) + '</span>';
            const done = a.done.has(i);
            return '<li>' + pic + '<span class="item-text"><span class="item-name">' + esc(s.name) +
                (s.qty > 1 ? '<span class="qty">×' + s.qty + '</span>' : '') +
                '<span class="ai-tag' + (s.action === 'remove' || s.action === 'fewer' ? ' drop' : '') + '">' + AI_VERB[s.action] + '</span></span>' +
                '<span class="ai-why">' + esc(s.reason) + '</span></span>' +
                (done ? '<span class="btn btn-sm btn-add on" aria-label="Applied">' + I.check + '</span>'
                      : '<button class="btn btn-sm" data-act="aiApply" data-i="' + i + '">Accept</button>') + '</li>';
        }).join('');

        return '<section class="card ai-card section">' + head +
            (a.summary ? '<p class="ai-sum">' + esc(a.summary) + '</p>' : '') +
            (a.suggestions.length ? '<ul class="ai-list">' + rows + '</ul>' : '<p class="ai-sum">Your list already looks right for this trip.</p>') +
            '<div class="ai-foot">' +
            (open > 1 ? '<button class="btn btn-hot" data-act="aiAll">' + I.check + '<span>Accept all (' + open + ')</span></button>' : '') +
            '<button class="btn" data-act="aiAsk" data-id="' + esc(t.id) + '">' + I.refresh + '<span>Ask again</span></button></div>' +
            '<p class="hint" style="margin-top:10px">Suggestions by Gemini. Check them before you pack.</p></section>';
    }

    async function askAi(tripId) {
        if (!findTrip(tripId)) return;
        state.ai[tripId] = { busy: true };
        render();
        try {
            const res = await api('aiSuggest', { tripId });
            state.ai[tripId] = { summary: res.summary, suggestions: res.suggestions || [], done: new Set() };
        } catch (err) {
            if (err && AUTH.indexOf(err.code) !== -1) { delete state.ai[tripId]; reportError(err); return; }
            state.ai[tripId] = { error: errorMessage(err) };
        }
        if (state.view === 'trip' && state.tripId === tripId) render();
    }

    // Turn one suggestion into a change on the trip's packing rows. Returns the row to save
    // (or delete), or null when nothing needs to change.
    function aiChange(tripId, s) {
        const key = s.wardrobeId || ('ai-' + String(s.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40));
        const row = state.packing.find(r => r.tripId === tripId && (r.key === key ||
            (!s.wardrobeId && String(r.name).toLowerCase() === String(s.name).toLowerCase())));
        const item = s.wardrobeId ? findItem(s.wardrobeId) : null;

        if (s.action === 'remove') return row ? { del: row } : null;
        if (row) return Number(row.need) === s.qty ? null : { save: Object.assign({}, row, { need: s.qty }) };
        return { save: { id: tripId + ':' + key, tripId, key, name: item ? item.name : s.name,
                         category: item ? item.category : 'gear', kind: 'extra', need: Math.max(1, s.qty), bagId: '' } };
    }

    async function applyAi(tripId, i, quiet) {
        const a = state.ai[tripId];
        if (!a || !a.suggestions || a.done.has(i) || !writable()) return false;
        const ch = aiChange(tripId, a.suggestions[i]);
        try {
            if (ch && ch.del) {
                await deleteRecord('packing', ch.del.id);
                state.packing = state.packing.filter(r => r.id !== ch.del.id);
            } else if (ch && ch.save) {
                await saveRecord('packing', ch.save);
                state.packing = state.packing.filter(r => r.id !== ch.save.id).concat(ch.save);
            }
            a.done.add(i);
            saveCache();
            if (!quiet) { render(); toast('Updated your list'); }
            return true;
        } catch (err) { reportError(err); return false; }
    }

    async function applyAllAi(tripId) {
        const a = state.ai[tripId];
        if (!a || !a.suggestions || !writable()) return;
        const dels = [], saves = [];
        a.suggestions.forEach((s, i) => {
            if (a.done.has(i)) return;
            const ch = aiChange(tripId, s);
            if (ch && ch.del) dels.push(ch.del); else if (ch && ch.save) saves.push(ch.save);
        });
        const ok = await saving(document.querySelector('[data-act="aiAll"]'), async () => {
            if (saves.length) await saveMany('packing', saves);
            for (const d of dels) await deleteRecord('packing', d.id);
            const gone = new Set(dels.map(d => d.id).concat(saves.map(x => x.id)));
            state.packing = state.packing.filter(r => !gone.has(r.id)).concat(saves);
        });
        if (ok) { a.suggestions.forEach((s, i) => a.done.add(i)); render(); toast('All suggestions applied'); }
    }

    /* ---------- Add from wardrobe into a bag ---------- */

    // A wardrobe piece is either already a row on this trip's list (the planner picked it,
    // or it was added before) or not on the list at all.
    function rowForPiece(tripId, itemId) {
        return state.packing.find(r => r.tripId === tripId && r.key === itemId);
    }

    function openWardrobePicker(bagId) {
        const b = findBag(bagId);
        if (!b || !b.tripId) return;
        state.pickBag = bagId;
        $('#wardSearch').value = '';
        $('#wardSub').textContent = 'Tap to put a piece into ' + b.label + '. Planned pieces are packed from your list; anything else is added to it.';
        renderWardrobePicker();
        $('#wardDlg').showModal();
    }

    function renderWardrobePicker() {
        const b = findBag(state.pickBag);
        if (!b) return;
        const q = $('#wardSearch').value.trim().toLowerCase();
        const items = state.wardrobe
            .filter(i => !q || String(i.name).toLowerCase().indexOf(q) !== -1 || String(P.LABEL[i.category] || '').toLowerCase().indexOf(q) !== -1)
            .sort((a, c) => P.CATEGORIES.indexOf(a.category) - P.CATEGORIES.indexOf(c.category) || String(a.name).localeCompare(String(c.name)));

        if (!state.wardrobe.length) {
            $('#wardList').innerHTML = '<li class="pick-row"><span class="muted">Your wardrobe is empty. Add clothes in the Wardrobe tab first.</span></li>';
            return;
        }
        if (!items.length) { $('#wardList').innerHTML = '<li class="pick-row"><span class="muted">Nothing matches.</span></li>'; return; }

        $('#wardList').innerHTML = items.map(i => {
            const row = rowForPiece(b.tripId, i.id);
            const here = row && row.bagId === b.id;
            const other = row && row.bagId && !here ? findBag(row.bagId) : null;
            const status = here ? 'In this bag'
                : other ? 'In ' + other.label
                : row ? 'On your list' + (row.need > 1 ? ' ×' + row.need : '')
                : 'Not planned';
            const pic = isPhoto(i.photo) ? '<span class="thumb"><img src="' + i.photo + '" alt=""></span>'
                                         : '<span class="thumb">' + (CAT_ICON[i.category] || I.tee) + '</span>';
            const label = here ? 'Remove' : other ? 'Move here' : 'Add';
            return '<li class="pick-row' + (here ? ' done' : '') + '">' + pic +
                '<span class="item-text"><span class="item-name">' + esc(i.name) + '<span class="qty">×' + esc(i.qty) + '</span></span>' +
                '<span class="item-sub">' + esc(P.LABEL[i.category] || '') + ' · ' + esc(status) + '</span></span>' +
                '<button type="button" class="btn btn-add' + (here ? ' on' : '') + '" data-piece="' + esc(i.id) + '" aria-pressed="' + !!here + '">' +
                (here ? I.check : I.plus) + '<span>' + label + '</span></button></li>';
        }).join('');
    }

    function togglePiece(itemId) {
        const b = findBag(state.pickBag);
        const item = findItem(itemId);
        if (!b || !item || !writable()) return;
        const row = rowForPiece(b.tripId, itemId);
        const after = () => renderWardrobePicker();

        if (row && row.bagId === b.id) {
            // Take it out: a planned row goes back to "still to pack"; a hand-added one is removed
            if (row.kind === 'extra') removeExtra(row.id); else setRowBag(row.id, '');
        } else if (row) {
            setRowBag(row.id, b.id);                       // planned (or in another bag): pack it here
        } else {
            const added = { id: b.tripId + ':' + item.id, tripId: b.tripId, key: item.id, name: item.name,
                            category: item.category, kind: 'extra', need: 1, bagId: b.id };
            quick(
                () => { state.packing = state.packing.concat(added); },
                () => { state.packing = state.packing.filter(r => r.id !== added.id); },
                () => saveRecord('packing', added)
            );
        }
        after();
    }

    /* ---------- QR labels ---------- */

    function bagUrl(id) { return location.origin + location.pathname + '?bag=' + encodeURIComponent(id); }

    function qrSvg(text) {
        if (typeof window.qrcode !== 'function') return '<p class="hint">QR library did not load. Check your connection.</p>';
        const qr = window.qrcode(0, 'M');
        qr.addData(text);
        qr.make();
        return qr.createSvgTag({ cellSize: 6, margin: 1, scalable: true });
    }

    function openQr(id) {
        const b = findBag(id);
        if (!b) return;
        $('#qrTitle').textContent = b.label;
        $('#qrBox').innerHTML = qrSvg(bagUrl(id));
        $('#qrPrint').dataset.id = id;
        $('#qrDlg').showModal();
    }

    function printQr(id) {
        const b = findBag(id);
        if (!b) return;
        $('#printArea').innerHTML = '<div class="label"><div class="label-qr">' + qrSvg(bagUrl(id)) + '</div>' +
            '<p class="label-name">' + esc(b.label) + '</p><p class="label-sub">Packd · scan to see what\'s inside</p></div>';
        window.print();
    }

    /* ---------- Events ---------- */

    function lockDevice() {
        if (!confirm('Lock this device? This also locks the tenants dashboard here. Your data stays in the sheet.')) return;
        state.passcode = '';
        writePass('');
        try { localStorage.removeItem(CACHE_KEY); } catch (e) { /* ignore */ }
        state.loaded = false;
        state.wardrobe = []; state.trips = []; state.bags = []; state.packing = [];
        setSync('offline', 'Locked');
        notice('');
        render();
        showLock('');
    }

    function bind() {
        P.CATEGORIES.forEach(c => {
            $('#iCat').insertAdjacentHTML('beforeend', '<option value="' + c + '">' + esc(P.LABEL[c]) + '</option>');
        });
        $('#iCat').addEventListener('change', () => {
            if (!state.editingItem) $('#iWears').value = P.DEFAULT_WEARS[$('#iCat').value];
        });
        document.querySelectorAll('[data-step]').forEach(b => b.addEventListener('click', () => {
            const inp = document.getElementById(b.dataset.for);
            const min = Number(inp.min), max = Number(inp.max);
            inp.value = Math.min(max, Math.max(min, (Number(inp.value) || 0) + Number(b.dataset.step)));
        }));
        $('#iPhoto').addEventListener('change', pickPhoto);
        $('#iPhotoRemove').addEventListener('click', () => showPhoto(''));

        $('#tabs').addEventListener('click', e => {
            const t = e.target.closest('.nav-btn');
            if (t) go(t.dataset.tab);
        });

        $('#main').addEventListener('click', e => {
            const el = e.target.closest('[data-act]');
            if (!el || el.tagName === 'SELECT' || el.tagName === 'FORM') return;
            const id = el.dataset.id;
            switch (el.dataset.act) {
                case 'tab': go(el.dataset.tab); break;
                case 'newTrip': openTripForm(null); break;
                case 'openTrip': go('trip', id); break;
                case 'editTrip': openTripForm(findTrip(id)); break;
                case 'rebuild': rebuildTrip(id, el); break;
                case 'deleteTrip': deleteTrip(id); break;
                case 'newItem': openItemForm(null); break;
                case 'editItem': openItemForm(findItem(id)); break;
                case 'wfilter': state.wfilter = el.dataset.cat; render(); break;
                case 'starter': addStarter(el); break;
                case 'newBag': newBag(el.dataset.trip); break;
                case 'openBag': go('bag', id); break;
                case 'renameBag': {
                    const b = findBag(id);
                    if (b) ask('Rename bag', b.label).then(label => { if (label) updateBag(id, { label: label.slice(0, 60) }); });
                    break;
                }
                case 'deleteBag': deleteBag(id); break;
                case 'qr': openQr(id); break;
                case 'fromWardrobe': openWardrobePicker(id); break;
                case 'aiAsk': askAi(id); break;
                case 'aiApply': applyAi(state.tripId, Number(el.dataset.i)); break;
                case 'aiAll': applyAllAi(state.tripId); break;
                case 'aiClose': delete state.ai[state.tripId]; render(); break;
                case 'pack': setRowBag(id, state.bagId); break;
                case 'unpack': {
                    const r = state.packing.find(x => x.id === id);
                    if (r && r.kind === 'extra') removeExtra(id); else setRowBag(id, '');
                    break;
                }
            }
        });

        $('#main').addEventListener('change', e => {
            const el = e.target.closest('select[data-act]');
            if (!el) return;
            if (el.dataset.act === 'assign') {
                if (writable()) setRowBag(el.dataset.id, el.value); else render();
            }
            if (el.dataset.act === 'bagTrip') updateBag(el.dataset.id, { tripId: el.value });
        });

        $('#main').addEventListener('submit', e => {
            const form = e.target.closest('form[data-act="addExtra"]');
            if (!form) return;
            e.preventDefault();
            const name = form.extra.value.trim();
            if (name) addExtra(form.dataset.id, name);
        });

        document.querySelectorAll('dialog').forEach(d => {
            d.addEventListener('click', e => {
                if (e.target === d || e.target.closest('[data-close]')) d.close();
            });
        });

        $('#wardSearch').addEventListener('input', renderWardrobePicker);
        $('#wardList').addEventListener('click', e => {
            const b = e.target.closest('[data-piece]');
            if (b) togglePiece(b.dataset.piece);
        });

        $('#tFind').addEventListener('click', findPlaces);
        $('#tDest').addEventListener('input', () => { state.place = null; $('#tPlace').textContent = ''; });
        $('#tDest').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); findPlaces(); } });
        $('#tPlaces').addEventListener('click', e => {
            const b = e.target.closest('[data-place]');
            if (!b) return;
            state.place = $('#tPlaces').found[Number(b.dataset.place)];
            $('#tDest').value = state.place.label;
            $('#tPlaces').innerHTML = '';
            $('#tPlace').textContent = 'Weather for ' + state.place.label;
        });
        $('#tripForm').addEventListener('submit', submitTrip);
        $('#itemForm').addEventListener('submit', submitItem);
        $('#iDelete').addEventListener('click', deleteItem);
        $('#qrPrint').addEventListener('click', e => printQr(e.currentTarget.dataset.id));

        $('#lockForm').addEventListener('submit', e => {
            e.preventDefault();
            if ($('#lockGo').disabled) return;
            state.passcode = $('#lockPass').value;
            $('#lockPass').value = '';
            $('#lockMsg').textContent = '';
            lockBusy(true);
            connect();
        });
        $('#lockBtn').addEventListener('click', lockDevice);
        window.addEventListener('popstate', () => { readUrl(); render(); });
    }

    bind();
    readUrl();
    state.passcode = readPass();
    if (state.passcode) connect();
    else { setSync('offline', 'Locked'); render(); showLock(''); }
})();
