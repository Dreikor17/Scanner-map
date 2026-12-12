'use strict';

/**
 * Address lookups shared by the call processor (geocoding.js), the web
 * server's address search, and the setup wizard.
 *
 * GEOCODING_PROVIDER picks the source:
 *   free        (default) no key, no bill:
 *                 - house-number addresses -> US Census Geocoder
 *                 - "Street A & Street B"  -> OpenStreetMap roads (Overpass)
 *                 - anything else / fallback -> OpenStreetMap Nominatim
 *   locationiq  LocationIQ (key; paid beyond its free tier)
 *   google      Google Geocoding API (key; billed per request)
 *
 * Paid providers are capped per process per day by
 * GEOCODING_PAID_DAILY_LIMIT (default 500) so a busy scanner can't run up a
 * surprise bill. NOMINATIM_URL / OVERPASS_URL point at self-hosted servers;
 * when they are left on the public instances, requests are spaced out to
 * respect their usage policies, and Overpass fails over between public
 * mirrors (they are often busy).
 */

const fetch = require('node-fetch');

const USER_AGENT = 'Scanner-Map (+https://github.com/Dreikor17/Scanner-map)';
const PUBLIC_NOMINATIM = 'https://nominatim.openstreetmap.org';
const PUBLIC_OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const CENSUS = 'https://geocoding.geo.census.gov/geocoder';
const CENSUS_LAYERS = 'Counties,Incorporated Places,Census Designated Places,County Subdivisions';

function providerName(env) {
  const p = String(env.GEOCODING_PROVIDER || 'free').trim().toLowerCase();
  return ['free', 'locationiq', 'google'].includes(p) ? p : 'free';
}

function nominatimBase(env) {
  return String(env.NOMINATIM_URL || PUBLIC_NOMINATIM).trim().replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// Request spacing for the public OSM services (Nominatim allows 1 request/s).
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSerialQueue(minGapMs) {
  let chain = Promise.resolve();
  let last = 0;
  return (fn) => {
    const run = chain.then(async () => {
      const wait = last + minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        last = Date.now();
      }
    });
    chain = run.catch(() => {});
    return run;
  };
}

const nominatimQueue = makeSerialQueue(1100);
const overpassQueue = makeSerialQueue(1000);

function viaNominatimQueue(env, fn) {
  return nominatimBase(env) === PUBLIC_NOMINATIM ? nominatimQueue(fn) : fn();
}

// Run an Overpass query. A custom OVERPASS_URL is used alone; otherwise the
// public mirrors are tried in turn, starting with the last one that answered.
// If every mirror fails, Overpass is skipped for a few minutes so an outage
// doesn't stall call processing.
let preferredOverpass = 0;
let overpassDownUntil = 0;

async function overpassQuery(query, env, { timeout = 20000 } = {}) {
  const custom = String(env.OVERPASS_URL || '').trim();
  const post = (url) => getJson(url, {
    method: 'POST',
    timeout,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `data=${encodeURIComponent(query)}`,
  });
  if (custom) return post(custom);
  if (Date.now() < overpassDownUntil) throw new Error('public Overpass servers unavailable (cooling down)');

  let lastErr = null;
  for (let i = 0; i < PUBLIC_OVERPASS.length; i += 1) {
    const idx = (preferredOverpass + i) % PUBLIC_OVERPASS.length;
    try {
      const j = await overpassQueue(() => post(PUBLIC_OVERPASS[idx]));
      preferredOverpass = idx;
      return j;
    } catch (e) {
      lastErr = e;
    }
  }
  overpassDownUntil = Date.now() + 5 * 60 * 1000;
  throw lastErr || new Error('Overpass unavailable');
}

// ---------------------------------------------------------------------------
// Daily cap for paid providers (per process, resets at local midnight).
// ---------------------------------------------------------------------------
const paidUsage = { day: '', count: 0, warned: false };

