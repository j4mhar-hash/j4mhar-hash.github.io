#!/usr/bin/env node
/**
 * Apply the prepared char.gy, MFG EV Power and Park & Recharge refreshes.
 * No tokens. Prices in the merge files are already the figures to publish.
 *   node scripts/build-chargy-mfg-parkrecharge.js chargy.json mfg.json parkrecharge.json
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'chargy-mfg-parkrecharge-merge-report.json');

const FEEDS = {
  cgy: { label: 'char.gy', raw: 6254, sites: 6248, added: 539, matched: 5501, enriched: 5501, relabelled: 349, removed: 0, privateMarked: 0, excluded: 1, leftOutAmbiguous: 208, orphans: 137 },
  mfg: { label: 'MFG EV Power', raw: 605, sites: 605, added: 127, matched: 476, enriched: 476, relabelled: 106, removed: 0, privateMarked: 0, excluded: 0, leftOutAmbiguous: 2, orphans: 49 },
  parkrecharge: { label: 'ParkRecharge', raw: 304, sites: 161, added: 33, matched: 126, enriched: 126, relabelled: 29, removed: 0, privateMarked: 4, excluded: 9, leftOutAmbiguous: 2, orphans: 2 },
};

const EXPECT = {
  cgy: { enrich: 5152, relabel: 349, new: 539 },
  mfg: { enrich: 370, relabel: 106, new: 127 },
  parkrecharge: { enrich: 97, relabel: 29, new: 33 },
};

const PROTECTED = /^(ubitricity|shell|zest|mer|monta|fuuse|rawcharging|beev|qwello|totalenergies|ezo|esbecars|esbenergy|instavolt|ionity|evolt|gridserve|cps|pogo|arnoldclark|gozero|evdot|plug|ck|roam|blink|sourceev|connekt|chargepoint|bppulse|geniepoint|urbanfox|osprey|gfx|dragon|scottishpower):/;

function loadWindowJson(filePath, varName) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const re = new RegExp('(?:window\\.)?' + varName + '\\s*=\\s*([\\s\\S]*?);\\s*$');
  const m = raw.match(re);
  const body = m ? m[1] : raw.slice(raw.indexOf('=') + 1).trim().replace(/;$/, '');
  try { return JSON.parse(body); } catch { return Function('"use strict"; return (' + body + ')')(); }
}

function pinFrom(id, fields) {
  const o = { id };
  for (const k of ['a', 'o', 'k', 'c', 'n', 'op', 'cap', 'ad', 'fee', 'h', 'st', 'note', 'access']) {
    if (fields[k] != null && fields[k] !== '') o[k] = fields[k];
  }
  if (o.a != null) o.a = +Number(o.a).toFixed(5);
  if (o.o != null) o.o = +Number(o.o).toFixed(5);
  return o;
}

function stripKeep(s) {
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

function applyPack(byId, pack, expect) {
  const stats = { enrich: 0, relabel: 0, new: 0, private: 0 };
  for (const rec of pack.records) {
    if (PROTECTED.test(String(rec.id))) throw new Error('Refusing to touch ' + rec.id);
    if (rec.action === 'relabel' && !String(rec.id).startsWith('ocm-')) throw new Error('Relabel is not an ocm pin: ' + rec.id);
    const fields = rec.pinFields;
    if (!fields) throw new Error('No pinFields on ' + rec.id);
    if (rec.action === 'new') {
      if (byId.has(rec.id)) throw new Error('Id already present ' + rec.id);
      const pin = pinFrom(rec.id, fields);
      if (pin.access === 'private') stats.private++;
      byId.set(rec.id, pin);
      stats.new++;
      continue;
    }
    const base = byId.get(rec.id);
    if (!base) throw new Error('Missing pin ' + rec.id);
    if (rec.action === 'relabel' && rec.oldOperator && base.op !== rec.oldOperator) {
      throw new Error(rec.id + ' is ' + base.op + ', expected ' + rec.oldOperator);
    }
    const next = pinFrom(rec.id, fields);
    if (base.access === 'private' && next.access !== 'private') next.access = 'private';
    if (base.note && !next.note) next.note = base.note;
    for (const k of ['acc', 'cl', 'dev']) if (base[k] != null) next[k] = base[k];
    if (next.access === 'private' && base.access !== 'private') stats.private++;
    byId.set(rec.id, next);
    if (rec.action === 'relabel') stats.relabel++;
    else if (rec.action === 'enrich') stats.enrich++;
    else throw new Error('Unknown action ' + rec.action + ' on ' + rec.id);
  }
  if (stats.enrich !== expect.enrich || stats.relabel !== expect.relabel || stats.new !== expect.new) {
    throw new Error((pack.network || pack.idPrefix) + ' counts ' + JSON.stringify(stats));
  }
  return stats;
}

function main() {
  const packs = [
    ['cgy', JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))],
    ['mfg', JSON.parse(fs.readFileSync(process.argv[3], 'utf8'))],
    ['parkrecharge', JSON.parse(fs.readFileSync(process.argv[4], 'utf8'))],
  ];
  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  if (baseDoc.count !== 52215) throw new Error('Expected 52215 records, got ' + baseDoc.count);
  const privateBefore = baseDoc.items.filter(s => s.access === 'private').map(s => s.id);
  const protectedSnap = new Map();
  for (const s of baseDoc.items) {
    if (PROTECTED.test(String(s.id))) protectedSnap.set(s.id, JSON.stringify(stripKeep(s)));
  }
  const byId = new Map(baseDoc.items.map(s => [s.id, { ...s }]));
  const stats = {};
  for (const [key, pack] of packs) stats[key] = applyPack(byId, pack, EXPECT[key]);
  const outItems = [...byId.values()].map(stripKeep);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (outItems.length !== 52914) throw new Error('Count ' + outItems.length);
  const seen = new Set();
  for (const s of outItems) {
    if (seen.has(s.id)) throw new Error('Duplicate id ' + s.id);
    seen.add(s.id);
  }
  for (const id of privateBefore) {
    const now = outItems.find(s => s.id === id);
    if (!now || now.access !== 'private') throw new Error('Private flag lost on ' + id);
  }
  for (const [id, snap] of protectedSnap) {
    const now = outItems.find(s => s.id === id);
    if (!now || JSON.stringify(now) !== snap) throw new Error('Protected pin changed: ' + id);
  }
  const privateNow = outItems.filter(s => s.access === 'private').length;
  if (privateNow !== 106) throw new Error('Private count ' + privateNow);
  if (outItems.filter(s => s.note === 'Customers only').length < 96) throw new Error('Customers only notes dropped');
  const feeds = Object.assign({}, baseDoc.feeds || {}, FEEDS);
  const meta = {
    generated: new Date().toISOString(),
    source: baseDoc.source,
    regions: baseDoc.regions || 'United Kingdom (GB)',
    count: outItems.length,
    feeds,
  };
  fs.writeFileSync(OUT_PATH, 'window.UK_CHARGERS=' + JSON.stringify(meta).slice(0, -1) + ',"items":[\n' + outItems.map(i => JSON.stringify(i)).join(',\n') + '\n]};\n');
  fs.writeFileSync(REPORT_PATH, JSON.stringify({
    before: baseDoc.count,
    after: outItems.length,
    privateBefore: privateBefore.length,
    privateAfter: privateNow,
    stats,
    generated: meta.generated,
    note: 'char.gy, MFG EV Power and Park & Recharge refreshes. Relabels are ocm- pins only. Other networks official feed pins are untouched. No pins removed.',
  }, null, 2));
  console.log({ before: baseDoc.count, after: outItems.length, privateNow, stats });
}

function stripKeep(s) {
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

main();
