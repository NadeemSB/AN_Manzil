/**
 * AN Manzil records — Google Apps Script backend (version 5).
 *
 * Paste this into the Apps Script editor of the Google Sheet that holds the
 * records (Extensions > Apps Script), then Deploy > Manage deployments >
 * Edit (pencil) > Version: New version > Deploy. The web app URL stays the same.
 *
 * The passcode is NOT in this file. It lives under
 * Project Settings > Script properties > PASSCODE.
 *
 * Two tabs are managed:
 *   Tenants  — one row per tenant. endDate (move-out) keeps ended tenants as history;
 *              agreement is 'yes' once the agreement document is updated (added in version 5)
 *   Building — elevator AMC, tank cleaning and common-area expenses (added in version 4)
 *
 * The travel luggage assistant (luggage/ in the repo) adds four more tabs, created
 * the same way on first use: Wardrobe, Trips, Bags and Packing. It uses the same
 * passcode. VERSION stays 5 on purpose so dashboard.js is unaffected; the luggage
 * page checks LUGGAGE_VERSION instead.
 *
 * AI packing suggestions (optional) call Google's Gemini API from here, so the key
 * never reaches the browser or GitHub. Add a Script property GEMINI_KEY with a key
 * from https://aistudio.google.com/apikey. Optional: GEMINI_MODEL to override the model.
 *
 * Tabs and columns are created or upgraded automatically. Columns you add yourself
 * are left alone (except on the Packing tab, which is rewritten when a trip's list
 * is regenerated).
 */

var VERSION = 5;
var LUGGAGE_VERSION = 3;  // 2: wardrobe photos, 3: AI suggestions

var GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
var GEMINI_REVISION = '2026-05-20';
var GEMINI_DEFAULT_MODEL = 'gemini-4-hydrogen';   // has a free tier
var AI_PER_DAY = 40;                              // own cap, well under the free tier's daily limit

var TABLES = {
  tenants: {
    sheet: 'Tenants',
    columns: ['id', 'name', 'property', 'unit', 'moveIn', 'startRent', 'rent', 'increasePct',
              'maintenance', 'maintLast', 'advance', 'endDate', 'agreement'],
    numbers: ['startRent', 'rent', 'increasePct', 'maintenance', 'advance'],
    required: ['name'],
    allowed: {},
    aliases: { advance: 'advancePaid' } // new name -> name used by older sheets
  },
  building: {
    sheet: 'Building',
    columns: ['id', 'property', 'type', 'dueDate', 'paidDate', 'amount', 'note'],
    numbers: ['amount'],
    required: ['property', 'type'],
    allowed: { type: ['amc', 'tank', 'common'] },
    aliases: {}
  },

  // ----- Travel luggage assistant -----
  wardrobe: {
    sheet: 'Wardrobe',
    columns: ['id', 'name', 'category', 'warmth', 'qty', 'wears', 'notes', 'photo'],
    numbers: ['warmth', 'qty', 'wears'],   // warmth 1 light - 3 heavy; wears = wears before it needs a wash
    required: ['name'],
    allowed: { category: ['innerwear', 'socks', 'top', 'bottom', 'night', 'outer', 'formal', 'swim', 'footwear'] },
    aliases: {},
    // photo is a small square thumbnail as a data URL (the page shrinks it before upload).
    // A sheet cell holds at most 50,000 characters.
    long: { photo: 45000 },
    images: ['photo']
  },
  trips: {
    sheet: 'Trips',
    columns: ['id', 'name', 'destination', 'country', 'lat', 'lon', 'startDate', 'endDate',
              'purpose', 'laundry', 'climate'],
    numbers: ['lat', 'lon'],
    required: ['name'],
    allowed: { purpose: ['leisure', 'business', 'wedding', 'trek', 'beach'], laundry: ['yes', 'no'] },
    aliases: {}
  },
  bags: {
    sheet: 'Bags',
    columns: ['id', 'label', 'tripId'],
    numbers: [],
    required: ['label'],
    allowed: {},
    aliases: {}
  },
  packing: {
    sheet: 'Packing',
    columns: ['id', 'tripId', 'key', 'name', 'category', 'kind', 'need', 'bagId'], // bagId set = packed in that bag
    numbers: ['need'],
    required: ['tripId'],
    allowed: { kind: ['item', 'missing', 'essential', 'extra'] }, // extra = added by hand in a bag
    aliases: {}
  }
};

