// geocoding.js - Address extraction (LLM) and geocoding (free by default; see src/geo/providers.js)

require('dotenv').config();
const fetch = require('node-fetch');
const winston = require('winston');
const rootLogFiles = require('./src/rootLogFiles');
const moment = require('moment-timezone');
const fs = require('fs');
const path = require('path');
const geo = require('./src/geo/providers');

// Environment variables - strict loading from .env only
const {
  LOCATIONIQ_API_KEY = null,
  GOOGLE_MAPS_API_KEY = null, // Added for Google API support
  GEOCODING_STATE,
  GEOCODING_COUNTRY,
  GEOCODING_TARGET_COUNTIES,
  GEOCODING_CITY, // The main town: one of the known towns, never a default for an address
  TIMEZONE,
  // --- NEW: AI Provider Env Vars ---
  AI_PROVIDER,
  OPENAI_API_KEY,
  OPENAI_MODEL,
  OLLAMA_URL,
  OLLAMA_MODEL,
  TARGET_CITIES_LIST // Kept for potential future use or reference
} = process.env;

// --- VALIDATE AI-RELATED ENV VARS ---
if (!AI_PROVIDER) {
    console.error("FATAL: [Geocoding] AI_PROVIDER is not set in the .env file. Please specify 'ollama' or 'openai'.");
    process.exit(1);
}

if (AI_PROVIDER.toLowerCase() === 'openai') {
    if (!OPENAI_API_KEY || !OPENAI_MODEL) {
        console.error("FATAL: [Geocoding] AI_PROVIDER is 'openai', but OPENAI_API_KEY or OPENAI_MODEL is missing in the .env file.");
        process.exit(1);
    }
} else if (AI_PROVIDER.toLowerCase() === 'ollama') {
    if (!OLLAMA_URL || !OLLAMA_MODEL) {
        console.error("FATAL: [Geocoding] AI_PROVIDER is 'ollama', but OLLAMA_URL or OLLAMA_MODEL is missing in the .env file.");
        process.exit(1);
    }
} else {
    console.error(`FATAL: [Geocoding] Invalid AI_PROVIDER specified in .env file: '${AI_PROVIDER}'. Must be 'openai' or 'ollama'.`);
    process.exit(1);
}
// --- END VALIDATION ---

// Geocoding provider: 'free' (default, no key), 'locationiq' or 'google'.
const geocodingProvider = geo.providerName(process.env);
if (geocodingProvider === 'google' && !GOOGLE_MAPS_API_KEY) {
  console.warn('[Geocoding] GEOCODING_PROVIDER=google but GOOGLE_MAPS_API_KEY is empty - addresses will not be geocoded.');
} else if (geocodingProvider === 'locationiq' && !LOCATIONIQ_API_KEY) {
  console.warn('[Geocoding] GEOCODING_PROVIDER=locationiq but LOCATIONIQ_API_KEY is empty - addresses will not be geocoded.');
}
console.log(`[Geocoding] Provider: ${geocodingProvider}${geocodingProvider === 'free' ? ' (US Census + OpenStreetMap, no key)' : ''}`);

// Validate required environment variables based on provider
const requiredVars = ['GEOCODING_STATE', 'GEOCODING_COUNTRY', 'GEOCODING_CITY', 'GEOCODING_TARGET_COUNTIES'];
const missingVars = requiredVars.filter(varName => !process.env[varName]);

if (missingVars.length > 0) {
  console.error(`ERROR: Missing required environment variables: ${missingVars.join(', ')}`);
  process.exit(1);
}

// Set default values for any missing optional variables
if (!process.env.GEOCODING_STATE) process.env.GEOCODING_STATE = 'MD';
if (!process.env.GEOCODING_COUNTRY) process.env.GEOCODING_COUNTRY = 'us';
if (!process.env.GEOCODING_CITY) process.env.GEOCODING_CITY = 'Baltimore';
if (!process.env.GEOCODING_TARGET_COUNTIES) process.env.GEOCODING_TARGET_COUNTIES = 'Baltimore,Baltimore City,Anne Arundel,Howard,Carroll,Harford';

// Parse target counties into array
const TARGET_COUNTIES = process.env.GEOCODING_TARGET_COUNTIES.split(',').map(county => county.trim());

// Logger setup (remains the same)
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp({
      format: () => moment().tz(TIMEZONE).format('MM/DD/YYYY HH:mm:ss.SSS')
    }),
    winston.format.printf(({ timestamp, level, message }) => {
      if (message.includes('Talk Group') ||
          message.includes('Incoming Request')) {
        return `${timestamp} \x1b[33m[${level.toUpperCase()}] ${message}\x1b[0m`;
      }
      if (message.includes('Extracted Address') ||
          message.includes('Geocoded Address')) {
        return `${timestamp} \x1b[32m[${level.toUpperCase()}] ${message}\x1b[0m`;
      }
      if (level === 'info') {
        return `${timestamp} \x1b[37m[${level.toUpperCase()}] ${message}\x1b[0m`;
      }
      const colors = { error: '\x1b[31m', warn: '\x1b[33m', debug: '\x1b[36m' };
      const color = colors[level] || '\x1b[37m';
      return `${timestamp} ${color}[${level.toUpperCase()}] ${message}\x1b[0m`;
    })
  ),
  transports: [
    // error.log and combined.log: shared with bot.js and capped in size (src/rootLogFiles.js)
    rootLogFiles.errorFile,
    rootLogFiles.combinedFile,
    new winston.transports.Console()
  ]
});

// Override logger.info (remains the same)
const originalInfo = logger.info.bind(logger);
const allowedPatterns = [
  /^Geocoded Address: ".+" with coordinates \(.+, .+\) in .+$/,
  /^LLM Extracted Address:/
];
logger.info = function (...args) {
  const message = args.join(' ');

  // Specific check to exclude "No address found" messages for LLM extractions
  if (message.startsWith('LLM Extracted Address:') && 
      (message.endsWith('"No address found"') || message.endsWith('"No address found."'))) {
    return; // Do not log this specific message
  }

  const shouldLog = allowedPatterns.some((pattern) => pattern.test(message));
  if (shouldLog) {
    originalInfo(...args);
  }
};

// Build TALK_GROUPS from environment variables (remains the same)
const TALK_GROUPS = {};
Object.keys(process.env).forEach(key => {
  if (key.startsWith('TALK_GROUP_')) {
    const talkGroupId = key.replace('TALK_GROUP_', '');
    TALK_GROUPS[talkGroupId] = process.env[key];
  }
});
logger.info(`Loaded ${Object.keys(TALK_GROUPS).length} talk groups from environment variables`);

// Target cities that are allowed to plot. If non-empty, an address whose city
// is NOT in this list is rejected (it won't appear on the map).
const TARGET_CITIES = process.env.TARGET_CITIES_LIST
  ? process.env.TARGET_CITIES_LIST.split(',').map(city => city.trim()).filter(Boolean)
  : [];

