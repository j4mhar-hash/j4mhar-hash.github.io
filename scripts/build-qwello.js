#!/usr/bin/env node
/**
 * Merge Qwello UK public sites into data/uk-chargers.js.
 * No token. Prices already include VAT.
 *   node scripts/build-qwello.js qwello-merge.json
 *
 * One pin per site. Match qwello:<groupId> first, then an existing Qwello
 * pin within 15 m, or 15–25 m when the house number or street agrees.
 * Another network at the same address stays separate.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const MANUAL_PATH = path.join(ROOT, 'data', 'manual-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'qwello-merge-report.json');
const CREDIT = 'Qwello UK open data (PCPR 2023), api.qwello.eu';
const OPERATOR = 'Qwello';
const MATCH_SAME_M = 15;
const MATCH_ADDRESS_M = 25;

const STATUS_LABEL = {
  AVAILABLE: 'available',
  CHARGING: 'charging',
  OCCUPIED: 'occupied',
  ILLEGALLY_BLOCKED: 'blocked',
  OUT_OF_SERVICE: 'out of service',
  OFFLINE: 'offline',
};

function loadWindowJson(filePath, varName) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const re = new RegExp('(?:window\\.)?' + varName + '\\s*=\\s*([\\s\\S]*?);\\s*$');
  const m = raw.match(re);
  const body = m ? m[1] : raw.slice(raw.indexOf('=') + 1).trim().replace(/;$/, '');
  try { return JSON.parse(body); } catch { return Function('"use strict"; return (' + body + ')')(); }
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
    .replace(/\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/g, ' ')
    .replace(/\d+[a-z]?/g, ' ')
    .replace(/\b(qwello|uk|the|and|of|opp|opposite)\b/g, ' ')
    .replace(/[^a-z]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function addressAgrees(feed, base) {
  const fh = houseNum(feed.n) || houseNum(feed.ad);
  const bh = houseNum(base.n) || houseNum(base.ad);
  if (fh && bh && fh !== bh) return false;
  const words = text => [...new Set(streetOf(text).split(' ').filter(w => w.length >= 5))];
  const fw = new Set(words((feed.n || '') + ' ' + (feed.ad || '')));
  const shared = words((base.n || '') + ' ' + (base.ad || '')).filter(w => fw.has(w));
  const streets = shared.length >= 2 || shared.some(w => w.length >= 8);
  if (fh && bh) return streets || shared.length >= 1;
  return streets;
}

function isQwello(b) {
  return String(b.id).startsWith('qwello:') || b.op === 'Qwello';
}

function statusText(counts) {
  const order = ['AVAILABLE', 'CHARGING', 'OCCUPIED', 'ILLEGALLY_BLOCKED', 'OUT_OF_SERVICE', 'OFFLINE'];
  const keys = [...new Set([...order, ...Object.keys(counts || {})])];
  return keys.filter(k => counts && counts[k]).map(k => counts[k] + ' ' + (STATUS_LABEL[k] || k.toLowerCase())).join(', ');
}

function toItem(site) {
  const o = {
    id: site.id,
    a: +Number(site.lat).toFixed(5),
    o: +Number(site.lon).toFixed(5),
    op: OPERATOR,
    k: site.powerKw,
    c: (site.connectorTypes || ['T2']).slice(),
    n: site.name,
    cap: site.evses,
    ad: site.address,
    fee: site.fee,
    h: '24/7',
  };
  const st = statusText(site.statusCounts);
  if (st) o.st = st;
  return o;
}

function findQwello(item, baseItems, grid) {
  let best = null;
  for (const i of neighbours(grid, item.a, item.o)) {
    const b = baseItems[i];
    if (!isQwello(b)) continue;
    if (b.id === item.id) return { i, dist: 0, exact: true };
    const dist = metres(item.a, item.o, b.a, b.o);
    if (dist > MATCH_ADDRESS_M) continue;
    const fh = houseNum(item.n) || houseNum(item.ad);
    const bh = houseNum(b.n) || houseNum(b.ad);
    if (fh && bh && fh !== bh) continue;
    if (dist > MATCH_SAME_M && !addressAgrees(item, b)) continue;
    if (!best || dist < best.dist) best = { i, dist };
  }
  return best;
}

function applyFeed(base, feed) {
  base.op = OPERATOR;
  base.k = feed.k;
  base.c = feed.c.slice();
  base.n = feed.n;
  base.cap = feed.cap;
  base.ad = feed.ad;
  base.fee = feed.fee;
  base.h = feed.h;
  if (feed.st) base.st = feed.st;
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
  if (s.h) o.h = s.h;
  if (s.st) o.st = s.st;
  for (const k of ['acc', 'cl', 'dev']) if (s[k] != null) o[k] = s[k];
  return o;
}

function withCredit(source) {
  const s = String(source || '');
  if (s.includes('Qwello UK open data')) return s;
  const needle = 'TotalEnergies UK charge point data via Eco-Movement, under the Public Charge Point Regulations 2023';
  const at = s.indexOf(needle);
  if (at >= 0) return s.slice(0, at + needle.length) + '; ' + CREDIT + s.slice(at + needle.length);
  return s.replace(/;\s*$/, '') + '; ' + CREDIT;
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error('Pass qwello-merge.json'); process.exit(1); }
  const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
  const sites = pack.sites || [];
  if (sites.length !== 107) throw new Error('Expected 107 sites, got ' + sites.length);
  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  const beforeCount = baseDoc.items.length;
  const privateBefore = baseDoc.items.filter(s => s.access === 'private').map(s => s.id);
  const opsBefore = new Map(baseDoc.items.map(s => [s.id, s.op]));
  const byId = new Map(baseDoc.items.map(s => [s.id, { ...s }]));
  const manual = loadWindowJson(MANUAL_PATH, 'MANUAL_CHARGERS');
  for (const s of (manual && manual.items) || []) {
    if (!s || s.access === 'private' || byId.has(s.id)) continue;
    byId.set(s.id, { ...s });
  }
  const baseItems = [...byId.values()];
  const grid = buildIndex(baseItems);
  let added = 0, enriched = 0;
  const enrichedIds = [];
  for (const site of sites) {
    if (site.access && site.access !== 'public') throw new Error('Unexpected private site ' + site.id);
    if (/32\.5/.test(site.fee || '') && site.tariff && site.tariff.energyPencePerKwh !== 32.5) throw new Error('VAT was added');
    const item = toItem(site);
    const own = byId.get(item.id);
    const match = own ? { i: baseItems.indexOf(own), dist: 0, exact: true } : findQwello(item, baseItems, grid);
    if (site.enrichId) {
      if (!match || baseItems[match.i].id !== site.enrichId) throw new Error(site.id + ' did not match ' + site.enrichId);
      applyFeed(baseItems[match.i], item);
      enriched++;
      enrichedIds.push(baseItems[match.i].id);
    } else if (match) {
      throw new Error(site.id + ' would fold into ' + baseItems[match.i].id);
    } else {
      byId.set(item.id, item);
      added++;
    }
  }
  if (enriched !== 1 || added !== 106) throw new Error('Counts ' + enriched + ' enriched, ' + added + ' added');
  if (enrichedIds[0] !== 'ocm-304025') throw new Error('Wrong enrichment ' + enrichedIds[0]);
  const outItems = [...byId.values()].map(stripInternal);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (outItems.length !== beforeCount + 106) throw new Error('Count ' + outItems.length);
  for (const id of privateBefore) {
    const now = outItems.find(s => s.id === id);
    if (!now || now.access !== 'private') throw new Error('Private flag lost on ' + id);
  }
  if (outItems.filter(s => s.access === 'private').length !== privateBefore.length) throw new Error('Private count changed');
  if (outItems.filter(s => s.note === 'Customers only').length < 90) throw new Error('Customer notes dropped');
  for (const s of outItems) {
    if (!opsBefore.has(s.id)) continue;
    if (s.id === 'ocm-304025') continue;
    if (opsBefore.get(s.id) !== s.op) throw new Error('Operator changed on ' + s.id);
  }
  const hall = outItems.find(s => s.id === 'ocm-304025');
  if (!hall || hall.op !== 'Qwello' || hall.k !== 22 || hall.cap !== 5 || !/38p/.test(hall.fee) || hall.access === 'private') throw new Error('Doddington Hall wrong');
  const west = outItems.find(s => String(s.id).startsWith('qwello:') && /B92 8SJ/.test(s.ad || ''));
  const city = outItems.find(s => String(s.id).startsWith('qwello:') && /EC1A/.test(s.ad || ''));
  if (!west || west.k !== 22 || !/32\.5p/.test(west.fee)) throw new Error('West Midlands sample wrong');
  if (!city || city.k !== 3.7 || !/42p/.test(city.fee)) throw new Error('City of London sample wrong');
  const feeds = Object.assign({}, baseDoc.feeds || {}, {
    qwello: { label: 'Qwello', mode: 'file', raw: sites.length, added, enriched, matched: enriched },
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
    before: beforeCount, after: outItems.length, added, enriched, enrichedIds,
    west: { id: west.id, n: west.n, ad: west.ad, k: west.k, fee: west.fee, st: west.st },
    city: { id: city.id, n: city.n, ad: city.ad, k: city.k, fee: city.fee, st: city.st },
    hall: { id: hall.id, n: hall.n, fee: hall.fee, st: hall.st, cap: hall.cap },
    generated: meta.generated,
    note: 'Qwello UK open data (PCPR 2023). Prices already include VAT. One pin per site. Doddington Hall enriches ocm-304025. Other networks at the same address stay separate. The feed states no licence.',
  }, null, 2));
  console.log({ before: beforeCount, after: outItems.length, added, enriched, west: west.n, city: city.n });
}

main();