var MAX_FAILS = 5;        // wrong passcodes allowed before locking
var LOCK_MINUTES = 15;    // how long the lock lasts
var MAX_ROWS = 2000;
var MAX_TEXT = 500;

/* ---------- Entry points ---------- */

// Opening the web app URL in a browser shows this. It returns no data.
function doGet() {
  return json_({ ok: true, service: 'AN Manzil tenants', version: VERSION });
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'bad_request' });
  }

  var auth = checkPasscode_(req && req.passcode);
  if (auth !== true) return json_({ ok: false, error: auth });

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return json_({ ok: false, error: 'busy' });
  }

  try {
    switch (req.action) {
      case 'ping':
        return json_({ ok: true, version: VERSION });
      case 'list':
        return json_({
          ok: true,
          version: VERSION,
          tenants: readAll_(TABLES.tenants),
          building: readAll_(TABLES.building)
        });
      case 'save': // { table, record } — older clients send { tenant }
        upsert_(table_(req.table), req.record || req.tenant);
        return json_({ ok: true });
      case 'delete':
        remove_(table_(req.table), req.id);
        return json_({ ok: true });
      case 'luggageList':
        return json_({
          ok: true,
          luggage: LUGGAGE_VERSION,
          ai: !!PropertiesService.getScriptProperties().getProperty('GEMINI_KEY'),
          wardrobe: readAll_(TABLES.wardrobe),
          trips: readAll_(TABLES.trips),
          bags: readAll_(TABLES.bags),
          packing: readAll_(TABLES.packing)
        });
      case 'saveMany': // { table, records, removeWhere?: { field, value } }
        if (!req.table) throw new Error('missing_table');
        saveMany_(table_(req.table), req.records, req.removeWhere);
        return json_({ ok: true });
      case 'aiSuggest': // { tripId } — reads everything else from the sheet
        lock.releaseLock();   // the Gemini call can take a while; don't block other saves
        return json_(aiSuggest_(req.tripId));
      case 'replaceAll': {
        // Validate everything before touching either tab
        var tenants = cleanList_(TABLES.tenants, req.tenants);
        var building = req.building === undefined ? null : cleanList_(TABLES.building, req.building);
        writeAll_(TABLES.tenants, tenants);
        if (building) writeAll_(TABLES.building, building);
        return json_({ ok: true });
      }
      default:
        return json_({ ok: false, error: 'unknown_action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

function table_(name) {
  var T = TABLES[name || 'tenants'];
  if (!T) throw new Error('unknown_table');
  return T;
}

/* ---------- Passcode check with lockout ---------- */

function checkPasscode_(given) {
  var props = PropertiesService.getScriptProperties();
  var now = Date.now();

  if (now < Number(props.getProperty('LOCK_UNTIL') || 0)) return 'locked';

  var real = props.getProperty('PASSCODE');
  if (!real) return 'not_configured';

  if (typeof given === 'string' && safeEqual_(given, real)) {
    props.deleteProperty('FAILS');
    return true;
  }

  var fails = Number(props.getProperty('FAILS') || 0) + 1;
  if (fails >= MAX_FAILS) {
    props.setProperty('LOCK_UNTIL', String(now + LOCK_MINUTES * 60 * 1000));
    props.deleteProperty('FAILS');
  } else {
    props.setProperty('FAILS', String(fails));
  }
  return 'wrong_passcode';
}

function safeEqual_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------- Sheet layout (header-driven, upgrades old sheets) ---------- */

function layout_(T) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(T.sheet);
  if (!sh) sh = ss.insertSheet(T.sheet);

  var width = sh.getLastColumn();
  var header = width
    ? sh.getRange(1, 1, 1, width).getValues()[0].map(function (h) { return String(h).trim(); })
    : [];

  if (!header.some(function (h) { return h; })) {
    header = [];
    sh.setFrozenRows(1);
  }

  var map = {};
  T.columns.forEach(function (key) {
    var idx = header.indexOf(key);

    if (idx === -1 && T.aliases[key]) {
      idx = header.indexOf(T.aliases[key]);
      if (idx !== -1) {
        header[idx] = key;
        sh.getRange(1, idx + 1).setValue(key);
      }
    }

    if (idx === -1) {
      idx = header.length;
      header.push(key);
      sh.getRange(1, idx + 1).setValue(key).setFontWeight('bold');
      // Keep dates, ids and text exactly as typed (no auto-reformatting)
      if (T.numbers.indexOf(key) === -1 && sh.getMaxRows() > 1) {
        sh.getRange(2, idx + 1, sh.getMaxRows() - 1, 1).setNumberFormat('@');
      }
    }
    map[key] = idx + 1; // 1-based column number
  });

  return { sh: sh, map: map, width: header.length };
}

function blankRow_(width) {
  var r = [];
  for (var i = 0; i < width; i++) r.push('');
  return r;
}

/* ---------- Reads and writes ---------- */

function readAll_(T) {
  var L = layout_(T);
  var sh = L.sh;
  var last = sh.getLastRow();
  if (last < 2) return [];

  var values = sh.getRange(2, 1, last - 1, L.width).getValues();
  var tz = Session.getScriptTimeZone();
  var keyCol = L.map[T.required[0]] - 1;
  var out = [];

  values.forEach(function (row, i) {
    if (!String(row[keyCol]).trim()) return; // skip empty rows
    var rec = {};
    T.columns.forEach(function (key) {
      var v = row[L.map[key] - 1];
      rec[key] = v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : v;
    });
    if (!rec.id) { // row typed in by hand: give it an id
      rec.id = Utilities.getUuid();
      sh.getRange(i + 2, L.map.id).setValue(rec.id);
    }
    out.push(rec);
  });
  return out;
}

function clean_(T, rec) {
  if (!rec || typeof rec !== 'object') throw new Error('invalid_record');
  if (!rec.id || typeof rec.id !== 'string') throw new Error('missing_id');
  T.required.forEach(function (key) {
    if (rec[key] == null || !String(rec[key]).trim()) throw new Error('missing_' + key);
  });
  Object.keys(T.allowed).forEach(function (key) {
    if (T.allowed[key].indexOf(String(rec[key])) === -1) throw new Error('invalid_' + key);
  });

  var out = {};
  T.columns.forEach(function (key) {
    var v = rec[key];
    if (T.numbers.indexOf(key) !== -1) {
      var n = parseFloat(v);
      out[key] = isFinite(n) ? n : '';
    } else if (T.images && T.images.indexOf(key) !== -1) {
      var s = v == null ? '' : String(v);
      if (s && (s.length > T.long[key] || !/^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+\/=]+$/.test(s))) {
        throw new Error('invalid_' + key);
      }
      out[key] = s;
    } else {
      out[key] = v == null ? '' : String(v).slice(0, (T.long && T.long[key]) || MAX_TEXT);
    }
  });

  // Tolerate a backup or client that still uses an old field name
  Object.keys(T.aliases).forEach(function (key) {
    var old = T.aliases[key];
    if (out[key] === '' && rec[old] != null) {
      var n = parseFloat(rec[old]);
      out[key] = T.numbers.indexOf(key) !== -1 ? (isFinite(n) ? n : '') : String(rec[old]);
    }
  });
  return out;
}

function cleanList_(T, list) {
  if (!Array.isArray(list) || list.length > MAX_ROWS) throw new Error('invalid_list');
  return list.map(function (rec) { return clean_(T, rec); });
}

function upsert_(T, record) {
  var data = clean_(T, record);
  var L = layout_(T);
  var sh = L.sh;
  var last = sh.getLastRow();

  var rowIndex = -1;
  if (last >= 2) {
    var ids = sh.getRange(2, L.map.id, last - 1, 1).getValues();
    for (var i = 0; i < ids.length; i++) {
      if (ids[i][0] === data.id) { rowIndex = i + 2; break; }
    }
  }

  // Read the existing row so columns we do not manage are preserved
  var rng = rowIndex > 0 ? sh.getRange(rowIndex, 1, 1, L.width) : null;
  var vals = rng ? rng.getValues()[0] : blankRow_(L.width);
  T.columns.forEach(function (key) { vals[L.map[key] - 1] = data[key]; });

  if (rng) rng.setValues([vals]); else sh.appendRow(vals);
}

// Save many records in one go. Records replace rows with the same id; removeWhere first
// drops every row whose field equals value (used to rebuild one trip's packing list).
function saveMany_(T, records, removeWhere) {
  var list = cleanList_(T, records || []);
  var existing = readAll_(T);

  if (removeWhere && T.columns.indexOf(removeWhere.field) !== -1) {
    existing = existing.filter(function (r) {
      return String(r[removeWhere.field]) !== String(removeWhere.value);
    });
  }

  var incoming = {};
  list.forEach(function (r) { incoming[r.id] = true; });
  var merged = existing.filter(function (r) { return !incoming[r.id]; }).concat(list);

  if (merged.length > MAX_ROWS) throw new Error('too_many_rows');
  writeAll_(T, merged);
}

function remove_(T, id) {
  if (!id || typeof id !== 'string') throw new Error('missing_id');
  var L = layout_(T);
  var sh = L.sh;
  var last = sh.getLastRow();
  if (last < 2) return;
  var ids = sh.getRange(2, L.map.id, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (ids[i][0] === id) {
      sh.deleteRow(i + 2);
      return;
    }
  }
}

function writeAll_(T, cleaned) {
  var L = layout_(T);
  var sh = L.sh;
  var last = sh.getLastRow();
  if (last >= 2) sh.getRange(2, 1, last - 1, L.width).clearContent();

  if (cleaned.length) {
    var rows = cleaned.map(function (d) {
      var r = blankRow_(L.width);
      T.columns.forEach(function (key) { r[L.map[key] - 1] = d[key]; });
      return r;
    });
    sh.getRange(2, 1, rows.length, L.width).setValues(rows);
  }
}

/* ---------- AI packing suggestions (Gemini) ---------- */

// Builds a compact brief from the sheet: the trip, its current packing list, the
// wardrobe (no photos) and what was packed on past trips, then asks Gemini for
// changes. Only ids that exist in the wardrobe are allowed back.
function aiSuggest_(tripId) {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('GEMINI_KEY');
  if (!key) return { ok: false, error: 'ai_not_configured' };
  if (!tripId || typeof tripId !== 'string') return { ok: false, error: 'missing_trip' };

  // Daily cap so a stuck button can't drain the free quota
  var day = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  var used = props.getProperty('AI_DAY') === day ? Number(props.getProperty('AI_COUNT') || 0) : 0;
  if (used >= AI_PER_DAY) return { ok: false, error: 'ai_daily_limit' };

  var trips = readAll_(TABLES.trips);
  var trip = trips.filter(function (t) { return t.id === tripId; })[0];
  if (!trip) return { ok: false, error: 'trip_not_found' };
  var wardrobe = readAll_(TABLES.wardrobe);
  var packing = readAll_(TABLES.packing);

  var byId = {};
  wardrobe.forEach(function (w) { byId[w.id] = w; });

  var brief = {
    trip: {
      name: trip.name, destination: trip.destination, country: trip.country,
      start: trip.startDate, end: trip.endDate, purpose: trip.purpose, laundry: trip.laundry,
      weather: safeParse_(trip.climate)
    },
    currentList: packing.filter(function (r) { return r.tripId === tripId; }).map(function (r) {
      return { name: r.name, kind: r.kind, need: r.need, wardrobeId: byId[r.key] ? r.key : null };
    }),
    wardrobe: wardrobe.map(function (w) {
      return { id: w.id, name: w.name, category: w.category, qty: w.qty, warmth: w.warmth,
               daysPerWash: w.wears, notes: w.notes || undefined };
    }),
    habits: pastHabits_(trips, packing, tripId, byId)
  };

  var schema = {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Two or three sentences of packing advice for this trip.' },
      suggestions: {
        type: 'array',
        description: 'Changes to the current list, most important first. At most 8.',
        items: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['add', 'remove', 'more', 'fewer'] },
            wardrobeId: { type: 'string', description: 'Id from the wardrobe, or empty for a non-clothing item.' },
            name: { type: 'string', description: 'Short item name.' },
            qty: { type: 'integer', description: 'Pieces to pack after the change (0 for remove).' },
            reason: { type: 'string', description: 'One short sentence, specific to this trip.' }
          },
          required: ['action', 'wardrobeId', 'name', 'qty', 'reason']
        }
      }
    },
    required: ['summary', 'suggestions']
  };

  var system =
    'You are a practical travel packing assistant for one person. ' +
    'Improve their existing packing list for the trip described. ' +
    'Clothing suggestions must use wardrobeId values from the wardrobe they own; never invent clothes. ' +
    'Never suggest more pieces than the wardrobe qty. ' +
    'For non-clothing items (gear, documents, toiletries) leave wardrobeId empty. ' +
    'Use the weather, trip purpose, local customs and the person\'s past habits. ' +
    'Only suggest changes that matter; an empty list is fine if the plan is already good. ' +
    'Keep reasons under 15 words.';

  var model = props.getProperty('GEMINI_MODEL') || GEMINI_DEFAULT_MODEL;
  var res;
  try {
    res = UrlFetchApp.fetch(GEMINI_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': key, 'Api-Revision': GEMINI_REVISION },
      muteHttpExceptions: true,
      payload: JSON.stringify({
        model: model,
        system_instruction: system,
        input: 'Trip brief (JSON):\n' + JSON.stringify(brief),
        response_format: { type: 'text', mime_type: 'application/json', schema: schema },
        generation_config: { thinking_level: 'low' },
        store: false
      })
    });
  } catch (err) {
    return { ok: false, error: 'ai_unreachable' };
  }

  props.setProperties({ AI_DAY: day, AI_COUNT: String(used + 1) });

  var code = res.getResponseCode();
  var body = safeParse_(res.getContentText()) || {};
  if (code !== 200) {
    var e = (body.error && body.error.code) || '';
    if (code === 429) return { ok: false, error: 'ai_rate_limited' };
    if (code === 401 || code === 403) return { ok: false, error: 'ai_key_rejected' };
    return { ok: false, error: 'ai_failed', detail: String(e || code).slice(0, 60) };
  }

  var text = '';
  (body.steps || []).forEach(function (s) {
    if (s.type !== 'model_output') return;
    (s.content || []).forEach(function (c) { if (c.type === 'text' && c.text) text += c.text; });
  });
  var out = safeParse_(text);
  if (!out || !Array.isArray(out.suggestions)) return { ok: false, error: 'ai_bad_reply' };

  // Keep only well-formed suggestions that point at real wardrobe items
  var actions = { add: 1, remove: 1, more: 1, fewer: 1 };
  var clean = [];
  out.suggestions.slice(0, 8).forEach(function (s) {
    if (!s || !actions[s.action]) return;
    var w = s.wardrobeId ? byId[s.wardrobeId] : null;
    if (s.wardrobeId && !w) return;                          // made-up id
    if (!w && s.action !== 'add') return;                     // can only add non-clothing items
    var qty = Math.max(0, Math.min(w ? Number(w.qty) || 0 : 9, Math.round(Number(s.qty) || 0)));
    if (s.action !== 'remove' && qty < 1) qty = 1;
    clean.push({
      action: s.action,
      wardrobeId: w ? w.id : '',
      name: String(w ? w.name : s.name || '').slice(0, 80),
      qty: s.action === 'remove' ? 0 : qty,
      reason: String(s.reason || '').slice(0, 160)
    });
  });

  return { ok: true, summary: String(out.summary || '').slice(0, 600), suggestions: clean, model: model };
}

// What usually ends up packed on other trips: wardrobe pieces and hand-added extras.
function pastHabits_(trips, packing, currentId, byId) {
  var count = {}, total = 0;
  trips.forEach(function (t) {
    if (t.id === currentId) return;
    var rows = packing.filter(function (r) { return r.tripId === t.id && r.bagId; });
    if (!rows.length) return;
    total++;
    rows.forEach(function (r) {
      var label = byId[r.key] ? byId[r.key].name : r.name;
      if (r.kind === 'extra' || byId[r.key]) count[label] = (count[label] || 0) + 1;
    });
  });
  if (!total) return null;
  var often = Object.keys(count).sort(function (a, b) { return count[b] - count[a]; }).slice(0, 15);
  return { pastTrips: total, oftenPacked: often };
}

function safeParse_(s) {
  try { return s ? JSON.parse(s) : null; } catch (e) { return null; }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