// --- Normalization helpers so matching is forgiving (case + suffixes) ---
function normalizeCounty(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(county|parish|borough)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
function normalizePlace(name) {
  return String(name || '')
    .toLowerCase()
    // "Village of Oak Grove" and "Riverton (City)" are the same towns as
    // "Oak Grove" and "Riverton".
    .replace(/\b(city|town|township|village)\s+of\b/g, '')
    .replace(/\b(city|town|township|village)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const TARGET_COUNTY_SET = new Set(TARGET_COUNTIES.map(normalizeCounty).filter(Boolean));
const TARGET_CITY_SET = new Set(TARGET_CITIES.map(normalizePlace).filter(Boolean));

function isTargetCounty(county) {
  if (!TARGET_COUNTY_SET.size) return true; // no counties configured -> allow
  return TARGET_COUNTY_SET.has(normalizeCounty(county));
}
function isTargetCity(city) {
  if (!TARGET_CITY_SET.size) return true; // empty list -> allow all (county still gates)
  if (!city) return false;
  return TARGET_CITY_SET.has(normalizePlace(city));
}

// Town names compared without spaces, so "Lake View" and "Lakeview" agree.
const placeKey = (name) => normalizePlace(name).replace(/\s+/g, '');

// The towns we know of, longest first so "Oak Grove" is found before a
// shorter name inside it.
const KNOWN_TOWNS = [...new Set([GEOCODING_CITY, ...TARGET_CITIES].filter(Boolean))]
  .sort((a, b) => b.length - a.length);

/**
 * The known town a piece of text names, if any: a talkgroup's area
 * ("Riverton", "Riverton (City) ISSI") or name ("Riverton Police 1").
 * "Elm County ..." names a county, not a Town of Elm.
 */
function townNamedIn(text) {
  let s = ` ${normalizePlace(text)} `;
  for (const c of TARGET_COUNTIES) {
    const n = normalizeCounty(c);
    if (n) s = s.split(` ${n} county `).join(' ');
  }
  s = s.replace(/ [a-z]+ (county|parish|borough) /g, ' ');
  for (const town of KNOWN_TOWNS) {
    const n = normalizePlace(town);
    if (n && s.includes(` ${n} `)) return town;
  }
  return null;
}

/** True when the transcript itself says the town (not just the channel). */
function townSaidIn(town, transcript) {
  const t = placeKey(town);
  return !!t && placeKey(transcript).includes(t);
}

// A town name followed by one of these is part of a street ("Riverton Rd").
const STREET_WORDS = new Set([
  'st', 'street', 'ave', 'av', 'avenue', 'rd', 'road', 'dr', 'drive', 'ln', 'lane', 'ct', 'court',
  'way', 'blvd', 'boulevard', 'pkwy', 'parkway', 'hwy', 'highway', 'cir', 'circle', 'trl', 'trail',
  'ter', 'terrace', 'pl', 'place', 'sq', 'square', 'pike', 'frontage', 'county',
]);
const TOWN_BY_KEY = new Map(KNOWN_TOWNS.map((town) => [placeKey(town), town]));

// Talkgroup areas that are not a town but are served from one:
// GEOCODING_AREA_TOWNS="State University=Riverton, Airport=Oak Grove".
const AREA_TOWNS = new Map(String(process.env.GEOCODING_AREA_TOWNS || '').split(',')
  .map((pair) => pair.split('=').map((s) => s.trim()))
  .filter(([area, town]) => area && town)
  .map(([area, town]) => [normalizePlace(area), town]));
const DIRECTION_WORDS = new Set(['n', 's', 'e', 'w', 'north', 'south', 'east', 'west']);
const isHouseNumber = (word) => /^\d+[a-z]?$/.test(word || '');

/** Words of a transcript, for finding town names in it. */
const wordsOf = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ');

/**
 * True when words[i..i+len) is a street name rather than a town: followed by
 * a street type ("Riverton Rd") or after a house number ("460 East Riverton").
 */
function partOfStreet(words, i, len) {
  if (STREET_WORDS.has(words[i + len])) return true;
  return isHouseNumber(words[i - 1]) || (DIRECTION_WORDS.has(words[i - 1]) && isHouseNumber(words[i - 2]));
}

/**
 * The known towns a transcript names, in the order said, each once:
 * [{ town, explicit }]. `explicit` when said as a place ("city of X",
 * "village of X", "town of X"); otherwise it may be a unit or agency
 * ("X Engine 1", "X PD"). A town inside a street name does not count.
 */
function townsSaidIn(text) {
  const words = wordsOf(text);
  const found = [];
  for (let i = 0; i < words.length; i += 1) {
    for (let len = 3; len >= 1; len -= 1) {
      const town = TOWN_BY_KEY.get(words.slice(i, i + len).join(''));
      if (!town || i + len > words.length) continue;
      if (!partOfStreet(words, i, len)) {
        const explicit = words[i - 1] === 'in'
          || (words[i - 1] === 'of' && ['city', 'village', 'town', 'township'].includes(words[i - 2]));
        const seen = found.find((f) => f.town === town);
        if (seen) seen.explicit = seen.explicit || explicit;
        else found.push({ town, explicit });
      }
      i += len - 1;
      break;
    }
  }
  return found;
}

/**
 * True when the transcript says the town, maybe misheard ("Rivertin" for
 * Riverton), and not as part of a street.
 */
function townHeardIn(town, text) {
  const key = placeKey(town);
  if (!key) return false;
  const words = wordsOf(text);
  const n = normalizePlace(town).split(' ').length;
  for (let i = 0; i < words.length; i += 1) {
    for (const len of [n, n + 1, n - 1].filter((l) => l >= 1)) {
      if (i + len > words.length || partOfStreet(words, i, len)) continue;
      const said = words.slice(i, i + len).join('');
      if (said[0] === key[0] && editDistance(said, key) <= Math.max(1, Math.floor(key.length / 4))) return true;
    }
  }
  return false;
}

/**
 * The town a talkgroup serves: an explicit TALK_GROUP_<id> town, else the
 * town its imported area or name says ("Riverton PD 1"). County-wide
 * channels have none.
 */
function channelTownOf(talkGroupId, systemName) {
  const sysKey = String(systemName || '').trim().toLowerCase();
  const meta = (sysKey && TALK_GROUP_META[`${sysKey}:${talkGroupId}`]) || TALK_GROUP_META[talkGroupId] || {};
  const legacyTown = TALK_GROUPS[talkGroupId];
  if (legacyTown && !/county| or /i.test(legacyTown)) return legacyTown;
  return meta.channelTown || null;
}

/**
 * The towns to look an address up in, in order; each one is binding (a
 * result in another town does not count):
 *   1. a town the call names as a place ("in the city of X"),
 *   2. the town the channel serves,
 *   3. other towns the call names (unit and agency names: "X Engine 1"),
 *   4. the model's town, if the call says it (perhaps misheard).
 * `strong` when 1 or 2 gave a town. Without one, the address may also be
 * looked up across the coverage area (a rescue squad also serves the
 * townships around its town).
 */
function townsToTry(transcript, channelTown, modelTown) {
  const said = townsSaidIn(transcript);
  const towns = [];
  const add = (town) => {
    if (town && !towns.some((t) => placeKey(t) === placeKey(town))) towns.push(town);
  };
  said.filter((s) => s.explicit).forEach((s) => add(s.town));
  add(channelTown);
  const strong = towns.length > 0;
  said.forEach((s) => add(s.town));
  if (modelTown && townHeardIn(modelTown, transcript)) add(modelTown);
  return { towns, strong };
}

/**
 * Street names close enough to be the same street misheard ("Cortland" and
 * "Courtland"), compared as streetKey gives them (no type or direction).
 */
function similarStreetName(a, b) {
  if (!a || !b || a === b) return true;
  const shorter = a.length < b.length ? a : b;
  const longer = shorter === a ? b : a;
  // "Wash Ave" for Washington Ave, "St Agnes" for St Agnes the Martyr Ct.
  if (shorter.length >= 4 && longer.startsWith(shorter)) return true;
  return editDistance(a, b) <= Math.max(1, Math.floor(longer.length / 4));
}

/** Letters changed, added, dropped or swapped ("Mapel" / "Maple" is 1). */
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i += 1) d[i][0] = i;
  for (let j = 0; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** True when a lookup result lies in the town (any name the spot goes by). */
function resultInTown(hit, town) {
  const t = placeKey(town);
  return !!t && (hit.towns || [hit.city]).some((name) => placeKey(name) === t);
}

/**
 * Per-talkgroup metadata, primarily populated from the imported `talk_groups`
 * SQLite table (the same data the Setup Wizard imports). Maps talkgroup id ->
 * { town, county }. This replaces the old, rarely-used TALK_GROUP_<id> env vars
 * and gives the LLM/geocoder accurate per-channel county context.
 */
const TALK_GROUP_META = {};

/**
 * Load talkgroup metadata. Prefers the DB `talk_groups` table; falls back to
 * (and merges with) any legacy TALK_GROUP_<id> environment variables.
 * @param {import('sqlite3').Database} [db]
 */
function loadTalkGroups(db) {
  // Seed from legacy env vars first (so DB can override with richer data).
  Object.keys(TALK_GROUPS).forEach((id) => {
    TALK_GROUP_META[id] = { town: TALK_GROUPS[id], county: null };
  });

  if (!db || typeof db.all !== 'function') {
    logger.info(`Loaded ${Object.keys(TALK_GROUP_META).length} talk groups (env only; no DB handle)`);
    return Promise.resolve(TALK_GROUP_META);
  }

  return new Promise((resolve) => {
    db.all('SELECT id, system, alpha_tag, description, county FROM talk_groups', (err, rows) => {
      if (err) {
        logger.warn(`Could not load talk_groups from DB: ${err.message}. Using env vars only.`);
        return resolve(TALK_GROUP_META);
      }
      (rows || []).forEach((row) => {
        const id = String(row.id);
        const sys = String(row.system || '').trim().toLowerCase();
        const meta = {
          town: (TALK_GROUPS[id] || row.alpha_tag || '').trim(),
          county: (row.county || '').trim() || null,
          // The town this channel serves: the one set for its area
          // (GEOCODING_AREA_TOWNS), else the one its area or name says
          // ("Riverton PD 1"). County-wide channels have none.
          channelTown: AREA_TOWNS.get(normalizePlace(row.county)) || townNamedIn(row.county) || townNamedIn(row.description),
        };
        // Store under a system-scoped key so overlapping ids across systems keep
        // their own county hint, plus a plain-id key as a best-effort fallback
        // for callers that don't know the system.
        if (sys) TALK_GROUP_META[`${sys}:${id}`] = meta;
        if (!TALK_GROUP_META[id] || sys === '') TALK_GROUP_META[id] = meta;
      });
      logger.info(`Loaded ${Object.keys(TALK_GROUP_META).length} talk group entries (DB + env) for geocoding context`);
      resolve(TALK_GROUP_META);
    });
  });
}

/**
 * Helper Functions
 */

/**
 * Escapes special characters in a string for use in a regular expression. (remains the same)
 * @param {string} string - The string to escape.
 * @returns {string} - The escaped string.
 */
function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Street-type tokens — used for format checks and transcript anchoring. */
const STREET_SUFFIX_WORDS = new Set([
  'st', 'street', 'ave', 'avenue', 'rd', 'road', 'dr', 'drive', 'ln', 'lane',
  'blvd', 'boulevard', 'pkwy', 'parkway', 'hwy', 'highway', 'way', 'circle',
  'cir', 'court', 'ct', 'place', 'pl', 'terrace', 'trl', 'trail', 'loop',
  'run', 'row', 'crossing', 'xing', 'square', 'sq', 'block',
]);
const STREET_SUFFIX_RE = /\b(st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|pkwy|parkway|hwy|highway|way|circle|cir|court|ct|place|pl|terrace|trl|trail|loop|run|row|square|sq)\b/i;

/**
 * Strip trailing city/state from a normalized address for structural checks.
 */
function addressCorePart(address) {
  let core = String(address || '').trim();
  core = core.replace(new RegExp(`,\\s*${escapeRegExp(GEOCODING_STATE)}\\s*$`, 'i'), '').trim();
  core = core.replace(new RegExp(`,\\s*${escapeRegExp(GEOCODING_CITY)}\\s*$`, 'i'), '').trim();
  // Drop any other trailing ", City" segments the model may have added.
  const parts = core.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) core = parts[0];
  return core.trim();
}

/**
 * Reject LLM output that is only numbers, timing references, or lacks a real street/place.
 */
function looksLikePlausibleAddress(address) {
  const core = addressCorePart(address);
  if (!core) return false;

  // Bare numbers: "723", "723. 622", "723, 622"
  if (/^\d{1,6}([.\s,]+\d{1,6})*$/.test(core)) return false;

  // Intersections are valid even without a house number.
  if (/\s&\s/.test(core) || /\band\b/i.test(core)) return true;

  // House number + street suffix (e.g. "723 Main St", "300 Maple Dr")
  if (/^\d{1,6}\s+.+/i.test(core) && STREET_SUFFIX_RE.test(core)) return true;

  // Named place / POI with multiple words and no leading bare number.
  const words = core.split(/\s+/).filter(Boolean);
  if (words.length >= 2 && !/^\d{1,6}$/.test(words[0])) return true;

  // House number + alphabetic street name without suffix ("7908 Cindy Lane" before normalization)
  if (/^\d{1,6}\s+[a-z]{2,}/i.test(core)) {
    const afterNum = words.slice(1);
    if (afterNum.some((w) => /^[a-z]{3,}$/i.test(w) && !STREET_SUFFIX_WORDS.has(w.toLowerCase()))) {
      return true;
    }
  }

  return false;
}

/**
 * Anti-hallucination: at least one significant place/street word in the LLM output
 * must appear in the original transcript (prevents inventing "Main St" for "723").
 */
function addressAnchoredInTranscript(address, transcript) {
  const core = addressCorePart(address).toLowerCase();
  const transcriptLower = String(transcript || '').toLowerCase();
  if (!core || !transcriptLower) return false;

  const tokens = core.split(/[^a-z0-9]+/i).filter((t) => t.length >= 3);
  const placeWords = tokens.filter((t) => !STREET_SUFFIX_WORDS.has(t) && !/^\d+$/.test(t));

  if (placeWords.length === 0) return false;

  const matched = placeWords.filter((w) => transcriptLower.includes(w));
  if (matched.length === 0) return false;

  // Intersections: need evidence of two different street names in the transcript.
  if (/\s&\s/.test(core) || /\band\b/.test(core)) {
    const sides = core.split(/\s+(?:&|and)\s+/i);
    if (sides.length >= 2) {
      const sideHits = sides.map((side) => {
        const sideWords = side.split(/[^a-z0-9]+/i)
          .filter((t) => t.length >= 3 && !STREET_SUFFIX_WORDS.has(t) && !/^\d+$/.test(t));
        return sideWords.some((w) => transcriptLower.includes(w));
      });
      return sideHits.filter(Boolean).length >= 2;
    }
  }

  return true;
}

/**
 * Low-level LLM call shared by extraction and verification. Returns trimmed text
 * (with any <think> block stripped) or null on error/timeout. Honors AI_PROVIDER.
 * @param {string} prompt
 * @param {{maxTokens?: number, timeoutMs?: number}} [opts]
 * @returns {Promise<string|null>}
 */
async function callLLM(prompt, opts = {}) {
  const maxTokens = opts.maxTokens || 800;
  const timeoutMs = opts.timeoutMs || (parseInt(process.env.AI_EXTRACT_TIMEOUT_MS, 10) || 90000);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    logger.warn(`[Geocoding] AI request timed out after ${timeoutMs / 1000}s.`);
    controller.abort();
  }, timeoutMs);
  try {
    let text = '';
    if (AI_PROVIDER.toLowerCase() === 'openai') {
      if (!OPENAI_API_KEY) {
        logger.error('[Geocoding] AI_PROVIDER is openai but OPENAI_API_KEY is not configured!');
        return null;
      }
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENAI_API_KEY}` },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1,
          max_tokens: maxTokens,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`OpenAI API error! status: ${response.status}. Body: ${errorBody}`);
      }
      const result = await response.json();
      if (result.choices && result.choices.length > 0 && result.choices[0].message) {
        text = result.choices[0].message.content.trim();
      }
    } else {
      const response = await fetch(`${OLLAMA_URL}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: OLLAMA_MODEL,
          prompt,
          stream: false,
          think: false,
          options: { temperature: 0, top_p: 0.1, num_predict: maxTokens },
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Ollama API error! status: ${response.status}`);
      const result = await response.json();
      text = (result.response || '').trim();
    }

    // Strip reasoning-model <think> blocks (closed or truncated/open).
    text = text.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
    const openThink = text.search(/<think>/i);
    if (openThink >= 0) text = text.slice(0, openThink).trim();
    return text;
  } catch (error) {
    if (error.name === 'AbortError') {
      logger.error(`[Geocoding] AI request timed out: ${error.message}`);
    } else {
      logger.error(`[Geocoding] AI request failed: ${error.message}`);
    }
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Second-pass sanity check: ask the LLM whether the extracted address is really the
 * incident location described in the transcript. Defaults ON; disable with
 * AI_VERIFY_ADDRESS=false. On error/timeout it fails OPEN (keeps the address) so a
 * flaky AI never silently drops every plot.
 * @param {string} address - The normalized address we're about to geocode.
 * @param {string} transcript - The original transcript.
 * @returns {Promise<boolean>} - true if the address should be kept.
 */
async function verifyAddressWithLLM(address, transcript) {
  if (String(process.env.AI_VERIFY_ADDRESS || 'true').toLowerCase() === 'false') return true;

  // Verify only the street/place part. The trailing city/state was likely
  // auto-added to complete the address and usually isn't spoken in the
  // transcript, so including it would cause false rejections.
  const core = addressCorePart(address) || address;

  const prompt = `You are checking whether a street/place was correctly extracted from a first-responder dispatch transcript.

TRANSCRIPT:
"${transcript}"

EXTRACTED STREET/PLACE:
"${core}"

A city and state may have been added automatically to complete the address — IGNORE the city/state and judge only the street, intersection, or named place above.
Answer NO if any of these are true:
- The street/place name does NOT appear in the transcript (it was invented or hallucinated).
- It is actually a unit number, radio code, ETA/time, signal report, patient age, callsign, or other number — not a real location.
- The transcript contains no real street, intersection, or named place at all.
Answer YES if the transcript mentions this street, intersection, or named place (even loosely) as a location.

Respond with exactly one word: YES or NO.`;

  const answer = await callLLM(prompt, { maxTokens: 200 });
  if (answer === null) {
    logger.warn(`[Geocoding] Address verification unavailable (AI error/timeout); keeping "${address}".`);
    return true; // fail open
  }
  const verdict = answer.toUpperCase();
  const isYes = /\bYES\b/.test(verdict) && !/\bNO\b/.test(verdict);
  if (!isYes) {
    logger.info(`[Geocoding] Verification rejected "${address}" for transcript snippet: "${String(transcript).slice(0, 120)}" (LLM said: "${answer.slice(0, 40)}")`);
  } else {
    logger.info(`[Geocoding] Verification passed for "${address}".`);
  }
  return isYes;
}

// A request that failed for a passing reason (the AI server was busy, still
// loading its model, or out of reach) is made once more, so one bad moment
// no longer costs the call its place on the map.
const AI_REQUEST_FAILED = Symbol('AI request failed');
const AI_RETRY_DELAY_MS = 5000;
function isPassingAIError(error) {
  if (error.name === 'AbortError') return true; // no answer in time
  const status = /status: (\d{3})/.exec(String(error.message || ''));
  if (!status) return true; // network trouble
  const code = Number(status[1]);
  return code === 408 || code === 429 || code >= 500;
}

/**
 * Uses local LLM to extract and complete addresses from the full transcript. (remains the same)
 * @param {string} transcript - The full transcript text.
 * @param {string|null} town - The town the channel serves; null for a county-wide channel.
 * @returns {Promise<string|null>} - The extracted and completed address or null if not found.
 */
async function extractAddressWithLLM(transcript, town) {
  let result = await requestAddressFromLLM(transcript, town);
  if (result === AI_REQUEST_FAILED) {
    logger.warn(`[Geocoding] The AI address request failed; trying once more in ${AI_RETRY_DELAY_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, AI_RETRY_DELAY_MS));
    result = await requestAddressFromLLM(transcript, town);
  }
  return result === AI_REQUEST_FAILED ? null : result;
}

