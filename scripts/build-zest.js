#!/usr/bin/env node
/**
 * Merge Zest UK locations into data/uk-chargers.js.
 *
 * OCPI locations response ({data:[...]}), party GB/ZST, emailed 2026-11-03.
 * The operator field is empty; the map shows Zest. Open Charge Map rows named
 * Zest, Zest EV, or Zest Charging are the same operator. No API token.
 *   ZEST_OCPI_FILE=/path/to/zest-locations.json node scripts/build-zest.js
 *   node scripts/build-zest.js /path/to/zest-locations.json
 * Also checks uploads/zest-locations.json and .cache/ocpi/zest.json.
 * The raw snapshot is not committed.
 *
 * Power: use max_electric_power when present. Otherwise DC and single-phase
 * are V×A/1000, and three-phase is 230 V per phase × 3 × A. A voltage above
 * 300 V is line voltage (√3×V×A).
 *
 * Dedupe is Zest-only and lamp-post tight. Match zest:<id> first. Otherwise
 * match an existing Zest pin only within 15 m, or within 15–25 m when the
 * house number or street agrees. A different house number, or anything
 * farther than 25 m, is a new zest: pin. A matched Zest Charging pin is
 * relabelled Zest. The 75 m rule used by other networks is not used here.
 *
 * New ids: zest:<ocpi-id>. Operator shown: Zest.
 *
 * Usage: node scripts/build-zest.js [snapshot.json]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const MANUAL_PATH = path.join(ROOT, 'data', 'manual-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'zest-merge-report.json');
const CACHE_DIR = path.join(ROOT, '.cache', 'ocpi');
const CREDIT = 'Zest open data (PCPR, CC BY 4.0)';
const OPT_IN_PRIVATE = new Set([
  '18', '1943', '1910', '1861', '846', '598', '833', '849', '602', '1417', '843', '817', '1060',
]);
const OPERATOR = 'Zest';

const MATCH_SAME_M = 15;
const MATCH_ADDRESS_M = 25;

const STD = {
  IEC_62196_T2: 'T2',
  IEC_62196_T2_CABLE: 'T2',
  IEC_62196_T2_COMBO: 'CCS',
  IEC_62196_T1: 'T1',
  IEC_62196_T1_COMBO: 'CCS1',
  CHADEMO: 'CHA',
  DOMESTIC_G: '3PIN',
  DOMESTIC_A: '3PIN',
  TESLA_S: 'TSLA',
  TESLA_R: 'TSLA',
  NACS: 'TSLA',
};

function loadWindowJson(filePath, varName) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const re = new RegExp('(?:window\\.)?' + varName + '\\s*=\\s*([\\s\\S]*?);\\s*$');
  const m = raw.match(re);
  let body;
  if (m) body = m[1];
  else {
    body = raw.slice(raw.indexOf('=') + 1).trim();
    if (body.endsWith(';')) body = body.slice(0, -1);
  }
  try {
    return JSON.parse(body);
  } catch {
    return Function('"use strict"; return (' + body + ')')();
  }
}

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '');
}

function normOp(s) {
  const t = normText(s);
  // OCM uses "Zest Charging"; the feed and some lists say "Zest" or "Zest EV".
  if (t === 'zest' || t === 'zestev' || t === 'zestcharging') return 'zest';
  return t;
}

function isZestOrUnknown(opNorm) {
  return !opNorm || opNorm === 'zest' || opNorm === 'unknown';
}

function normPostcode(pc) {
  return String(pc || '')
    .toUpperCase()
    .replace(/\s+/g, '');
}

function extractPostcode(ad) {
  if (!ad) return null;
  const m = String(ad)
    .toUpperCase()
    .match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/);
  return m ? normPostcode(m[1]) : null;
}

function metresBetween(a1, o1, a2, o2) {
  const r = Math.PI / 180;
  const x = (o2 - o1) * r * Math.cos(((a1 + a2) / 2) * r);
  const y = (a2 - a1) * r;
  return Math.sqrt(x * x + y * y) * 6371000;
}

function cellKey(lat, lon) {
  return Math.floor(lat * 100) + ':' + Math.floor(lon * 100);
}

function buildIndex(items) {
  const grid = new Map();
  for (let i = 0; i < items.length; i++) {
    const s = items[i];
    const k = cellKey(s.a, s.o);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  }
  return grid;
}

function neighbours(grid, lat, lon) {
  const out = [];
  const cy = Math.floor(lat * 100);
  const cx = Math.floor(lon * 100);
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const list = grid.get(cy + dy + ':' + (cx + dx));
      if (list) out.push(...list);
    }
  }
  return out;
}

function prepareBaseItem(s) {
  const copy = { ...s };
  copy._op = normOp(s.op || '');
  copy._pc = extractPostcode(s.ad) || null;
  return copy;
}

function enrich(base, feedItem) {
  let changed = false;
  if (feedItem.k != null) {
    if (base.k == null || feedItem.k > base.k) {
      base.k = feedItem.k;
      changed = true;
    }
  }
  if (feedItem.c && feedItem.c.length) {
    const set = new Set(base.c || []);
    const before = set.size;
    for (const c of feedItem.c) set.add(c);
    if (set.size !== before || !base.c) {
      base.c = [...set];
      changed = true;
    }
  }
  if ((!base.op || base.op === base.n) && feedItem.op) {
    base.op = feedItem.op;
    changed = true;
  }
  if (!base.n && feedItem.n) {
    base.n = feedItem.n;
    changed = true;
  }
  if (!base.ad && feedItem.ad) {
    base.ad = feedItem.ad;
    changed = true;
  }
  if ((base.cap == null || base.cap === '') && feedItem.cap != null) {
    base.cap = feedItem.cap;
    changed = true;
  }
  return changed;
}

function stripInternal(s) {
  const o = { id: s.id, a: s.a, o: s.o };
  if (s.k != null) o.k = s.k;
  if (s.c) o.c = s.c;
  if (s.n) o.n = s.n;
  if (s.op) o.op = s.op;
  if (s.cap != null && s.cap !== '') o.cap = s.cap;
  if (s.ad) o.ad = s.ad;
  if (s.note) o.note = s.note;
  if (s.access) o.access = s.access;
  for (const k of ['fee', 'acc', 'h', 'cl', 'dev']) {
    if (s[k] != null) o[k] = s[k];
  }
  return o;
}

function syncOwn(base, feedItem) {
  let changed = false;
  if (feedItem.k != null && base.k !== feedItem.k) {
    base.k = feedItem.k;
    changed = true;
  }
  if (feedItem.c && feedItem.c.length) {
    const before = [...(base.c || [])].sort().join(',');
    const next = [...feedItem.c].sort().join(',');
    if (before !== next) {
      base.c = feedItem.c.slice();
      changed = true;
    }
  }
  if (feedItem.cap != null && base.cap !== feedItem.cap) {
    base.cap = feedItem.cap;
    changed = true;
  }
  if (feedItem.n && base.n !== feedItem.n) {
    base.n = feedItem.n;
    changed = true;
  }
  if (feedItem.ad && !base.ad) {
    base.ad = feedItem.ad;
    changed = true;
  }
  if (feedItem.access === 'private' && base.access !== 'private') {
    base.access = 'private';
    changed = true;
  }
  return changed;
}

function houseNum(text) {
  const m = String(text || '').match(/(?:^|[,\s])(\d+[a-z]?)\s+[a-z]/i);
  return m ? m[1].toLowerCase() : null;
}

function streetOf(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\bnull\b/g, ' ')
    .replace(/\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/g, ' ')
    .replace(/\d+[a-z]?/g, ' ')
    .replace(/\b(zest|charging|ev|uk|london|the|and|of|opp|side|junc)\b/g, ' ')
    .replace(/[^a-z]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function numbersOf(item) {
  return houseNum(item.n) || houseNum(item.ad);
}

function addressAgrees(feed, base) {
  const fh = numbersOf(feed);
  const bh = numbersOf(base);
  if (fh && bh && fh !== bh) return false;
  const fs = streetOf((feed.n || '') + ' ' + (feed.ad || ''));
  const bs = streetOf((base.n || '') + ' ' + (base.ad || ''));
  const streets = fs && bs && fs.length >= 4 && bs.length >= 4 && (fs === bs || fs.includes(bs) || bs.includes(fs));
  if (fh && bh) return !fs || !bs || streets;
  if (fh || bh) return !!streets;
  return !!streets;
}

function isZestDevice(b) {
  return String(b.id).startsWith('zest:') || b._op === 'zest';
}

function findMatch(item, baseItems, grid) {
  const idxs = neighbours(grid, item.a, item.o);
  let best = null;
  for (const i of idxs) {
    const b = baseItems[i];
    if (b.access === 'private' && item.access !== 'private') continue;
    if (!isZestDevice(b)) continue;
    const dist = metresBetween(item.a, item.o, b.a, b.o);
    if (dist > MATCH_ADDRESS_M) continue;
    const fh = numbersOf(item);
    const bh = numbersOf(b);
    if (fh && bh && fh !== bh) continue;
    if (dist > MATCH_SAME_M && !addressAgrees(item, b)) continue;
    const otherPost = String(b.id).startsWith('zest:') && b.id !== item.id;
    if (!best || dist < best.dist) best = { i, dist, otherPost };
  }
  if (!best) return null;
  if (best.otherPost) return { represented: true, dist: best.dist };
  return best;
}

function relabelZest(base) {
  if (!base || base.op === 'Zest') return false;
  if (!isZestDevice(base)) return false;
  const prev = base.op;
  base.op = 'Zest';
  base._op = 'zest';
  if (prev === 'Connected Kerb') delete base.fee;
  return true;
}

function connKw(c) {
  const declared = +c.max_electric_power;
  if (isFinite(declared) && declared > 0) return declared >= 100 ? declared / 1000 : declared;
  const v = +(c.max_voltage ?? c.voltage);
  const a = +(c.max_amperage ?? c.amperage);
  if (!isFinite(v) || !isFinite(a) || v <= 0 || a <= 0) return null;
  const pt = String(c.power_type || '');
  if (pt === 'DC') return Math.round((v * a) / 100) / 10;
  if (pt === 'AC_3_PHASE' || v > 300) {
    const kw = v > 300 ? (Math.sqrt(3) * v * a) / 1000 : (v * 3 * a) / 1000;
    return Math.round(kw);
  }
  return Math.round((v * a) / 100) / 10;
}

function assertPowerRules() {
  const cases = [
    [{ max_electric_power: 22000, power_type: 'AC_3_PHASE', max_voltage: 400, max_amperage: 32 }, 22],
    [{ max_electric_power: 7400, power_type: 'AC_1_PHASE', max_voltage: 240, max_amperage: 32 }, 7.4],
    [{ max_electric_power: 40000, power_type: 'DC', max_voltage: 400, max_amperage: 63 }, 40],
    [{ power_type: 'AC_3_PHASE', max_voltage: 230, max_amperage: 32 }, 22],
    [{ power_type: 'AC_3_PHASE', max_voltage: 400, max_amperage: 32 }, 22],
    [{ power_type: 'AC_1_PHASE', max_voltage: 240, max_amperage: 32 }, 7.7],
    [{ power_type: 'DC', max_voltage: 400, max_amperage: 125 }, 50],
  ];
  for (const [c, expected] of cases) {
    const got = connKw(c);
    if (Math.abs(got - expected) > 0.05) throw new Error('connKw ' + JSON.stringify(c) + ' → ' + got + ', expected ' + expected);
  }
  const wrong = (400 * 32 * 3) / 1000;
  if (Math.abs(connKw({ power_type: 'AC_3_PHASE', max_voltage: 400, max_amperage: 32 }) - wrong) < 1) {
    throw new Error('three-phase used 400×A×3');
  }
}

function isUkLocation(loc) {
  const country = String(loc.country || loc.country_code || '')
    .toUpperCase()
    .trim();
  if (['GBR', 'GB', 'UK', 'UNITED KINGDOM'].includes(country)) return true;
  const pc = String(loc.postal_code || '')
    .toUpperCase()
    .replace(/\s+/g, '');
  if (/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(pc)) {
    if (!country || ['GBR', 'GB', 'UK'].includes(country)) return true;
  }
  return false;
}

function isPrivateLocation(loc) {
  if (loc.publish === false) return true;
  return false;
}

function isOptInPrivate(loc) {
  const id = String(loc.id);
  if (id === '2550') return false;
  const blob = (loc.name || '') + ' ' + (loc.address || '');
  if (/hospital/i.test(blob)) return false;
  if (OPT_IN_PRIVATE.has(id)) return true;
  if (/st olave/i.test(blob)) return true;
  if (/university of warwick/i.test(blob)) return true;
  return false;
}

function dedupeLocations(locations) {
  const by = new Map();
  let dupes = 0;
  for (const loc of locations) {
    const id = loc && loc.id != null ? String(loc.id) : null;
    if (!id) continue;
    const prev = by.get(id);
    if (!prev) { by.set(id, loc); continue; }
    dupes++;
    if (String(loc.last_updated || '') >= String(prev.last_updated || '')) by.set(id, loc);
  }
  return { locations: [...by.values()], dupes };
}

function compactOcpi(loc) {
  if (!loc || isPrivateLocation(loc)) return null;
  if (loc.party_id && String(loc.party_id).toUpperCase() !== 'ZST') return null;
  const coords = loc.coordinates;
  if (!coords) return null;
  const lat = +coords.latitude;
  const lon = +coords.longitude;
  if (!isFinite(lat) || !isFinite(lon)) return null;
  if (!isUkLocation(loc)) return null;
  const evses = (loc.evses || []).filter(e => !['PLANNED', 'REMOVED'].includes(String(e.status || '').toUpperCase()));
  if (!evses.length) return null;
  const conns = new Set();
  let bestKw = null;
  for (const e of evses) {
    for (const c of e.connectors || []) {
      const code = STD[c.standard];
      if (code) conns.add(code);
      const kw = connKw(c);
      if (kw != null && isFinite(kw) && kw > 0 && kw <= 1000) bestKw = Math.max(bestKw || 0, kw);
    }
  }
  const id = loc.id != null ? String(loc.id) : null;
  if (!id) return null;
  const name = (loc.name && String(loc.name).trim()) || null;
  const ad = [loc.address, loc.city, loc.postal_code].filter(Boolean).join(', ') || null;
  const o = {
    id: 'zest:' + id,
    a: +lat.toFixed(5),
    o: +lon.toFixed(5),
    op: OPERATOR,
  };
  if (bestKw != null) o.k = Math.round(bestKw * 10) / 10;
  if (conns.size) o.c = [...conns];
  if (name) o.n = name;
  if (evses.length) o.cap = evses.length;
  if (ad) o.ad = ad;
  const pc = loc.postal_code ? normPostcode(loc.postal_code) : extractPostcode(ad);
  if (pc) o._pc = pc;
  o._op = 'zest';
  o._feed = 'zest';
  if (isOptInPrivate(loc)) o.access = 'private';
  return o;
}

function extractLocations(json) {
  if (Array.isArray(json)) return json;
  if (json && Array.isArray(json.data)) return json.data;
  if (json && Array.isArray(json.locations)) return json.locations;
  if (json && json.data && Array.isArray(json.data.locations)) return json.data.locations;
  throw new Error('Zest payload has no locations array');
}

function resolveFile() {
  const list = [];
  if (process.argv[2]) list.push(path.resolve(process.argv[2]));
  if (process.env.ZEST_OCPI_FILE) list.push(path.resolve(process.env.ZEST_OCPI_FILE));
  list.push(path.join(ROOT, 'uploads', 'zest-locations.json'));
  list.push(path.join(ROOT, 'uploads', 'zest-ocpi.json'));
  list.push(path.join(CACHE_DIR, 'zest.json'));
  for (const file of list) {
    if (file && fs.existsSync(file)) return file;
  }
  return null;
}

function withZestCredit(source) {
  let s = String(source || 'Open Charge Map (ocm-export)');
  s = s.replace(/;\s*Zest open data \(PCPR(?:, CC BY 4\.0)?\)/g, '');
  const escaped = CREDIT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  s = s.replace(new RegExp(';\\s*' + escaped, 'g'), '');
  const needle = 'Connekt Charging open data (PCPR)';
  const at = s.indexOf(needle);
  if (at >= 0) return s.slice(0, at + needle.length) + '; ' + CREDIT + s.slice(at + needle.length);
  return s.replace(/;\s*$/, '') + '; ' + CREDIT;
}

function main() {
  assertPowerRules();
  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  if (!baseDoc || !Array.isArray(baseDoc.items)) {
    console.error('Missing or invalid', OUT_PATH);
    process.exit(1);
  }
  const beforeCount = baseDoc.items.length;
  const manualDoc = loadWindowJson(MANUAL_PATH, 'MANUAL_CHARGERS');
  const manualItems = (manualDoc && manualDoc.items) || [];
  const byId = new Map();
  for (const s of baseDoc.items) byId.set(s.id, prepareBaseItem(s));
  for (const s of manualItems) {
    if (!s || s.access === 'private') continue;
    if (!byId.has(s.id)) byId.set(s.id, prepareBaseItem(s));
  }
  const file = resolveFile();
  if (!file) {
    console.error('No snapshot. Set ZEST_OCPI_FILE or pass a JSON path.');
    process.exit(1);
  }
  console.log('Reading Zest snapshot', file);
  const rawLocations = extractLocations(JSON.parse(fs.readFileSync(file, 'utf8')));
  const deduped = dedupeLocations(rawLocations);
  const locations = deduped.locations;
  const feedIds = new Set(locations.map(l => String(l.id)));
  let removed = 0;
  for (const id of [...byId.keys()]) {
    if (!String(id).startsWith('zest:')) continue;
    if (feedIds.has(id.slice(5))) continue;
    byId.delete(id);
    removed++;
  }
  const baseItems = [...byId.values()];
  const grid = buildIndex(baseItems);

  let added = 0, matched = 0, enriched = 0, skipped = 0, nonUk = 0, privateExcluded = 0, represented = 0, privateMarked = 0, relabelled = 0;
  const claimed = new Set();
  const sampleAdds = [];
  const sampleEnriched = [];
  let matchedOther = 0;

  for (const loc of locations) {
    if (isPrivateLocation(loc)) {
      privateExcluded++;
      skipped++;
      continue;
    }
    if (loc && loc.coordinates && !isUkLocation(loc)) {
      nonUk++;
      continue;
    }
    const item = compactOcpi(loc);
    if (!item) {
      skipped++;
      continue;
    }
    item._pc = item._pc || extractPostcode(item.ad);
    const exactI = baseItems.findIndex(s => s.id === item.id);
    if (exactI >= 0) {
      matched++;
      const own = baseItems[exactI];
      const changed = syncOwn(own, item);
      const relabelledNow = relabelZest(own);
      if (relabelledNow) relabelled++;
      if (changed || relabelledNow) {
        enriched++;
        if (sampleEnriched.length < 8) {
          sampleEnriched.push({ id: own.id, n: own.n, op: own.op, k: own.k, c: own.c, cap: own.cap, distM: 0 });
        }
      }
      continue;
    }
    const match = findMatch(item, baseItems, grid);
    if (match && match.represented) {
      matched++;
      represented++;
      continue;
    }
    if (match) {
      const base = baseItems[match.i];
      const fh = numbersOf(item);
      const bh = numbersOf(base);
      if (claimed.has(base.id) && ((fh && bh && fh !== bh) || (fh && !bh))) {
        byId.set(item.id, item);
        baseItems.push(item);
        const k = cellKey(item.a, item.o);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(baseItems.length - 1);
        if (item.access === 'private') privateMarked++;
        added++;
        continue;
      }
      claimed.add(base.id);
      matched++;
      if (!isZestOrUnknown(base._op) && !String(base.id).startsWith('zest:')) matchedOther++;
      let changed = enrich(base, item);
      if (relabelZest(base)) { relabelled++; changed = true; }
      if (item.access === 'private' && match.dist <= 40) {
        if (base.access !== 'private') { base.access = 'private'; changed = true; }
        if (item.n && base.n !== item.n) { base.n = item.n; changed = true; }
      }
      if (changed) {
        enriched++;
        if (sampleEnriched.length < 8) {
          sampleEnriched.push({ id: base.id, n: base.n, op: base.op, k: base.k, c: base.c, cap: base.cap, distM: Math.round(match.dist) });
        }
      }
    } else {
      byId.set(item.id, item);
      baseItems.push(item);
      const k = cellKey(item.a, item.o);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(baseItems.length - 1);
      if (item.access === 'private') privateMarked++;
      added++;
      if (sampleAdds.length < 8) {
        sampleAdds.push({ id: item.id, n: item.n, op: item.op, ad: item.ad, k: item.k, c: item.c, cap: item.cap, a: item.a, o: item.o });
      }
    }
  }
  if (matchedOther) throw new Error('Zest postcode rule matched ' + matchedOther + ' other-operator sites');
  const bakers = [...byId.values()].find(s => s.id === 'zest:2550');
  if (!bakers || bakers.access === 'private') throw new Error('Bakers Yard must stay public');
  for (const id of ['zest:1017', 'zest:878', 'zest:1018', 'zest:1019']) {
    const row = byId.get(id);
    if (row && row.access === 'private') throw new Error(id + ' hospital was marked private');
  }
  const school = byId.get('ocm-213943');
  if (!school || school.access !== 'private' || !/st olave/i.test(school.n || '')) throw new Error('St Olave\'s was not marked private');
  const warwick = [...byId.values()].filter(s => /university of warwick/i.test(s.n || '') && s.access === 'private');
  if (warwick.length < 11) throw new Error('Warwick campus parks private: ' + warwick.length);

  const outItems = [...byId.values()].map(stripInternal);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const s of baseDoc.items) {
    if (s.access !== 'private') continue;
    const now = outItems.find(x => x.id === s.id);
    if (!now || now.access !== 'private') throw new Error('Existing private flag lost on ' + s.id);
  }
  const notes = outItems.filter(s => s.note === 'Customers only').length;
  if (notes < 90) throw new Error('GeniePoint customer notes were dropped (' + notes + ')');
  if (outItems.some(s => String(s.id).startsWith('zest:') && !isFinite(s.a))) {
    throw new Error('A Zest coordinate was not parsed to a number');
  }

  const feeds = Object.assign({}, baseDoc.feeds || {}, {
    zest: {
      label: 'Zest',
      mode: 'file',
      raw: locations.length,
      added,
      matched,
      enriched,
      skipped,
      nonUk,
      privateExcluded,
      represented,
      removed,
      relabelled,
      duplicateIds: deduped.dupes,
      privateMarked: outItems.filter(s => s.access === 'private' && (/st olave|university of warwick/i.test(s.n || ''))).length,
    },
  });
  const meta = {
    generated: new Date().toISOString(),
    source: withZestCredit(baseDoc.source),
    regions: baseDoc.regions || 'United Kingdom (GB)',
    count: outItems.length,
    feeds,
  };
  fs.writeFileSync(
    OUT_PATH,
    'window.UK_CHARGERS=' +
      JSON.stringify(meta).slice(0, -1) +
      ',"items":[\n' +
      outItems.map(i => JSON.stringify(i)).join(',\n') +
      '\n]};\n'
  );
  const report = {
    before: beforeCount,
    after: outItems.length,
    netNew: outItems.length - beforeCount,
    mode: 'file',
    zestRaw: locations.length,
    added,
    matched,
    enriched,
    skipped,
    nonUk,
    privateExcluded,
    represented,
    removed,
    relabelled,
    duplicateIds: deduped.dupes,
    privateMarked: outItems.filter(s => s.access === 'private' && (/st olave|university of warwick/i.test(s.n || ''))).length,
    sampleAdds,
    sampleEnriched,
    generated: meta.generated,
    note: 'Zest open data dated 2026-12-01T15:45:01Z, CC BY 4.0. Duplicate ids keep the newest last_updated. Match zest:<id> first, then 15 m, or 15–25 m only when the house number or street agrees. A different house number is a new pin. Matched Zest Charging pins are relabelled Zest. St Olave\'s and the University of Warwick campus parks are private. Bakers Yard and hospital car parks stay public. Tariffs are not stored on sites. The raw snapshot is not stored in the repo.',
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log('Before:', beforeCount);
  console.log('After:', outItems.length);
  console.log('Added:', added, 'matched:', matched, 'enriched:', enriched, 'removed:', removed, 'relabelled:', relabelled, 'represented:', represented, 'skipped:', skipped, 'dupes:', deduped.dupes);
  console.log('Wrote', OUT_PATH);
  console.log('Wrote', REPORT_PATH);
}

main();
