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
  WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia',
};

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

/**
 * Fetch all populated places (city/town/village) inside the given US counties
 * using the OpenStreetMap Overpass API. Best-effort; returns a de-duped,
 * sorted list of place names.
 * @param {{state: string, counties: string[]}} params
 */
async function citiesInCounties({ state, counties }) {
  if (!counties || !counties.length) return { ok: false, error: 'No counties provided' };
  const stateName = fullStateName(state);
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

  return {
    ok: true,
    state: stateName,
    cities: Array.from(all).sort((a, b) => a.localeCompare(b)),
    perCounty,
  };
}

module.exports = { reverseGeocode, forwardGeocode, citiesInCounties, fullStateName };
