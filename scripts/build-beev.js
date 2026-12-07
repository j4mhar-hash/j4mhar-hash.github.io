#!/usr/bin/env node
/**
 * Merge Be.EV UK public sites into data/uk-chargers.js.
 * No token. Prices in the merge file already include VAT.
 *   node scripts/build-beev.js beev-merge.json
 *
 * Enrich an existing Be.EV pin. Relabel a Charge Your Car, Joju Ltd or OCM
 * MER/Mer pin when Be.EV now runs that site. Another network stays separate.
 * ocm-131630 and ocm-22644 are not relabelled; those feed sites are new pins.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const MANUAL_PATH = path.join(ROOT, 'data', 'manual-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'beev-merge-report.json');
const CREDIT = 'Be.EV open data (PCPR 2023) via Fuuse';
const OPERATOR = 'Be.EV';
const KEEP_AS_IS = new Set(['ocm-131630', 'ocm-22644']);
const REMOVE = new Set(['ocm-265962', 'ocm-266637']);

function loadWindowJson(filePath, varName) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const re = new RegExp('(?:window\\.)?' + varName + '\\s*=\\s*([\\s\\S]*?);\\s*$');
  const m = raw.match(re);
  const body = m ? m[1] : raw.slice(raw.indexOf('=') + 1).trim().replace(/;$/, '');
  try { return JSON.parse(body); } catch { return Function('"use strict"; return (' + body + ')')(); }
}

function applyFields(base, fields, move) {
  if (move) {
    base.a = +Number(fields.a).toFixed(5);
    base.o = +Number(fields.o).toFixed(5);
  }
  if (fields.k != null) base.k = fields.k;
  if (fields.c) base.c = fields.c.slice();
  if (fields.n) base.n = fields.n;
  base.op = OPERATOR;
  if (fields.cap != null) base.cap = fields.cap;
  if (fields.ad) base.ad = fields.ad;
  if (fields.fee) base.fee = fields.fee;
  if (fields.h) base.h = fields.h;
  else delete base.h;
  if (fields.st) base.st = fields.st;
  if (fields.note) base.note = fields.note;
  if (fields.access === 'private') base.access = 'private';
}

function newPin(id, fields) {
  const o = { id, a: +Number(fields.a).toFixed(5), o: +Number(fields.o).toFixed(5), op: OPERATOR };
  if (fields.k != null) o.k = fields.k;
  if (fields.c) o.c = fields.c.slice();
  if (fields.n) o.n = fields.n;
  if (fields.cap != null) o.cap = fields.cap;
  if (fields.ad) o.ad = fields.ad;
  if (fields.fee) o.fee = fields.fee;
  if (fields.h) o.h = fields.h;
  if (fields.st) o.st = fields.st;
  if (fields.note) o.note = fields.note;
  if (fields.access === 'private') o.access = 'private';
  return o;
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
  if (s.includes('Be.EV open data (PCPR 2023) via Fuuse')) return s;
  const needle = 'Qwello UK open data (PCPR 2023), api.qwello.eu';
  const at = s.indexOf(needle);
  if (at >= 0) return s.slice(0, at + needle.length) + '; ' + CREDIT + s.slice(at + needle.length);
  return s.replace(/;\s*$/, '') + '; ' + CREDIT;
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error('Pass beev-merge.json'); process.exit(1); }
  const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  const beforeCount = baseDoc.items.length;
  const beforeById = new Map(baseDoc.items.map(s => [s.id, s]));
  const privateBefore = baseDoc.items.filter(s => s.access === 'private').map(s => s.id);
  const protectedPrefixes = ['mer:', 'fuuse:', 'rawcharging:', 'monta:'];
  const protectedSnap = new Map();
  for (const s of baseDoc.items) {
    if (protectedPrefixes.some(p => String(s.id).startsWith(p))) protectedSnap.set(s.id, JSON.stringify(stripInternal(s)));
  }
  const keepSnap = new Map([...KEEP_AS_IS].map(id => [id, JSON.stringify(stripInternal(beforeById.get(id)))]));
  const unchangedSnap = new Map((pack.unchangedBeEvPins || []).map(p => [p.id, JSON.stringify(stripInternal(beforeById.get(p.id)))]));
  const byId = new Map(baseDoc.items.map(s => [s.id, { ...s }]));
  const manual = loadWindowJson(MANUAL_PATH, 'MANUAL_CHARGERS');
  for (const s of (manual && manual.items) || []) {
    if (!s || s.access === 'private' || byId.has(s.id)) continue;
    byId.set(s.id, { ...s });
  }
  let enriched = 0, relabelled = 0, added = 0, removed = 0, privateMarked = 0;
  const allowedOld = new Set(['Charge Your Car', 'Joju Ltd', 'MER', 'Mer']);
  for (const rec of pack.records) {
    const fields = rec.pinFields;
    const turnIntoNew = KEEP_AS_IS.has(rec.id) || KEEP_AS_IS.has(rec.existingPinId);
    if (turnIntoNew) {
      const feedId = (rec.feedLocationIds || [])[0];
      if (!feedId) throw new Error('No feed id for ' + rec.id);
      const id = 'beev:' + feedId;
      if (byId.has(id)) throw new Error('Duplicate new id ' + id);
      const pin = newPin(id, fields);
      if (pin.access === 'private') privateMarked++;
      byId.set(id, pin);
      added++;
      continue;
    }
    if (rec.action === 'new') {
      if (byId.has(rec.id)) throw new Error('New id already present ' + rec.id);
      const pin = newPin(rec.id, fields);
      if (pin.access === 'private') privateMarked++;
      byId.set(rec.id, pin);
      added++;
      continue;
    }
    const targetId = rec.existingPinId || rec.id;
    if (String(targetId).startsWith('mer:')) throw new Error('Refusing to touch ' + targetId);
    const base = byId.get(targetId);
    if (!base) throw new Error('Missing pin ' + targetId);
    if (rec.action === 'relabel') {
      if (!allowedOld.has(base.op)) throw new Error(targetId + ' is ' + base.op + ', not a predecessor');
      if (base.op !== rec.oldOperator) throw new Error(targetId + ' operator ' + base.op + ' != ' + rec.oldOperator);
    } else if (rec.action === 'enrich') {
      if (base.op !== 'Be.EV') throw new Error(targetId + ' is not already Be.EV');
    } else {
      throw new Error('Unknown action ' + rec.action);
    }
    applyFields(base, fields, false);
    if (rec.action === 'relabel') relabelled++;
    else enriched++;
  }
  for (const id of REMOVE) {
    if (!byId.has(id)) throw new Error('Missing pin to remove ' + id);
    if (byId.get(id).op !== 'MER') throw new Error(id + ' is not MER');
    byId.delete(id);
    removed++;
  }
  const outItems = [...byId.values()].map(stripInternal);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (added !== 385 || relabelled !== 188 || enriched !== 19 || removed !== 2) {
    throw new Error('Counts added ' + added + ' relabel ' + relabelled + ' enrich ' + enriched + ' removed ' + removed);
  }
  if (outItems.length !== beforeCount + 385 - 2) throw new Error('Total ' + outItems.length);
  if (privateMarked !== 6) throw new Error('Private marked ' + privateMarked);
  for (const id of privateBefore) {
    const now = outItems.find(s => s.id === id);
    if (!now || now.access !== 'private') throw new Error('Private flag lost on ' + id);
  }
  for (const [id, snap] of keepSnap) {
    const now = outItems.find(s => s.id === id);
    if (JSON.stringify(now) !== snap) throw new Error(id + ' was changed');
  }
  for (const [id, snap] of unchangedSnap) {
    const now = outItems.find(s => s.id === id);
    if (!now || JSON.stringify(now) !== snap) throw new Error('Unchanged Be.EV pin moved: ' + id);
  }
  for (const [id, snap] of protectedSnap) {
    const now = outItems.find(s => s.id === id);
    if (!now || JSON.stringify(now) !== snap) throw new Error('Protected pin changed: ' + id);
  }
  if (outItems.filter(s => s.note === 'Customers only').length < 95) throw new Error('Customers only notes missing');
  const hall = outItems.find(s => s.id === 'ocm-136788');
  const joju = outItems.find(s => s.id === 'ocm-148482');
  const durham = outItems.find(s => s.id === 'ocm-214801');
  const fresh = outItems.find(s => s.id === 'beev:3e2b0da8-3359-4eee-a15d-a90ce33d27f3');
  const priv = outItems.find(s => s.id === 'beev:178310');
  if (!hall || hall.op !== 'Be.EV') throw new Error('Enriched pin missing');
  if (!joju || joju.op !== 'Be.EV') throw new Error('Joju pin not relabelled');
  if (!durham || durham.op !== 'Be.EV') throw new Error('Durham pin not relabelled');
  if (!fresh || fresh.op !== 'Be.EV' || !/Saltergate/.test(fresh.n || '')) throw new Error('Saltergate new pin missing');
  if (!priv || priv.access !== 'private') throw new Error('Staff car park not private');
  const feeds = Object.assign({}, baseDoc.feeds || {}, {
    beev: { label: 'Be.EV', mode: 'file', raw: 598, added, matched: enriched + relabelled, enriched, relabelled, removed, privateMarked, excluded: 34, orphans: 33 },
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
    before: beforeCount, after: outItems.length, added, enriched, relabelled, removed, privateMarked,
    keptAsIs: [...KEEP_AS_IS],
    saltergate: { id: fresh.id, n: fresh.n, fee: fresh.fee, k: fresh.k },
    generated: meta.generated,
    note: 'Be.EV open data (PCPR 2023) via Fuuse. Prices already include VAT. Predecessor Charge Your Car, Joju and OCM MER/Mer pins that Be.EV now runs are relabelled. ocm-131630 and ocm-22644 stay as Charge Your Car. mer:, Fuuse, RAW Charging and Monta pins are untouched. No licence is stated.',
  }, null, 2));
  console.log({ before: beforeCount, after: outItems.length, added, enriched, relabelled, removed, privateMarked });
}

main();