// One request. Returns the address, null for "none found", or AI_REQUEST_FAILED.
async function requestAddressFromLLM(transcript, town) {
  let timeoutId = null; // cleared when the request ends, however it ends
  try {
    const countiesString = TARGET_COUNTIES.join(', ');
    // What goes after the street when the transcript names no town: the
    // channel's town, or just the state. Never a guess: a wrong town sends the
    // lookup to a look-alike street there ("Maple Dr" -> "Maple Rd").
    const fill = town ? `, ${town}, ${GEOCODING_STATE}` : `, ${GEOCODING_STATE}`;
    const townRule = town
      ? `- If the transcript names no town, this channel serves ${town}: end with "${fill}".`
      : `- If the transcript names no town, do NOT guess one: end with the state only ("123 Main St${fill}").`;
    const commonPrompt = `You extract the incident LOCATION from a first-responder dispatch transcript.
The transcript mixes radio codes, unit numbers, call types, and chatter together with the address — ignore the codes and find the location of the incident.

What counts as a location: a street with a house number, an intersection of two streets, or a specific named place (mall, park, school, hospital, building).
What does NOT count: bare numbers, unit IDs (e.g. "ALS-742", "Engine 7"), call types, ETA/timing phrases, signal-strength numbers, or radio chatter with no street/place name.

Rules:
- Normalize spelled-out or hyphenated house numbers ("7-9-0-8 Cindy Lane" -> "7908 Cindy Lane").
- If a house number is present, output ONLY that one street (e.g. "7908 Cindy Lane"). Do NOT append the cross street.
- "Cross street X", "cross of X", or a second street listed after the main one is just a nearby reference — IGNORE it and keep only the street that has the house number.
- Use the "&" intersection format ONLY when there is NO house number and the location is genuinely described as the corner of two streets.
- Never invent a street that is not spoken in the transcript. Every street/place word in your answer MUST appear in the transcript.
- After the street, add the town the incident is in when the transcript names one, also inside an agency or unit name ("Village of X", "X Medic 52" and "X Engine 1" all mean the town X): "123 Main St, X, ${GEOCODING_STATE}".
${townRule}
- Never output a town and state alone.
- Coverage counties: ${countiesString}.
${TARGET_CITIES.length ? `- Towns in the coverage area (use these spellings): ${TARGET_CITIES.join(', ')}.` : ''}

Examples that are NOT locations (respond: No address found):
- "I made time for 723. 622." (timing/ETA numbers, no street)
- "Copy that, unit 5 responding, 10-4 received"
- "Reference 7-9-0-8" (digits alone, no street name follows)
- "723" or "723${fill}" (number without a street or place name)

Formatting:
- Full address: 123 Main St${fill}
- Block ("300 block of Maple Dr") -> 300 Maple Dr${fill}
- Intersection (no house number only): use "&" between the two streets -> Main St & Oak Ave${fill}
- Address WITH a house number plus a cross street -> keep only the numbered street. ("71003 Luttrell Lane, cross street Westchester Drive" -> 71003 Luttrell Lane${fill})

Respond with ONLY the location on one line (for example: 7908 Cindy Lane${fill}), or exactly: No address found
Do not wrap the answer in quotes and do not add any commentary.

Transcript (${town ? `from a ${town} dispatch channel` : 'from a county-wide dispatch channel'}):
"${transcript}"`;

    // Add AbortController for timeout
    const controller = new AbortController();
    const AI_TIMEOUT_MS = parseInt(process.env.AI_EXTRACT_TIMEOUT_MS, 10) || 90000; // room for a local model to load
    timeoutId = setTimeout(() => {
        logger.warn(`[Geocoding] AI request timed out after ${AI_TIMEOUT_MS / 1000}s for address extraction.`);
        controller.abort();
    }, AI_TIMEOUT_MS);

    let extractedAddress = '';

    if (AI_PROVIDER.toLowerCase() === 'openai') {
        if (!OPENAI_API_KEY) {
            logger.error("[Geocoding] FATAL: AI_PROVIDER is set to openai, but OPENAI_API_KEY is not configured!");
            return null;
        }
        logger.info(`[Geocoding] Extracting address with OpenAI model: ${OPENAI_MODEL}`);

        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${OPENAI_API_KEY}`
            },
            body: JSON.stringify({
                model: OPENAI_MODEL,
                messages: [{ role: 'user', content: commonPrompt }],
                temperature: 0.1, // Very low temp for extraction
                max_tokens: 50
            }),
            signal: controller.signal
        });

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`OpenAI API error! status: ${response.status}. Body: ${errorBody}`);
        }
        const result = await response.json();
        if (result.choices && result.choices.length > 0 && result.choices[0].message) {
            extractedAddress = result.choices[0].message.content.trim();
        }

    } else { // Default to Ollama
        logger.info(`[Geocoding] Extracting address with Ollama model: ${OLLAMA_MODEL}`);

        const response = await fetch(`${OLLAMA_URL}/api/generate`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            model: OLLAMA_MODEL,
            prompt: commonPrompt,
            stream: false,
            // Disable chain-of-thought for reasoning models (qwen3, deepseek-r1, …).
            // Address extraction is a simple task; thinking just adds 8-15s/call
            // (which blows the timeout) and is no more accurate. Unknown to older
            // Ollama builds, which harmlessly ignore the field.
            think: false,
            // Deterministic, low-creativity decoding for reliable extraction.
            // Without this, Ollama uses the model default (~0.8) and the same
            // transcript intermittently yields "No address found".
            options: { temperature: 0, top_p: 0.1, num_predict: 800 }
          }),
          signal: controller.signal
        });

        if (!response.ok) {
          throw new Error(`Ollama API error! status: ${response.status}`);
        }

        const result = await response.json();
        extractedAddress = result.response.trim();
    }
    
    clearTimeout(timeoutId);

    // --- ADDED: Remove <think> block (reasoning models: qwen3, deepseek-r1, …) ---
    // Some Ollama builds also return reasoning in a separate "thinking" field and
    // leave only the answer in "response"; in that case there's nothing to strip.
    const thinkBlockRegex = /<think>[\s\S]*?<\/think>\s*/gi;
    extractedAddress = extractedAddress.replace(thinkBlockRegex, '').trim();
    // If a think block was truncated (open tag, no close), drop everything after it.
    const openThink = extractedAddress.search(/<think>/i);
    if (openThink >= 0) extractedAddress = extractedAddress.slice(0, openThink).trim();
    // --- END ADDED ---

    // Strip surrounding quotes the model sometimes adds (e.g. "7908 Cindy Lane, ...")
    // and collapse to a single line; otherwise the literal quotes break geocoding.
    extractedAddress = extractedAddress.split('\n')[0].trim();
    extractedAddress = extractedAddress.replace(/^["'`]+|["'`]+$/g, '').trim();

    logger.info(`LLM Extracted Address: \"${extractedAddress}\"`);

    if (/^no address found\.?$/i.test(extractedAddress)) {
      return null;
    }

    // --- ADDED: Check for overly generic LLM response ---
    const trimmedLlmOutput = extractedAddress.trim();
    // A town (any known one) or the state on its own is not a location.
    const firstPart = trimmedLlmOutput.split(',')[0].trim();
    const isJustTownOrState = !firstPart
      || placeKey(firstPart) === placeKey(GEOCODING_STATE)
      || KNOWN_TOWNS.some((t) => placeKey(t) === placeKey(firstPart));

    if (isJustTownOrState) {
      logger.info(`LLM returned a generic city/state or just city: "${trimmedLlmOutput}". Treating as no address found.`);
      return null;
    }
    // --- END ADDED ---

    return extractedAddress;
  } catch (error) {
    clearTimeout(timeoutId);
    // Check specifically for AbortError (timeout)
    if (error.name === 'AbortError') {
         logger.error(`[Geocoding] AI request timed out during address extraction: ${error.message}`);
         return AI_REQUEST_FAILED;
    }
    logger.error(`Error extracting address with LLM: ${error.message}`);
    return isPassingAIError(error) ? AI_REQUEST_FAILED : null;
  }
}

/**
 * Geocode an extracted address with the configured provider and keep it only
 * if it is specific enough and inside the target counties/cities.
 * @param {string} address - The address query string.
 * @param {{ transcript?: string }} [opts] - The call's transcript, to tell a town
 *   the call names from one only filled in for the channel.
 * @returns {Promise<{ lat: number, lng: number, formatted_address: string, county: string } | null>}
 */
async function geocodeAddress(address, { transcript, talkGroupId, systemName } = {}) {
  if (!address || address.trim() === '') {
    logger.info('No address provided for geocoding.');
    return null;
  }

  // A call from a radio channel: the town comes from the call and its
  // channel (townsToTry), tried in order, not from the model's answer.
  if (geocodingProvider === 'free' && transcript != null && talkGroupId != null) {
    const { street, city } = geo.splitAddress(address);
    const { towns, strong } = townsToTry(transcript, channelTownOf(talkGroupId, systemName), city);
    if (city && !towns.some((t) => placeKey(t) === placeKey(city))) {
      logger.info(`[Geocoding] Ignoring the model's town "${city}": the call does not say it and it is not the channel's.`);
    }
    if (towns.length) logger.info(`[Geocoding] "${street}": towns to try, in order: ${towns.join(', ')}`);
    const inTown = (town, opts) => geocodeAddressFree(`${street}, ${town}, ${GEOCODING_STATE}`, { transcript, townBinding: true, ...opts });
    try {
      // The house number (or corner) itself, found in any of the towns, beats
      // only the street in an earlier one.
      const exact = geo.classifyAddress(address) !== 'place';
      if (exact) {
        for (const town of towns) {
          const hit = await inTown(town, { exactOnly: true });
          if (hit) return hit;
        }
      }
      for (const town of towns) {
        const hit = await inTown(town, { skipExact: exact });
        if (hit) return hit;
      }
      if (!strong) return await geocodeAddressFree(`${street}, ${GEOCODING_STATE}`, { transcript });
      logger.warn(`[Geocoding] "${street}": no match in ${towns.join(' or ')}; not looking in other towns.`);
      return null;
    } catch (error) {
      logger.error(`Error geocoding "${address}" (${geocodingProvider}): ${error.message}`);
      return null;
    }
  }

  try {
    if (geocodingProvider === 'google') {
      if (!GOOGLE_MAPS_API_KEY || !geo.takePaidBudget(process.env)) return null;
      return await geocodeAddressWithGoogleMaps(address);
    }
    if (geocodingProvider === 'locationiq') {
      const hits = await geo.locationiqSearch(address, process.env, { limit: 1 });
      if (!hits.length) {
        logger.warn(`LocationIQ returned no results for address: "${address}"`);
        return null;
      }
      return acceptOsmResult(hits[0]);
    }
    return await geocodeAddressFree(address, { transcript });
  } catch (error) {
    logger.error(`Error geocoding "${address}" (${geocodingProvider}): ${error.message}`);
    return null;
  }
}

/** "Elm County" stays; a bare "Elm" becomes "Elm County" for a search. */
const countyLabel = (c) => (/\b(county|parish|borough)\b/i.test(c) ? c : `${c} County`);

/**
 * Free path: house-number addresses go to the US Census Geocoder, intersections
 * are solved from OpenStreetMap road data, and everything else (or anything
 * those miss) goes to OpenStreetMap Nominatim.
 *
 * The town on the address is either one the call names or only the channel's
 * town (see extractAddress). A named town is binding: a result elsewhere is
 * dropped. The channel's town is a hint: if nothing matches there, the street
 * is tried across the coverage area, where a house-number match must be the
 * very same street and a place found in two towns is too unsure to plot.
 * Census matches loosely, so its street type must agree either way: given
 * "4141 Maple Dr, Riverton" it returns "4141 Maple Rd, Riverton".
 */
async function geocodeAddressFree(address, { transcript, townBinding = false, exactOnly = false, skipExact = false } = {}) {
  const { street, city: town } = geo.splitAddress(address);
  // No transcript (an address typed in by hand): the town is binding.
  const townIsNamed = !!town && (transcript == null || townBinding || townSaidIn(town, transcript));
  const asked = geo.streetKey(street);

  // Is this lookup result the place that was asked for?
  const fits = (hit) => {
    const inTown = !!town && resultInTown(hit, town);
    if (hit.street) { // Census says which street it matched
      const got = geo.streetKey(hit.street);
      // A route must be the same route ("Hwy M" is not "Hwy G"); a street,
      // the same street type and direction ("W Main St" is not "E Main St").
      if (asked.route || got.route) {
        if (asked.route !== got.route) return false;
      } else if (asked.suffix && got.suffix && asked.suffix !== got.suffix) return false;
      if (asked.dir && got.dir && asked.dir !== got.dir) return false;
      // Census also matches loosely by name ("151 S Grand" -> "151 South St").
      if (!similarStreetName(asked.name, got.name)) return false;
      if (inTown) return true;
      return !townIsNamed && !!asked.name && asked.name === got.name;
    }
    // OpenStreetMap: a route address must land on that route.
    if (asked.route && hit.road && geo.streetKey(hit.road).route !== asked.route) return false;
    // A street asked for must be that street, not a place whose name only
    // shares a word ("460 East Riverton" is not "Riverton East Running Track").
    if (!asked.route && (kind === 'address' || (kind === 'place' && asked.suffix))) {
      if (!hit.road) return kind !== 'address';
      const got = geo.streetKey(hit.road);
      if (!similarStreetName(asked.name, got.name)) return false;
      if (asked.dir && got.dir && asked.dir !== got.dir) return false;
    }
    return inTown || !townIsNamed;
  };
  const tryLookup = async (what, fn) => {
    try { return await fn(); } catch (e) {
      logger.warn(`[Geocoding] ${what} lookup failed for "${address}": ${e.message}`);
      return null;
    }
  };

  const kind = geo.classifyAddress(address);
  const statewide = `${street}, ${GEOCODING_STATE}`;
  // exactOnly: the house number or corner, nothing looser. skipExact: that
  // was already tried, go straight to OpenStreetMap.
  if (skipExact) {
    // (falls through to OpenStreetMap below)
  } else if (kind === 'address') {
    for (const q of town ? [address, statewide] : [address]) {
      const hit = await tryLookup('Census', () => geo.censusAddress(q));
      if (hit && fits(hit) && inCoverage(hit)) return applyAreaFilters(hit);
    }
    // A house number on a route (county or state highway). Unless the call
    // names the town, OpenStreetMap's stretch of the route would be a guess.
    if (asked.route) {
      const hit = await houseOnRoute(street, town, fits, tryLookup);
      if (hit) return applyAreaFilters(hit);
      if (!townIsNamed) {
        logger.warn(`[Geocoding] "${street}": no single match along that route; not plotting a guess.`);
        return null;
      }
    }
  } else if (kind === 'intersection') {
    const hit = await tryLookup('intersection', () => geo.intersection(address, process.env));
    if (hit && fits(hit) && inCoverage(hit)) return applyAreaFilters(hit);
  }
  if (exactOnly) return null;

  // OpenStreetMap: as asked (when a town was given), then across the area.
  // A house number on a town's own channel stays in that town: across the
  // county it only finds the same street name somewhere else.
  const areaWide = TARGET_COUNTIES.length && TARGET_COUNTIES.length <= 3
    ? TARGET_COUNTIES.map((c) => `, ${countyLabel(c)}, ${GEOCODING_STATE}`)
    : [`, ${GEOCODING_STATE}`];
  const queries = [];
  if (town) queries.push({ q: address });
  if (!(town && !townIsNamed && kind === 'address')) {
    for (const area of areaWide) queries.push({ q: `${street}${area}`, area });
  }
  for (const { q, area } of queries) {
    const results = await tryLookup('OpenStreetMap', () => geo.nominatimSearch(q, process.env, { limit: 5 }));
    const found = (results || []).filter((r) => isSpecificOsmResult(r) && fits(r) && inCoverage(r));
    if (!found.length) continue;
    const named = town ? found.filter((r) => resultInTown(r, town)) : [];
    if (named.length) return applyAreaFilters(named[0]);
    const towns = new Set(found.map((r) => placeKey(r.city) || String(r.county || '')));
    if (towns.size > 1) {
      logger.warn(`[Geocoding] "${street}" matches places in ${towns.size} towns; not plotting a guess.`);
      continue;
    }
    // A house number with no town: only if the street exists in one town
    // ("412 Elm St" could be any of several Elm Streets).
    if (area && kind === 'address' && !townIsNamed && await streetInSeveralTowns(street, area)) {
      logger.warn(`[Geocoding] "${street}" with no town: that street is in several towns; not plotting a guess.`);
      continue;
    }
    return applyAreaFilters(found[0]);
  }
  logger.warn(`[Geocoding] No match in the coverage area for "${address}"`);
  return null;
}

/**
 * A house number on a route ("5140 County Hwy M") with no match in the
 * call's town. One route name is used all over the state, so take every
 * statewide Census match on the same route in the coverage area, and keep it
 * only if there is one (or one in the call's town).
 */
async function houseOnRoute(street, town, fits, tryLookup) {
  const all = await tryLookup('Census', () => geo.censusAddressAll(`${street}, ${GEOCODING_STATE}`));
  const hits = [];
  for (const hit of all || []) {
    if (fits(hit) && inCoverage(hit) && !hits.some((h) => h.formatted_address === hit.formatted_address)) hits.push(hit);
  }
  if (town) {
    const inTown = hits.filter((h) => resultInTown(h, town));
    if (inTown.length === 1) return inTown[0];
  }
  return hits.length === 1 ? hits[0] : null;
}

/** True when OpenStreetMap has a street of this name in more than one town of the area. */
async function streetInSeveralTowns(street, area) {
  const asked = geo.streetKey(street);
  const bare = street.replace(/^\d+[a-z]?\s+/i, '');
  let results = [];
  try {
    results = await geo.nominatimSearch(`${bare}${area}`, process.env, { limit: 10 });
  } catch (_) {
    return true; // can't tell: don't guess
  }
  const towns = new Set(results
    .filter((r) => r.osmClass === 'highway' && inCoverage(r))
    .filter((r) => {
      const got = geo.streetKey(r.road || String(r.formatted_address || '').split(',')[0]);
      return got.name === asked.name && (!asked.suffix || !got.suffix || got.suffix === asked.suffix);
    })
    .map((r) => placeKey(r.city) || String(r.county || '')));
  return towns.size > 1;
}

/** A street, highway or specific place: not just a town, county or ZIP. */
function isSpecificOsmResult(result) {
  const { lat, lng, formatted_address: displayName, osmType, osmClass, road } = result;
  if (isNaN(lat) || isNaN(lng) || !displayName) return false;
  const isCityAdminType = ['city', 'town', 'village', 'municipality', 'administrative', 'county', 'state', 'postcode'].includes(osmType);
  const isHighwayOrIntersection = (osmClass === 'highway' || osmType === 'intersection');
  const isSpecificPlace = (osmClass === 'place' && !isCityAdminType) || (!!osmClass && !['place', 'boundary'].includes(osmClass) && !isCityAdminType);
  return !!road || isSpecificPlace || isHighwayOrIntersection;
}

/** Inside the target counties and (if a list is set) target cities. Quiet. */
function inCoverage(result) {
  if (TARGET_COUNTY_SET.size && (!result.county || !isTargetCounty(result.county))) return false;
  return !TARGET_CITY_SET.size || resultTowns(result).some(isTargetCity);
}

/** Every town name a result carries (municipality, town, mailing city…). */
function resultTowns(result) {
  return result.towns && result.towns.length ? result.towns : [result.city];
}

/**
 * Nominatim-style result (OpenStreetMap or LocationIQ): require a street or a
 * specific place, then apply the county/city filters.
 */
function acceptOsmResult(result) {
  const { lat, lng, formatted_address: displayName, osmType, osmClass } = result;
  if (isNaN(lat) || isNaN(lng) || !displayName) {
    logger.warn('Geocoder response missing lat/lon/display name.');
    return null;
  }
  if (!isSpecificOsmResult(result)) {
    logger.info(`[Filter Action] Skipping result lacking road info and not a specific place/highway (Type: ${osmType}, Class: ${osmClass}): "${displayName}"`);
    return null;
  }

  return applyAreaFilters(result);
}

/** Keep only results inside the target counties (and target cities, if set). */
function applyAreaFilters(result) {
  const { lat, lng, formatted_address: displayName, county } = result;
  const city = resultTowns(result).find(isTargetCity) || result.city;

  // Normalized match: case-insensitive and ignores the "County"/"Parish" suffix.
  if (TARGET_COUNTY_SET.size && (!county || !isTargetCounty(county))) {
    const countiesList = TARGET_COUNTIES.join(' or ');
    if (!county) {
      logger.warn(`[Filter Action] "${displayName}" has no county information. Cannot verify target county.`);
    } else {
      logger.warn(`[Filter Action] "${displayName}" is in "${county}", not within target counties: ${countiesList}.`);
    }
    return null;
  }

  if (TARGET_CITY_SET.size && !isTargetCity(city)) {
    logger.warn(`[Filter Action] "${displayName}" is in target county but city "${city || 'unknown'}" is not in TARGET_CITIES_LIST. Skipping (won't plot).`);
    return null;
  }

  logger.info(`Geocoded Address: "${displayName}" with coordinates (${lat}, ${lng}) in ${county || 'unknown county'}`);
  return { lat, lng, formatted_address: displayName, county };
}

async function geocodeAddressWithGoogleMaps(address) {
  const endpoint = `https://maps.googleapis.com/maps/api/geocode/json`;
  
  const params = new URLSearchParams({
    address: address,
    key: GOOGLE_MAPS_API_KEY,
    components: `country:${process.env.GEOCODING_COUNTRY}|administrative_area:${process.env.GEOCODING_STATE}`
  });

  try {
    const response = await fetch(`${endpoint}?${params.toString()}`);
    if (!response.ok) {
      logger.error(`Geocoding API error: ${response.status} ${response.statusText}`);
      return null;
    }

    const data = await response.json();

    if (data.status !== 'OK' || !data.results || data.results.length === 0) {
      logger.warn(`Geocoding API returned status: ${data.status} for address: "${address}"`);
      return null;
    }
    
    // Find the most specific result (preferring street_address over locality)
    const preferredTypes = ['street_address', 'premise', 'subpremise', 'route', 'intersection', 'establishment', 'point_of_interest'];
    let bestResult = null;
    
    // First try to find results with preferred types
    for (const type of preferredTypes) {
      const matchingResult = data.results.find(r => r.types.includes(type));
      if (matchingResult) {
        bestResult = matchingResult;
        break;
      }
    }
    
    // If no preferred type found, use the first result
    const result = bestResult || data.results[0];
    const { lat, lng } = result.geometry.location;
    const formatted_address = result.formatted_address;
    const resultTypes = result.types;

    // Skip generic city-level results
    if (formatted_address.match(new RegExp(`^${process.env.GEOCODING_CITY}, ${process.env.GEOCODING_STATE} \\d{5}, USA$`))) {
      logger.info(`Skipping city-level result for ${process.env.GEOCODING_CITY}: "${formatted_address}"`);
      return null;
    }

    // Skip only generic city-level results while keeping useful partial matches
    if (resultTypes.includes('locality') && resultTypes.length <= 3 && !formatted_address.includes('Caravan')) {
      logger.info(`Skipping city-level result: "${formatted_address}"`);
      return null;
    }
    
    // Check for county-level results
    if (TARGET_COUNTIES.some(county => formatted_address === `${county}, ${process.env.GEOCODING_STATE}, USA`) || 
        (resultTypes.includes('administrative_area_level_2') && resultTypes.length <= 3)) {
      logger.info(`Skipping county-level result: "${formatted_address}"`);
      return null;
    }

    // Verify that the result is in one of the target counties (normalized match).
    const countyComponent = result.address_components.find(component =>
      component.types.includes('administrative_area_level_2')
    );
    const county = countyComponent ? countyComponent.long_name : null;

    if (!county || !isTargetCounty(county)) {
      const countiesList = TARGET_COUNTIES.join(' or ');
      logger.warn(`Geocoded address "${formatted_address}" (county: ${county || 'unknown'}) is not within ${countiesList}.`);
      return null;
    }

    // Target City Filtering (only when a TARGET_CITIES_LIST is configured).
    if (TARGET_CITY_SET.size) {
      const localityComponent = result.address_components.find(component =>
        component.types.includes('locality') || component.types.includes('sublocality')
        || component.types.includes('administrative_area_level_3')
      );
      const cityName = localityComponent ? localityComponent.long_name : '';
      if (!isTargetCity(cityName)) {
        logger.warn(`Address "${formatted_address}" is in target county but city "${cityName || 'unknown'}" is not in TARGET_CITIES_LIST. Skipping (won't plot).`);
        return null;
      }
    }

    logger.info(`Geocoded Address: "${formatted_address}" with coordinates (${lat}, ${lng}) in ${county}`);
    return { lat, lng, formatted_address, county };
  } catch (error) {
    logger.error(`Error geocoding address "${address}": ${error.message}`);
    return null;
  }
}


/**
 * Hyperlinks an address within the transcript text using coordinates.
 * @param {string} transcript - The transcript text.
 * @param {string} address - The address text to find and replace.
 * @param {number} lat - Latitude.
 * @param {number} lng - Longitude.
 * @returns {string} - Transcription with hyperlinked address.
 */
function hyperlinkAddress(transcript, address, lat, lng) {
  // Use a generic Google Maps URL with coordinates for the link
  if (!address || address.trim() === '' || lat === null || lng === null) {
    return transcript;
  }

  const encodedCoords = `${lat},${lng}`;
  // Link to Google Maps centered on the coordinates
  const mapUrl = `https://www.google.com/maps/search/?api=1&query=${encodedCoords}`;

  try {
      // Use a global, case-insensitive regex to replace all instances of the plain address text
      // Escape special regex characters in the address string
      const escapedAddress = escapeRegExp(address);
      const regex = new RegExp(`\\b${escapedAddress}\\b`, 'gi');
      // Replace with Markdown link using the coordinate-based URL
      return transcript.replace(regex, `[${address}](${mapUrl})`);
  } catch (e) {
      logger.error(`Error creating regex for hyperlinking address "${address}": ${e.message}`);
      return transcript; // Return original transcript if regex fails
  }
}


/**
 * Extracts potential addresses from a transcript using local LLM. (remains the same)
 * @param {string} transcript - The transcript text.
 * @param {string} talkGroupId - The talk group ID associated with the transcript.
 * @param {string} [systemName] - Radio system label (disambiguates overlapping ids).
 * @returns {Promise<string|null>} - Extracted and completed addresses or null if none are found.
 */
async function extractAddress(transcript, talkGroupId, systemName) {
  // Pull per-talkgroup context (county from the imported talk_groups table),
  // preferring the system-scoped entry so overlapping ids resolve correctly.
  const sysKey = String(systemName || '').trim().toLowerCase();
  const meta = (sysKey && TALK_GROUP_META[`${sysKey}:${talkGroupId}`]) || TALK_GROUP_META[talkGroupId] || {};
  const legacyTown = TALK_GROUPS[talkGroupId]; // explicit TALK_GROUP_<id> env override (rare)

  const descriptiveTownForLog = meta.county
    ? `${meta.county}, ${GEOCODING_STATE}`
    : (legacyTown || `${TARGET_COUNTIES.join(' or ')}, ${GEOCODING_STATE}`);
  logger.info(`Extracting address for talk group ID: ${talkGroupId} (${descriptiveTownForLog})`);

  // Town used by the LLM to complete an address when the transcript names
  // none: the town the channel serves. A county-wide channel gets no town
  // rather than GEOCODING_CITY: a guessed town sends the lookup to a
  // look-alike street there. (geocodeAddress decides the town again.)
  const townForLLMPrompt = channelTownOf(talkGroupId, systemName);

  let extractedAddress = await extractAddressWithLLM(transcript, townForLLMPrompt);

  if (!extractedAddress) {
    return null;
  }

  // Clean up potentially messy LLM responses (remains the same)
  extractedAddress = extractedAddress
    .replace(/\([^)]*\)/g, '')
    .replace(/Note:.*$/i, '')
    .replace(/,?\s*Town Not Specified/gi, '')
    .trim();

  if (extractedAddress.split(',').length > 3 || extractedAddress.includes('\n')) {
    const firstLine = extractedAddress.split('\n')[0].trim();
    const firstPart = extractedAddress.split(',').slice(0, 3).join(',').trim();
    extractedAddress = firstLine.length < firstPart.length ? firstLine : firstPart;
    logger.warn(`Fixed malformed address response from LLM: "${extractedAddress}"`);
  }

  extractedAddress = extractedAddress.replace(/(?<=\d),(?=\d)/g, '');
  extractedAddress = extractedAddress.replace(/(?<=\d)-(?=\d)/g, '');
  extractedAddress = extractedAddress
    .replace(/\bAvenue\b/gi, 'Ave')
    .replace(/\bRoad\b/gi, 'Rd')
    .replace(/\bStreet\b/gi, 'St')
    .replace(/\bDrive\b/gi, 'Dr')
    .replace(/\bBoulevard\b/gi, 'Blvd')
    .replace(/\bLane\b/gi, 'Ln')
    .replace(/\bPlace\b/gi, 'Pl')
    .replace(/\bParkway\b/gi, 'Pkwy')
    .replace(/\bHighway\b/gi, 'Hwy');

  if (!extractedAddress.includes(GEOCODING_STATE)) {
    extractedAddress += `, ${GEOCODING_STATE}`;
  }
  extractedAddress = extractedAddress.trim();

  if (!looksLikePlausibleAddress(extractedAddress)) {
    logger.info(`Rejected implausible LLM address (no street/place structure): "${extractedAddress}"`);
    return null;
  }
  if (!addressAnchoredInTranscript(extractedAddress, transcript)) {
    logger.info(`Rejected LLM address not anchored in transcript (possible hallucination): "${extractedAddress}"`);
    return null;
  }

  // Second-pass LLM sanity check (does this address actually make sense for the
  // transcript?). Catches subtle mistakes the structural checks above can't.
  const verified = await verifyAddressWithLLM(extractedAddress, transcript);
  if (!verified) {
    return null;
  }

  // LLM extraction log moved inside extractAddressWithLLM
  // logger.info(`Extracted Address for ID ${talkGroupId}: ${extractedAddress}`);
  return extractedAddress;
}


