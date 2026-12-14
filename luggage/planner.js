/* ===================================
   PACKING PLANNER
   Pure functions, no DOM and no network, so the maths can be tested in Node.
   Input: a trip, a weather summary and the wardrobe.  Output: the packing list.
   =================================== */

(function (root) {
    'use strict';

    const CATEGORIES = ['innerwear', 'socks', 'top', 'bottom', 'night', 'outer', 'formal', 'swim', 'footwear'];

    const LABEL = {
        innerwear: 'Innerwear', socks: 'Socks', top: 'Tops', bottom: 'Bottoms', night: 'Night wear',
        outer: 'Jackets & sweaters', formal: 'Formal wear', swim: 'Swimwear', footwear: 'Footwear'
    };

    // How many days one piece is worn before it needs a wash. Pre-fills the wardrobe form
    // and is used for anything you are missing.
    const DEFAULT_WEARS = {
        innerwear: 1, socks: 1, top: 1, bottom: 3, night: 3,
        outer: 99, formal: 1, swim: 2, footwear: 99      // 99 = one piece lasts the whole trip
    };

    const LAUNDRY_COVER = 5;   // with laundry on the trip, pack for this many days at most

    /* ---------- Dates ---------- */

    function toUTC(iso) {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
        return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
    }

    // Both the first and last day count: 10 Jan to 12 Jan is 3 days.
    function tripDays(start, end) {
        const a = toUTC(start), b = toUTC(end);
        if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0;
        return Math.round((b - a) / 86400000) + 1;
    }

    /* ---------- Weather ---------- */

    // climate = { tmin, tmax, rain (0-100), src }  — averages over the trip
    function classify(c) {
        if (!c || !Number.isFinite(c.tmax) || !Number.isFinite(c.tmin)) {
            return { known: false, hot: false, cold: false, freezing: false, rainy: false };
        }
        const cold = c.tmax < 18 || (c.tmin < 12 && c.tmax < 26);
        return {
            known: true,
            cold: cold,
            hot: !cold && c.tmax >= 30,
            freezing: c.tmin <= 2,
            rainy: c.rain >= 45
        };
    }

    /* ---------- Plug adapters (India uses types C, D and M) ---------- */

    const PLUGS = {
        'Type A/B': ['US', 'CA', 'MX', 'JP', 'CU', 'PA', 'CO', 'VE'],
        'Type G':   ['GB', 'IE', 'SG', 'MY', 'HK', 'AE', 'CY', 'MT', 'KW', 'QA', 'OM', 'BH', 'MV'],
        'Type I':   ['AU', 'NZ', 'CN', 'AR', 'PG', 'FJ'],
        'Type C/F': ['DE', 'FR', 'ES', 'IT', 'NL', 'BE', 'AT', 'PT', 'GR', 'FI', 'SE', 'NO', 'DK', 'PL',
                     'CZ', 'HU', 'RO', 'BG', 'HR', 'SK', 'SI', 'LT', 'LV', 'EE', 'TR', 'RU', 'UA', 'KR', 'ID', 'EG', 'MA']
    };
    const SAME_AS_INDIA = ['IN', 'NP', 'LK', 'BT', 'BD', 'ZA'];

    function plugFor(country) {
        const c = String(country || '').toUpperCase();
        if (!c || SAME_AS_INDIA.indexOf(c) !== -1) return '';
        for (const type of Object.keys(PLUGS)) if (PLUGS[type].indexOf(c) !== -1) return type;
        return 'universal';
    }

    /* ---------- Targets: how many "wear-days" each category must cover ---------- */

    function targetsFor(purpose, cover, w) {
        const t = { innerwear: cover, socks: cover, top: cover, bottom: cover, night: cover,
                    outer: w.hot ? 0 : cover, formal: 0, swim: 0, footwear: Math.min(cover, 6) };
        if (purpose === 'business') t.formal = Math.min(cover, 5);
        if (purpose === 'wedding') t.formal = 2;
        if (purpose === 'beach') t.swim = cover;
        return t;
    }

    function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

    /* ---------- Essentials checklist ---------- */

    function essentials(trip, w, days) {
        const list = [
            ['ID proof', 'documents'], ['Tickets & bookings', 'documents'], ['Wallet, cash & cards', 'documents'],
            ['Phone charger', 'electronics'], ['Power bank', 'electronics'],
            ['Toiletries', 'toiletries'], ['Medicines', 'toiletries']
        ];
        const country = String(trip.country || '').toUpperCase();
        if (country && country !== 'IN') {
            list.push(['Passport', 'documents'], ['Visa / entry papers', 'documents'],
                      ['Forex or international card', 'documents'], ['Travel insurance', 'documents']);
            const plug = plugFor(country);
            if (plug) list.push([plug === 'universal' ? 'Universal plug adapter' : 'Plug adapter (' + plug + ')', 'electronics']);
        }
        if (w.rainy) list.push(['Umbrella or raincoat', 'weather']);
        if (w.hot || trip.purpose === 'beach') list.push(['Sunscreen', 'toiletries'], ['Sunglasses', 'weather'], ['Cap or hat', 'weather']);
        if (w.cold) list.push(['Thermals', 'weather']);
        if (w.freezing) list.push(['Gloves, beanie & muffler', 'weather'], ['Moisturiser & lip balm', 'toiletries']);
        if (trip.purpose === 'business') list.push(['Laptop & charger', 'electronics'], ['Business cards', 'documents']);
        if (trip.purpose === 'business' || trip.purpose === 'wedding') list.push(['Formal shoes', 'gear']);
        if (trip.purpose === 'wedding') list.push(['Gift', 'gear']);
        if (trip.purpose === 'trek') list.push(['Daypack', 'gear'], ['Water bottle', 'gear'], ['First-aid kit', 'gear'], ['Torch', 'gear']);
        if (trip.purpose === 'beach') list.push(['Beach towel', 'gear']);
        if (days > 7 && trip.laundry !== 'yes') list.push(['Detergent sachets', 'toiletries']);
        return list.map(function (e) {
            return { key: 'ess-' + slug(e[0]), name: e[0], category: e[1], kind: 'essential', need: 1 };
        });
    }

    /* ---------- The plan ---------- */

    function buildPlan(trip, climate, wardrobe) {
        const days = tripDays(trip.startDate, trip.endDate);
        const w = classify(climate);
        const laundry = trip.laundry === 'yes';
        const cover = laundry ? Math.min(days, LAUNDRY_COVER) : days;
        const targets = targetsFor(trip.purpose, cover, w);
        const desired = w.cold ? 3 : (w.hot ? 1 : 2);
        const rows = [];
        const notes = [];

        if (!days) return { days: 0, cover: 0, rows: [], notes: ['Check the trip dates.'], weather: w };

        notes.push(days + (days === 1 ? ' day' : ' days') +
            (laundry && cover < days ? ', packed for ' + cover + ' with laundry on the way' : ''));
        if (!w.known) notes.push('No weather data, so the list assumes mild weather.');
        else if (w.cold) notes.push('Cold: warm layers first' + (w.freezing ? ', near or below freezing.' : '.'));
        else if (w.hot) notes.push('Hot: light clothes, one wear per top.');
        if (w.known && w.rainy) notes.push('Rain is likely.');

        CATEGORIES.forEach(function (cat) {
            let remaining = targets[cat];
            if (remaining <= 0) return;

            const usable = wardrobe.filter(function (it) {
                if (it.category !== cat || !(Number(it.qty) > 0)) return false;
                const warmth = Number(it.warmth) || 2;
                if (cat === 'outer' && w.cold && warmth < 2) return false;
                if (!w.cold && (cat === 'top' || cat === 'bottom') && warmth >= 3) return false; // wool only when cold
                return true;
            });

            if (cat === 'top' || cat === 'bottom' || cat === 'outer') {
                usable.sort(function (a, b) {
                    return Math.abs((Number(a.warmth) || 2) - desired) - Math.abs((Number(b.warmth) || 2) - desired) ||
                           String(a.name).localeCompare(String(b.name));
                });
            } else {
                usable.sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
            }

            const wearsFor = function (it) {
                const own = Number(it.wears) > 0 ? Number(it.wears) : DEFAULT_WEARS[cat];
                return (w.hot && cat === 'top') ? 1 : own;
            };

            for (let i = 0; i < usable.length && remaining > 0; i++) {
                const it = usable[i];
                const wears = wearsFor(it);
                const units = Math.min(Number(it.qty), Math.ceil(remaining / wears));
                rows.push({ key: it.id, name: it.name, category: cat, kind: 'item', need: units });
                remaining -= units * wears;
            }

            // Only one day short of re-wearable clothes you already have? Wear one an extra day
            // rather than buying something. Innerwear and socks always need the full count.
            const stretch = (cat !== 'innerwear' && cat !== 'socks' && usable.length) ? 1 : 0;
            if (remaining > stretch) {
                const wears = (w.hot && cat === 'top') ? 1 : DEFAULT_WEARS[cat];
                const need = Math.ceil(remaining / wears);
                const label = (cat === 'outer' && w.cold) ? 'Warm jacket' : LABEL[cat];
                rows.push({ key: 'missing-' + cat, name: label + ' to buy or borrow', category: cat, kind: 'missing', need: need });
            }
        });

        return { days: days, cover: cover, rows: rows.concat(essentials(trip, w, days)), notes: notes, weather: w };
    }

    const api = {
        CATEGORIES: CATEGORIES, LABEL: LABEL, DEFAULT_WEARS: DEFAULT_WEARS, LAUNDRY_COVER: LAUNDRY_COVER,
        tripDays: tripDays, classify: classify, plugFor: plugFor, buildPlan: buildPlan
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.Planner = api;
})(typeof window !== 'undefined' ? window : globalThis);
