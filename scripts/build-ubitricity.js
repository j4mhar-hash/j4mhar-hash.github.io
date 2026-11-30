#!/usr/bin/env node
/**
 * Merge ubitricity UK lamp-post chargers into data/uk-chargers.js.
 *
 * Auth (secret — never logged or written to the repo):
 *   process.env.UBITRICITY_API_TOKEN — OCPI token. Required for a live fetch.
 *   process.env.UBITRICITY_API_URL   — optional. Defaults to Eco-Movement's PCPR base.
 *
 * Live fetch: GET {base}/locations/?limit=500&offset=0 with
 *   Authorization: Token <UBITRICITY_API_TOKEN>
 * and follow the Link rel="next" header. HTTP 429 is retried with backoff.
 * Connector power is max_electric_power in watts.
 *
 * Without a token, pass a saved OCPI JSON file:
 *   node scripts/build-ubitricity.js /path/to/ubitricity-ocpi.json
 * Also checks uploads/ubitricity-ocpi.json and .cache/ocpi/ubitricity.json.
 *
 * Dedupe is lamp-post tight, not the 75 m rule used by other networks.
 * Match ubitricity:<ocpi-id> first. Otherwise match an existing on-street
 * pin only within 15 m. From 15 m to 25 m, match only when the house number
 * or street address agrees; a different house number becomes a new pin.
 * Beyond 25 m, always add a new pin. Rapid Shell hubs are not the same
 * network. A matched slow "Shell Recharge Solutions (UK)" pin is relabelled
 * Ubitricity and keeps its id. Pins with no nearby feed location are kept.
 * New ids: ubitricity:<ocpi-id>
 *
 * Usage: node scripts/build-ubitricity.js [snapshot.json]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'data', 'uk-chargers.js');
const MANUAL_PATH = path.join(ROOT, 'data', 'manual-chargers.js');
const REPORT_PATH = path.join(ROOT, 'data', 'ubitricity-merge-report.json');
const CACHE_DIR = path.join(ROOT, '.cache', 'ocpi');
const CACHE_FILE = path.join(CACHE_DIR, 'ubitricity.json');
const UA = 'UK-EV-Map-build/1.0 (https://j4mhar-hash.github.io; ubitricity data via Eco-Movement)';

const DEFAULT_API_URL = 'https://open-chargepoints.com/api/ocpi/cpo/2.2.1';
const CREDIT = 'ubitricity data via Eco-Movement';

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

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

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

function normOp(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '');
}

function mentionsUbitricity(s) {
  return normOp(s).includes('ubitricity');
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
  return { ...s };
}

// OCM name/operator variants for the same lamp-post network.
// Rapid Shell forecourts stay out of this set.
function baseIsUbitricity(b) {
  // Shell Recharge hub rows use shell: ids. Slow OCM "Shell Recharge Solutions"
  // lamp posts stay in this set; the hubs do not.
  if (String(b.id).startsWith('shell:')) return false;
  if (mentionsUbitricity(b.op) || mentionsUbitricity(b.n)) return true;
  const op = normOp(b.op);
  const slow = b.k == null || b.k <= 22;
  if (op.includes('shellrecharge') && slow) return true;
  return false;
}

function enrich(base, feedItem, exact) {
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
  if (feedItem.cap != null && feedItem.cap !== '') {
    const feedCap = +feedItem.cap;
    const baseCap = base.cap == null || base.cap === '' ? null : +base.cap;
    // Only an exact ubitricity: id may raise a bay count. A nearby post often
    // has more EVSEs and must not inflate this lamp post.
    if (baseCap == null || (exact && isFinite(feedCap) && feedCap > baseCap)) {
      base.cap = feedItem.cap;
      changed = true;
    }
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
    .replace(/\b(ubitricity|distributed|energy|systems|ltd|limited|shell|recharge|solutions|uk|london|the|and|of|opp|side)\b/g, ' ')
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

function findMatch(item, baseItems, grid, idIndex) {
  if (idIndex.has(item.id)) return { i: idIndex.get(item.id), dist: 0, exact: true };
  const idxs = neighbours(grid, item.a, item.o);
  let best = null;
  for (const i of idxs) {
    const b = baseItems[i];
    if (b.access === 'private') continue;
    if (!baseIsUbitricity(b)) continue;
    const dist = metresBetween(item.a, item.o, b.a, b.o);
    if (dist > MATCH_ADDRESS_M) continue;
    if (dist > MATCH_SAME_M && !addressAgrees(item, b)) continue;
    const otherPost = String(b.id).startsWith('ubitricity:') && b.id !== item.id;
    if (!best || dist < best.dist) best = { i, dist, otherPost };
  }
  if (!best) return null;
  if (best.otherPost) return { represented: true, dist: best.dist };
  return best;
}

function relabelOnStreet(base) {
  if (String(base.id).startsWith('shell:')) return false;
  if (base.op !== 'Shell Recharge Solutions (UK)') return false;
  if (base.k != null && base.k > 22) return false;
  base.op = 'Ubitricity';
  return true;
}

function connKw(c) {
  if (c.max_electric_power != null && isFinite(c.max_electric_power) && c.max_electric_power > 0) {
    const p = +c.max_electric_power;
    return p >= 100 ? p / 1000 : p;
  }
  const v = c.max_voltage ?? c.voltage;
  const a = c.max_amperage ?? c.amperage;
  if (v && a && isFinite(v) && isFinite(a) && v > 0 && a > 0) {
    const mult = c.power_type === 'AC_3_PHASE' ? 3 : 1;
    return (v * a * mult) / 1000;
  }
  return null;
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

function compactOcpi(loc) {
  if (!loc || loc.publish === false) return null;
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
      if (kw != null && isFinite(kw) && kw > 0 && kw <= 1000) {
        bestKw = Math.max(bestKw || 0, kw);
      }
    }
  }

  const opName = (loc.operator && loc.operator.name) || 'Ubitricity';
  const rawName = (loc.name && String(loc.name).trim()) || '';
  // The feed repeats this company prefix on every lamp post. The street is the useful part.
  const name = rawName.replace(/^ubitricity Distributed Energy Systems UK Ltd\.\s+/i, '').trim() || null;
  const ad = [loc.address, loc.city, loc.postal_code].filter(Boolean).join(', ') || null;
  const id = loc.id != null ? String(loc.id) : null;
  if (!id) return null;

  const o = {
    id: 'ubitricity:' + id,
    a: +lat.toFixed(5),
    o: +lon.toFixed(5),
  };
  if (bestKw != null) o.k = Math.round(bestKw * 10) / 10;
  if (conns.size) o.c = [...conns];
  if (name) o.n = name;
  o.op = opName;
  if (evses.length) o.cap = evses.length;
  if (ad) o.ad = ad;
  return o;
}

function extractLocations(json) {
  if (Array.isArray(json)) return json;
  if (json && Array.isArray(json.locations)) return json.locations;
  if (json && Array.isArray(json.data)) return json.data;
  if (json && json.data && Array.isArray(json.data.locations)) return json.data.locations;
  throw new Error('ubitricity payload has no locations array');
}

function cacheLocations(locations, mode) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(
    CACHE_FILE,
    JSON.stringify({ mode, fetchedAt: new Date().toISOString(), locations })
  );
}

function parseLinkNext(linkHeader, currentUrl) {
  if (!linkHeader) return null;
  const m = String(linkHeader).match(/<([^>]+)>\s*;\s*rel="next"/i);
  if (!m) return null;
  try {
    return new URL(m[1], currentUrl).href;
  } catch {
    return m[1];
  }
}

function retryWaitMs(status, retryAfter, tries) {
  let wait = status === 429 ? Math.min(30000, 2000 * 2 ** (tries - 1)) : 3000 * tries;
  if (status === 429 && retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs)) wait = Math.max(wait, Math.min(60000, secs * 1000));
    else {
      const when = Date.parse(retryAfter);
      if (Number.isFinite(when)) wait = Math.max(wait, Math.min(60000, when - Date.now()));
    }
  }
  return wait;
}

async function fetchLive() {
  const token = (process.env.UBITRICITY_API_TOKEN || '').trim();
  if (!token) return null;
  const base = (process.env.UBITRICITY_API_URL || DEFAULT_API_URL).trim().replace(/\/$/, '');
  console.log('Fetching ubitricity OCPI locations (token present, not logged)…');
  let url = base + '/locations/?limit=500&offset=0';
  const locations = [];
  let pages = 0;
  while (url) {
    if (++pages > 80) throw new Error('ubitricity locations paging did not finish');
    let r;
    let tries = 0;
    for (;;) {
      r = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': UA,
          Authorization: 'Token ' + token,
        },
        signal: AbortSignal.timeout(120000),
      });
      if (r.ok) break;
      const retryAfter = r.headers.get('retry-after');
      const body = await r.text();
      const safe = body.replace(/[A-Za-z0-9_\-]{16,}/g, '[redacted]').slice(0, 200);
      console.error('locations HTTP', r.status, safe);
      if (++tries > 8) throw new Error('ubitricity OCPI HTTP ' + r.status);
      const wait = retryWaitMs(r.status, retryAfter, tries);
      console.error('retrying in', Math.round(wait / 1000) + 's');
      await sleep(wait);
    }
    const json = await r.json();
    const batch = Array.isArray(json) ? json : json && json.data;
    if (!Array.isArray(batch)) throw new Error('ubitricity locations response has no data array');
    locations.push(...batch);
    const total = r.headers.get('x-total-count');
    console.log('locations', locations.length, total ? '/ ' + total : '');
    const next = parseLinkNext(r.headers.get('link'), url);
    url = next && batch.length ? next : null;
    if (url) await sleep(300);
  }
  cacheLocations(locations, 'api');
  return locations;
}

function localCandidates() {
  const list = [];
  if (process.argv[2]) list.push(path.resolve(process.argv[2]));
  if (process.env.UBITRICITY_OCPI_FILE) list.push(path.resolve(process.env.UBITRICITY_OCPI_FILE));
  list.push(path.join(ROOT, 'uploads', 'ubitricity-ocpi.json'));
  list.push(CACHE_FILE);
  return list;
}

function loadLocal() {
  for (const file of localCandidates()) {
    if (!file || !fs.existsSync(file)) continue;
    console.log('Reading ubitricity snapshot', file);
    const buf = fs.readFileSync(file);
    const text = file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    const json = JSON.parse(text);
    const locations = extractLocations(json);
    if (path.resolve(file) !== path.resolve(CACHE_FILE)) cacheLocations(locations, 'file');
    return locations;
  }
  return null;
}

async function loadUbitricityLocations() {
  if ((process.env.UBITRICITY_API_TOKEN || '').trim()) {
    const live = await fetchLive();
    return { mode: 'api', locations: live };
  }
  const locations = loadLocal();
  if (!locations) {
    console.error(
      'No UBITRICITY_API_TOKEN and no local snapshot. Pass a JSON path, or place uploads/ubitricity-ocpi.json or .cache/ocpi/ubitricity.json.'
    );
    process.exit(1);
  }
  return { mode: 'file', locations };
}

function withUbiCredit(source) {
  let s = String(source || 'Open Charge Map (ocm-export)');
  s = s.replace(/;\s*ubitricity data via Eco-Movement/gi, '');
  const pod = 'Pod Point data via Eco-Movement';
  const at = s.indexOf(pod);
  if (at >= 0) return s.slice(0, at + pod.length) + '; ' + CREDIT + s.slice(at + pod.length);
  const fastned = 'source: Fastned)';
  const f = s.indexOf(fastned);
  if (f >= 0) return s.slice(0, f + fastned.length) + '; ' + CREDIT + s.slice(f + fastned.length);
  return s.replace(/;\s*$/, '') + '; ' + CREDIT;
}

function gzipSize(file) {
  return zlib.gzipSync(fs.readFileSync(file)).length;
}

async function main() {
  console.log('Loading base snapshot…');
  const beforeBytes = fs.existsSync(OUT_PATH) ? fs.statSync(OUT_PATH).size : 0;
  const beforeGzip = beforeBytes ? gzipSize(OUT_PATH) : 0;
  const baseDoc = loadWindowJson(OUT_PATH, 'UK_CHARGERS');
  if (!baseDoc || !Array.isArray(baseDoc.items)) {
    console.error('Missing or invalid', OUT_PATH);
    process.exit(1);
  }
  const beforeCount = baseDoc.items.length;
  console.log('  base items:', beforeCount, 'bytes:', beforeBytes);

  const manualDoc = loadWindowJson(MANUAL_PATH, 'MANUAL_CHARGERS');
  const manualItems = (manualDoc && manualDoc.items) || [];

  const byId = new Map();
  for (const s of baseDoc.items) byId.set(s.id, prepareBaseItem(s));
  for (const s of manualItems) {
    if (!s || s.access === 'private') continue;
    if (!byId.has(s.id)) byId.set(s.id, prepareBaseItem(s));
  }

  // Match only against rows already on the map. Newly added lamp posts are
  // kept even when they sit within 75 m of each other.
  const matchItems = [...byId.values()];
  const grid = buildIndex(matchItems);
  const idIndex = new Map(matchItems.map((s, i) => [s.id, i]));

  const loaded = await loadUbitricityLocations();
  const rawLocations = loaded.locations || [];
  console.log('ubitricity feed mode:', loaded.mode, 'raw locations:', rawLocations.length);

  let added = 0,
    matched = 0,
    enriched = 0,
    skipped = 0,
    nonUk = 0,
    represented = 0,
    relabelled = 0;
  const claimed = new Set();
  const sampleAdds = [];
  const sampleEnriched = [];

  for (const loc of rawLocations) {
    if (loc && loc.coordinates && !isUkLocation(loc)) {
      nonUk++;
      continue;
    }
    const item = compactOcpi(loc);
    if (!item) {
      skipped++;
      continue;
    }
    const match = findMatch(item, matchItems, grid, idIndex);
    if (match && match.represented) {
      matched++;
      represented++;
      continue;
    }
    if (match) {
      const base = matchItems[match.i];
      const fh = numbersOf(item);
      const bh = numbersOf(base);
      if (!match.exact && claimed.has(base.id) && fh && bh && fh !== bh) {
        byId.set(item.id, item);
        added++;
        continue;
      }
      if (!match.exact) claimed.add(base.id);
      matched++;
      const changed = enrich(base, item, !!match.exact);
      const relabelledNow = !match.exact && relabelOnStreet(base);
      if (relabelledNow) relabelled++;
      if (changed || relabelledNow) {
        enriched++;
        if (sampleEnriched.length < 8) {
          sampleEnriched.push({ id: base.id, n: base.n, op: base.op, k: base.k, c: base.c, cap: base.cap, distM: Math.round(match.dist) });
        }
      }
    } else {
      byId.set(item.id, item);
      added++;
      if (sampleAdds.length < 8) {
        sampleAdds.push({
          id: item.id,
          n: item.n,
          op: item.op,
          ad: item.ad,
          k: item.k,
          c: item.c,
          cap: item.cap,
          a: item.a,
          o: item.o,
        });
      }
    }
  }

  if (added < 2140 || added > 2650) {
    throw new Error('New ubitricity pins ' + added + ' are outside 2140–2650; not writing the dataset.');
  }
  for (const s of baseDoc.items) {
    if (!byId.has(s.id)) throw new Error('Refusing to drop ' + s.id);
  }
  const college27 = byId.get('ubitricity:4858');
  const college33 = matchItems.find(s => s.id === 'ocm-200536');
  if (!college27) throw new Error('27 College Road was not added');
  if (!college33 || college33.op !== 'Ubitricity') throw new Error('33 College Road pin was not kept and relabelled');
  if (Math.abs(college27.a - college33.a) < 0.00001 && Math.abs(college27.o - college33.o) < 0.00001) {
    throw new Error('27 and 33 College Road collapsed to one coordinate');
  }

  const outItems = [...byId.values()].map(stripInternal);
  outItems.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const prefixCount = (rows, prefix) => rows.filter(s => String(s.id).startsWith(prefix)).length;
  for (const prefix of ['shell:', 'zest:', 'instavolt:', 'chargepoint:', 'rawcharging:', 'fuuse:']) {
    const before = prefixCount(baseDoc.items, prefix);
    const after = prefixCount(outItems, prefix);
    if (after !== before) throw new Error(prefix + ' count changed ' + before + ' -> ' + after);
  }
  const privateBefore = baseDoc.items.filter(s => s.access === 'private').length;
  const privateAfter = outItems.filter(s => s.access === 'private').length;
  if (privateAfter !== privateBefore) throw new Error('private access changed ' + privateBefore + ' -> ' + privateAfter);
  const notesBefore = baseDoc.items.filter(s => s.note === 'Customers only').length;
  const notesAfter = outItems.filter(s => s.note === 'Customers only').length;
  if (notesAfter !== notesBefore) throw new Error('Customers only notes changed ' + notesBefore + ' -> ' + notesAfter);
  const shellBefore = new Map(baseDoc.items.filter(s => String(s.id).startsWith('shell:')).map(s => [s.id, s]));
  for (const s of outItems) {
    const prev = shellBefore.get(s.id);
    if (!prev) continue;
    if (prev.k !== s.k || prev.op !== s.op || prev.a !== s.a || prev.o !== s.o) {
      throw new Error('Shell hub row changed: ' + s.id);
    }
  }

  const feeds = Object.assign({}, baseDoc.feeds || {}, {
    ubitricity: {
      label: 'ubitricity',
      mode: loaded.mode,
      raw: rawLocations.length,
      added,
      matched,
      enriched,
      skipped,
      nonUk,
      represented,
      relabelled,
    },
  });

  const meta = {
    generated: new Date().toISOString(),
    source: withUbiCredit(baseDoc.source),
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
  const afterBytes = fs.statSync(OUT_PATH).size;
  const afterGzip = gzipSize(OUT_PATH);

  const report = {
    before: beforeCount,
    after: outItems.length,
    netNew: outItems.length - beforeCount,
    fileBytesBefore: beforeBytes,
    fileBytesAfter: afterBytes,
    gzipBytesBefore: beforeGzip,
    gzipBytesAfter: afterGzip,
    mode: loaded.mode,
    ubitricityRaw: rawLocations.length,
    added,
    matched,
    enriched,
    skipped,
    nonUk,
    represented,
    relabelled,
    sampleAdds,
    sampleEnriched,
    generated: meta.generated,
    note: 'ubitricity UK lamp posts via Eco-Movement PCPR, from the 7 Nov 2026 snapshot. Match ubitricity:<id> first, then 15 m, or 15–25 m only when the house number or street agrees. A different house number is a new pin. Matched slow Shell Recharge Solutions (UK) rows are relabelled Ubitricity and keep their ids. No OCM pin is deleted. Tariffs are unchanged. The token and the raw snapshot are not stored in the repo.',
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

  console.log('\n=== ubitricity merge report ===');
  console.log('Mode:', loaded.mode);
  console.log('Before:', beforeCount, 'bytes', beforeBytes, 'gzip', beforeGzip);
  console.log('After:', outItems.length, 'bytes', afterBytes, 'gzip', afterGzip);
  console.log('Added:', added, 'matched:', matched, 'enriched:', enriched, 'represented:', represented, 'relabelled:', relabelled, 'skipped:', skipped, 'nonUk:', nonUk);
  console.log('Net new:', outItems.length - beforeCount);
  console.log('Wrote', OUT_PATH);
  console.log('Wrote', REPORT_PATH);
}

main().catch(e => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
