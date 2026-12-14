/* ===================================
   AN MANZIL DASHBOARD
   Tenants:  rent tracked against a schedule (starting rent, raised by a yearly %
             on every move-in anniversary) plus annual maintenance.
   Building: elevator AMC, water-tank cleaning and common-area expenses, per year.
   Records live in a Google Sheet via an Apps Script web app.
   =================================== */

(function () {
    'use strict';

    const STORAGE_KEY = 'anmanzil.tenants.v1';     // local copy of the sheet, used only when offline
    const BSTORAGE_KEY = 'anmanzil.building.v1';
    const PASS_KEY = 'anmanzil.passcode.v1';

    // Google Apps Script web app that reads/writes the "AN Manzil Tenants" sheet.
    // The URL is not a secret; the passcode (never stored in this repo) is what protects the data.
    // On localhost only, ?api=<url> points the page at a test backend.
    const SCRIPT_URL = (function () {
        const local = ['localhost', '127.0.0.1'].indexOf(location.hostname) !== -1;
        const override = local ? new URLSearchParams(location.search).get('api') : null;
        return override || 'https://script.google.com/macros/s/AKfycbyG6E8g4w-czTAZHuGotmwwSCyIJVQoFZ_gxQnOs1qr5h7vnKGHfZvw-2K7RHYHZz1Ffw/exec';
    })();
    const SCRIPT_VERSION = 5;   // must match VERSION in apps-script/Code.gs

    const CYCLE_MONTHS = 12;    // rent increase and tenant maintenance both repeat yearly
    const SOON_DAYS = 30;       // something is "due" this many days before its date
    const DEFAULT_UNTIL = '2027-01';   // overall report counts rent increases up to the end of this month

    const PROPERTIES = [
        { id: 'an', name: 'AN Manzil', address: 'No. 92, 4th Main Road, Papanna Block, Ganganagar, Bangalore' },
        { id: 'nm', name: 'Nadeem Manzil', address: 'No. 23, 8th Main, 9th Cross, SBM Colony, Mathikere, Bangalore 560032' }
    ];
    const propName = id => (PROPERTIES.find(p => p.id === id) || { name: id || '' }).name;
    const UNITS = ['Ground Floor', 'Second Floor', 'Third Floor - Front', 'Third Floor - Rear'];

    // Building records. AMC and tank cleaning are scheduled (due date + paid date);
    // common-area maintenance is a list of amounts spent in the year.
    const BTYPES = {
        amc:    { label: 'Elevator AMC',            scheduled: true,  cycle: 12, hint: 'Yearly contract' },
        tank:   { label: 'Water tank cleaning',     scheduled: true,  cycle: 6,  hint: 'Every 6 months' },
        common: { label: 'Common area maintenance', scheduled: false, hint: 'Housekeeping, lighting, repairs' }
    };
    const BORDER = ['amc', 'tank', 'common'];

    const state = {
        view: 'tenants',
        tenants: [], filter: 'all', editingId: null,
        building: [], bProp: 'an', year: new Date().getFullYear(), editingItem: null,
        endingId: null, pastOpen: false, reportId: null, until: '2027-01',
        passcode: '', loaded: false, blocked: '', open: new Set()
    };

    const $ = sel => document.querySelector(sel);

    /* ---------- Formatting & date helpers ---------- */

    const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
    const money = n => inr.format(Number.isFinite(n) ? n : 0);
    const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
    // The sheet may hold 'yes', TRUE or similar if someone types in it directly
    const isYes = v => v === true || /^(yes|true|y|1)$/i.test(String(v == null ? '' : v).trim());
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));

    const DAY = 86400000;
    const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
    const parseISO = s => {
        if (!s) return null;
        const [y, m, d] = String(s).split('-').map(Number);
        return (y && m && d) ? new Date(y, m - 1, d) : null;
    };
    const toISO = d => {
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    };
    const fmtDate = d => d ? d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const daysFrom = (date, today) => Math.round((date - today) / DAY);

    // Add months, clamping to the month end (31 Jan + 1 month = 28/29 Feb)
    function addMonths(date, n) {
        const d = new Date(date.getFullYear(), date.getMonth() + n, 1);
        const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
        d.setDate(Math.min(date.getDate(), last));
        return d;
    }

    function monthsBetween(a, b) {
        let m = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
        if (b.getDate() < a.getDate()) m -= 1;
        return Math.max(0, m);
    }

    // "in 2 months", "overdue 1 month", "in 12 days" (under a month), "today"
    function whenText(date, today) {
        const days = daysFrom(date, today);
        if (days === 0) return 'today';
        const future = days > 0;
        const m = future ? monthsBetween(today, date) : monthsBetween(date, today);
        const span = m >= 1 ? plural(m, 'month', 'months') : plural(Math.abs(days), 'day', 'days');
        return future ? `in ${span}` : `overdue ${span}`;
    }

    function tenure(moveIn, today) {
        if (!moveIn || moveIn > today) return '';
        const m = monthsBetween(moveIn, today);
        const y = Math.floor(m / 12), r = m % 12;
        if (!y) return r ? `${r} mo` : 'new';
        return r ? `${y} yr ${r} mo` : `${y} yr`;
    }

    const initials = name => String(name || '?').trim().split(/\s+/).slice(0, 2)
        .map(w => w.charAt(0).toUpperCase()).join('') || '?';

    function statusFor(days) {
        if (days === null) return 'ok';
        if (days < 0) return 'over';
        return days <= SOON_DAYS ? 'due' : 'ok';
    }

    /* ---------- Tenant calculations ---------- */

    // Yearly steps from move-in. steps[0] is the starting rent; steps[i] is the rent from the
    // i-th anniversary. Each year's rent is the previous one plus pct%, rounded to the rupee.
    // Stops at the first step that is still in the future (the "next" increase).
    function rentSchedule(start, pct, moveIn, today) {
        const steps = [{ i: 0, date: moveIn, rent: start }];
        if (!(pct > 0)) return steps;
        let rent = start;
        for (let i = 1; i <= 80; i++) {
            const date = addMonths(moveIn, CYCLE_MONTHS * i);
            rent = Math.round(rent * (100 + pct) / 100);
            steps.push({ i, date, rent });
            if (date > today) break;
        }
        return steps;
    }

    // Next yearly maintenance date. After a billing is recorded it runs 12 months from that
    // record; before that it follows the move-in anniversaries.
    function nextCycleDate(lastDone, moveIn, today) {
        if (lastDone) return addMonths(lastDone, CYCLE_MONTHS);
        if (!moveIn) return null;
        let k = 1, d = addMonths(moveIn, CYCLE_MONTHS);
        while (d < today) { k += 1; d = addMonths(moveIn, CYCLE_MONTHS * k); }
        return d;
    }

    function compute(t, today) {
        const cur = num(t.rent);
        const pct = num(t.increasePct);
        const start = num(t.startRent);
        const moveIn = parseISO(t.moveIn);
        const advance = num(t.advance != null && t.advance !== '' ? t.advance : t.advancePaid);
        const agreement = isYes(t.agreement);

        // A tenancy with a move-out date on or before today is history: no schedule, no reminders
        const endDate = parseISO(t.endDate);
        if (endDate && endDate <= today) {
            return { today, ended: true, endDate, cur, pct, start, advance, moveIn, agreement,
                     sched: null, maint: null, items: [], soonest: null, next: null, tenure: tenure(moveIn, endDate) };
        }

        let sched = null;
        if (start > 0 && moveIn) {
            const steps = rentSchedule(start, pct, moveIn, today);
            const past = steps.filter(s => s.date <= today);
            const last = past.length ? past[past.length - 1] : null;
            const expected = last ? last.rent : start;
            const next = steps.find(s => s.i >= 1 && s.date > today) || null;
            const gap = expected - cur;               // > 0 means current rent is behind schedule
            let status = 'ok', date = null, target = null;

            if (cur > 0 && gap > 0 && last) {
                date = past.find(s => s.rent > cur).date; // first step not yet reflected in current rent
                status = 'over';
                target = expected;
            } else if (next && cur > 0 && cur < next.rent && daysFrom(next.date, today) <= SOON_DAYS) {
                status = 'due'; date = next.date; target = next.rent;
            }
            sched = { steps, expected, gap, next, status, date, target, cycles: last ? last.i : 0 };
        }

        let maint = null;
        const maintAmount = num(t.maintenance);
        if (maintAmount > 0) {
            const date = nextCycleDate(parseISO(t.maintLast), moveIn, today);
            if (date) maint = { date, status: statusFor(daysFrom(date, today)), amount: maintAmount };
        }

        const items = [];
        if (!sched) items.push({ kind: 'setup', sort: -1e9, over: false });
        else if (sched.status !== 'ok') items.push({ kind: 'rent', date: sched.date, sort: daysFrom(sched.date, today), over: sched.status === 'over', to: sched.target });
        if (maint && maint.status !== 'ok') items.push({ kind: 'maint', date: maint.date, sort: daysFrom(maint.date, today), over: maint.status === 'over' });
        if (!agreement) items.push({ kind: 'agreement', sort: 1e6, over: false }); // after anything with a date
        const soonest = items.length ? Math.min.apply(null, items.map(i => i.sort)) : null;

        const upcoming = [];
        if (sched && sched.next) upcoming.push({ date: sched.next.date, text: `Rent → ${money(sched.next.rent)}` });
        if (maint) upcoming.push({ date: maint.date, text: 'Maintenance' });
        upcoming.sort((a, b) => a.date - b.date);

        return { today, ended: false, endDate: null, cur, pct, start, advance, moveIn, agreement, sched, maint, items, soonest, next: upcoming[0] || null, tenure: tenure(moveIn, today) };
    }

    /* ---------- Building calculations ---------- */

    const yearOf = e => {
        const d = parseISO(e.dueDate) || parseISO(e.paidDate);
        return d ? d.getFullYear() : null;
    };

    function itemStatus(e, today) {
        if (e.paidDate) return 'paid';
        const due = parseISO(e.dueDate);
        if (!due) return 'open';
        return statusFor(daysFrom(due, today)) === 'ok' ? 'upcoming' : statusFor(daysFrom(due, today));
    }

    // Open (unpaid) scheduled items that are overdue or due within 30 days, any year.
    function buildingDue(prop, today) {
        return state.building.filter(e => (!prop || e.property === prop) && BTYPES[e.type] && BTYPES[e.type].scheduled)
            .filter(e => { const s = itemStatus(e, today); return s === 'over' || s === 'due'; });
    }

    /* ---------- Local copy (offline fallback only) ---------- */

    function loadCache(key) {
        try {
            const parsed = JSON.parse(localStorage.getItem(key) || '[]');
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) { return []; }
    }

    function saveCache() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state.tenants));
            localStorage.setItem(BSTORAGE_KEY, JSON.stringify(state.building));
        } catch (e) { /* best effort */ }
    }

    function readPasscode() {
        try { return localStorage.getItem(PASS_KEY) || ''; } catch (e) { return ''; }
    }

    function storePasscode(v) {
        try { if (v) localStorage.setItem(PASS_KEY, v); else localStorage.removeItem(PASS_KEY); } catch (e) { /* ignore */ }
    }

    const newId = () => (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 't' + Date.now() + Math.random().toString(16).slice(2);

    /* ---------- Toast ---------- */

    let toastTimer = null;
    function toast(message, isError) {
        const el = $('#toast');
        el.textContent = message;
        el.className = 'toast' + (isError ? ' err' : '');
        el.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 4500 : 2200);
    }

    /* ---------- Sheet backend ---------- */

    // text/plain avoids a CORS preflight, which Apps Script cannot answer.
    async function api(action, payload) {
        const res = await fetch(SCRIPT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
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

    const AUTH_ERRORS = {
        wrong_passcode: 'That passcode is not correct.',
        locked: 'Too many wrong attempts. Try again in 15 minutes.',
        not_configured: 'The PASSCODE script property is not set in Apps Script.'
    };

    function errorMessage(err) {
        if (err && AUTH_ERRORS[err.code]) return AUTH_ERRORS[err.code];
        if (err && err.code === 'busy') return 'The sheet is busy. Try again in a moment.';
        if (err instanceof TypeError || (err && /^http_/.test(err.message))) return "Can't reach the sheet. Check your connection.";
        return 'Could not complete that (' + ((err && (err.code || err.message)) || 'unknown error') + ').';
    }

    function setSync(mode, label) {
        document.body.dataset.sync = mode;
        $('#syncText').textContent = label || ({ syncing: 'Connecting…', online: 'Synced', offline: 'Offline' }[mode] || '');
    }

    function showOfflineBar(message) {
        $('#syncMsg').textContent = message;
        $('#syncBar').hidden = !message;
    }

    function showLock(message) {
        $('#lock').hidden = false;
        $('#lockMsg').textContent = message || '';
        document.body.style.overflow = 'hidden';
        setTimeout(() => $('#lockPass').focus({ preventScroll: true }), 50);
    }

    function hideLock() {
        $('#lock').hidden = true;
        $('#lockPass').value = '';
        $('#lockMsg').textContent = '';
        document.body.style.overflow = '';
    }

    async function connect() {
        setSync('syncing');
        showOfflineBar('');
        try {
            const data = await api('list');
            let tenants = data.tenants || [];
            const stale = data.version !== SCRIPT_VERSION;

            const local = loadCache(STORAGE_KEY);
            if (!stale && !tenants.length && local.length &&
                confirm(`The sheet is empty. Upload the ${local.length} tenant(s) saved on this device?`)) {
                await api('replaceAll', { tenants: local });
                tenants = local;
            }

            state.tenants = tenants;
            state.building = Array.isArray(data.building) ? data.building : [];
            storePasscode(state.passcode);
            saveCache();
            state.loaded = true;
            hideLock();

            if (stale) {
                state.blocked = 'Update the sheet script to save changes.';
                setSync('offline', 'Read-only');
                showOfflineBar('The sheet script is out of date. Redeploy apps-script/Code.gs to enable saving.');
            } else {
                state.blocked = '';
                setSync('online');
            }
            render();
        } catch (err) {
            if (err && (err.code === 'wrong_passcode' || err.code === 'locked' || err.code === 'not_configured')) {
                state.passcode = '';
                storePasscode('');
                state.tenants = [];
                state.building = [];
                state.loaded = false;
                setSync('offline');
                showLock(errorMessage(err));
                render();
                return;
            }
            // Network or server problem: show the last copy, read-only
            state.tenants = loadCache(STORAGE_KEY);
            state.building = loadCache(BSTORAGE_KEY);
            state.loaded = true;
            state.blocked = "You're offline, so changes can't be saved.";
            setSync('offline');
            showOfflineBar(errorMessage(err) + ' Showing the last saved copy.');
            hideLock();
            render();
        }
    }

    function requireWritable() {
        if (!state.blocked) return true;
        toast(state.blocked, true);
        return false;
    }

    function reportWriteError(err) {
        if (err && (err.code === 'wrong_passcode' || err.code === 'locked')) {
            state.passcode = '';
            storePasscode('');
            closeSheets();
            showLock(errorMessage(err));
        } else {
            toast(errorMessage(err), true);
        }
    }

    // Run a write against the sheet; local state changes only after the sheet confirms.
    async function withSaving(button, work) {
        const original = button ? button.textContent : '';
        if (button) { button.disabled = true; button.textContent = 'Saving…'; }
        try {
            await work();
            return true;
        } catch (err) {
            reportWriteError(err);
            return false;
        } finally {
            if (button) { button.disabled = false; button.textContent = original; }
        }
    }

    function lockDevice() {
        if (!confirm('Lock this device? Its saved copy is removed. Your records stay in the sheet.')) return;
        state.passcode = '';
        storePasscode('');
        state.tenants = [];
        state.building = [];
        state.loaded = false;
        try {
            localStorage.removeItem(STORAGE_KEY);
            localStorage.removeItem(BSTORAGE_KEY);
        } catch (e) { /* ignore */ }
        setSync('syncing');
        showOfflineBar('');
        render();
        showLock('');
    }

    /* ---------- Shared bits ---------- */

    const ICON_CHEV = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
    const ICON_CHECK = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>';
    const ICON_DOC = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/></svg>';
    const ICON_PLUS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

    function propSeg(selected, withAll, counts) {
        const tabs = (withAll ? [{ id: 'all', name: 'All' }] : []).concat(PROPERTIES);
        return tabs.map(tab => {
            const n = counts ? `<span class="n">${counts(tab.id)}</span>` : '';
            return `<button type="button" class="seg-btn" data-filter="${tab.id}" aria-pressed="${selected === tab.id}">${esc(tab.name)}${n}</button>`;
        }).join('');
    }

    /* ---------- Tenants view ---------- */

    function renderOverview(view) {
        const el = $('#overview');
        if (!state.loaded || !state.tenants.length || !view.length) { el.innerHTML = ''; return; }
        const rent = view.reduce((s, r) => s + r.c.cur, 0);
        const gap = view.reduce((s, r) => s + (r.c.sched && r.c.sched.gap > 0 ? r.c.sched.gap : 0), 0);
        const due = view.filter(r => r.c.items.length).length;
        const good = view.length - due;
        const label = state.filter === 'all' ? 'Monthly rent' : `Monthly rent · ${propName(state.filter)}`;
        const sub = plural(view.length, 'tenant', 'tenants') + (gap > 0 ? ` · ${money(gap)} below schedule` : '');

        el.innerHTML = `
            <div class="ov">
                <div class="ov-label">${esc(label)}</div>
                <div class="ov-value">${money(rent)}</div>
                <div class="ov-sub">${esc(sub)}</div>
                <div class="ov-split">
                    <a class="ov-stat ${due ? 'due' : 'zero'}" href="#sec-due"><i class="dot" aria-hidden="true"></i><span><b>${due}</b><span>Due</span></span></a>
                    <a class="ov-stat good" href="#sec-good"><i class="dot" aria-hidden="true"></i><span><b>${good}</b><span>All good</span></span></a>
                </div>
                <button type="button" class="ov-report" data-action="overall">${ICON_DOC}Overall report</button>
            </div>`;
    }

    function pillsFor(c) {
        return c.items.map(i => {
            let text;
            if (i.kind === 'setup') text = 'Add starting rent';
            else if (i.kind === 'rent') text = `Rent to ${money(i.to)} · ${whenText(i.date, c.today)}`;
            else if (i.kind === 'agreement') text = 'Agreement not updated';
            else text = `Maintenance ${money(c.maint.amount)} · ${whenText(i.date, c.today)}`;
            return `<span class="pill ${i.over ? 'over' : ''}"><i class="dot" aria-hidden="true"></i>${esc(text)}</span>`;
        }).join('');
    }

    function scheduleList(c) {
        const s = c.sched;
        if (!s || !(c.pct > 0) || s.steps.length < 2) return '';
        const rows = s.steps.slice(-5).map(st => {
            let tag, cls = '';
            if (st.i === 0) tag = 'Start';
            else if (st.date > c.today) { tag = 'Upcoming'; cls = 'next'; }
            else if (c.cur >= st.rent) tag = 'Applied';
            else { tag = 'Pending'; cls = 'pending'; }
            return `<li class="${cls}"><span class="d">${fmtDate(st.date)}</span><span class="r">${money(st.rent)}</span><span class="tag">${tag}</span></li>`;
        }).join('');
        return `<div class="sched"><h3>Rent schedule · ${c.pct}% yearly</h3><ul>${rows}</ul></div>`;
    }

    function tenantCard(r) {
        const { t, c } = r;
        const s = c.sched;
        const isDue = c.items.length > 0;
        const sub = [propName(t.property), t.unit].filter(Boolean).map(esc).join(' · ');

        const status = isDue
            ? `<div class="t-status">${pillsFor(c)}</div>`
            : `<div class="t-status"><span class="t-next"><i class="dot" aria-hidden="true"></i>${c.next ? `${esc(c.next.text)} · ${whenText(c.next.date, c.today)}` : 'Nothing scheduled'}</span></div>`;

        let curSmall, curCls = '';
        if (!s) curSmall = 'starting rent not set';
        else if (s.gap > 0) { curSmall = `${money(s.gap)} below schedule`; curCls = 'is-over'; }
        else if (s.gap < 0) curSmall = `${money(-s.gap)} above schedule`;
        else { curSmall = 'matches schedule'; curCls = 'is-good'; }

        let expSmall = 'add starting rent';
        if (s) expSmall = s.cycles ? `${plural(s.cycles, 'increase', 'increases')} of ${c.pct}%` : (c.pct > 0 ? 'no increase yet' : 'no yearly increase');

        const nextBig = s && s.next ? fmtDate(s.next.date) : 'Not set';
        const nextSmall = s && s.next ? `→ ${money(s.next.rent)} · ${whenText(s.next.date, c.today)}` : (s ? 'add a yearly %' : '—');
        const nextCls = s && s.status === 'due' ? 'is-due' : '';

        const mCls = c.maint ? (c.maint.status === 'over' ? 'is-over' : (c.maint.status === 'due' ? 'is-due' : '')) : '';

        const actions = [];
        if (!s) actions.push(`<button type="button" class="btn btn-gold" data-action="edit" data-id="${esc(t.id)}">Add starting rent</button>`);
        else if (s.status === 'over') actions.push(`<button type="button" class="btn btn-gold" data-action="setrent" data-id="${esc(t.id)}">Set rent to ${money(s.target)}</button>`);
        if (c.maint && c.maint.status !== 'ok') actions.push(`<button type="button" class="btn btn-gold" data-action="maint" data-id="${esc(t.id)}">Maintenance billed</button>`);
        if (!c.agreement) actions.push(`<button type="button" class="btn btn-gold" data-action="agree" data-id="${esc(t.id)}">Agreement updated</button>`);
        if (s) actions.push(`<button type="button" class="btn" data-action="edit" data-id="${esc(t.id)}">Edit</button>`);

        return `
        <details class="t" data-id="${esc(t.id)}"${state.open.has(t.id) ? ' open' : ''}>
            <summary class="t-sum">
                <div class="t-grid">
                    <span class="av" aria-hidden="true">${esc(initials(t.name))}</span>
                    <span class="t-main"><span class="t-name">${esc(t.name)}</span><span class="t-sub">${sub || '&nbsp;'}</span></span>
                    <span class="t-amt"><span>${money(c.cur)}<small>per month</small></span>${ICON_CHEV}</span>
                    ${status}
                </div>
            </summary>
            <div class="t-body">
                <dl class="kv">
                    <div class="${curCls}"><dt>Current rent</dt><dd>${money(c.cur)}<small>${curSmall}</small></dd></div>
                    <div><dt>Expected now</dt><dd>${s ? money(s.expected) : '—'}<small>${expSmall}</small></dd></div>
                    <div class="${nextCls}"><dt>Next increase</dt><dd>${nextBig}<small>${nextSmall}</small></dd></div>
                    <div class="${mCls}"><dt>Maintenance</dt><dd>${c.maint ? money(c.maint.amount) : 'None'}<small>${c.maint ? `due ${fmtDate(c.maint.date)}` : 'yearly'}</small></dd></div>
                    <div><dt>Advance received</dt><dd>${c.advance ? money(c.advance) : '—'}<small>one-time</small></dd></div>
                    <div><dt>Moved in</dt><dd>${fmtDate(c.moveIn)}<small>${esc(c.tenure)}</small></dd></div>
                    <div class="${c.agreement ? '' : 'is-due'}"><dt>Agreement</dt><dd>${c.agreement ? 'Updated' : 'Not updated'}<small>${c.agreement ? 'document on file' : 'document pending'}</small></dd></div>
                </dl>
                ${scheduleList(c)}
                <div class="t-actions">${actions.join('')}</div>
                <div class="t-end">
                    <button type="button" class="btn-text" data-action="report" data-id="${esc(t.id)}">${ICON_DOC}Report</button>
                    <button type="button" class="btn-text danger" data-action="end" data-id="${esc(t.id)}">End tenancy</button>
                </div>
            </div>
        </details>`;
    }

    function pastCard(r) {
        const { t, c } = r;
        const sub = [propName(t.property), t.unit].filter(Boolean).map(esc).join(' · ');
        const stay = c.tenure === 'new' ? 'under a month' : c.tenure;
        return `
        <details class="t t-past" data-id="${esc(t.id)}"${state.open.has(t.id) ? ' open' : ''}>
            <summary class="t-sum">
                <div class="t-grid">
                    <span class="av off" aria-hidden="true">${esc(initials(t.name))}</span>
                    <span class="t-main"><span class="t-name">${esc(t.name)}</span><span class="t-sub">${sub || '&nbsp;'}</span></span>
                    <span class="t-amt"><span>${money(c.cur)}<small>last rent</small></span>${ICON_CHEV}</span>
                    <div class="t-status"><span class="t-next off">Moved out ${fmtDate(c.endDate)}${stay ? ' · stayed ' + esc(stay) : ''}</span></div>
                </div>
            </summary>
            <div class="t-body">
                <dl class="kv">
                    <div><dt>Last rent</dt><dd>${money(c.cur)}<small>per month</small></dd></div>
                    <div><dt>Starting rent</dt><dd>${c.start ? money(c.start) : '—'}<small>${c.pct > 0 ? `${c.pct}% yearly` : 'no yearly increase'}</small></dd></div>
                    <div><dt>Moved in</dt><dd>${fmtDate(c.moveIn)}</dd></div>
                    <div><dt>Moved out</dt><dd>${fmtDate(c.endDate)}<small>${stay ? esc(stay) : ''}</small></dd></div>
                    <div><dt>Advance received</dt><dd>${c.advance ? money(c.advance) : '—'}<small>one-time</small></dd></div>
                    <div><dt>Agreement</dt><dd>${c.agreement ? 'Updated' : 'Not updated'}</dd></div>
                </dl>
                <div class="t-actions">
                    <button type="button" class="btn btn-gold" data-action="reinstate" data-id="${esc(t.id)}">Reinstate</button>
                    <button type="button" class="btn" data-action="edit" data-id="${esc(t.id)}">Edit</button>
                </div>
                <div class="t-end"><button type="button" class="btn-text" data-action="report" data-id="${esc(t.id)}">${ICON_DOC}Report</button></div>
            </div>
        </details>`;
    }

    function renderTenants() {
        const today = startOfToday();
        const rows = state.tenants.map(t => ({ t, c: compute(t, today) }));
        const active = rows.filter(r => !r.c.ended);
        const inProp = r => state.filter === 'all' || r.t.property === state.filter;
        const view = active.filter(inProp);
        const pastView = rows.filter(r => r.c.ended && inProp(r)).sort((x, y) => y.c.endDate - x.c.endDate);

        $('#propTabs').innerHTML = propSeg(state.filter, true,
            id => id === 'all' ? active.length : active.filter(r => r.t.property === id).length);
        renderOverview(view);

        const el = $('#lists');
        if (!state.loaded) { el.innerHTML = '<div class="loading">Loading…</div>'; return; }
        if (!state.tenants.length) { el.innerHTML = '<div class="empty"><strong>No tenants yet</strong>Tap “Add tenant” to create the first record.</div>'; return; }

        let html = '';
        if (!view.length) {
            html += pastView.length
                ? '<div class="none solo">No current tenants here.</div>'
                : '<div class="empty"><strong>No tenants here</strong>Nobody is added to this property yet.</div>';
        } else {
            const due = view.filter(r => r.c.items.length).sort((x, y) => x.c.soonest - y.c.soonest);
            const good = view.filter(r => !r.c.items.length).sort((x, y) => x.t.name.localeCompare(y.t.name));
            html += `
            <section class="sec sec-due" id="sec-due">
                <h2 class="sec-h"><i class="dot" aria-hidden="true"></i>Due<span class="count">${due.length}</span></h2>
                <div class="list">${due.length ? due.map(tenantCard).join('') : `<div class="none">${ICON_CHECK}Nothing due right now.</div>`}</div>
            </section>` + (good.length ? `
            <section class="sec sec-good" id="sec-good">
                <h2 class="sec-h"><i class="dot" aria-hidden="true"></i>All good<span class="count">${good.length}</span></h2>
                <div class="list">${good.map(tenantCard).join('')}</div>
            </section>` : '');
        }

        if (pastView.length) {
            html += `
            <details class="past" id="sec-past"${state.pastOpen ? ' open' : ''}>
                <summary class="past-h"><span>Past tenants</span><span class="count">${pastView.length}</span>${ICON_CHEV}</summary>
                <div class="list">${pastView.map(pastCard).join('')}</div>
            </details>`;
        }
        el.innerHTML = html;
    }

    /* ---------- Building view ---------- */

    function itemRow(e, today) {
        const T = BTYPES[e.type];
        const st = itemStatus(e, today);
        const due = parseISO(e.dueDate), paid = parseISO(e.paidDate);
        let main, side, cls = '';

        if (T.scheduled) {
            main = due ? `Due ${fmtDate(due)}` : (paid ? `Paid ${fmtDate(paid)}` : 'No date');
            if (st === 'paid') { side = `<span class="tag ok">Paid${due && paid ? ' ' + fmtDate(paid) : ''}</span>`; }
            else if (st === 'over') { side = `<span class="tag over">${esc(whenText(due, today))}</span>`; cls = 'over'; }
            else if (st === 'due') { side = `<span class="tag due">${esc(whenText(due, today))}</span>`; cls = 'due'; }
            else side = `<span class="tag">${due ? esc(whenText(due, today)) : 'Not paid'}</span>`;
        } else {
            main = paid ? fmtDate(paid) : 'No date';
            side = '';
        }

        const note = e.note ? `<span class="i-note">${esc(e.note)}</span>` : '';
        const pay = T.scheduled && st !== 'paid'
            ? `<button type="button" class="mini" data-act="paid" data-id="${esc(e.id)}">Mark paid</button>` : '';

        return `
            <li class="item ${cls}">
                <button type="button" class="item-main" data-act="edit" data-id="${esc(e.id)}" aria-label="Edit ${esc(T.label)} entry">
                    <span class="i-when">${main}${note}</span>
                    <span class="i-amt">${num(e.amount) ? money(num(e.amount)) : '—'}</span>
                </button>
                <span class="i-side">${side}${pay}</span>
            </li>`;
    }

    function typeCard(type, entries, today) {
        const T = BTYPES[type];
        const total = entries.reduce((s, e) => s + num(e.amount), 0);
        const paidTotal = entries.filter(e => !T.scheduled || e.paidDate).reduce((s, e) => s + num(e.amount), 0);
        const sorted = entries.slice().sort((a, b) =>
            (parseISO(a.dueDate) || parseISO(a.paidDate) || 0) - (parseISO(b.dueDate) || parseISO(b.paidDate) || 0));

        let summary;
        if (!entries.length) summary = 'Nothing recorded';
        else if (T.scheduled) {
            const open = entries.filter(e => !e.paidDate).length;
            summary = `${money(paidTotal)} paid` + (open ? ` · ${open} open` : '');
        } else summary = `${money(total)} spent · ${plural(entries.length, 'entry', 'entries')}`;

        const addLabel = T.scheduled ? 'Add due' : 'Add expense';
        return `
            <section class="bcard" data-type="${type}">
                <div class="bcard-h">
                    <div><h2>${esc(T.label)}</h2><p>${esc(summary)}</p></div>
                    <button type="button" class="mini mini-add" data-act="add" data-type="${type}">${ICON_PLUS}${addLabel}</button>
                </div>
                ${entries.length ? `<ul class="items">${sorted.map(e => itemRow(e, today)).join('')}</ul>`
                    : `<p class="bcard-empty">${esc(T.hint)}. ${T.scheduled ? 'Add the due date and amount.' : 'Add each amount as it is spent.'}</p>`}
            </section>`;
    }

    function renderBuilding() {
        const today = startOfToday();
        $('#bPropTabs').innerHTML = propSeg(state.bProp, false, null);
        $('#yearLabel').textContent = state.year;

        const ov = $('#bOverview'), el = $('#bLists');
        if (!state.loaded) { ov.innerHTML = ''; el.innerHTML = '<div class="loading">Loading…</div>'; return; }

        const entries = state.building.filter(e => e.property === state.bProp && yearOf(e) === state.year && BTYPES[e.type]);
        const spent = entries.filter(e => !BTYPES[e.type].scheduled || e.paidDate).reduce((s, e) => s + num(e.amount), 0);
        const open = entries.filter(e => BTYPES[e.type].scheduled && !e.paidDate).reduce((s, e) => s + num(e.amount), 0);
        const dueNow = buildingDue(state.bProp, today);
        const older = dueNow.filter(e => yearOf(e) !== state.year).length;

        ov.innerHTML = `
            <div class="ov ov-b">
                <div class="ov-label">${esc(propName(state.bProp))} · ${state.year}</div>
                <div class="ov-value">${money(spent)}</div>
                <div class="ov-sub">spent${open ? ` · ${money(open)} still to pay` : ''}</div>
                <div class="ov-split">
                    <div class="ov-stat ${dueNow.length ? 'due' : 'zero'}"><i class="dot" aria-hidden="true"></i><span><b>${dueNow.length}</b><span>Due${older ? ` · ${older} from another year` : ''}</span></span></div>
                    <div class="ov-stat good"><i class="dot" aria-hidden="true"></i><span><b>${entries.filter(e => BTYPES[e.type].scheduled && e.paidDate).length}</b><span>Paid this year</span></span></div>
                </div>
            </div>`;

        el.innerHTML = BORDER.map(type => typeCard(type, entries.filter(e => e.type === type), today)).join('');
    }

    /* ---------- Top level ---------- */

    function render() {
        const isT = state.view === 'tenants';
        $('#viewTenants').hidden = !isT;
        $('#viewBuilding').hidden = isT;
        document.querySelectorAll('.tab').forEach(b => b.setAttribute('aria-selected', String(b.dataset.view === state.view)));
        $('#addBtn').hidden = !isT;

        const bDue = state.loaded ? buildingDue(null, startOfToday()).length : 0;
        $('#bBadge').hidden = !bDue;
        $('#bBadge').textContent = bDue;

        if (isT) renderTenants(); else renderBuilding();
    }

    /* ---------- Tenant add / edit ---------- */

    function fillOptions() {
        $('#propRadios').innerHTML = PROPERTIES.map(p =>
            `<label class="seg-opt"><input type="radio" name="property" value="${p.id}"><span>${esc(p.name)}</span></label>`
        ).join('');
        $('#unitList').innerHTML = UNITS.map(u => `<option value="${esc(u)}"></option>`).join('');
    }

    function clearErrors() {
        ['#formError', '#itemError', '#endError'].forEach(s => { $(s).textContent = ''; });
        document.querySelectorAll('.sheet-form [aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
        $('#propRadios').classList.remove('invalid');
    }

    function showSheet(sel) {
        $('#toast').hidden = true;
        $('#backdrop').hidden = false;
        $(sel).hidden = false;
        document.body.style.overflow = 'hidden';
    }

    function closeSheets() {
        $('#sheet').hidden = true;
        $('#itemSheet').hidden = true;
        $('#endSheet').hidden = true;
        $('#backdrop').hidden = true;
        document.body.style.overflow = $('#lock').hidden ? '' : 'hidden';
        state.editingId = null;
        state.editingItem = null;
        state.endingId = null;
    }

    function openSheet(id) {
        const form = $('#tenantForm');
        form.reset();
        clearErrors();
        state.editingId = id || null;
        const t = id ? state.tenants.find(x => x.id === id) : null;

        $('#sheetTitle').textContent = t ? 'Edit tenant' : 'New tenant';
        $('#deleteBtn').hidden = !t;
        const f = form.elements;
        f.id.value = t ? t.id : '';
        // For a new tenant, current rent follows starting rent until it is edited directly
        f.rent.dataset.touched = t ? '1' : '';

        if (t) {
            f.name.value = t.name || '';
            f.unit.value = t.unit || '';
            f.moveIn.value = t.moveIn || '';
            f.startRent.value = num(t.startRent) || '';
            f.rent.value = t.rent === '' || t.rent == null ? '' : t.rent;
            f.increasePct.value = num(t.increasePct) || '';
            f.maintenance.value = num(t.maintenance) || '';
            f.advance.value = num(t.advance != null && t.advance !== '' ? t.advance : t.advancePaid) || '';
            f.agreement.checked = isYes(t.agreement);
            setProperty(t.property);
        } else {
            setProperty(state.filter !== 'all' ? state.filter : '');
            f.moveIn.value = toISO(startOfToday());
        }

        updatePreview();
        showSheet('#sheet');
        if (!t) setTimeout(() => f.name.focus({ preventScroll: true }), 60);
    }

    function setProperty(value) {
        document.querySelectorAll('#propRadios input').forEach(r => { r.checked = r.value === value; });
    }

    function readForm() {
        const f = $('#tenantForm').elements;
        const checked = document.querySelector('#propRadios input:checked');
        const raw = v => (v === '' || v == null) ? '' : num(v);
        return {
            id: f.id.value || newId(),
            name: f.name.value.trim(),
            property: checked ? checked.value : '',
            unit: f.unit.value.trim(),
            moveIn: f.moveIn.value,
            startRent: raw(f.startRent.value),
            rent: raw(f.rent.value),
            increasePct: num(f.increasePct.value),
            maintenance: num(f.maintenance.value),
            advance: num(f.advance.value),
            agreement: f.agreement.checked ? 'yes' : ''
        };
    }

    // Edited fields override the stored record; anything the form does not show
    // (maintenance billed date, older columns) is kept.
    function mergedDraft() {
        const draft = readForm();
        const existing = state.editingId ? state.tenants.find(x => x.id === state.editingId) : null;
        const merged = Object.assign({}, existing || {}, draft);
        delete merged.advancePaid; delete merged.advanceMonths; delete merged.intervalMonths;
        return merged;
    }

    function updatePreview() {
        const el = $('#formPreview');
        const d = mergedDraft();
        if (!(num(d.startRent) > 0) || !parseISO(d.moveIn)) { el.hidden = true; return; }
        const c = compute(d, startOfToday());
        const s = c.sched;
        const rows = [`<div><dt>Expected rent today</dt><dd>${money(s.expected)}</dd></div>`];
        if (c.cur > 0) {
            const text = s.gap > 0 ? `${money(s.gap)} below` : (s.gap < 0 ? `${money(-s.gap)} above` : 'Matches');
            rows.push(`<div><dt>Current vs expected</dt><dd>${text}</dd></div>`);
        }
        rows.push(`<div><dt>Next increase</dt><dd>${s.next ? `${fmtDate(s.next.date)} · ${money(s.next.rent)}` : 'Not set'}</dd></div>`);
        el.innerHTML = rows.join('');
        el.hidden = false;
    }

    function invalid(errSel, el, message) {
        clearErrors();
        $(errSel).textContent = message;
        if (el === 'property') {
            // Scroll rather than focus: a focused radio looks selected on touch screens
            $('#propRadios').classList.add('invalid');
            $('#propRadios').scrollIntoView({ block: 'center', behavior: 'smooth' });
        } else {
            el.setAttribute('aria-invalid', 'true');
            el.focus();
        }
        return false;
    }

    function validate(d) {
        const f = $('#tenantForm').elements, E = '#formError';
        if (!d.name) return invalid(E, f.name, 'Enter the tenant’s name.');
        if (!d.property) return invalid(E, 'property', 'Choose a property.');
        if (!d.moveIn) return invalid(E, f.moveIn, 'Enter the move-in date.');
        if (d.startRent === '' || d.startRent <= 0) return invalid(E, f.startRent, 'Enter the starting rent.');
        if (d.increasePct < 0 || d.increasePct > 100) return invalid(E, f.increasePct, 'Increase must be between 0 and 100%.');
        if (d.rent === '' || d.rent <= 0) return invalid(E, f.rent, 'Enter the current rent.');
        if (d.maintenance < 0) return invalid(E, f.maintenance, 'Maintenance cannot be negative.');
        if (d.advance < 0) return invalid(E, f.advance, 'Advance cannot be negative.');
        return true;
    }

    async function saveTenant(data) {
        await api('save', { table: 'tenants', record: data });
        const i = state.tenants.findIndex(t => t.id === data.id);
        if (i >= 0) state.tenants[i] = data; else state.tenants.push(data);
        saveCache();
    }

    async function saveFromForm(e) {
        e.preventDefault();
        if (!validate(readForm())) return;
        if (!requireWritable()) return;
        const data = mergedDraft();
        if (await withSaving($('#saveBtn'), () => saveTenant(data))) {
            closeSheets();
            render();
            toast('Saved');
        }
    }

    async function setRentToSchedule(id) {
        if (!requireWritable()) return;
        const t = state.tenants.find(x => x.id === id);
        if (!t) return;
        const c = compute(t, startOfToday());
        if (!c.sched || c.sched.status !== 'over') return;
        const to = c.sched.expected;
        const nextLine = c.sched.next ? `\n\nNext increase: ${fmtDate(c.sched.next.date)} → ${money(c.sched.next.rent)}.` : '';
        if (!confirm(`Set ${t.name}'s rent from ${money(c.cur)} to ${money(to)}?${nextLine}`)) return;
        if (await withSaving(null, () => saveTenant(Object.assign({}, t, { rent: to })))) { render(); toast('Rent updated'); }
    }

    async function markMaintenance(id) {
        if (!requireWritable()) return;
        const t = state.tenants.find(x => x.id === id);
        if (!t) return;
        const c = compute(t, startOfToday());
        if (!c.maint) return;
        if (!confirm(`Mark ${money(c.maint.amount)} maintenance as billed for ${t.name}?\n\nNext one will be due ${fmtDate(addMonths(c.maint.date, CYCLE_MONTHS))}.`)) return;
        if (await withSaving(null, () => saveTenant(Object.assign({}, t, { maintLast: toISO(c.maint.date) })))) { render(); toast('Maintenance recorded'); }
    }

    async function deleteTenant(id) {
        if (!requireWritable()) return;
        const t = state.tenants.find(x => x.id === id);
        if (!t) return;
        if (!confirm(`Delete ${t.name}? This cannot be undone unless you have a backup.`)) return;
        const ok = await withSaving($('#deleteBtn'), async () => {
            await api('delete', { table: 'tenants', id });
            state.tenants = state.tenants.filter(x => x.id !== id);
            saveCache();
        });
        if (ok) { closeSheets(); render(); toast('Deleted'); }
    }

    /* ---------- Agreement, end tenancy, reinstate ---------- */

    async function markAgreement(id) {
        if (!requireWritable()) return;
        const t = state.tenants.find(x => x.id === id);
        if (!t) return;
        if (await withSaving(null, () => saveTenant(Object.assign({}, t, { agreement: 'yes' })))) { render(); toast('Agreement marked updated'); }
    }

    function openEnd(id) {
        if (!requireWritable()) return;
        const t = state.tenants.find(x => x.id === id);
        if (!t) return;
        clearErrors();
        state.endingId = id;
        $('#endFor').textContent = [t.name, propName(t.property), t.unit].filter(Boolean).join(' · ');
        const f = $('#endForm').elements;
        f.endDate.min = t.moveIn || '';
        f.endDate.max = toISO(startOfToday());
        f.endDate.value = toISO(startOfToday());
        showSheet('#endSheet');
    }

    async function saveEndForm(e) {
        e.preventDefault();
        const t = state.tenants.find(x => x.id === state.endingId);
        if (!t) return;
        const f = $('#endForm').elements, E = '#endError';
        const v = f.endDate.value, d = parseISO(v), moveIn = parseISO(t.moveIn);
        if (!d) return invalid(E, f.endDate, 'Enter the move-out date.');
        if (moveIn && d < moveIn) return invalid(E, f.endDate, `Move-out can’t be before move-in (${fmtDate(moveIn)}).`);
        if (d > startOfToday()) return invalid(E, f.endDate, 'Move-out date can’t be in the future.');
        if (!requireWritable()) return;
        if (await withSaving($('#saveEndBtn'), () => saveTenant(Object.assign({}, t, { endDate: v })))) {
            state.open.delete(t.id);
            closeSheets();
            render();
            toast('Tenancy ended · moved to Past tenants');
        }
    }

    async function reinstateTenant(id) {
        if (!requireWritable()) return;
        const t = state.tenants.find(x => x.id === id);
        if (!t) return;
        if (!confirm(`Reinstate ${t.name}? They return to current tenants and their reminders resume.`)) return;
        if (await withSaving(null, () => saveTenant(Object.assign({}, t, { endDate: '' })))) { render(); toast('Tenant reinstated'); }
    }

    /* ---------- Tenant report (preview, then print / save as PDF) ---------- */

    const PAGE_TITLE = document.title;

    function tenureLong(from, to) {
        if (!from || !to || from > to) return '';
        const m = monthsBetween(from, to);
        const y = Math.floor(m / 12), r = m % 12;
        const parts = [];
        if (y) parts.push(plural(y, 'year', 'years'));
        if (r) parts.push(plural(r, 'month', 'months'));
        return parts.length ? parts.join(' ') : 'less than a month';
    }

    function attentionText(i, c) {
        const when = i.date ? ` (${whenText(i.date, c.today)})` : '';
        if (i.kind === 'setup') return 'Add the starting rent to the record so the expected rent can be worked out.';
        if (i.kind === 'agreement') return 'The rental agreement document has not been updated.';
        if (i.kind === 'maint') return `Annual maintenance of ${money(c.maint.amount)} is due on ${fmtDate(i.date)}${when}.`;
        if (i.over) return `Rent should be raised to ${money(i.to)}. This was due on ${fmtDate(i.date)}${when}.`;
        return `Rent goes up to ${money(i.to)} on ${fmtDate(i.date)}${when}.`;
    }

    function reportHTML(t) {
        const today = startOfToday();
        const c = compute(t, today);
        const P = PROPERTIES.find(p => p.id === t.property) || { name: t.property || '', address: '' };
        const ended = c.ended;
        const ref = ended ? c.endDate : today;
        const { start, pct, cur, moveIn } = c;
        const maintAmount = num(t.maintenance);

        // Full rent history up to today (or the move-out date), plus the next step for current tenants
        let steps = [];
        if (start > 0 && moveIn) {
            steps = rentSchedule(start, pct, moveIn, ref);
            if (ended) steps = steps.filter(s => s.date <= ref);
        }
        const past = steps.filter(s => s.date <= ref);
        const expected = past.length ? past[past.length - 1].rent : start;
        const increases = Math.max(0, past.length - 1);
        const gap = steps.length ? expected - cur : 0;
        const next = ended ? null : (steps.find(s => s.i >= 1 && s.date > today) || null);
        const stay = tenureLong(moveIn, ref);
        const where = esc([P.name, t.unit].filter(Boolean).join(', '));
        const name = esc(t.name);

        // Plain-language summary
        const lines = [];
        lines.push(ended
            ? `${name} stayed at ${where} from ${fmtDate(moveIn)} to ${fmtDate(c.endDate)}${stay ? ` (${stay})` : ''}.`
            : `${name} has been staying at ${where} since ${fmtDate(moveIn)}${stay ? ` (${stay})` : ''}.`);
        const rentWord = ended ? 'The last rent' : 'The current rent';
        if (!steps.length) {
            lines.push(`${rentWord} is <b>${money(cur)}</b> a month. The starting rent is not recorded, so the expected rent cannot be worked out yet.`);
        } else if (!(pct > 0)) {
            lines.push(`${rentWord} is <b>${money(cur)}</b> a month. No yearly increase is set, so the expected rent stays at ${money(start)}.`);
        } else {
            lines.push(`Starting from ${money(start)} with a ${pct}% increase every year, the rent ${ended ? 'should have been' : 'should now be'} <b>${money(expected)}</b> a month.`);
            const verb = ended ? 'was' : 'is';
            if (gap > 0) lines.push(`${rentWord} of ${money(cur)} ${verb} <b>${money(gap)} a month less</b> than this.`);
            else if (gap < 0) lines.push(`${rentWord} of ${money(cur)} ${verb} ${money(-gap)} a month more than this.`);
            else lines.push(`${rentWord} of ${money(cur)} ${ended ? 'matched' : 'matches'} this.`);
        }
        if (next) lines.push(`The next increase is due on <b>${fmtDate(next.date)}</b> (${whenText(next.date, today)}), when the rent becomes ${money(next.rent)}.`);

        // At a glance
        const box = (label, value, note, cls) =>
            `<div class="r-box ${cls || ''}"><span class="k">${label}</span><span class="v">${value}</span>${note ? `<span class="s">${note}</span>` : ''}</div>`;
        let diff;
        if (!steps.length) diff = box('Difference', '—', 'starting rent missing');
        else if (gap > 0) diff = box('Difference', `${money(gap)} less`, 'per month, below plan', 'bad');
        else if (gap < 0) diff = box('Difference', `${money(-gap)} more`, 'per month, above plan');
        else diff = box('Difference', 'On track', 'matches the plan', 'good');

        const boxes = [
            box(ended ? 'Last rent' : 'Rent now', money(cur), 'per month'),
            box('Expected rent', steps.length ? money(expected) : '—',
                !steps.length ? 'add starting rent' : (pct > 0 ? `after ${plural(increases, 'yearly increase', 'yearly increases')} of ${pct}%` : 'no yearly increase')),
            diff,
            ended
                ? box('Moved out', fmtDate(c.endDate), stay ? `stayed ${stay}` : '')
                : box('Next increase', next ? fmtDate(next.date) : 'Not set', next ? `to ${money(next.rent)} · ${whenText(next.date, today)}` : 'no yearly % set', c.sched && c.sched.status === 'due' ? 'warn' : ''),
            box('Annual maintenance', maintAmount ? money(maintAmount) : 'None',
                c.maint ? `next due ${fmtDate(c.maint.date)}` : (maintAmount ? 'per year' : ''),
                c.maint && c.maint.status === 'over' ? 'bad' : (c.maint && c.maint.status === 'due' ? 'warn' : '')),
            box('Advance paid', c.advance ? money(c.advance) : '—', 'one-time, at move-in'),
            box(ended ? 'Moved in' : 'Staying since', fmtDate(moveIn), ended ? '' : stay),
            box('Agreement', c.agreement ? 'Updated' : 'Not updated', c.agreement ? 'document on file' : 'document pending', c.agreement ? 'good' : 'warn')
        ];

        // Needs attention (current tenants only)
        let attention = '';
        if (!ended) {
            attention = c.items.length
                ? `<section class="r-sec"><h2>Needs attention</h2><ul class="r-attn">${c.items.map(i => `<li class="${i.over ? 'bad' : ''}">${esc(attentionText(i, c))}</li>`).join('')}</ul></section>`
                : `<section class="r-sec"><h2>Needs attention</h2><p class="r-ok">Nothing needs attention right now.</p></section>`;
        }

        // Rent history
        let history = '';
        if (steps.length) {
            const rows = steps.map(s => {
                const prev = s.i > 0 ? steps[s.i - 1].rent : null;
                let status, cls = '';
                if (s.i === 0) status = 'Starting rent';
                else if (!ended && s.date > today) { status = 'Upcoming'; cls = 'up'; }
                else if (cur >= s.rent) { status = 'Applied'; cls = 'ok'; }
                else { status = ended ? 'Not applied' : 'Not yet applied'; cls = 'no'; }
                return `<tr>
                    <td><b>Year ${s.i + 1}</b><small>from ${fmtDate(s.date)}</small></td>
                    <td class="num">${money(s.rent)}</td>
                    <td class="num">${prev == null ? '—' : '+' + money(s.rent - prev)}</td>
                    <td><span class="r-st ${cls}">${status}</span></td>
                </tr>`;
            }).join('');
            const anniv = moveIn.toLocaleDateString('en-IN', { day: 'numeric', month: 'long' });
            const note = pct > 0
                ? `The rent goes up by ${pct}% every year on ${anniv} (the move-in anniversary), rounded to the nearest rupee. “Applied” means the current rent has reached that amount.`
                : 'No yearly increase is set for this tenant.';
            history = `
                <section class="r-sec">
                    <h2>Rent history</h2>
                    <table class="r-table">
                        <thead><tr><th>Period</th><th class="num">Rent / month</th><th class="num">Increase</th><th>Status</th></tr></thead>
                        <tbody>${rows}</tbody>
                    </table>
                    <p class="r-note">${note}</p>
                </section>`;
        }

        // Yearly costs (current tenants only)
        let costs = '';
        if (!ended) {
            const yearRent = cur * 12;
            costs = `
                <section class="r-sec">
                    <h2>Yearly costs</h2>
                    <table class="r-table r-costs">
                        <tbody>
                            <tr><td>Rent for 12 months <small>at ${money(cur)} a month</small></td><td class="num">${money(yearRent)}</td></tr>
                            <tr><td>Annual maintenance <small>elevator AMC, water tank cleaning, drainage clearing, EV charging</small></td><td class="num">${maintAmount ? money(maintAmount) : '—'}</td></tr>
                            <tr class="tot"><td>Total for the year</td><td class="num">${money(yearRent + maintAmount)}</td></tr>
                        </tbody>
                    </table>
                    <p class="r-note">${c.advance ? `The advance of ${money(c.advance)} was paid once at move-in and is not included above. ` : ''}${t.maintLast ? `Maintenance was last billed for ${fmtDate(parseISO(t.maintLast))}.` : ''}</p>
                </section>`;
        }

        return `
            <header class="r-head">
                <div><div class="r-brand">AN Manzil</div><div class="r-kind">Tenant report</div></div>
                <div class="r-date">Prepared on<br><b>${fmtDate(today)}</b></div>
            </header>

            <section class="r-who">
                <h1 id="rTitle">${name}</h1>
                <p class="r-where">${where}</p>
                ${P.address ? `<p class="r-addr">${esc(P.address)}</p>` : ''}
                <span class="r-chip ${ended ? 'off' : ''}">${ended ? `Past tenant · moved out ${fmtDate(c.endDate)}` : 'Current tenant'}</span>
            </section>

            <section class="r-sec">
                <h2>Summary</h2>
                <div class="r-summary">${lines.map(l => `<p>${l}</p>`).join('')}</div>
            </section>

            <section class="r-sec">
                <h2>At a glance</h2>
                <div class="r-grid">${boxes.join('')}</div>
            </section>

            ${attention}
            ${history}
            ${costs}

            <section class="r-sign">
                <div><span class="line"></span>Owner signature &amp; date</div>
                <div><span class="line"></span>Tenant signature &amp; date</div>
            </section>

            <footer class="r-foot">Prepared on ${fmtDate(today)} from AN Manzil records. Rent figures follow the yearly increase plan and are not a record of payments received.</footer>`;
    }

    function monthValue(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }

    // How the next yearly increase looks in the overall table
    function dueCell(c, today) {
        const cap = x => x.charAt(0).toUpperCase() + x.slice(1);
        if (!c.sched) return { text: 'Add starting rent', sub: '', cls: 'warn' };
        if (c.sched.status === 'over') return { text: cap(whenText(c.sched.date, today)), sub: `since ${fmtDate(c.sched.date)}`, cls: 'bad' };
        if (c.sched.next) return { text: cap(whenText(c.sched.next.date, today)), sub: fmtDate(c.sched.next.date), cls: c.sched.status === 'due' ? 'warn' : '' };
        return { text: 'No yearly increase', sub: '', cls: '' };
    }

    function overallHTML() {
        const today = startOfToday();
        const minMonth = monthValue(today);
        if (!/^\d{4}-\d{2}$/.test(state.until) || state.until < minMonth) state.until = DEFAULT_UNTIL >= minMonth ? DEFAULT_UNTIL : minMonth;
        const [uy, um] = state.until.split('-').map(Number);
        const cutoff = new Date(uy, um, 0);   // last day of the chosen month
        const untilShort = cutoff.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
        const untilLong = fmtDate(cutoff);

        const unitRank = u => { const i = UNITS.indexOf(u); return i === -1 ? 99 : i; };
        const rows = state.tenants.map(t => ({ t, c: compute(t, today) })).filter(r => !r.c.ended).map(r => {
            const c = r.c;
            let target = null, rise = 0;
            if (c.start > 0 && c.moveIn) {
                const upto = rentSchedule(c.start, c.pct, c.moveIn, cutoff).filter(x => x.date <= cutoff);
                target = upto.length ? upto[upto.length - 1].rent : c.start;
                rise = Math.max(0, target - c.cur);
            }
            return Object.assign(r, { target, rise });
        });

        const sum = list => ({
            start: list.reduce((a, r) => a + (r.c.start || 0), 0),
            cur: list.reduce((a, r) => a + r.c.cur, 0),
            rise: list.reduce((a, r) => a + r.rise, 0)
        });
        const totalRow = (label, list, cls) => {
            const x = sum(list);
            return `<tr class="${cls}"><td colspan="3">${label}</td><td class="num">${money(x.start)}</td><td class="num">${money(x.cur)}</td><td></td><td class="num">${x.rise > 0 ? '+' + money(x.rise) : '—'}</td></tr>`;
        };
        const tenantRow = r => {
            const { t, c } = r, d = dueCell(c, today);
            const inc = r.target == null ? '<td class="num">—</td>'
                : (r.rise > 0 ? `<td class="num pos">+${money(r.rise)}<small>to ${money(r.target)}</small></td>` : '<td class="num">—<small>none due</small></td>');
            return `<tr>
                <td class="nm"><b>${esc(t.name)}</b></td>
                <td>${esc(t.unit) || '—'}</td>
                <td>${fmtDate(c.moveIn)}</td>
                <td class="num">${c.start ? money(c.start) : '—'}</td>
                <td class="num">${money(c.cur)}</td>
                <td class="due ${d.cls}">${esc(d.text)}${d.sub ? `<small>${esc(d.sub)}</small>` : ''}</td>
                ${inc}
            </tr>`;
        };

        let body = '';
        PROPERTIES.forEach(P => {
            const list = rows.filter(r => r.t.property === P.id)
                .sort((a, b) => unitRank(a.t.unit) - unitRank(b.t.unit) || a.t.name.localeCompare(b.t.name));
            if (!list.length) return;
            body += `<tr class="grp"><td colspan="7">${esc(P.name)}<span>${plural(list.length, 'tenant', 'tenants')}</span></td></tr>`
                + list.map(tenantRow).join('') + totalRow(`${esc(P.name)} total`, list, 'sub');
        });
        // Tenants whose property is missing or unknown still appear
        const known = PROPERTIES.map(p => p.id);
        const other = rows.filter(r => known.indexOf(r.t.property) === -1);
        if (other.length) body += `<tr class="grp"><td colspan="7">Other<span>${plural(other.length, 'tenant', 'tenants')}</span></td></tr>`
            + other.map(tenantRow).join('') + totalRow('Other total', other, 'sub');

        const all = sum(rows);
        const behind = rows.filter(r => r.c.sched && r.c.sched.status === 'over');
        const noStart = rows.filter(r => !r.c.sched);

        const lines = [];
        if (!rows.length) lines.push('There are no current tenants.');
        else {
            lines.push(`There ${rows.length === 1 ? 'is' : 'are'} <b>${plural(rows.length, 'current tenant', 'current tenants')}</b>. Together they pay <b>${money(all.cur)}</b> a month in rent.`);
            lines.push(all.rise > 0
                ? `By ${untilLong}, yearly increases should add <b>${money(all.rise)} a month</b>, taking the total to <b>${money(all.cur + all.rise)}</b>.`
                : `No rent increase is due by ${untilLong}.`);
            if (behind.length) lines.push(`Already behind the plan: ${behind.map(r => `<b>${esc(r.t.name)}</b>`).join(', ')}. Their rent should be raised now.`);
            if (noStart.length) lines.push(`Starting rent is missing for ${noStart.map(r => esc(r.t.name)).join(', ')}, so their increases cannot be worked out.`);
        }

        return `
            <header class="r-head">
                <div><div class="r-brand">AN Manzil</div><div class="r-kind">Overall rent report</div></div>
                <div class="r-date">Prepared on<br><b>${fmtDate(today)}</b></div>
            </header>

            <section class="r-who">
                <h1 id="rTitle">All properties</h1>
                <p class="r-where">${PROPERTIES.map(p => esc(p.name)).join(' · ')}</p>
                <span class="r-chip">Rent increases counted up to ${untilLong}</span>
            </section>

            <div class="r-ctl">
                <label for="r-until">Count rent increases up to</label>
                <input type="month" id="r-until" name="until" value="${state.until}" min="${minMonth}">
            </div>

            <section class="r-sec">
                <h2>Summary</h2>
                <div class="r-summary">${lines.map(l => `<p>${l}</p>`).join('')}</div>
            </section>

            <section class="r-sec">
                <h2>Rent by tenant</h2>
                <div class="r-scroll">
                    <table class="r-table r-wide">
                        <thead><tr>
                            <th>Tenant</th><th>Floor</th><th>Start date</th>
                            <th class="num">Start rent</th><th class="num">Current rent</th>
                            <th>Months due for rent increase</th><th class="num">Rent increase till ${untilShort}</th>
                        </tr></thead>
                        <tbody>${body || '<tr><td colspan="7">No current tenants.</td></tr>'}</tbody>
                        ${rows.length > 1 ? `<tfoot>${totalRow('All properties', rows, 'tot')}</tfoot>` : ''}
                    </table>
                </div>
                <p class="r-note"><b>Months due</b> is the time until the next yearly increase, or how late it is if the rent is behind the plan. <b>Rent increase till ${untilShort}</b> is the extra monthly rent that should be charged by ${untilLong}, compared with today’s rent.</p>
            </section>

            <footer class="r-foot">Prepared on ${fmtDate(today)} from AN Manzil records. Rent figures follow the yearly increase plan and are not a record of payments received. Past tenants are not included.</footer>`;
    }

    function openOverall() {
        state.reportId = 'overall';
        $('#report').innerHTML = overallHTML();
        $('#reportWrap').hidden = false;
        $('#reportWrap').scrollTop = 0;
        document.body.classList.add('report-open');
        document.body.style.overflow = 'hidden';
    }

    function openReport(id) {
        const t = state.tenants.find(x => x.id === id);
        if (!t) return;
        state.reportId = id;
        $('#report').innerHTML = reportHTML(t);
        $('#reportWrap').hidden = false;
        $('#reportWrap').scrollTop = 0;
        document.body.classList.add('report-open');
        document.body.style.overflow = 'hidden';
    }

    function closeReport() {
        $('#reportWrap').hidden = true;
        document.body.classList.remove('report-open');
        document.body.style.overflow = $('#lock').hidden ? '' : 'hidden';
        document.title = PAGE_TITLE;
        state.reportId = null;
    }

    function printReport() {
        const overall = state.reportId === 'overall';
        const t = overall ? null : state.tenants.find(x => x.id === state.reportId);
        if (!overall && !t) return;
        if (typeof window.print !== 'function') return toast('Printing is not available in this browser. Open the page in Chrome or Safari.', true);
        // Most browsers use the page title as the suggested PDF file name
        document.title = overall
            ? `AN Manzil overall rent report - ${toISO(startOfToday())}`
            : `${t.name} - AN Manzil tenant report - ${toISO(startOfToday())}`;
        window.print();
    }

    /* ---------- Building add / edit ---------- */

    // Suggest the next due date from the latest entry of the same type
    function suggestDue(type) {
        const T = BTYPES[type];
        const latest = state.building
            .filter(e => e.property === state.bProp && e.type === type && parseISO(e.dueDate))
            .map(e => parseISO(e.dueDate)).sort((a, b) => b - a)[0];
        if (latest) return toISO(addMonths(latest, T.cycle));
        const today = startOfToday();
        return today.getFullYear() === state.year ? toISO(today) : `${state.year}-01-01`;
    }

    function openItem(type, id) {
        if (!requireWritable()) return;
        const form = $('#itemForm');
        form.reset();
        clearErrors();
        const e = id ? state.building.find(x => x.id === id) : null;
        const t = e ? e.type : type;
        const T = BTYPES[t];
        state.editingItem = e ? e.id : null;

        const f = form.elements;
        f.id.value = e ? e.id : '';
        f.type.value = t;
        $('#itemTitle').textContent = T.label;
        $('#itemFor').textContent = propName(e ? e.property : state.bProp);
        $('#w-due').hidden = !T.scheduled;
        $('#l-paid').textContent = T.scheduled ? 'Paid on' : 'Date';
        $('#i-hint').textContent = T.scheduled ? 'Leave blank until it is paid' : '';
        $('#deleteItemBtn').hidden = !e;

        if (e) {
            f.dueDate.value = e.dueDate || '';
            f.paidDate.value = e.paidDate || '';
            f.amount.value = num(e.amount) || '';
            f.note.value = e.note || '';
        } else if (T.scheduled) {
            f.dueDate.value = suggestDue(t);
            const prev = state.building.filter(x => x.property === state.bProp && x.type === t && num(x.amount))
                .sort((a, b) => (parseISO(b.dueDate) || 0) - (parseISO(a.dueDate) || 0))[0];
            if (prev) f.amount.value = num(prev.amount);
        } else {
            const today = startOfToday();
            f.paidDate.value = today.getFullYear() === state.year ? toISO(today) : `${state.year}-01-01`;
        }

        showSheet('#itemSheet');
    }

    function readItem() {
        const f = $('#itemForm').elements;
        const existing = state.editingItem ? state.building.find(x => x.id === state.editingItem) : null;
        const type = f.type.value;
        return {
            id: f.id.value || newId(),
            property: existing ? existing.property : state.bProp,
            type,
            dueDate: BTYPES[type].scheduled ? f.dueDate.value : '',
            paidDate: f.paidDate.value,
            amount: f.amount.value === '' ? '' : num(f.amount.value),
            note: f.note.value.trim()
        };
    }

    async function saveItem(data) {
        await api('save', { table: 'building', record: data });
        const i = state.building.findIndex(x => x.id === data.id);
        if (i >= 0) state.building[i] = data; else state.building.push(data);
        saveCache();
    }

    async function saveItemFromForm(ev) {
        ev.preventDefault();
        const f = $('#itemForm').elements, E = '#itemError';
        const d = readItem();
        const T = BTYPES[d.type];
        if (T.scheduled && !d.dueDate) return invalid(E, f.dueDate, 'Enter the due date.');
        if (!T.scheduled && !d.paidDate) return invalid(E, f.paidDate, 'Enter the date.');
        if (d.amount === '' || d.amount <= 0) return invalid(E, f.amount, 'Enter the amount.');
        if (!requireWritable()) return;
        if (await withSaving($('#saveItemBtn'), () => saveItem(d))) {
            const y = yearOf(d);
            if (y) state.year = y;
            closeSheets();
            render();
            toast('Saved');
        }
    }

    async function markItemPaid(id) {
        if (!requireWritable()) return;
        const e = state.building.find(x => x.id === id);
        if (!e) return;
        const T = BTYPES[e.type];
        const today = startOfToday();
        const due = parseISO(e.dueDate);
        if (!confirm(`Mark ${T.label}${due ? ' due ' + fmtDate(due) : ''} as paid today?`)) return;
        if (await withSaving(null, () => saveItem(Object.assign({}, e, { paidDate: toISO(today) })))) { render(); toast('Marked paid'); }
    }

    async function deleteItem(id) {
        if (!requireWritable()) return;
        const e = state.building.find(x => x.id === id);
        if (!e) return;
        if (!confirm(`Delete this ${BTYPES[e.type].label} entry?`)) return;
        const ok = await withSaving($('#deleteItemBtn'), async () => {
            await api('delete', { table: 'building', id });
            state.building = state.building.filter(x => x.id !== id);
            saveCache();
        });
        if (ok) { closeSheets(); render(); toast('Deleted'); }
    }

    /* ---------- Backup / restore ---------- */

    function exportBackup() {
        const payload = { app: 'AN Manzil dashboard', exportedAt: new Date().toISOString(), tenants: state.tenants, building: state.building };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `anmanzil-backup-${toISO(startOfToday())}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function importBackup(file) {
        if (!requireWritable()) return;
        const reader = new FileReader();
        reader.onload = async () => {
            let tenants, building;
            try {
                const parsed = JSON.parse(reader.result);
                tenants = Array.isArray(parsed) ? parsed : parsed.tenants;
                building = Array.isArray(parsed) ? undefined : parsed.building;
                if (!Array.isArray(tenants) || !tenants.every(t => t && typeof t.name === 'string')) throw new Error('bad');
                if (building !== undefined && (!Array.isArray(building) || !building.every(e => e && BTYPES[e.type]))) throw new Error('bad');
                tenants = tenants.map(t => Object.assign({}, t, { id: t.id || newId() }));
                if (building) building = building.map(e => Object.assign({}, e, { id: e.id || newId() }));
            } catch (e) {
                return toast('That file is not a valid AN Manzil backup.', true);
            }
            const what = `${plural(tenants.length, 'tenant', 'tenants')}` + (building ? ` and ${plural(building.length, 'building entry', 'building entries')}` : '');
            if (!confirm(`Replace the sheet with ${what} from this backup?`)) return;
            const ok = await withSaving(null, async () => {
                await api('replaceAll', building ? { tenants, building } : { tenants });
                state.tenants = tenants;
                if (building) state.building = building;
                saveCache();
            });
            if (ok) { render(); toast('Backup restored'); }
        };
        reader.readAsText(file);
    }

    /* ---------- Menu ---------- */

    function setMenu(open) {
        $('#menu').hidden = !open;
        $('#menuBtn').setAttribute('aria-expanded', String(open));
    }

    /* ---------- Wiring ---------- */

    function bind() {
        document.querySelector('.tabs').addEventListener('click', e => {
            const b = e.target.closest('[data-view]');
            if (!b || b.dataset.view === state.view) return;
            state.view = b.dataset.view;
            window.scrollTo(0, 0);
            render();
        });

        $('#propTabs').addEventListener('click', e => {
            const btn = e.target.closest('[data-filter]');
            if (!btn) return;
            state.filter = btn.dataset.filter;
            render();
        });
        $('#bPropTabs').addEventListener('click', e => {
            const btn = e.target.closest('[data-filter]');
            if (!btn) return;
            state.bProp = btn.dataset.filter;
            render();
        });
        $('#yearPrev').addEventListener('click', () => { state.year -= 1; render(); });
        $('#yearNext').addEventListener('click', () => { state.year += 1; render(); });

        const lists = $('#lists');
        lists.addEventListener('click', e => {
            const btn = e.target.closest('[data-action]');
            if (!btn) return;
            const { action, id } = btn.dataset;
            if (action === 'edit') openSheet(id);
            if (action === 'setrent') setRentToSchedule(id);
            if (action === 'maint') markMaintenance(id);
            if (action === 'agree') markAgreement(id);
            if (action === 'end') openEnd(id);
            if (action === 'reinstate') reinstateTenant(id);
            if (action === 'report') openReport(id);
        });
        // <details> toggle does not bubble, so listen in the capture phase to remember what is open
        lists.addEventListener('toggle', e => {
            const d = e.target;
            if (d.id === 'sec-past') { state.pastOpen = d.open; return; }
            if (!d.dataset || !d.dataset.id) return;
            if (d.open) state.open.add(d.dataset.id); else state.open.delete(d.dataset.id);
        }, true);

        $('#bLists').addEventListener('click', e => {
            const b = e.target.closest('[data-act]');
            if (!b) return;
            const { act, id, type } = b.dataset;
            if (act === 'add') openItem(type, null);
            if (act === 'edit') openItem(null, id);
            if (act === 'paid') markItemPaid(id);
        });

        $('#overview').addEventListener('click', e => {
            if (e.target.closest('[data-action="overall"]')) { openOverall(); return; }
            const a = e.target.closest('a[href^="#"]');
            if (!a) return;
            e.preventDefault();
            const target = document.querySelector(a.getAttribute('href'));
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });

        $('#addBtn').addEventListener('click', () => { if (requireWritable()) openSheet(null); });
        document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeSheets));
        $('#backdrop').addEventListener('click', closeSheets);
        $('#deleteBtn').addEventListener('click', () => deleteTenant(state.editingId));
        $('#deleteItemBtn').addEventListener('click', () => deleteItem(state.editingItem));
        $('#tenantForm').addEventListener('submit', saveFromForm);
        $('#itemForm').addEventListener('submit', saveItemFromForm);
        $('#itemForm').addEventListener('input', clearErrors);
        $('#endForm').addEventListener('submit', saveEndForm);
        $('#reportClose').addEventListener('click', closeReport);
        $('#report').addEventListener('change', e => {
            if (e.target.name !== 'until' || state.reportId !== 'overall') return;
            state.until = e.target.value;
            const top = $('#reportWrap').scrollTop;
            $('#report').innerHTML = overallHTML();
            $('#reportWrap').scrollTop = top;
        });
        $('#reportPrint').addEventListener('click', printReport);
        window.addEventListener('afterprint', () => { document.title = PAGE_TITLE; });
        $('#endForm').addEventListener('input', clearErrors);
        $('#tenantForm').addEventListener('input', e => {
            const f = $('#tenantForm').elements;
            if (e.target.name === 'rent') f.rent.dataset.touched = '1';
            else if (e.target.name === 'startRent' && !f.rent.dataset.touched) f.rent.value = e.target.value;
            clearErrors();
            updatePreview();
        });

        $('#menuBtn').addEventListener('click', e => { e.stopPropagation(); setMenu($('#menu').hidden); });
        document.addEventListener('click', e => { if (!e.target.closest('.menu-wrap')) setMenu(false); });
        document.addEventListener('keydown', e => {
            if (e.key !== 'Escape') return;
            if (!$('#menu').hidden) setMenu(false);
            else if (!$('#reportWrap').hidden) closeReport();
            else closeSheets();
        });

        $('#exportBtn').addEventListener('click', () => { setMenu(false); exportBackup(); });
        $('#importFile').addEventListener('change', e => {
            setMenu(false);
            const file = e.target.files && e.target.files[0];
            if (file) importBackup(file);
            e.target.value = '';
        });
        $('#lockBtn').addEventListener('click', () => { setMenu(false); lockDevice(); });

        $('#lockForm').addEventListener('submit', e => {
            e.preventDefault();
            const v = $('#lockPass').value;
            if (!v) return;
            state.passcode = v;
            $('#lockMsg').textContent = 'Checking…';
            connect();
        });
        $('#retryBtn').addEventListener('click', connect);
    }

    function init() {
        fillOptions();
        bind();
        render();
        state.passcode = readPasscode();
        if (state.passcode) connect(); else showLock('');
    }

    document.addEventListener('DOMContentLoaded', init);
})();
