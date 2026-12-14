#!/usr/bin/env node
/**
 * Apply the prepared motorway-services gap package.
 * Tesla (sc:), Applegreen (applegreen-wb:), Moto Charge (moto:),
 * and five old Electric Highway duplicates. No tokens.
 *   node scripts/build-services.js services-merge.json
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'services-merge-report.json');

const FEEDS = {
  supercharge: { label: 'Tesla Superchargers (supercharge.info)', mode: 'api', raw: 235, added: 105, matched: 126, enriched: 83, skipped: 118, nonUk: 0 },
  applegreenwb: { label: 'Applegreen Fast Charge (Welcome Break table)', mode: 'manual', raw: 29, added: 16, matched: 0, enriched: 0, skipped: 13 },
  motocharge: { label: 'Moto Charge', mode: 'manual', raw: 5, added: 3, matched: 2, enriched: 0, skipped: 0 },
  legacyEH: { label: 'Old Electric Highway duplicates (removed)', mode: 'manual', raw: 5, added: 0, removed: 5, relabelled: 0 },
};

const CREDITS = 'Tesla Supercharger locations and stall counts: supercharge.info community database (not validated by Tesla; check the Tesla app for live status). Applegreen Fast Charge site list: Welcome Break published Applegreen Electric table (approximate site-level locations until Applegreen publishes open data). Moto Charge sites: Moto Hospitality published locator (moto-way.com).';

const REMOVE = ['ocm-174120', 'ocm-175188', 'ocm-258848', 'ocm-258988', 'ocm-259027'];

const OPS = {
  'Moto Charge': 3,
  'EV On The Move': 37,
  'Tesla (Tesla-only charging)': 484,
  'Electric Highway (UK)': 3,
  'Tesla (including non-tesla)': 124,
  'Applegreen Fast Charge': 16,
};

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

function applyNew(byId, rec, prefix) {
  if (!String(rec.id).startsWith(prefix)) throw new Error('Unexpected id ' + rec.id);
  if (byId.has(rec.id)) throw new Error('Id already present ' + rec.id);
  if (!rec.pinFields) throw new Error('No pinFields on ' + rec.id);
  const pin = pinFrom(rec.id, rec.pinFields);
  if (pin.access === 'private') throw new Error('New pin marked private ' + rec.id);
  byId.set(rec.id, pin);
}

function main() {
  const pack = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (pack.tesla.new.length !== 105 || pack.tesla.enrich.length !== 83) throw new Error('Tesla counts');
  if (pack.applegreen.new.length !== 16 || (pack.applegreen.optionalSplitPins || []).length !== 6) throw new Error('Applegreen counts');
  if (pack.moto.new.length !== 3 || pack.legacyElectricHighway.remove.length !== 5) throw new Error('Moto or removal counts');
  if (JSON.stringify(pack.feedsEntry) !== JSON.stringify(FEEDS)) throw new Error('feedsEntry differs from the notes');

  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  if (baseDoc.count !== 52914) throw new Error('Expected 52914 records, got ' + baseDoc.count);
  const privateBefore = baseDoc.items.filter(s => s.access === 'private').map(s => s.id);
  const byId = new Map(baseDoc.items.map(s => [s.id, { ...s }]));
  const snap = new Map([...byId].map(([id, s]) => [id, JSON.stringify(stripKeep(s))]));

  const enrichIds = new Set();
  for (const rec of pack.tesla.enrich) {
    if (!String(rec.id).startsWith('ocm-')) throw new Error('Enrich is not an ocm pin: ' + rec.id);
    const base = byId.get(rec.id);
    if (!base) throw new Error('Missing pin ' + rec.id);
    if (!String(base.op || '').startsWith('Tesla')) throw new Error(rec.id + ' is ' + base.op);
    const next = pinFrom(rec.id, rec.pinFields);
    if (base.access === 'private' && next.access !== 'private') next.access = 'private';
    if (base.note && !next.note) next.note = base.note;
    if (base.fee && !next.fee) next.fee = base.fee;
    if (base.h && !next.h) next.h = base.h;
    if (base.st && !next.st) next.st = base.st;
    for (const k of ['acc', 'cl', 'dev']) if (base[k] != null) next[k] = base[k];
    byId.set(rec.id, next);
    enrichIds.add(rec.id);
  }
  for (const rec of pack.tesla.new) applyNew(byId, rec, 'sc:');
  for (const rec of pack.applegreen.new) applyNew(byId, rec, 'applegreen-wb:');
  for (const rec of pack.moto.new) applyNew(byId, rec, 'moto:');
  for (const id of pack.applegreen.optionalSplitPins.map(s => s.id)) {
    if (byId.has(id)) throw new Error('Optional split pin was written ' + id);
  }

  const removeIds = pack.legacyElectricHighway.remove.map(r => r.pinId);
  if (JSON.stringify(removeIds) !== JSON.stringify(REMOVE)) throw new Error('Removal list differs');
  for (const rec of pack.legacyElectricHighway.remove) {
    const base = byId.get(rec.pinId);
    if (!base || base.op !== 'Electric Highway (UK)') throw new Error('Not an Electric Highway pin ' + rec.pinId);
    const kept = byId.get(rec.keptPin);
    if (!kept || kept.op !== rec.keptPinOperator) throw new Error('Kept pin missing ' + rec.keptPin);
    byId.delete(rec.pinId);
  }

  const outItems = [...byId.values()].map(stripKeep);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (outItems.length !== 53033) throw new Error('Count ' + outItems.length);
  const seen = new Set();
  for (const s of outItems) {
    if (seen.has(s.id)) throw new Error('Duplicate id ' + s.id);
    seen.add(s.id);
  }
  const outById = new Map(outItems.map(s => [s.id, s]));
  for (const id of privateBefore) {
    const now = outById.get(id);
    if (!now || now.access !== 'private') throw new Error('Private flag lost on ' + id);
  }
  for (const [id, before] of snap) {
    if (enrichIds.has(id) || REMOVE.includes(id)) continue;
    const now = outById.get(id);
    if (!now || JSON.stringify(now) !== before) throw new Error('Untouched pin changed: ' + id);
  }
  for (const id of REMOVE) if (seen.has(id)) throw new Error('Still present ' + id);
  const privateNow = outItems.filter(s => s.access === 'private').length;
  if (privateNow !== 106) throw new Error('Private count ' + privateNow);
  if (outItems.filter(s => s.note === 'Customers only').length < 99) throw new Error('Customers only notes dropped');
  const n = pfx => outItems.filter(s => String(s.id).startsWith(pfx)).length;
  if (n('sc:') !== 105 || n('applegreen-wb:') !== 16 || n('moto:') !== 3) throw new Error('Prefix counts');
  if (n('ocm-') !== 25655) throw new Error('ocm count ' + n('ocm-'));
  if (outItems.filter(s => s.op === 'EV On The Move' && String(s.id).startsWith('sc:')).length !== 37) throw new Error('EV On The Move count');
  for (const [op, expect] of Object.entries(OPS)) {
    const got = outItems.filter(s => s.op === op).length;
    if (got !== expect) throw new Error(op + ' ' + got + ' expected ' + expect);
  }
  const source = baseDoc.source.includes('supercharge.info') ? baseDoc.source : (baseDoc.source + ' ' + CREDITS);
  const feeds = Object.assign({}, baseDoc.feeds || {}, FEEDS);
  const meta = {
    generated: new Date().toISOString(),
    source,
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
    prefixes: { sc: n('sc:'), 'applegreen-wb': n('applegreen-wb:'), moto: n('moto:') },
    removed: REMOVE,
    evOnTheMove: 37,
    generated: meta.generated,
    note: 'Tesla from supercharge.info, Applegreen site-level pins, Moto Charge, and five Electric Highway duplicates removed. Optional Applegreen split pins were not applied. Other networks are untouched.',
  }, null, 2));
  console.log({ before: baseDoc.count, after: outItems.length, privateNow, prefixes: { sc: 105, applegreen: 16, moto: 3 }, removed: REMOVE.length });
}

main();