function takePaidBudget(env) {
  const limit = parseInt(env.GEOCODING_PAID_DAILY_LIMIT, 10);
  const max = Number.isFinite(limit) && limit >= 0 ? limit : 500;
  const today = new Date().toDateString();
  if (paidUsage.day !== today) {
    paidUsage.day = today;
    paidUsage.count = 0;
    paidUsage.warned = false;
  }
  if (paidUsage.count >= max) {
    if (!paidUsage.warned) {
      console.warn(`[geo] Paid geocoding daily limit reached (${max}). Further lookups skipped until tomorrow.`);
      paidUsage.warned = true;
    }
    return false;
  }
  paidUsage.count += 1;
  return true;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function getJson(url, opts = {}) {
  const r = await fetch(url, {
    timeout: opts.timeout || 15000,
    method: opts.method || 'GET',
    body: opts.body,
    headers: { 'User-Agent': USER_AGENT, ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
  return r.json();
}

function firstName(list, field = 'NAME') {
  return (Array.isArray(list) && list[0] && list[0][field]) || '';
}

/** City/town from Census layers: incorporated place, then CDP, then a named
 *  county subdivision (e.g. New England towns; skips numbered ones like "District 13"). */
function censusPlace(g) {
  const sub = firstName(g['County Subdivisions'], 'BASENAME');
  return firstName(g['Incorporated Places'], 'BASENAME')
    || firstName(g['Census Designated Places'], 'BASENAME')
    || (/^\d+$/.test(sub) ? '' : sub);
}

/** "123 Main St, Town, ST" -> { street, city, state } (city/state may be ''). */
function splitAddress(address) {
  const parts = String(address || '').split(',').map((s) => s.trim()).filter(Boolean);
  const street = parts[0] || '';
  let city = '';
  let state = '';
  if (parts.length >= 3) {
    city = parts[1];
    state = parts[parts.length - 1];
  } else if (parts.length === 2) {
    state = parts[1];
  }
  return { street, city, state };
}

/** 'address' | 'intersection' | 'place' */
function classifyAddress(address) {
  const { street } = splitAddress(address);
  if (/^\d+[a-z]?\s+\S/i.test(street)) return 'address';
  if (/\s(&|and|at)\s/i.test(` ${street} `) && street.split(/\s(?:&|and|at)\s/i).length === 2) return 'intersection';
  return 'place';
}

// ---------------------------------------------------------------------------
// US Census Geocoder (free, no key, US house-number addresses)
// ---------------------------------------------------------------------------
// Census returns every match it finds ("5140 County Hwy M, ST" can be on
// four different County Hwy Ms). censusAddress gives the best one;
// censusAddressAll all of them.
async function censusAddress(address) {
  return (await censusAddressAll(address))[0] || null;
}

async function censusAddressAll(address) {
  const params = new URLSearchParams({
    address,
    benchmark: 'Public_AR_Current',
    vintage: 'Current_Current',
    layers: CENSUS_LAYERS,
    format: 'json',
  });
  const j = await getJson(`${CENSUS}/geographies/onelineaddress?${params}`);
  const matches = (j && j.result && j.result.addressMatches) || [];
  return matches.filter((m) => m && m.coordinates).map(censusMatch);
}

function censusMatch(m) {
  const g = m.geographies || {};
  const c = m.addressComponents || {};
  return {
    lat: m.coordinates.y,
    lng: m.coordinates.x,
    formatted_address: m.matchedAddress,
    county: firstName(g.Counties) || null,
    city: censusPlace(g) || c.city || '',
    // Every name the spot goes by: the municipality, a census place, the
    // town (county subdivision) and the mailing city, which often differ.
    towns: [firstName(g['Incorporated Places'], 'BASENAME'), firstName(g['Census Designated Places'], 'BASENAME'),
      firstName(g['County Subdivisions'], 'BASENAME'), c.city].filter(Boolean),
    // The street Census matched, which may not be the one asked for: it
    // matches loosely ("Maple Dr" can come back as "Maple Rd").
    street: [c.preDirection, c.preType, c.streetName, c.suffixType, c.suffixDirection].filter(Boolean).join(' '),
    kind: 'address',
    source: 'census',
  };
}

/** County / place for a coordinate (free, US only). */
async function censusAreaAt(lat, lng) {
  const params = new URLSearchParams({
    x: String(lng),
    y: String(lat),
    benchmark: 'Public_AR_Current',
    vintage: 'Current_Current',
    layers: CENSUS_LAYERS,
    format: 'json',
  });
  const j = await getJson(`${CENSUS}/geographies/coordinates?${params}`);
  const g = (j && j.result && j.result.geographies) || {};
  return {
    county: firstName(g.Counties) || null,
    city: censusPlace(g),
  };
}

// ---------------------------------------------------------------------------
// OpenStreetMap Nominatim (public or self-hosted)
// ---------------------------------------------------------------------------
function normNominatim(x) {
  const a = x.address || {};
  return {
    lat: parseFloat(x.lat),
    lng: parseFloat(x.lon),
    formatted_address: x.display_name,
    county: a.county || null,
    city: a.city || a.town || a.village || a.hamlet || a.municipality || '',
    towns: [a.city, a.town, a.village, a.hamlet, a.municipality, a.suburb].filter(Boolean),
    road: a.road || '',
    osmClass: x.class || x.category || '',
    osmType: x.type || '',
    address: a,
    source: 'osm',
  };
}

async function nominatimSearch(query, env, { limit = 5, near } = {}) {
  const params = new URLSearchParams({
    q: query,
    format: 'json',
    addressdetails: '1',
    limit: String(limit),
  });
  const cc = String(env.GEOCODING_COUNTRY || 'us').trim().toLowerCase();
  if (cc) params.set('countrycodes', cc);
  if (near && Number.isFinite(near.lat) && Number.isFinite(near.lon)) {
    const d = 0.5; // ~50 km bias box, not a hard limit
    params.set('viewbox', `${near.lon - d},${near.lat + d},${near.lon + d},${near.lat - d}`);
  }
  const base = nominatimBase(env);
  const j = await viaNominatimQueue(env, () => getJson(`${base}/search?${params}`));
  return (Array.isArray(j) ? j : []).map(normNominatim);
}

async function nominatimReverse(lat, lng, env, zoom = 18) {
  const params = new URLSearchParams({
    lat: String(lat),
    lon: String(lng),
    format: 'json',
    addressdetails: '1',
    zoom: String(zoom),
  });
  const base = nominatimBase(env);
  const j = await viaNominatimQueue(env, () => getJson(`${base}/reverse?${params}`));
  return j && !j.error ? normNominatim(j) : null;
}

// ---------------------------------------------------------------------------
// Intersections from OpenStreetMap road data (Overpass)
// ---------------------------------------------------------------------------
const SUFFIXES = {
  street: ['st', 'str'], avenue: ['ave', 'av'], road: ['rd'], drive: ['dr'], boulevard: ['blvd'],
  lane: ['ln'], place: ['pl'], parkway: ['pkwy'], highway: ['hwy'], court: ['ct'], circle: ['cir'],
  terrace: ['ter'], trail: ['trl'], way: [], square: ['sq'], pike: [], turnpike: ['tpke'],
  expressway: ['expy'], freeway: ['fwy'], alley: ['aly'], loop: [], crossing: ['xing'],
  point: ['pt'], cove: ['cv'], bend: ['bnd'], heights: ['hts'], row: [], walk: [], path: [],
};
const SUFFIX_LOOKUP = {};
for (const [full, abbrs] of Object.entries(SUFFIXES)) {
  SUFFIX_LOOKUP[full] = full;
  for (const a of abbrs) SUFFIX_LOOKUP[a] = full;
}
const DIRECTIONS = {
  n: 'north', s: 'south', e: 'east', w: 'west',
  ne: 'northeast', nw: 'northwest', se: 'southeast', sw: 'southwest',
};
const DIR_WORDS = new Set([...Object.keys(DIRECTIONS), ...Object.values(DIRECTIONS)]);

// Numbered or lettered routes. "County Hwy M", "County Road M", "Co Rd M",
// "CTH M", "County M" and "Highway M" are all route M; "US Hwy 12", "State
// Hwy 12" and "Hwy 12" are all route 12.
const ROUTE_PREFIXES = new Set(['county', 'cty', 'co', 'state', 'us', 'usa']);
const ROUTE_WORDS = new Set(['highway', 'hwy', 'road', 'rd', 'route', 'rte', 'trunk']);
const ROUTE_ABBRS = new Set(['cth', 'ctyh', 'sth', 'ush', 'cr', 'sr']);

/**
 * The route's number or letters ("m", "12", "pd"), or '' for an ordinary
 * street. A letter can be a direction letter too ("County Hwy N").
 */
function routeOf(words) {
  if (words.length < 2) return '';
  const des = words[words.length - 1];
  if (!/^([a-z]{1,3}|\d{1,4}[a-z]?)$/.test(des)) return '';
  if (ROUTE_WORDS.has(des) || ROUTE_PREFIXES.has(des)) return '';
  const head = words.slice(0, -1);
  if (head.length === 1) {
    // "Highway Dr" and "Highway N" are ordinary streets; "Highway 12" isn't.
    if (SUFFIX_LOOKUP[des] || (DIR_WORDS.has(des) && !ROUTE_ABBRS.has(head[0]))) return '';
    const w = head[0];
    return ROUTE_ABBRS.has(w) || ROUTE_WORDS.has(w) || (ROUTE_PREFIXES.has(w) && w !== 'co') ? des : '';
  }
  if (!ROUTE_WORDS.has(head[head.length - 1])) return '';
  return head.slice(0, -1).every((w) => ROUTE_PREFIXES.has(w)) ? des : '';
}

/**
 * A street reduced for comparing: "4141 N Maple Dr" -> { name: 'maple',
 * suffix: 'drive', route: '' }. Drops the house number and directions; the
 * suffix is '' when there is none we know. A route ("County Hwy M") gets
 * route 'm' and compares by that alone.
 */
function streetKey(street) {
  const words = String(street || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length && /^\d+[a-z]?$/.test(words[0])) words.shift();
  const bare = words.slice();
  while (bare.length > 1 && DIR_WORDS.has(bare[0])) bare.shift();
  let route = routeOf(bare); // "County Hwy N"
  while (!route && bare.length > 1 && DIR_WORDS.has(bare[bare.length - 1])) {
    bare.pop(); // "Hwy 12 W"
    route = routeOf(bare);
  }
  if (route) return { name: `route${route}`, suffix: '', route, dir: '' };
  let suffix = '';
  if (words.length > 1 && SUFFIX_LOOKUP[words[words.length - 1]]) suffix = SUFFIX_LOOKUP[words.pop()];
  // The direction ("W Main St" is not "E Main St"), as its one- or two-letter form.
  let dir = '';
  const short = (w) => Object.keys(DIRECTIONS).find((k) => k === w || DIRECTIONS[k] === w);
  // Always take the word off ("S North Elm Ct" has two in a row); the first one is the direction.
  while (words.length > 1 && DIR_WORDS.has(words[0])) { const d = short(words.shift()); dir = dir || d; }
  while (words.length > 1 && DIR_WORDS.has(words[words.length - 1])) { const d = short(words.pop()); dir = dir || d; }
  return { name: words.join(''), suffix, route: '', dir };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a case-insensitive regex (as a string usable by both Overpass and JS)
 * that matches the OSM name of a spoken street: "N Main St" matches
 * "North Main Street", "Main Street", "Main Street North", etc.
 */
function streetNameRegex(spoken) {
  let tokens = String(spoken || '').toLowerCase().replace(/[.,]/g, ' ').split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && DIR_WORDS.has(tokens[0])) tokens = tokens.slice(1);
  if (tokens.length > 1 && DIR_WORDS.has(tokens[tokens.length - 1])) tokens = tokens.slice(0, -1);
  let suffixAlt = null;
  if (tokens.length > 1 && SUFFIX_LOOKUP[tokens[tokens.length - 1]]) {
    const full = SUFFIX_LOOKUP[tokens.pop()];
    suffixAlt = [full, ...SUFFIXES[full]].map(escapeRe).join('|');
  }
  if (!tokens.length) return null;
  const core = tokens.map(escapeRe).join(' ');
  const dir = '(north|south|east|west|northeast|northwest|southeast|southwest|n|s|e|w|ne|nw|se|sw)';
  const suffix = suffixAlt ? ` (${suffixAlt})` : '( [a-z]+)?';
  return `^(${dir} )?${core}${suffix}( ${dir})?$`;
}

function metersBetween(a, b) {
  const k = 111320;
  const dy = (a.lat - b.lat) * k;
  const dx = (a.lon - b.lon) * k * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  return Math.hypot(dx, dy);
}

const placeCenters = new Map(); // "town, st" -> {lat, lon}; tiny in-memory memo

async function placeCenter(city, state, env) {
  const key = `${city}, ${state}`.toLowerCase();
  if (placeCenters.has(key)) return placeCenters.get(key);
  let center = null;
  if (city) {
    const hits = await nominatimSearch(`${city}, ${state}`, env, { limit: 1 });
    if (hits[0]) center = { lat: hits[0].lat, lon: hits[0].lng };
  }
  if (!center) {
    const lat = parseFloat(env.MAP_CENTER_LAT);
    const lon = parseFloat(env.MAP_CENTER_LON);
    if (Number.isFinite(lat) && Number.isFinite(lon)) center = { lat, lon };
  }
  if (center) placeCenters.set(key, center);
  return center;
}

/**
 * "Main St & Oak Ave, Town, ST" -> the point where the two roads meet. Uses
 * shared OSM nodes; for grade-separated crossings (overpasses), the closest
 * approach within 60 m.
 */
async function intersection(address, env) {
  const { street, city, state } = splitAddress(address);
  const [a, b] = street.split(/\s(?:&|and|at)\s/i).map((s) => s.trim());
  const reA = streetNameRegex(a);
  const reB = streetNameRegex(b);
  if (!reA || !reB) return null;

  const center = await placeCenter(city, state, env);
  if (!center) return null;
  const radiusM = (parseFloat(env.GEOCODING_SEARCH_RADIUS_KM) || 25) * 1000;
  const around = `around:${Math.round(radiusM)},${center.lat},${center.lon}`;
  const query = `[out:json][timeout:20];
(
  way["highway"]["name"~"${reA}",i](${around});
  way["highway"]["name"~"${reB}",i](${around});
);
out body geom;`;

  const j = await overpassQuery(query, env);

  const rxA = new RegExp(reA, 'i');
  const rxB = new RegExp(reB, 'i');
  const nodesA = new Map();
  const nodesB = new Map();
  for (const w of (j && j.elements) || []) {
    if (w.type !== 'way' || !w.geometry || !w.nodes) continue;
    const name = (w.tags && w.tags.name) || '';
    const target = rxA.test(name) ? nodesA : (rxB.test(name) ? nodesB : null);
    if (!target) continue;
    w.nodes.forEach((id, i) => {
      const g = w.geometry[i];
      if (g) target.set(id, { lat: g.lat, lon: g.lon, name });
    });
  }
  if (!nodesA.size || !nodesB.size) return null;

  // Candidate crossing points: shared nodes first, then near-misses.
  const candidates = [];
  for (const [id, p] of nodesA) {
    if (nodesB.has(id)) candidates.push({ ...p, nameB: nodesB.get(id).name, gap: 0 });
  }
  if (!candidates.length) {
    let best = null;
    for (const pa of nodesA.values()) {
      for (const pb of nodesB.values()) {
        const d = metersBetween(pa, pb);
        if (d <= 60 && (!best || d < best.gap)) {
          best = { lat: (pa.lat + pb.lat) / 2, lon: (pa.lon + pb.lon) / 2, name: pa.name, nameB: pb.name, gap: d };
        }
      }
    }
    if (best) candidates.push(best);
  }
  if (!candidates.length) return null;

  // Same two roads can meet more than once; take the crossing nearest the town.
  candidates.sort((p, q) => metersBetween(p, center) - metersBetween(q, center));
  const hit = candidates[0];

  let area = { county: null, city: '' };
  try {
    area = await censusAreaAt(hit.lat, hit.lon);
  } catch (_) {
    const rev = await nominatimReverse(hit.lat, hit.lon, env, 14).catch(() => null);
    if (rev) area = { county: rev.county, city: rev.city };
  }

  return {
    lat: hit.lat,
    lng: hit.lon,
    formatted_address: `${hit.name} & ${hit.nameB}${area.city || city ? `, ${area.city || city}` : ''}${state ? `, ${state}` : ''}`,
    county: area.county,
    city: area.city || city,
    towns: [area.city].filter(Boolean),
    kind: 'intersection',
    source: 'osm-roads',
  };
}

// ---------------------------------------------------------------------------
// Paid providers (opt-in)
// ---------------------------------------------------------------------------
async function locationiqSearch(query, env, { limit = 5 } = {}) {
  if (!env.LOCATIONIQ_API_KEY || !takePaidBudget(env)) return [];
  const params = new URLSearchParams({
    key: env.LOCATIONIQ_API_KEY,
    q: query,
    format: 'json',
    addressdetails: '1',
    normalizeaddress: '1',
    limit: String(limit),
  });
  const cc = String(env.GEOCODING_COUNTRY || 'us').trim().toLowerCase();
  if (cc) params.set('countrycodes', cc);
  const j = await getJson(`https://us1.locationiq.com/v1/search?${params}`);
  return (Array.isArray(j) ? j : []).map(normNominatim);
}

async function googleSearch(query, env) {
  if (!env.GOOGLE_MAPS_API_KEY || !takePaidBudget(env)) return [];
  const params = new URLSearchParams({ address: query, key: env.GOOGLE_MAPS_API_KEY });
  const j = await getJson(`https://maps.googleapis.com/maps/api/geocode/json?${params}`);
  if (j.status !== 'OK') return [];
  return (j.results || []).map((x) => {
    const comp = (t) => (x.address_components.find((c) => c.types.includes(t)) || {}).long_name || '';
    return {
      lat: x.geometry.location.lat,
      lng: x.geometry.location.lng,
      formatted_address: x.formatted_address,
      county: comp('administrative_area_level_2') || null,
      city: comp('locality') || comp('sublocality') || comp('administrative_area_level_3'),
      source: 'google',
    };
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Address box on the map / manual plot: a short list of matches. */
async function search(query, env, { near } = {}) {
  const q = String(query || '').trim();
  if (q.length < 3) return [];
  const provider = providerName(env);
  if (provider === 'google') return googleSearch(q, env);
  if (provider === 'locationiq') return locationiqSearch(q, env);
  if (classifyAddress(q) === 'intersection') {
    const hit = await intersection(q, env).catch(() => null);
    if (hit) return [hit];
  }
  return nominatimSearch(q, env, { limit: 5, near });
}

/** One-line description of a coordinate (for correction logs etc.). */
async function reverse(lat, lng, env) {
  const provider = providerName(env);
  if (provider === 'google' && env.GOOGLE_MAPS_API_KEY && takePaidBudget(env)) {
    const params = new URLSearchParams({ latlng: `${lat},${lng}`, key: env.GOOGLE_MAPS_API_KEY });
    const j = await getJson(`https://maps.googleapis.com/maps/api/geocode/json?${params}`);
    if (j.status === 'OK' && j.results[0]) return { formatted_address: j.results[0].formatted_address };
  }
  return nominatimReverse(lat, lng, env);
}

module.exports = {
  providerName,
  classifyAddress,
  splitAddress,
  streetKey,
  streetNameRegex,
  censusAddress,
  censusAddressAll,
  censusAreaAt,
  nominatimSearch,
  nominatimReverse,
  overpassQuery,
  locationiqSearch,
  googleSearch,
  intersection,
  search,
  reverse,
  takePaidBudget,
  USER_AGENT,
};