/**
 * Processes a transcript to extract and geocode addresses.
 * Note: Now relies on the updated geocodeAddress and hyperlinkAddress.
 * @param {string} transcript - The transcript text.
 * @param {string} talkGroupId - The talk group ID associated with the transcript.
 * @returns {Promise<{ geocodedResult: { lat: number, lng: number, formatted_address: string, county: string }, linkedTranscript: string } | null>} - Geocoded data and updated transcript or null.
 */
async function processTranscriptAndLink(transcript, talkGroupId) {
  // Verify the AI backend is reachable (only relevant for local Ollama).
  if (AI_PROVIDER.toLowerCase() === 'ollama') {
    try {
      const response = await fetch(`${OLLAMA_URL}/api/version`);
      if (!response.ok) {
        logger.error('Ollama server is not responding properly');
        return null;
      }
    } catch (error) {
      logger.error(`Ollama server connection error: ${error.message}. Make sure Ollama is running at ${OLLAMA_URL}`);
      return null;
    }
  }

  const extractedAddress = await extractAddress(transcript, talkGroupId);

  if (!extractedAddress) {
    logger.info('No valid address extracted from transcript.');
    return null; // Return null if no address extracted
  }

  // Geocode the single extracted address
  const geocodeResult = await geocodeAddress(extractedAddress, { transcript, talkGroupId });

  if (geocodeResult) {
    // Hyperlink the address in the original transcript using the geocoded coordinates
    const linkedTranscript = hyperlinkAddress(transcript, geocodeResult.formatted_address, geocodeResult.lat, geocodeResult.lng);
    return { geocodedResult: geocodeResult, linkedTranscript: linkedTranscript };
  } else {
    logger.warn(`Failed to geocode extracted address: "${extractedAddress}"`);
    return null; // Return null if geocoding failed
  }
}


module.exports = {
  extractAddress,
  geocodeAddress,
  hyperlinkAddress, // Note: Signature changed slightly if used directly
  processTranscriptAndLink, // Renamed for clarity, returns linked text now
  processTranscript: processTranscriptAndLink, // Alias for backward compatibility
  loadTalkGroups
};