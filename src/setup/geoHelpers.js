'use strict';

const fetch = require('node-fetch');
const { createLogger } = require('../logger');
const envFile = require('./envFile');
const geo = require('../geo/providers');

const log = createLogger('geo-helpers');

// Live .env values win over the process environment (the wizard edits .env).
const currentEnv = () => ({ ...process.env, ...envFile.readValues() });

const US_STATES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
  CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho',
  IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana',
  ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
  MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada',
  NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina',
  ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas',
  UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia',
  WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia', PR: 'Puerto Rico',
};

const STATE_FIPS = {
  AL: '01', AK: '02', AZ: '04', AR: '05', CA: '06', CO: '08', CT: '09', DE: '10', DC: '11',
  FL: '12', GA: '13', HI: '15', ID: '16', IL: '17', IN: '18', IA: '19', KS: '20', KY: '21',
  LA: '22', ME: '23', MD: '24', MA: '25', MI: '26', MN: '27', MS: '28', MO: '29', MT: '30',
  NE: '31', NV: '32', NH: '33', NJ: '34', NM: '35', NY: '36', NC: '37', ND: '38', OH: '39',
  OK: '40', OR: '41', PA: '42', RI: '44', SC: '45', SD: '46', TN: '47', TX: '48', UT: '49',
  VT: '50', VA: '51', WA: '53', WV: '54', WI: '55', WY: '56', PR: '72',
};

/** "WI" or "Wisconsin" -> "WI"; '' when it isn't a US state. */
function stateAbbr(state) {
  const s = String(state || '').trim();
  if (STATE_FIPS[s.toUpperCase()]) return s.toUpperCase();
  const hit = Object.entries(US_STATES).find(([, name]) => name.toLowerCase() === s.toLowerCase());
  return hit ? hit[0] : '';
}

function fullStateName(state) {
  if (!state) return '';
  const up = state.trim().toUpperCase();
  if (US_STATES[up]) return US_STATES[up];
  return state.trim();
}

/**
 * Reverse geocode lat/lon to {city, state, county, country}. Uses Google only
 * when it is the chosen provider; otherwise OpenStreetMap (no key).
 */
async function reverseGeocode(lat, lon) {
  const env = currentEnv();
  if (geo.providerName(env) === 'google' && env.GOOGLE_MAPS_API_KEY && geo.takePaidBudget(env)) {
    try {
      const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lon}&key=${env.GOOGLE_MAPS_API_KEY}`;
      const r = await fetch(url, { timeout: 10000 });
      const j = await r.json();
      if (j.status === 'OK' && j.results[0]) return parseGoogle(j.results[0], lat, lon);
    } catch (e) {
      log.warn(`google reverse geocode failed: ${e.message}`);
    }
  }

  try {
    const hit = await geo.nominatimReverse(lat, lon, env, 10);
    if (hit) return parseNominatim({ address: hit.address }, lat, lon);
  } catch (e) {
    log.warn(`nominatim reverse geocode failed: ${e.message}`);
  }
  return { ok: false, error: 'Could not determine location', lat, lon };
}

function parseGoogle(result, lat, lon) {
  const comp = (type) =>
    (result.address_components.find((c) => c.types.includes(type)) || {}).long_name || '';
  const stateShort =
    (result.address_components.find((c) => c.types.includes('administrative_area_level_1')) || {}).short_name || '';
  return {
    ok: true,
    lat, lon,
    city: comp('locality') || comp('sublocality') || comp('administrative_area_level_3'),
    county: comp('administrative_area_level_2'),
    state: stateShort,
    country: (result.address_components.find((c) => c.types.includes('country')) || {}).short_name || '',
  };
}

function parseNominatim(j, lat, lon) {
  const a = j.address || {};
  let stateAbbr = a.state || '';
  for (const [abbr, name] of Object.entries(US_STATES)) {
    if (name.toLowerCase() === String(a.state || '').toLowerCase()) { stateAbbr = abbr; break; }
  }
  return {
    ok: true,
    lat, lon,
    city: a.city || a.town || a.village || a.hamlet || a.municipality || '',
    county: a.county || '',
    state: stateAbbr,
    country: (a.country_code || '').toUpperCase(),
  };
}

/**
 * Forward geocode a free-text query (city or address) to coordinates. Works
 * without any API key, so it can run on the very first wizard step.
 * @param {string} query
 */
async function forwardGeocode(query) {
  const q = (query || '').toString().trim();
  if (q.length < 3) return { ok: false, error: 'Type at least 3 characters', results: [] };
  const env = currentEnv();
  if (geo.providerName(env) === 'google' && env.GOOGLE_MAPS_API_KEY && geo.takePaidBudget(env)) {
    try {
      const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(q)}&key=${env.GOOGLE_MAPS_API_KEY}`;
      const r = await fetch(url, { timeout: 10000 });
      const j = await r.json();
      if (j.status === 'OK') {
        return { ok: true, results: (j.results || []).slice(0, 6).map((x) => normFromGoogle(x)) };
      }
    } catch (e) {
      log.warn(`google forward geocode failed: ${e.message}`);
    }
  }

  try {
    const hits = await geo.nominatimSearch(q, env, { limit: 6 });
    return {
      ok: true,
      results: hits.map((h) => {
        const parsed = parseNominatim({ address: h.address }, h.lat, h.lng);
        return { label: h.formatted_address, lat: h.lat, lon: h.lng, city: parsed.city, county: parsed.county, state: parsed.state, country: parsed.country };
      }),
    };
  } catch (e) {
    log.warn(`nominatim forward geocode failed: ${e.message}`);
  }
  return { ok: false, error: 'Geocoding failed', results: [] };
}

