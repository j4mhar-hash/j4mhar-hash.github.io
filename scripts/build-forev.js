#!/usr/bin/env node
/**
 * Apply the prepared FOR EV open-data package (Fuuse).
 * Prices in the file already include VAT. No tokens.
 *   node scripts/build-forev.js forev-merge.json
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'forev-merge-report.json');

const FEED = { label: 'FOR EV', mode: 'file', raw: 38, sites: 38, added: 35, matched: 3, enriched: 3, relabelled: 1, removed: 0, privateMarked: 0, excluded: 0, orphans: 3 };
const CREDIT = 'FOR EV open data (PCPR 2023) via Fuuse';
const ORPHANS = ['ocm-460454', 'ocm-460455', 'ocm-460456'];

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

function main() {
  const pack = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if ((pack.removePins || []).length) throw new Error('Package removes pins');
  if (JSON.stringify(pack.feedsEntry.forev) !== JSON.stringify(FEED)) throw new Error('feeds entry differs');
  const actions = { enrich: 0, relabel: 0, new: 0 };
  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  if (baseDoc.count !== 53033) throw new Error('Expected 53033 records, got ' + baseDoc.count);
  const privateBefore = baseDoc.items.filter(s => s.access === 'private').map(s => s.id);
  const byId = new Map(baseDoc.items.map(s => [s.id, { ...s }]));
  const snap = new Map([...byId].map(([id, s]) => [id, JSON.stringify(stripKeep(s))]));
  const touched = new Set();

  for (const rec of pack.records) {
    if (!rec.pinFields || rec.pinFields.fee !== '79p/kWh incl. VAT' || rec.pinFields.op !== 'FOR EV') throw new Error('Unexpected pin ' + rec.id);
    if (rec.pinFields.access === 'private') throw new Error('Private pin ' + rec.id);
    if (rec.action === 'new') {
      if (!String(rec.id).startsWith('forev:')) throw new Error('New id is not forev: ' + rec.id);
      if (byId.has(rec.id)) throw new Error('Id already present ' + rec.id);
      byId.set(rec.id, pinFrom(rec.id, rec.pinFields));
      actions.new++;
      continue;
    }
    if (!String(rec.id).startsWith('ocm-')) throw new Error('Update is not an ocm pin: ' + rec.id);
    const base = byId.get(rec.id);
    if (!base) throw new Error('Missing pin ' + rec.id);
    if (rec.oldOperator && base.op !== rec.oldOperator) throw new Error(rec.id + ' is ' + base.op + ', expected ' + rec.oldOperator);
    if (rec.action === 'relabel' && rec.id !== 'ocm-56364') throw new Error('Unexpected relabel ' + rec.id);
    const next = pinFrom(rec.id, rec.pinFields);
    if (base.access === 'private' && next.access !== 'private') next.access = 'private';
    if (base.note && !next.note) next.note = base.note;
    for (const k of ['acc', 'cl', 'dev']) if (base[k] != null) next[k] = base[k];
    byId.set(rec.id, next);
    touched.add(rec.id);
    if (rec.action === 'enrich') actions.enrich++;
    else if (rec.action === 'relabel') actions.relabel++;
    else throw new Error('Unknown action ' + rec.action);
  }
  if (actions.enrich !== 2 || actions.relabel !== 1 || actions.new !== 35) throw new Error(JSON.stringify(actions));

  const outItems = [...byId.values()].map(stripKeep);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (outItems.length !== 53068) throw new Error('Count ' + outItems.length);
  const outById = new Map(outItems.map(s => [s.id, s]));
  const seen = new Set();
  for (const s of outItems) {
    if (seen.has(s.id)) throw new Error('Duplicate id ' + s.id);
    seen.add(s.id);
  }
  for (const id of privateBefore) {
    const now = outById.get(id);
    if (!now || now.access !== 'private') throw new Error('Private flag lost on ' + id);
  }
  for (const [id, before] of snap) {
    if (touched.has(id)) continue;
    const now = outById.get(id);
    if (!now || JSON.stringify(now) !== before) throw new Error('Untouched pin changed: ' + id);
  }
  for (const id of ORPHANS) {
    const now = outById.get(id);
    if (!now || now.op !== 'ForEV' || JSON.stringify(now) !== snap.get(id)) throw new Error('Orphan changed ' + id);
  }
  const privateNow = outItems.filter(s => s.access === 'private').length;
  if (privateNow !== 106) throw new Error('Private count ' + privateNow);
  if (outItems.filter(s => String(s.id).startsWith('forev:')).length !== 35) throw new Error('forev prefix count');
  if (outItems.filter(s => s.op === 'FOR EV').length !== 38) throw new Error('FOR EV label count');
  if (outItems.filter(s => s.op === 'ForEV').length !== 3) throw new Error('ForEV orphans');
  if (outItems.filter(s => s.op === 'Fuuse').length !== 53) throw new Error('Fuuse label count');
  if (outItems.filter(s => s.note === 'Customers only').length < 99) throw new Error('Customers only notes dropped');
  const source = baseDoc.source.includes(CREDIT) ? baseDoc.source : (baseDoc.source + ' ' + CREDIT + '.');
  const feeds = Object.assign({}, baseDoc.feeds || {}, { forev: FEED });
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
    actions,
    prefixes: { forev: 35 },
    orphans: ORPHANS,
    generated: meta.generated,
    note: 'FOR EV open data via Fuuse. Two own pins enriched, Tyndrum relabelled from Fuuse, 35 new forev: pins. Walsall orphans untouched. Nothing removed. Prices are 79p/kWh including VAT.',
  }, null, 2));
  console.log({ before: baseDoc.count, after: outItems.length, privateNow, actions });
}

main();
