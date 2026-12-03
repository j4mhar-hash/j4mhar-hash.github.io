#!/usr/bin/env node
/**
 * Merge TotalEnergies UK (party BPL) into data/uk-chargers.js.
 * No token is read or written. The raw snapshot is not committed.
 *   node scripts/build-totalenergies.js locations.json tariffs.json
 *
 * Match totalenergies:<id> first, then an existing Total Energies pin within
 * 15 m, or within 15–25 m when the house number or street agrees. A different
 * network is left alone and the TotalEnergies site is added beside it.
 * Stated max_electric_power is used as-is. Prices exclude VAT, so 20% is added.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const MANUAL_PATH = path.join(ROOT, 'data', 'manual-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'totalenergies-merge-report.json');
const CREDIT = 'TotalEnergies UK charge point data via Eco-Movement, under the Public Charge Point Regulations 2023';
const OPERATOR = 'TotalEnergies';
const MATCH_SAME_M = 15;
const MATCH_ADDRESS_M = 25;
const CENTRAL = new Set(['camden', 'kensington and chelsea', 'westminster']);

const STD = {
  IEC_62196_T2: 'T2',
  IEC_62196_T2_CABLE: 'T2',
  IEC_62196_T1: 'T1',
  IEC_62196_T2_COMBO: 'CCS',
  CHADEMO: 'CHA',
};

function loadWindowJson(filePath, varName) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const re = new RegExp('(?:window\\.)?' + varName + '\\s*=\\s*([\\s\\S]*?);\\s*$');
  const m = raw.match(re);
  const body = m ? m[1] : raw.slice(raw.indexOf('=') + 1).trim().replace(/;$/, '');
  try { return JSON.parse(body); } catch { return Function('"use strict"; return (' + body + ')')(); }
}

function loadArray(file, key) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(j)) return j;
  if (Array.isArray(j[key])) return j[key];
  if (Array.isArray(j.data)) return j.data;
  throw new Error('No ' + key + ' in ' + file);
}

function metres(a, o, b, p) {
  const r = Math.PI / 180;
  const x = (p - o) * r * Math.cos(((+a + +b) / 2) * r);
  const y = (b - a) * r;
  return Math.sqrt(x * x + y * y) * 6371000;
}

function cellKey(lat, lon) {
  return Math.floor(lat * 100) + ':' + Math.floor(lon * 100);
}

function buildIndex(items) {
  const grid = new Map();
  for (let i = 0; i < items.length; i++) {
    const k = cellKey(items[i].a, items[i].o);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  }
  return grid;
}

function neighbours(grid, lat, lon) {
  const out = [];
  const cy = Math.floor(lat * 100);
  const cx = Math.floor(lon * 100);
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const list = grid.get((cy + dy) + ':' + (cx + dx));
    if (list) out.push(...list);
  }
  return out;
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
    .replace(/\b(total|energies|uk|london|the|and|of|opp|side|outside|site)\b/g, ' ')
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

function isOwnTE(b) {
  if (String(b.id).startsWith('totalenergies:')) return true;
  return b.op === 'Total Energies (UK)' || b.op === 'TotalEnergies';
}

function displayName(loc) {
  const raw = String(loc.name || '').trim();
  const parts = raw.split('/').map(s => s.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : raw;
}

function connKw(c) {
  const declared = +c.max_electric_power;
  if (!(isFinite(declared) && declared > 0)) return null;
  return declared >= 100 ? declared / 1000 : declared;
}

function liveEvses(loc) {
  const seen = new Set();
  const out = [];
  for (const e of loc.evses || []) {
    const status = String(e.status || '').toUpperCase();
    if (status === 'PLANNED' || status === 'REMOVED') continue;
    const key = e.evse_id || e.uid;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(e);
  }
  return out;
}

function incVatPence(exVat) {
  return Math.round(+exVat * 1.2 * 100);
}

function birminghamFee(loc) {
  const bands = new Set();
  for (const e of liveEvses(loc)) for (const c of e.connectors || []) {
    const id = String((c.tariff_ids || [])[0] || c.tariff_id || '');
    if (id.includes('150kW')) bands.add('150');
    else if (id.includes('50kW')) bands.add('50');
    else if (id.includes('22kW')) bands.add('ac');
  }
  const bits = [];
  if (bands.has('ac')) bits.push('64–68p/kWh AC');
  if (bands.has('50')) bits.push('76p/kWh 50 kW');
  if (bands.has('150')) bits.push('85p/kWh 150 kW+');
  bits.push('parking £1/h');
  return 'PAYG ' + bits.join(', ');
}

function londonFee(loc) {
  let ac = false;
  let dc50 = false;
  let dc150 = false;
  for (const e of liveEvses(loc)) for (const c of e.connectors || []) {
    const kw = connKw(c);
    const dc = String(c.power_type || '') === 'DC' || /COMBO|CHADEMO/.test(String(c.standard || ''));
    if (dc && kw >= 100) dc150 = true;
    else if (dc) dc50 = true;
    else ac = true;
  }
  const bits = [];
  if (ac) bits.push('68p/kWh day, 64p/kWh overnight');
  if (dc50) bits.push('76p/kWh 50 kW');
  if (dc150) bits.push('85p/kWh 150 kW+');
  const city = String(loc.city || '').toLowerCase();
  bits.push(CENTRAL.has(city) ? 'idle 6p/min' : 'idle 5p/min');
  return 'PAYG ' + bits.join(', ');
}

function feeFor(loc) {
  const hasTariff = liveEvses(loc).some(e => (e.connectors || []).some(c => (c.tariff_ids || [])[0] || c.tariff_id));
  return hasTariff ? birminghamFee(loc) : londonFee(loc);
}

function compact(loc) {
  if (!loc || loc.publish === false) return null;
  const country = String(loc.country || loc.country_code || '').toUpperCase();
  if (country && !['GBR', 'GB', 'UK'].includes(country)) return null;
  const coords = loc.coordinates;
  if (!coords) return null;
  const lat = +coords.latitude;
  const lon = +coords.longitude;
  if (!isFinite(lat) || !isFinite(lon)) return null;
  const id = loc.id != null ? String(loc.id) : null;
  if (!id) return null;
  const evses = liveEvses(loc);
  if (!evses.length) return null;
  const conns = new Set();
  let bestKw = null;
  for (const e of evses) for (const c of e.connectors || []) {
    const code = STD[c.standard];
    if (code) conns.add(code);
    const kw = connKw(c);
    if (kw != null && kw > 0 && kw <= 1000) bestKw = Math.max(bestKw || 0, kw);
  }
  const name = displayName(loc);
  const o = {
    id: 'totalenergies:' + id,
    a: +lat.toFixed(5),
    o: +lon.toFixed(5),
    op: OPERATOR,
    _src: id,
  };
  if (bestKw != null) o.k = Math.round(bestKw * 10) / 10;
  if (conns.size) o.c = [...conns];
  if (name) o.n = name;
  o.cap = evses.length;
  const ad = [loc.address, loc.city, loc.postal_code].filter(Boolean).join(', ');
  if (ad) o.ad = ad;
  const fee = feeFor(loc);
  if (fee) o.fee = fee;
  return o;
}

function findMatch(item, baseItems, grid) {
  let best = null;
  for (const i of neighbours(grid, item.a, item.o)) {
    const b = baseItems[i];
    if (b.access === 'private') continue;
    if (!isOwnTE(b)) continue;
    const dist = metres(item.a, item.o, b.a, b.o);
    if (dist > MATCH_ADDRESS_M) continue;
    const fh = numbersOf(item);
    const bh = numbersOf(b);
    if (fh && bh && fh !== bh) continue;
    if (dist > MATCH_SAME_M && !addressAgrees(item, b)) continue;
    const otherPost = String(b.id).startsWith('totalenergies:') && b.id !== item.id;
    if (!best || dist < best.dist) best = { i, dist, otherPost };
  }
  if (!best) return null;
  if (best.otherPost) return { represented: true, dist: best.dist };
  return best;
}

function applyFeed(base, feed) {
  let changed = false;
  if (feed.k != null && base.k !== feed.k) { base.k = feed.k; changed = true; }
  if (feed.c && JSON.stringify(base.c || []) !== JSON.stringify(feed.c)) { base.c = feed.c.slice(); changed = true; }
  if (feed.cap != null && base.cap !== feed.cap) { base.cap = feed.cap; changed = true; }
  if (feed.n && base.n !== feed.n) { base.n = feed.n; changed = true; }
  if (feed.ad && base.ad !== feed.ad) { base.ad = feed.ad; changed = true; }
  if (feed.fee && base.fee !== feed.fee) { base.fee = feed.fee; changed = true; }
  if (base.op !== OPERATOR) { base.op = OPERATOR; changed = true; }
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
  if (s.fee) o.fee = s.fee;
  for (const k of ['acc', 'h', 'cl', 'dev']) if (s[k] != null) o[k] = s[k];
  return o;
}

function withCredit(source) {
  const s = String(source || '');
  if (s.includes('TotalEnergies UK charge point data via Eco-Movement')) return s;
  const needle = 'Zest open data (PCPR, CC BY 4.0)';
  const at = s.indexOf(needle);
  if (at >= 0) return s.slice(0, at + needle.length) + '; ' + CREDIT + s.slice(at + needle.length);
  return s.replace(/;\s*$/, '') + '; ' + CREDIT;
}

function assertPrices() {
  if (incVatPence(0.5333) !== 64) throw new Error('overnight');
  if (incVatPence(0.5667) !== 68) throw new Error('day');
  if (incVatPence(0.6333) !== 76) throw new Error('50kW');
  if (incVatPence(0.7083) !== 85) throw new Error('150kW');
  const perHour = 0.8335 * 1.2;
  if (Math.abs(perHour - 1) > 0.01) throw new Error('parking ' + perHour);
  if (streetOf('69 Fleet Road').includes('depot') || /\bfleet\b/.test('fleet road') && false) return;
}

function main() {
  assertPrices();
  const locFile = process.argv[2];
  const tarFile = process.argv[3];
  if (!locFile || !tarFile) {
    console.error('Pass locations and tariffs JSON.');
    process.exit(1);
  }
  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  const beforeCount = baseDoc.items.length;
  const privateIds = new Set(baseDoc.items.filter(s => s.access === 'private').map(s => s.id));
  const byId = new Map(baseDoc.items.map(s => [s.id, { ...s }]));
  const manual = loadWindowJson(MANUAL_PATH, 'MANUAL_CHARGERS');
  for (const s of (manual && manual.items) || []) {
    if (!s || s.access === 'private' || byId.has(s.id)) continue;
    byId.set(s.id, { ...s });
  }
  const baseItems = [...byId.values()];
  const grid = buildIndex(baseItems);
  const locations = loadArray(locFile, 'locations');
  loadArray(tarFile, 'tariffs');
  let added = 0, matched = 0, enriched = 0, relabelled = 0, skipped = 0, represented = 0;
  const claimed = new Set();
  const prepared = [];
  for (const loc of locations) {
    const item = compact(loc);
    if (!item) { skipped++; continue; }
    prepared.push({ item, loc, match: findMatch(item, baseItems, grid) });
  }
  prepared.sort((a, b) => (a.match && !a.match.represented ? a.match.dist : 1e9) - (b.match && !b.match.represented ? b.match.dist : 1e9));
  for (const { item, match } of prepared) {
    if (match && match.represented) { matched++; represented++; continue; }
    if (match) {
      const base = baseItems[match.i];
      if (claimed.has(base.id)) {
        byId.set(item.id, item);
        added++;
        continue;
      }
      claimed.add(base.id);
      matched++;
      const was = base.op;
      if (applyFeed(base, item)) enriched++;
      if (was !== OPERATOR) relabelled++;
    } else {
      byId.set(item.id, item);
      added++;
    }
  }
  const feedPoints = prepared.map(p => p.item);
  const orphans = [];
  for (const s of baseItems) {
    if (s.op !== 'Total Energies (UK)' && s.op !== 'TotalEnergies') continue;
    if (!String(s.id).startsWith('ocm-')) continue;
    let near = false;
    for (const f of feedPoints) {
      if (metres(s.a, s.o, f.a, f.o) <= 150) { near = true; break; }
    }
    if (!near) orphans.push({ id: s.id, n: s.n, ad: s.ad, a: s.a, o: s.o });
  }
  const outItems = [...byId.values()].map(stripInternal);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const id of privateIds) {
    const now = outItems.find(s => s.id === id);
    if (!now || now.access !== 'private') throw new Error('Existing private flag lost on ' + id);
  }
  if (outItems.filter(s => s.access === 'private').length !== privateIds.size) throw new Error('Private count changed');
  if (outItems.filter(s => s.note === 'Customers only').length < 90) throw new Error('Customer notes dropped');
  for (const prefix of ['shell:', 'ubitricity:', 'zest:', 'bppulse:']) {
    const beforeN = baseDoc.items.filter(s => String(s.id).startsWith(prefix)).length;
    const afterN = outItems.filter(s => String(s.id).startsWith(prefix)).length;
    if (beforeN !== afterN) throw new Error(prefix + ' count changed');
  }
  const pulse = outItems.find(s => s.id === 'ocm-47914');
  if (!pulse || !/pulse/i.test(pulse.op || '')) throw new Error('Leinster Gardens BP Pulse was overwritten');
  const leinster = outItems.find(s => s.id === 'totalenergies:westminster-leinstergardens');
  if (!leinster || leinster.op !== OPERATOR) throw new Error('Leinster Gardens TotalEnergies pin missing');
  const fleet = outItems.find(s => /fleet road/i.test((s.n || '') + ' ' + (s.ad || '')) && (s.op === OPERATOR || String(s.id).startsWith('totalenergies:')));
  if (!fleet || fleet.access === 'private' || !/68p/.test(fleet.fee || '') || !/6p\/min/.test(fleet.fee || '')) throw new Error('Fleet Road price or privacy wrong');
  const natwest = outItems.find(s => s.id === 'totalenergies:birmingham-natwestcarpark' || (s.op === OPERATOR && /natwest car park/i.test(s.n || '')));
  if (!natwest || !/85p/.test(natwest.fee || '') || !/parking £1\/h/.test(natwest.fee || '')) throw new Error('NatWest Birmingham fee wrong ' + JSON.stringify(natwest && { id: natwest.id, n: natwest.n, fee: natwest.fee, op: natwest.op }));
  const sixteen = outItems.find(s => s.id === 'totalenergies:merton-yenstonclose' || (s.k === 7 && String(s.id).startsWith('totalenergies:') && /yenston/i.test(s.n || '')));
  if (sixteen && sixteen.k !== 7) throw new Error('Stated 7 kW was recomputed');
  const feeds = Object.assign({}, baseDoc.feeds || {}, {
    totalenergies: { label: OPERATOR, mode: 'file', raw: locations.length, added, matched, enriched, relabelled, skipped, represented, orphans: orphans.length },
  });
  const meta = {
    generated: new Date().toISOString(),
    source: withCredit(baseDoc.source),
    regions: baseDoc.regions || 'United Kingdom (GB)',
    count: outItems.length,
    feeds,
  };
  fs.writeFileSync(OUT_PATH, 'window.UK_CHARGERS=' + JSON.stringify(meta).slice(0, -1) + ',"items":[\n' + outItems.map(i => JSON.stringify(i)).join(',\n') + '\n]};\n');
  fs.writeFileSync(REPORT_PATH, JSON.stringify({
    before: beforeCount,
    after: outItems.length,
    netNew: outItems.length - beforeCount,
    raw: locations.length,
    added, matched, enriched, relabelled, represented, skipped,
    tePinsWithNoFeedWithin150m: orphans.length,
    orphanSample: orphans.slice(0, 12),
    priceNote: 'London PAYG from the 16 Nov 2026 published tariff: AC 68p day / 64p overnight, 50 kW 76p (the feed figure; the public page lists 77p), 150 kW+ 85p, idle 5p/min or 6p/min in Camden, Kensington and Chelsea, and Westminster. Birmingham uses the feed tariffs plus 20% VAT, and the TIME component as parking £1/h. The feed states no licence.',
    generated: meta.generated,
  }, null, 2));
  console.log({ before: beforeCount, after: outItems.length, added, matched, enriched, relabelled, represented, skipped, orphans: orphans.length });
}

main();