function normFromGoogle(x) {
  const lat = x.geometry?.location?.lat;
  const lon = x.geometry?.location?.lng;
  const parsed = parseGoogle(x, lat, lon);
  return { label: x.formatted_address, lat, lon, city: parsed.city, county: parsed.county, state: parsed.state, country: parsed.country };
}

// --- Cities in counties -------------------------------------------------------
// US: the Census Bureau's code lists (no key, one small file per state) name every
// incorporated place, census-designated place and county subdivision (towns,
// townships) with the county or counties it lies in. These are the same names the
// Census geocoder reports for a call, so the list matches what gets plotted.
// Elsewhere: OpenStreetMap's Overpass API, best-effort.
const CENSUS_CODES = 'https://www2.census.gov/geo/docs/reference/codes2020';

async function censusCodeList(kind, abbr) {
  const url = `${CENSUS_CODES}/${kind}/st${STATE_FIPS[abbr]}_${abbr.toLowerCase()}_${kind}2020.txt`;
  const res = await fetch(url, { timeout: 30000, headers: { 'User-Agent': 'Scanner-Map' } });
  if (!res.ok) throw new Error(`Census ${kind} list: HTTP ${res.status}`);
  const buf = await res.buffer();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { text = buf.toString('latin1'); }
  const [head, ...rows] = text.split(/\r?\n/).filter(Boolean);
  const cols = head.split('|');
  return rows.map((line) => {
    const v = line.split('|');
    return Object.fromEntries(cols.map((c, i) => [c, (v[i] || '').trim()]));
  });
}

/**
 * Census name -> the plain name the geocoder uses: "Madison city" -> "Madison",
 * "Aspen Hill CDP" -> "Aspen Hill", "District 1, Orleans" -> "Orleans".
 * Numbered units ("District 13") are not place names and give ''.
 */
