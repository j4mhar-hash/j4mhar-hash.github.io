#!/usr/bin/env node
/**
 * Apply the prepared Dragon Charging and ScottishPower Recharge merges.
 * No tokens. Prices in the merge files already include VAT.
 *   node scripts/build-dragon-scottishpower.js dragon-merge.json scottishpower-merge.json
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'dragon-scottishpower-merge-report.json');
const DRAGON_CREDIT = 'Dragon Charging open data (PCPR 2023), Clenergy platform';
const SP_CREDIT = 'ScottishPower open data (PCPR 2023) via Fuuse';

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

function withCredits(source) {
  let s = String(source || '');
  if (!s.includes(DRAGON_CREDIT)) {
    const needle = 'Be.EV open data (PCPR 2023) via Fuuse';
    const at = s.indexOf(needle);
    s = at >= 0 ? s.slice(0, at + needle.length) + '; ' + DRAGON_CREDIT + s.slice(at + needle.length) : s + '; ' + DRAGON_CREDIT;
  }
  if (!s.includes(SP_CREDIT)) {
    const needle = DRAGON_CREDIT;
    const at = s.indexOf(needle);
    s = at >= 0 ? s.slice(0, at + needle.length) + '; ' + SP_CREDIT + s.slice(at + needle.length) : s + '; ' + SP_CREDIT;
  }
  return s;
}

function applyPack(byId, pack, expect) {
  const stats = { enrich: 0, relabel: 0, new: 0, removed: 0, private: 0 };
  for (const rec of pack.records) {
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
    if (rec.action === 'relabel' && base.op !== rec.oldOperator) {
      throw new Error(rec.id + ' is ' + base.op + ', expected ' + rec.oldOperator);
    }
    if (rec.action === 'enrich' && base.op !== fields.op && base.op !== rec.oldOperator && base.op !== pack.operatorLabel) {
      throw new Error(rec.id + ' enrich operator ' + base.op);
    }
    const next = pinFrom(rec.id, fields);
    if (base.access === 'private' && next.access !== 'private') next.access = 'private';
    if (base.note && !next.note) next.note = base.note;
    for (const k of ['acc', 'cl', 'dev']) if (base[k] != null) next[k] = base[k];
    if (next.access === 'private' && base.access !== 'private') stats.private++;
    byId.set(rec.id, next);
    if (rec.action === 'relabel') stats.relabel++;
    else if (rec.action === 'enrich') stats.enrich++;
    else throw new Error('Unknown action ' + rec.action);
  }
  for (const row of pack.removePins || []) {
    const id = row.pinId || row.id;
    if (!byId.has(id)) throw new Error('Missing pin to remove ' + id);
    byId.delete(id);
    stats.removed++;
  }
  if (stats.enrich !== expect.enrich || stats.relabel !== expect.relabel || stats.new !== expect.new || stats.removed !== expect.removed) {
    throw new Error(pack.network + ' counts ' + JSON.stringify(stats));
  }
  return stats;
}

function main() {
  const dragon = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const sp = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  if (baseDoc.count !== 52107) throw new Error('Expected 52107 records, got ' + baseDoc.count);
  const beforeCount = baseDoc.items.length;
  const privateBefore = baseDoc.items.filter(s => s.access === 'private').map(s => s.id);
  const protectedPrefixes = ['mer:', 'monta:', 'fuuse:', 'rawcharging:', 'beev:', 'qwello:', 'totalenergies:', 'zest:', 'ubitricity:', 'shell:'];
  const protectedSnap = new Map();
  for (const s of baseDoc.items) {
    if (protectedPrefixes.some(p => String(s.id).startsWith(p))) protectedSnap.set(s.id, JSON.stringify(stripKeep(s)));
  }
  const byId = new Map(baseDoc.items.map(s => [s.id, { ...s }]));
  const dragonStats = applyPack(byId, dragon, { enrich: 34, relabel: 73, new: 70, removed: 2 });
  const spStats = applyPack(byId, sp, { enrich: 24, relabel: 1, new: 40, removed: 0 });
  if (byId.has('dragon:61f533a9a92b5f13ad296f0e')) throw new Error('Wrong Llandrindod coordinates were included');
  const outItems = [...byId.values()].map(stripKeep);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (outItems.length !== 52215) throw new Error('Count ' + outItems.length);
  const ids = new Set();
  for (const s of outItems) {
    if (ids.has(s.id)) throw new Error('Duplicate id ' + s.id);
    ids.add(s.id);
  }
  for (const id of privateBefore) {
    const now = outItems.find(s => s.id === id);
    if (!now || now.access !== 'private') throw new Error('Private flag lost on ' + id);
  }
  for (const [id, snap] of protectedSnap) {
    const now = outItems.find(s => s.id === id);
    if (!now || JSON.stringify(now) !== snap) throw new Error('Protected pin changed: ' + id);
  }
  if (outItems.filter(s => s.note === 'Customers only').length < 96) throw new Error('Customers only notes dropped');
  const bury = outItems.find(s => s.id === 'scottishpower:5fee2235-dc02-494c-8c3b-0db9f79025b4');
  if (!bury || bury.note !== 'Customers only' || bury.op !== 'Scottish Power') throw new Error('Bury RUFC note missing');
  const hath = outItems.find(s => s.id === 'ocm-273643');
  if (!hath || hath.op !== 'Scottish Power') throw new Error('Hatherleigh not relabelled');
  if (outItems.some(s => s.id === 'ocm-286722' || s.id === 'ocm-286861')) throw new Error('Redundant Silverstone pin remains');
  const privateNow = outItems.filter(s => s.access === 'private').length;
  if (privateNow !== privateBefore.length + 11) throw new Error('Private ' + privateNow);
  const feeds = Object.assign({}, baseDoc.feeds || {}, {
    dragon: dragon.feedsEntry,
    scottishpower: sp.feedsEntry,
  });
  const meta = {
    generated: new Date().toISOString(),
    source: withCredits(baseDoc.source),
    regions: baseDoc.regions || 'United Kingdom (GB)',
    count: outItems.length,
    feeds,
  };
  fs.writeFileSync(OUT_PATH, 'window.UK_CHARGERS=' + JSON.stringify(meta).slice(0, -1) + ',"items":[\n' + outItems.map(i => JSON.stringify(i)).join(',\n') + '\n]};\n');
  fs.writeFileSync(REPORT_PATH, JSON.stringify({
    before: beforeCount,
    after: outItems.length,
    dragon: dragonStats,
    scottishpower: spStats,
    privateBefore: privateBefore.length,
    privateAfter: privateNow,
    generated: meta.generated,
    note: 'Dragon Charging (Clenergy) and ScottishPower Recharge (Fuuse). Prices already include VAT. Silverstone Green Energy pins that Dragon now runs are relabelled. The Llandrindod Wells post with the wrong coordinates is excluded. No licence is stated for either feed.',
  }, null, 2));
  console.log({ before: beforeCount, after: outItems.length, dragon: dragonStats, scottishpower: spStats, privateNow });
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