function censusBaseName(name) {
  let n = String(name || '').trim();
  const numbered = n.match(/^[^,]*\d[^,]*,\s*(.+)$/);
  if (numbered) n = numbered[1];
  const words = n.split(/\s+/);
  // Drop the trailing legal description: lowercase words ("city", "village",
  // "metropolitan government (balance)") and the statistical CDP/CCD/UT tags.
  while (words.length > 1 && (/^[a-z(]/.test(words[words.length - 1]) || /^(CDP|CCD|UT)$/.test(words[words.length - 1]))) {
    words.pop();
  }
  n = words.join(' ').replace(/,$/, '').trim();
  return /\d/.test(n) ? '' : n;
}

const countyKey = (s) => String(s || '').toLowerCase()
  .replace(/\b(county|parish|borough|census area|municipality)\b/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

async function censusCities(abbr, counties) {
  const [places, cousubs] = await Promise.all([censusCodeList('place', abbr), censusCodeList('cousub', abbr)]);
  const known = new Set(cousubs.map((r) => r.COUNTYNAME));
  places.forEach((r) => r.COUNTIES.split('~~~').forEach((c) => known.add(c)));

  const all = new Set();
  const perCounty = {};
  const missing = [];
  for (const raw of counties) {
    const want = raw.trim();
    if (!want) continue;
    const exact = Array.from(known).filter((k) => k.toLowerCase() === want.toLowerCase());
    const matches = exact.length ? exact : Array.from(known).filter((k) => countyKey(k) === countyKey(want));
    if (!matches.length) { missing.push(want); perCounty[want] = { error: 'not found' }; continue; }
    const names = new Set();
    places
      .filter((r) => r.COUNTIES.split('~~~').some((c) => matches.includes(c)))
      .forEach((r) => names.add(censusBaseName(r.PLACENAME)));
    cousubs
      .filter((r) => matches.includes(r.COUNTYNAME) && r.FUNCSTAT !== 'F')
      .forEach((r) => names.add(censusBaseName(r.COUSUBNAME)));
    names.delete('');
    perCounty[want] = { count: names.size };
    names.forEach((n) => all.add(n));
  }
  return { all, perCounty, missing };
}

async function overpassCities(stateName, counties) {
  const all = new Set();
  const perCounty = {};
  for (const rawCounty of counties) {
    const county = rawCounty.trim();
    if (!county) continue;
    // Ensure the county name includes "County" for matching where appropriate.
    const countyName = /county|parish|borough/i.test(county) ? county : `${county} County`;
    const query = `
      [out:json][timeout:50];
      area["name"="${stateName}"]["admin_level"="4"]->.st;
      area["name"="${countyName}"]["admin_level"="6"](area.st)->.co;
      (
        node["place"~"^(city|town|village)$"](area.co);
      );
      out tags;`;
    try {
      const j = await geo.overpassQuery(query, currentEnv(), { timeout: 60000 });
      const names = (j.elements || [])
        .map((el) => el.tags && el.tags.name)
        .filter(Boolean);
      perCounty[county] = { count: names.length };
      names.forEach((n) => all.add(n));
    } catch (e) {
      perCounty[county] = { error: e.message };
      log.warn(`Overpass failed for ${county}: ${e.message}`);
    }
  }
  return { all, perCounty, missing: [] };
}

/**
 * Every city, town and village in the given counties: a de-duped, sorted list.
 * @param {{state: string, counties: string[]}} params
 */
async function citiesInCounties({ state, counties }) {
  if (!counties || !counties.length) return { ok: false, error: 'No counties provided' };
  const stateName = fullStateName(state);
  const abbr = stateAbbr(state);
  let found;
  let source = 'census';
  if (abbr) {
    try {
      found = await censusCities(abbr, counties);
    } catch (e) {
      log.warn(`Census city lists unavailable (${e.message}); trying OpenStreetMap.`);
    }
  }
  if (!found) {
    source = 'openstreetmap';
    found = await overpassCities(stateName, counties);
  }

  const cities = Array.from(found.all).sort((a, b) => a.localeCompare(b));
  if (!cities.length) {
    const error = found.missing.length
      ? `No county named ${found.missing.map((m) => `"${m}"`).join(', ')} in ${stateName}. Check the spelling under Target counties.`
      : 'No cities found. Add them manually.';
    return { ok: false, error, state: stateName, perCounty: found.perCounty, source };
  }
  return { ok: true, state: stateName, cities, perCounty: found.perCounty, missing: found.missing, source };
}

module.exports = { reverseGeocode, forwardGeocode, citiesInCounties, fullStateName, censusBaseName };
