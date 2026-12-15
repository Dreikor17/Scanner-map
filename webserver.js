// webserver.js - Web interface for viewing and managing calls with optional authentication

require('dotenv').config();

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const http = require('http');
const socketIo = require('socket.io');
const crypto = require('crypto');
const fetch = require('node-fetch');
const fs = require('fs');

// --- Modernized shared modules ---
const { applyBaseSecurity, apiLimiter } = require('./src/security/middleware');
const { createStorage } = require('./src/storage');
const { mountSetup } = require('./src/setup/routes');
const { runMigrations, addColumnIfMissing } = require('./src/db/migrations');
const { setUpConnection } = require('./src/db/pragmas');
const incidents = require('./src/incidents');
const { getPublicBaseUrl } = require('./src/utils/publicUrl');
const geo = require('./src/geo/providers');

const logsDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

// Environment variables
const {
  WEBSERVER_PORT,
  WEBSERVER_PASSWORD,
  ENABLE_AUTH, // New environment variable for toggling authentication
  SESSION_DURATION_DAYS = "7", // Default 7 days if not specified
  MAX_SESSIONS_PER_USER = "5", // Default 5 sessions if not specified
  // --- NEW: Storage Env Vars ---
  STORAGE_MODE = 'local', // Default to local if not set
  // --- NEW: AI Provider Env Vars ---
  AI_PROVIDER = 'ollama', // Can be 'ollama' or 'openai'
  OPENAI_API_KEY,
  OPENAI_MODEL = 'gpt-4o-mini', // A good, fast, and cheap model for this task
  OLLAMA_URL = 'http://localhost:11434',
  OLLAMA_MODEL = 'llama3.1:8b'
} = process.env;

// Validate required environment variables. PUBLIC_DOMAIN is optional — when
// unset, getPublicBaseUrl() derives http://localhost:<WEBSERVER_PORT>, which is
// correct for local use (set PUBLIC_DOMAIN only for remote/public access).
const requiredVars = ['WEBSERVER_PORT'];
const missingVars = requiredVars.filter(varName => !process.env[varName]);

if (missingVars.length > 0) {
  console.error(`ERROR: Missing required environment variables: ${missingVars.join(', ')}`);
  process.exit(1);
}

console.log(`[Webserver] Geocoding provider: ${geo.providerName(process.env)}`);

const app = express();
app.set('trust proxy', 1);
applyBaseSecurity(app); // helmet + compression
app.use(express.json()); // parse JSON bodies
app.use('/api/', apiLimiter);

// --- Changes only from this site's own pages ---
// The browser keeps the login and sends it by itself, so without this a page
// on any other site could make a signed-in admin's browser post here (a form
// that deletes every talkgroup, say). Browsers say where a request comes
// from (Sec-Fetch-Site; older ones only Origin), and a change from anywhere
// else is refused. Requests with neither (scripts, curl) are not from a
// page in a browser.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const site = req.get('sec-fetch-site');
  let foreign = false;
  if (site) {
    foreign = site !== 'same-origin' && site !== 'none';
  } else if (req.get('origin')) {
    try {
      const from = new URL(req.get('origin')).host;
      foreign = from !== req.get('host') && from !== req.get('x-forwarded-host');
    } catch (_) {
      foreign = true; // "null": a sandboxed or local page
    }
  }
  if (foreign) return res.status(403).json({ error: "Changes are accepted only from this site's own pages." });
  return next();
});

// --- Login gate ---
// There is always an admin account (user "admin", password WEBSERVER_PASSWORD,
// set during setup). Settings and every change need it. ENABLE_AUTH only
// decides whether *viewing* needs a login as well:
//   true  the map and its API, the live feed, call audio (ids are sequential,
//         so open audio would let anyone download every call) and the address
//         search need the admin or a view-only account;
//   false the map is public. A login the browser already sends (after the
//         admin signed in at /settings) is still recognised, for the admin tools.
// Only the health check stays open, for Docker. PROTECT_AUDIO=false lets anyone
// with a link play call audio.
const audioIsPublic = String(process.env.PROTECT_AUDIO || '').toLowerCase() === 'false';
// /admin is how the admin signs in on a public map (there is no button for it).
const ADMIN_PATHS = /^\/(admin|settings|setup|api\/setup)(\/|$)/;

// "Log out" leaves this cookie behind, because the browser keeps re-sending the
// login it was given until it closes. While the cookie is there, that login is
// ignored: a page that needs a login asks for it again (and drops the cookie, so
// the login typed next is accepted), and the public map treats the browser as a
// visitor.
const SIGNED_OUT_COOKIE = 'scanner_map_signed_out';
const isSignedOut = (req) => /(?:^|;\s*)scanner_map_signed_out=1(?:;|$)/.test(req.headers.cookie || '');
const clearSignedOut = (res) => res.append('Set-Cookie', `${SIGNED_OUT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`);

app.use((req, res, next) => {
  if (req.path === '/api/health') return next();
  // The icon needs no login: Unraid's Docker tab shows it, and a browser fetches it
  // alongside a "sign in again" page (with the old login still attached).
  if (req.path === '/favicon.ico') return next();
  if (audioIsPublic && req.path.startsWith('/audio/')) return next();
  const needsLogin = authEnabled || ADMIN_PATHS.test(req.path);
  if (accountsEnabled && isSignedOut(req)) {
    const auth = req.headers.authorization || '';
    if (/^Basic /i.test(auth)) {
      if (needsLogin) {
        clearSignedOut(res);
        res.set('WWW-Authenticate', 'Basic realm="Scanner Map", charset="UTF-8"');
        return res.status(401).send('Signed out. Sign in again to continue.');
      }
      delete req.headers.authorization; // public map: a visitor until they sign in again
    } else if (!auth && needsLogin) {
      clearSignedOut(res); // nothing remembered: the login asked for next is a fresh sign-in
    }
  }
  // Too many wrong logins from this address (see "Limit on password guesses").
  const basicLogin = String(req.headers.authorization || '').startsWith('Basic ') ? req.headers.authorization : null;
  const refusedFor = accountsEnabled ? loginRefusedFor(req.ip, basicLogin) : 0;
  if (refusedFor) {
    if (needsLogin) {
      res.set('Retry-After', String(refusedFor));
      return res.status(429).send(`Too many wrong sign-in attempts from this address. Try again in ${Math.ceil(refusedFor / 60)} min.`);
    }
    delete req.headers.authorization; // public map: a visitor, and nothing further down checks the guess
  }
  if (needsLogin) return basicAuth(req, res, next);
  return optionalAuth(req, res, next);
});

// --- Setup wizard (also available after first run, e.g. to reconfigure) ---
// Settings are admin-only: every other account can only view the map. Until an
// admin password exists (first run) there is no one to ask, so they stay open.
app.use('/api/setup', (req, res, next) => requireAdmin(req, res, next));
mountSetup(app, { getDb: () => db });
app.use('/setup', express.static(path.join(__dirname, 'public', 'setup')));
app.get('/setup', (req, res) => res.sendFile(path.join(__dirname, 'public', 'setup', 'index.html')));

// --- Live Settings page (reuses the /api/setup/* endpoints) ---
app.use('/settings', express.static(path.join(__dirname, 'public', 'settings')));
app.get('/settings', (req, res) => res.sendFile(path.join(__dirname, 'public', 'settings', 'index.html')));
// Sign in: the login gate has already asked for the admin login (ADMIN_PATHS), so
// go to the map, which now shows the admin tools. The browser keeps the login for
// the whole site because /admin sits at the top level.
app.get('/admin', (req, res) => res.redirect('/'));

// --- Map defaults (center/zoom) so auto-located setups recenter the map ---
app.get('/api/config/map', (req, res) => {
  const lat = parseFloat(process.env.MAP_CENTER_LAT);
  const lon = parseFloat(process.env.MAP_CENTER_LON);
  const zoom = parseInt(process.env.MAP_DEFAULT_ZOOM, 10);
  // Reject out-of-range and 0,0 "null island" so a bad value never breaks the map.
  const valid = Number.isFinite(lat) && Number.isFinite(lon) &&
    lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 &&
    !(Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001);
  res.json({
    center: valid ? [lat, lon] : null,
    zoom: Number.isFinite(zoom) ? zoom : null,
    timezone: process.env.TIMEZONE || null,
  });
});

// --- Geocoding (keys stay server-side; the browser only talks to these routes) ---
app.get('/api/config/geocoding', (req, res) => {
  res.json({ provider: geo.providerName(process.env) });
});

// Address search and reverse lookup for the admin's marker tools (Enter
// Address, and the log of a moved or deleted marker). Admin only: each
// lookup uses the geocoding provider's daily budget (or the free services'
// one-per-second queue), which visitors could otherwise use up.
app.get('/api/geocode/search', requireAdmin, async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  if (q.length < 3) return res.json({ results: [] });
  const lat = parseFloat(req.query.lat);
  const lon = parseFloat(req.query.lon);
  const near = Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : undefined;
  try {
    const hits = await geo.search(q, process.env, { near });
    res.json({
      results: hits.map((h) => ({ label: h.formatted_address, lat: h.lat, lon: h.lng })),
    });
  } catch (e) {
    res.status(502).json({ results: [], error: e.message });
  }
});

app.get('/api/geocode/reverse', requireAdmin, async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lon = parseFloat(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'lat and lon required' });
  try {
    const hit = await geo.reverse(lat, lon, process.env);
    res.json({ label: hit ? hit.formatted_address : null });
  } catch (e) {
    res.status(502).json({ label: null, error: e.message });
  }
});

// Add endpoint to check if current user is admin
// authEnabled here means "accounts exist, admin tools need the admin";
// publicMap says whether viewing needs a login.
app.get('/api/auth/is-admin', async (req, res) => {
  if (!accountsEnabled) {
    // No admin password yet: the admin tools work from the local network
    // only (requireAdmin), so only there does the map offer them.
    return res.json({ isAdmin: isLocalAddress(req.ip), authEnabled: false, publicMap: true });
  }

  const adminStatus = await isAdminRequest(req);
  res.json({ isAdmin: adminStatus, authEnabled: true, publicMap: !authEnabled });
});

// Log out: end this browser's session and leave the signed-out cookie (see the
// login gate above), so the login the browser still remembers stops working.
app.post('/api/auth/logout', async (req, res) => {
  if (accountsEnabled) {
    try {
      if (req.session && req.session.token) {
        await dbRunP('DELETE FROM sessions WHERE token = ?', [req.session.token]);
      }
      const bearer = /^Bearer (\S+)/i.exec(req.headers.authorization || '');
      if (bearer) await dbRunP('DELETE FROM sessions WHERE token = ?', [bearer[1]]);
      if (req.user) {
        await dbRunP(
          'DELETE FROM sessions WHERE user_id = ? AND ip_address IS ? AND user_agent IS ?',
          [req.user.id, req.ip || null, req.get('user-agent') || null]
        );
      }
    } catch (err) {
      console.error('[Auth] Logout:', err.message);
    }
  }
  res.append('Set-Cookie', `${SIGNED_OUT_COOKIE}=1; Path=/; HttpOnly; SameSite=Lax`);
  res.json({ ok: true });
});

// --- Storage backend (local | s3 | r2 | b2 | minio | db) ---
let storage = null;
try {
  storage = createStorage(process.env); // null when STORAGE_MODE=db (legacy SQLite blobs)
  console.log(`[Webserver] Storage mode: ${STORAGE_MODE}${storage ? ` (${storage.type})` : ' (sqlite blob)'}`);
} catch (e) {
  console.error(`[Webserver] Storage init failed: ${e.message}. Falling back to local.`);
  storage = createStorage({ STORAGE_MODE: 'local' });
}

// accountsEnabled: an admin password is set, so the admin account exists and
// guards Settings and every change. authEnabled: viewing the map needs a login
// too (ENABLE_AUTH=true); otherwise the map is public.
const accountsEnabled = !!(WEBSERVER_PASSWORD && String(WEBSERVER_PASSWORD).trim());
const authEnabled = accountsEnabled && ENABLE_AUTH?.toLowerCase() === 'true';
if (!accountsEnabled) {
  console.warn('[Auth] No admin password is set: Settings are open to anyone who can reach this page. Set one in Settings.');
} else if (ENABLE_AUTH?.toLowerCase() !== 'true') {
  console.log('[Auth] The map is public; Settings and changes need the admin login.');
}

// Session configuration (used only if auth is enabled)
const SESSION_DURATION = parseInt(SESSION_DURATION_DAYS, 10) * 24 * 60 * 60 * 1000; // Convert days to milliseconds
const MAX_SESSIONS = parseInt(MAX_SESSIONS_PER_USER, 10);
const SESSION_CLEANUP_INTERVAL = 60 * 60 * 1000; // Cleanup every hour

// Express app setup
const server = http.createServer(app);
const io = socketIo(server);

// Database setup
const db = new sqlite3.Database('./botdata.db', sqlite3.OPEN_READWRITE, (err) => {
  if (err) {
    console.error('Error opening database', err.message);
  } else {
    console.log('Connected to the SQLite database.');
    // The call processor has already put the file in WAL mode when it can (src/db/pragmas.js).
    setUpConnection(db).then((mode) => console.log(`[Webserver] database journal mode: ${mode || 'unknown'}`));
  }
});
// The call processor writes to this database too: wait for its lock, don't fail.
db.configure('busyTimeout', 5000);

// Ensure performance indexes + storage columns exist.
const schemaReady = runMigrations(db).catch((e) => console.error('[Webserver] migrations:', e.message));

// Create authentication tables if authentication is enabled.
// sessions.revoked: the admin ended this session in Settings (Terminate). The
// row stays as a marker, so the login that device's browser keeps sending
// does not simply start a new session (see basicAuth).
let authSchemaReady = Promise.resolve();
if (accountsEnabled) {
  authSchemaReady = new Promise((resolve) => db.serialize(() => {
    // Users table
    db.run(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Sessions table
    db.run(`
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token TEXT UNIQUE NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL,
        last_activity DATETIME DEFAULT CURRENT_TIMESTAMP,
        ip_address TEXT,
        user_agent TEXT,
        revoked INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    addColumnIfMissing(db, 'sessions', 'revoked', 'INTEGER NOT NULL DEFAULT 0', resolve);
  }));
}

// Helper Functions for Authentication
function hashPassword(password, salt) {
  return crypto
    .pbkdf2Sync(password, salt, 10000, 64, 'sha512')
    .toString('hex');
}

// Promise wrappers for the auth code below.
function dbGetP(sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (e, row) => (e ? reject(e) : resolve(row))));
}
function dbAllP(sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (e, rows) => (e ? reject(e) : resolve(rows))));
}
function dbRunP(sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, (e) => (e ? reject(e) : resolve())));
}

// --- Limit on password guesses ---
// One address may try 30 different wrong logins in 15 minutes. After that a
// login from it is refused until its oldest wrong one is 15 minutes old.
//  - Different logins are counted, not requests: a browser that keeps sending
//    one old password never locks itself out.
//  - A login that was right before from the same address is always checked, so
//    someone guessing from a shared address cannot lock out the people already
//    signed in there. (Only from the same address: anywhere else, a refusal
//    must not tell a guesser whether the guess was right.)
const GUESS_LIMIT = 30;
const GUESS_WINDOW_MS = 15 * 60 * 1000;
const wrongLogins = new Map();  // address -> Map(login hash -> when it was first wrong)
const provenLogins = new Map(); // "address|login hash" -> when it was last right there
const loginHash = (authHeader) => crypto.createHash('sha256').update(String(authHeader)).digest('hex');

// IPv4 as it is. IPv6 by its /64: one home or host usually holds a whole /64,
// so its addresses count as one.
function addressKey(ip) {
  let a = String(ip || '').toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  if (a.startsWith('::ffff:') && a.includes('.')) return a.slice(7);
  if (!a.includes(':')) return a;
  let groups = a.split(':');
  if (a.includes('::')) {
    const [head, tail] = a.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    groups = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  }
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// The wrong logins this address still has on its count (old ones are dropped).
function recentWrongLogins(who, now) {
  const seen = wrongLogins.get(who);
  if (!seen) return null;
  for (const [hash, when] of seen) if (now - when > GUESS_WINDOW_MS) seen.delete(hash);
  if (!seen.size) { wrongLogins.delete(who); return null; }
  return seen;
}

function noteWrongLogin(ip, authHeader) {
  if (!ip) return;
  const who = addressKey(ip);
  const now = Date.now();
  let seen = recentWrongLogins(who, now);
  if (!seen) {
    if (wrongLogins.size >= 20000) wrongLogins.clear(); // never grows without limit
    seen = new Map();
    wrongLogins.set(who, seen);
  }
  const hash = loginHash(authHeader);
  if (!seen.has(hash) && seen.size < GUESS_LIMIT) seen.set(hash, now);
}

// Seconds until this address may try this login; 0 when it may now.
function loginRefusedFor(ip, authHeader) {
  if (!ip || !authHeader) return 0;
  const now = Date.now();
  const seen = recentWrongLogins(addressKey(ip), now);
  if (!seen || seen.size < GUESS_LIMIT) return 0;
  if (provenLogins.has(`${addressKey(ip)}|${loginHash(authHeader)}`)) return 0;
  const oldest = Math.min(...seen.values());
  return Math.max(1, Math.ceil((oldest + GUESS_WINDOW_MS - now) / 1000));
}

setInterval(() => {
  const now = Date.now();
  for (const who of [...wrongLogins.keys()]) recentWrongLogins(who, now);
}, 5 * 60 * 1000).unref();

// "Basic user:pass" -> { id, username } when it matches the users table, else
// null. A verified header is remembered for a minute (by its hash) so the map's
// many requests don't each pay for the password hash.
const basicCache = new Map();
// ip: the address the login came from, where the caller knows it. A wrong login
// is then counted against that address.
async function verifyBasic(authHeader, ip) {
  const now = Date.now();
  const key = loginHash(authHeader);
  const provenKey = ip ? `${addressKey(ip)}|${key}` : null;
  const right = (user) => {
    if (provenKey) {
      if (provenLogins.size > 1000) provenLogins.clear();
      provenLogins.set(provenKey, now);
    }
    return user;
  };
  const hit = basicCache.get(key);
  if (hit && hit.until > now) return right(hit.user);
  const wrong = () => {
    if (provenKey) provenLogins.delete(provenKey);
    noteWrongLogin(ip, authHeader);
    return null;
  };
  const decoded = Buffer.from(String(authHeader).slice(6).trim(), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 1) return wrong();
  const username = decoded.slice(0, i);
  const password = decoded.slice(i + 1);
  const row = await dbGetP('SELECT id, username, password_hash, salt FROM users WHERE username = ?', [username]);
  if (!row) return wrong();
  const a = Buffer.from(hashPassword(password, row.salt), 'hex');
  const b = Buffer.from(String(row.password_hash), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return wrong();
  const user = { id: row.id, username: row.username };
  if (basicCache.size > 500) basicCache.clear();
  basicCache.set(key, { user, until: now + 60 * 1000 });
  return right(user);
}

// One session per browser: reuse this user's live session from the same address
// and browser instead of starting one on every request (which pushed the page's
// own session token out after MAX_SESSIONS_PER_USER requests). A session the
// admin ended is returned too, with revoked set: the caller signs the browser out.
const pendingSessions = new Map();
async function sessionFor(user, req) {
  const ip = req.ip || null;
  const ua = req.get('user-agent') || null;
  const existing = await dbGetP(
    `SELECT * FROM sessions WHERE user_id = ? AND ip_address IS ? AND user_agent IS ?
       AND expires_at > datetime('now') ORDER BY created_at DESC LIMIT 1`,
    [user.id, ip, ua]
  );
  if (existing) {
    db.run(`UPDATE sessions SET last_activity = CURRENT_TIMESTAMP
            WHERE id = ? AND last_activity < datetime('now', '-60 seconds')`, [existing.id]);
    return existing;
  }
  const key = `${user.id}|${ip}|${ua}`;
  if (pendingSessions.has(key)) return pendingSessions.get(key);
  const p = (async () => {
    const live = await dbAllP(
      `SELECT id FROM sessions WHERE user_id = ? AND revoked = 0 AND expires_at > datetime('now') ORDER BY created_at ASC`,
      [user.id]
    );
    for (let k = 0; k < live.length - MAX_SESSIONS + 1; k++) {
      await dbRunP('DELETE FROM sessions WHERE id = ?', [live[k].id]);
    }
    return createSession(user.id, req);
  })();
  pendingSessions.set(key, p);
  try { return await p; } finally { pendingSessions.delete(key); }
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Session Management Functions
async function createSession(userId, req) {
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_DURATION);
  const ipAddress = req.ip;
  const userAgent = req.get('user-agent');

  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO sessions (user_id, token, expires_at, ip_address, user_agent) 
       VALUES (?, ?, datetime(?), ?, ?)`,
      [userId, token, expiresAt.toISOString(), ipAddress, userAgent],
      function(err) {
        if (err) reject(err);
        else resolve({ token, expiresAt });
      }
    );
  });
}

async function validateSession(token) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT s.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.revoked = 0 AND s.expires_at > datetime('now')`,
      [token],
      (err, session) => {
        if (err) reject(err);
        else resolve(session);
      }
    );
  });
}

async function generateShortSummary(transcript) {
  try {
    // Original list of categories for the AI
    const categories = [
      'Medical Emergency', 'Injured Person', 'Disturbance', 'Vehicle Collision',
      'Burglary', 'Assault', 'Structure Fire', 'Missing Person', 'Medical Call',
      'Building Fire', 'Stolen Vehicle', 'Service Call', 'Vehicle Stop',
      'Unconscious Person', 'Reckless Driver', 'Person With A Gun',
      'Altered Level of Consciousness', 'Breathing Problems', 'Fight',
      'Carbon Monoxide', 'Abduction', 'Passed Out Person', 'Hazmat',
      'Fire Alarm', 'Traffic Hazard', 'Intoxicated Person', 'Mvc', // Note: Mvc is often redundant with Vehicle Collision
      'Animal Bite',
      'Assist'
    ];

    // This prompt works well for both Ollama and OpenAI's chat models
    const commonPrompt = `
You are an expert emergency service dispatcher categorizing radio transmissions.
Analyze the following first responder radio transmission and categorize it into EXACTLY ONE of the categories listed below.
Choose the category that best fits the main subject of the transmission.
Focus on the primary reason for the dispatch if multiple events are mentioned.

**PRIORITIZATION:**
- If a clear event type (like Vehicle Collision, Fire, Assault, Medical Emergency, etc.) is mentioned, **use that category even if the dispatcher says "no details"** or the information is minimal. do not add stars around your output such as "**GAS LEAK**".
- Use the 'Other' category ONLY if the transmission primarily contains just location/unit information OR if no specific event type from the list is mentioned at all.

It is CRUCIAL that your response is ONLY one of the category names from this list and nothing else.

Categories:
${categories.map(cat => `- ${cat}`).join('\n')}
- Other

Transmission: "${transcript}"

Category:`;

    let category = 'OTHER'; // Default value

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
        console.warn(`[Webserver] AI request timed out after 10 seconds during categorization.`);
        controller.abort();
    }, 10000); // 10-second timeout

    // --- AI Provider Logic ---
    if (AI_PROVIDER.toLowerCase() === 'openai') {
        if (!OPENAI_API_KEY) {
            console.error('[Webserver] FATAL: AI_PROVIDER is set to openai, but OPENAI_API_KEY is not configured!');
            return 'OTHER'; // Fallback if key is missing
        }
        console.log(`[Webserver] Categorizing with OpenAI model: ${OPENAI_MODEL}`);

        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${OPENAI_API_KEY}`
            },
            body: JSON.stringify({
                model: OPENAI_MODEL,
                messages: [{ role: 'user', content: commonPrompt }],
                temperature: 0.2, // Lower temp for more deterministic category
                max_tokens: 20    // A category name is short
            }),
            signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorText = await response.text();
          console.error(`[Webserver] OpenAI API error! status: ${response.status}, transcript: ${transcript}, details: ${errorText}`);
          throw new Error(`OpenAI API error! status: ${response.status}`);
        }

        const result = await response.json();
        if (result.choices && result.choices.length > 0 && result.choices[0].message) {
            category = result.choices[0].message.content.trim();
        }

    } else { // Default to Ollama
        console.log(`[Webserver] Categorizing with Ollama model: ${OLLAMA_MODEL}`);

        const response = await fetch(`${OLLAMA_URL}/api/generate`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            model: OLLAMA_MODEL,
            prompt: commonPrompt, // The prompt is compatible
            stream: false,
            options: {
                temperature: 0.3
            }
          }),
          signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          console.error(`[Webserver] Ollama API error! status: ${response.status} for transcript: ${transcript}`);
          throw new Error(`Ollama API error! status: ${response.status}`);
        }

        const result = await response.json();
        category = result.response.trim();
    }
    // --- End AI Provider Logic ---


    // The existing post-processing logic is generic enough to work for both
    const thinkBlockRegex = /<think>[\s\S]*?<\/think>\s*/;
    category = category.replace(thinkBlockRegex, '').trim().toUpperCase();

    // Validate the AI's response against the known categories (including OTHER)
    const validCategoriesUppercase = categories.map(cat => cat.toUpperCase());
    validCategoriesUppercase.push('OTHER');

    if (!validCategoriesUppercase.includes(category)) {
       console.warn(`[Webserver] AI returned an unexpected or invalid category: "${category}". Defaulting to OTHER for transcript: "${transcript}"`);
       category = 'OTHER';
    }
    
    return category;

  } catch (error) {
    console.error(`[Webserver] Error categorizing call: "${transcript}". Error: ${error.message}`);
    if (error.name === 'AbortError') {
         console.error(`[Webserver] AI request timed out during categorization: ${error.message}`);
    }
    return 'OTHER'; // Fallback to 'OTHER' in case of any errors
  }
}

function cleanupExpiredSessions() {
  if (accountsEnabled) {
    db.run('DELETE FROM sessions WHERE expires_at <= datetime("now")', [], (err) => {
      if (err) {
        console.error('Error cleaning up expired sessions:', err);
      } else {
        console.log('Expired sessions cleaned up');
      }
    });
  }
}

// Start session cleanup interval if auth enabled
if (accountsEnabled) {
  setInterval(cleanupExpiredSessions, SESSION_CLEANUP_INTERVAL);
}

// Authentication Middleware - only applied when authentication is enabled
const basicAuth = async (req, res, next) => {
  // Skip authentication if disabled in .env
  if (!accountsEnabled) {
    return next();
  }

  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader) {
      res.set('WWW-Authenticate', 'Basic realm="Scanner Map", charset="UTF-8"');
      return res.status(401).send('Authentication required.');
    }

    // Check if it's a Bearer token (session-based auth)
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      if (!token) {
        return res.status(401).send('Invalid Bearer token format.');
      }

      // Validate the session token
      const session = await validateSession(token);
      if (!session) {
        return res.status(401).send('Invalid or expired session token.');
      }

      // Get the user from the session
      const user = await new Promise((resolve, reject) => {
        db.get('SELECT id, username FROM users WHERE id = ?', [session.user_id], (err, row) => {
          if (err) reject(err);
          else resolve(row);
        });
      });

      if (!user) {
        return res.status(401).send('User not found for session.');
      }

      // Set user info in request for downstream use
      req.user = { id: user.id, username: user.username };
      req.session = session;
      return next();
    }

    // Basic auth (the browser's login prompt): check the users table, then
    // reuse this browser's session rather than creating one per request.
    if (authHeader.startsWith('Basic ')) {
      const user = await verifyBasic(authHeader, req.ip);
      if (!user) {
        res.set('WWW-Authenticate', 'Basic realm="Scanner Map", charset="UTF-8"');
        return res.status(401).send('Invalid credentials.');
      }
      const session = await sessionFor(user, req);
      if (session.revoked) {
        // Ended in Settings. Like "Log out": the login this browser still
        // sends is refused, so it asks for it again, and the login typed next
        // is accepted (the marker is gone by then).
        await dbRunP('DELETE FROM sessions WHERE id = ?', [session.id]);
        res.set('WWW-Authenticate', 'Basic realm="Scanner Map", charset="UTF-8"');
        return res.status(401).send('This device was signed out. Sign in again to continue.');
      }
      req.user = user;
      req.session = session;
      return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Scanner Map", charset="UTF-8"');
    return res.status(401).send('Authentication required.');
  } catch (err) {
    console.error('Authentication error:', err);
    return res.status(500).send('Internal server error.');
  }
};

// Public map: never ask for a login, but recognise one the browser already
// sends (the admin after signing in at /admin), so the admin tools work.
const optionalAuth = async (req, res, next) => {
  const authHeader = req.headers['authorization'] || '';
  if (accountsEnabled && authHeader.startsWith('Basic ')) {
    try {
      const user = await verifyBasic(authHeader, req.ip);
      if (user) {
        const session = await sessionFor(user, req);
        // Ended in Settings: a visitor until it signs in again at /admin.
        if (!session.revoked) {
          req.user = user;
          req.session = session;
        }
      }
    } catch (_) { /* treat as a visitor */ }
  }
  return next();
};

// Is this request from the admin? The login gate has already checked a
// browser login and put it in req.user (a signed-out or ended device is a
// visitor there); a session token (Bearer) from the Settings page or the
// map is checked here.
async function isAdminRequest(req) {
  if (!accountsEnabled) return false;
  if (req.user) return req.user.username === 'admin';
  const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
  if (!bearer) return false;
  try {
    const session = await validateSession(bearer[1]);
    if (!session) return false;
    const user = await dbGetP('SELECT username FROM users WHERE id = ?', [session.user_id]);
    return !!user && user.username === 'admin';
  } catch (error) {
    console.error('Error checking for the admin:', error.message);
    return false;
  }
}

// Private and loopback addresses: this computer and the local network.
function isLocalAddress(ip) {
  let a = String(ip || '').toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  if (a.startsWith('::ffff:') && a.includes('.')) a = a.slice(7);
  if (a.includes('.')) {
    const p = a.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    return p[0] === 127 || p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) || (p[0] === 169 && p[1] === 254);
  }
  return a === '::1' || /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

// Drop live-feed connections that match (a deleted user, an ended session).
function dropLiveConnections(matches) {
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data && socket.data.userId != null && matches(socket.data)) socket.disconnect(true);
  }
}

// --- NEW HELPER FUNCTION ---
// Store the last purge operation details for undo functionality
let lastPurgeDetails = null;

// Function to store original coordinates before purging
async function storeOriginalCoordinates(talkgroupIds, categories, timeRangeStart, timeRangeEnd) {
  return new Promise((resolve, reject) => {
    // Build the WHERE clause to get calls that will be purged
    let whereConditions = ['lat IS NOT NULL AND lon IS NOT NULL'];
    let params = [];

    // If no talkgroups selected, it means "all talkgroups" (no filter applied)
    if (talkgroupIds && talkgroupIds.length > 0) {
      whereConditions.push(`talk_group_id IN (${talkgroupIds.map(() => '?').join(',')})`);
      params.push(...talkgroupIds);
    }
    // If no talkgroups selected, don't add any filter - this means "all talkgroups"

    if (categories && categories.length > 0) {
      whereConditions.push(`UPPER(category) IN (${categories.map(() => 'UPPER(?)').join(',')})`);
      params.push(...categories);
    }

    whereConditions.push('timestamp BETWEEN ? AND ?');
    params.push(timeRangeStart, timeRangeEnd);

    const whereClause = whereConditions.join(' AND ');
    const selectQuery = `SELECT id, lat, lon FROM transcriptions WHERE ${whereClause}`;

    db.all(selectQuery, params, (err, rows) => {
      if (err) {
        reject(err);
      } else {
        resolve(rows);
      }
    });
  });
}

async function serveAudioFromDb(res, transcriptionId) {
    console.log(`[Audio DB] Serving audio for ID ${transcriptionId} from database blob.`);
    try {
        const audioRow = await new Promise((resolve, reject) => {
            db.get('SELECT audio_data FROM audio_files WHERE transcription_id = ?', [transcriptionId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (audioRow && audioRow.audio_data) {
            const pathRow = await new Promise((resolve, reject) => {
                 db.get('SELECT audio_file_path FROM transcriptions WHERE id = ?', [transcriptionId], (err, row) => {
                    if (err) reject(err); else resolve(row);
                });
            });

            const filePath = pathRow ? pathRow.audio_file_path : '';
            const extension = path.extname(filePath).toLowerCase();
            const contentType = extension === '.m4a' ? 'audio/mp4' : 'audio/mpeg';
            
            res.setHeader('Content-Type', contentType);
            res.send(audioRow.audio_data);
        } else {
            console.error(`[Audio DB] Audio data not found in DB for ID: ${transcriptionId}`);
            if (!res.headersSent) {
                res.status(404).send('Audio not found in any storage location.');
            }
        }
    } catch (dbErr) {
        console.error(`[Audio DB] DB error for ID ${transcriptionId}:`, dbErr);
        if (!res.headersSent) {
            res.status(500).send('Internal Server Error during DB fallback.');
        }
    }
}

// Recording types by file ending; anything else is sent as mp3, as before.
const AUDIO_TYPES = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};
const audioTypeOf = (file) => AUDIO_TYPES[path.extname(String(file || '')).toLowerCase()] || 'audio/mpeg';

// Audio playback. Streams from the configured storage backend, with a
// short-lived redirect for public-bucket/CDN URLs, and a SQLite-blob fallback.
app.get('/audio/:id', async (req, res) => {
  const transcriptionId = req.params.id;

  try {
    const transcriptionRow = await new Promise((resolve, reject) => {
      db.get(
        'SELECT audio_file_path, storage_key, storage_mode, unfinished FROM transcriptions WHERE id = ?',
        [transcriptionId],
        (err, row) => (err ? reject(err) : resolve(row))
      );
    });

    const key = transcriptionRow && (transcriptionRow.storage_key || transcriptionRow.audio_file_path);

    if (key && storage) {
      const contentType = audioTypeOf(key);

      // If the backend exposes a public/CDN URL, redirect there.
      const publicUrl = storage.publicUrl ? storage.publicUrl(key) : null;
      if (publicUrl) return res.redirect(302, publicUrl);

      if (storage.type === 'local' && storage.filePath) {
        // Sent as a file: the browser can ask for part of it (Range), which
        // is how a phone skips to a point in a call. A finished call's
        // recording never changes (ids are never reused), so the browser
        // keeps it a week; one still being worked on is checked every time.
        let file = null;
        try {
          file = storage.filePath(key);
        } catch (pathErr) {
          console.warn(`[Audio] bad storage key ${key}: ${pathErr.message}. Falling back to DB.`);
        }
        if (file) {
          const finished = transcriptionRow.unfinished == null;
          return res.sendFile(file, {
            dotfiles: 'allow',
            cacheControl: false,
            headers: {
              'Content-Type': contentType,
              'Cache-Control': finished ? 'private, max-age=604800, immutable' : 'private, no-cache',
            },
          }, (sendErr) => {
            if (!sendErr || res.headersSent) return; // sent, or the browser left mid-file
            if (sendErr.status === 404 || sendErr.code === 'ENOENT') return serveAudioFromDb(res, transcriptionId);
            // A bad request (a part past the end, 416) is the browser's; only server trouble is logged.
            if (!(sendErr.status < 500)) console.warn(`[Audio] could not send ${key}: ${sendErr.message}`);
            res.status(sendErr.status || 500).end();
          });
        }
      }

      try {
        res.setHeader('Content-Type', contentType);
        if (storage.type === 'local') {
          const stream = storage.createReadStream(key);
          stream.on('error', () => serveAudioFromDb(res, transcriptionId));
          return stream.pipe(res);
        }
        const stream = await storage.getReadStream(key);
        stream.on('error', () => serveAudioFromDb(res, transcriptionId));
        return stream.pipe(res);
      } catch (streamErr) {
        console.warn(`[Audio] storage read failed for ${key}: ${streamErr.message}. Falling back to DB.`);
      }
    }

    // Fallback to serving from the database blob if file not found or path missing.
    serveAudioFromDb(res, transcriptionId);
  } catch (dbErr) {
    console.error('[Audio Request] Database error:', dbErr);
    return res.status(500).send('Internal Server Error');
  }
});

// Health endpoint (used by Docker/monitoring). Asked every 30 s, so it reads
// one index entry (the newest call's id), not a count of every call.
app.get('/api/health', (req, res) => {
  db.get('SELECT MAX(id) AS id FROM transcriptions', (err, row) => {
    res.json({
      status: err ? 'degraded' : 'ok',
      setupComplete: true,
      storage: storage ? storage.type : 'db',
      auth: authEnabled,
      lastCallId: row ? row.id : null,
      uptimeSec: Math.round(process.uptime()),
      time: new Date().toISOString(),
    });
  });
});

// Apply authentication middleware to protected routes if auth is enabled
// (Login is checked by the gate near the top of the file.)

// Serve static files from the 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

// Session Management Routes (Only relevant when auth is enabled)
app.get('/api/sessions/current', (req, res) => {
  if (accountsEnabled) {
    res.json({
      session: req.session || null,
      user: req.user || null
    });
  } else {
    res.json({
      session: { token: 'anonymous-session' },
      user: { username: 'anonymous' }
    });
  }
});

// The list for Settings. Session tokens stay out of it: a token alone signs in.
app.get('/api/sessions', requireAdmin, (req, res) => {
  if (!accountsEnabled) {
    return res.json([]);
  }

  const userId = req.query.userId;
  let query = `
    SELECT s.id, s.user_id, s.created_at, s.expires_at, s.last_activity,
           s.ip_address, s.user_agent, u.username
    FROM sessions s 
    JOIN users u ON s.user_id = u.id 
    WHERE s.expires_at > datetime('now') AND s.revoked = 0
  `;
  const params = [];

  if (userId && userId !== 'all') {
    query += ' AND s.user_id = ?';
    params.push(userId);
  }

  query += ' ORDER BY s.created_at DESC';

  db.all(query, params, (err, sessions) => {
    if (err) {
      console.error('Error fetching sessions:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
    res.json(sessions);
  });
});

// End a session (by its number, not its token, which would land in logs).
// The device is signed out: its live feed is cut, and the login its browser
// still sends is asked for again (see basicAuth). The row stays as the marker
// for that, at least for one more session length.
app.delete('/api/sessions/:id', requireAdmin, async (req, res) => {
  if (!accountsEnabled) {
    return res.json({ message: 'Authentication is disabled' });
  }
  if (!/^\d+$/.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid session id.' });
  }
  const id = parseInt(req.params.id, 10);
  try {
    const s = await dbGetP('SELECT id, user_id, ip_address, user_agent FROM sessions WHERE id = ?', [id]);
    if (!s) return res.status(404).json({ error: 'Session not found.' });
    // Any other session of the same device goes, so the marker is its newest.
    await dbRunP(
      'DELETE FROM sessions WHERE user_id = ? AND ip_address IS ? AND user_agent IS ? AND id <> ?',
      [s.user_id, s.ip_address, s.user_agent, id]
    );
    await dbRunP(
      `UPDATE sessions SET revoked = 1, token = ?,
         expires_at = MAX(expires_at, datetime(?)) WHERE id = ?`,
      [`ended-${generateSessionToken()}`, new Date(Date.now() + SESSION_DURATION).toISOString(), id]
    );
    dropLiveConnections((d) => d.sessionId === id ||
      (d.userId === s.user_id && d.ip === s.ip_address && d.ua === s.user_agent));
    res.json({ message: 'Session terminated successfully' });
  } catch (err) {
    console.error('Error deleting session:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/sessions/me', (req, res) => {
  if (!accountsEnabled || !req.user) {
    return res.json([]);
  }

  db.all(
    `SELECT id, created_at, expires_at, ip_address, user_agent 
     FROM sessions 
     WHERE user_id = ? AND revoked = 0 AND expires_at > datetime('now')
     ORDER BY created_at DESC`,
    [req.user.id],
    (err, sessions) => {
      if (err) {
        console.error('Error fetching user sessions:', err);
        return res.status(500).json({ error: 'Internal server error' });
      }
      res.json(sessions);
    }
  );
});

// User Management Routes (Admin Only when auth is enabled)
app.post('/api/users', requireAdmin, async (req, res) => {
  if (!accountsEnabled) {
    return res.status(400).json({ error: 'Authentication is disabled' });
  }

  const username = String((req.body && req.body.username) || '').trim();
  const password = String((req.body && req.body.password) || '');
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required.' });
  }
  if (username.toLowerCase() === 'admin' || /[:\s]/.test(username) || username.length > 40) {
    return res.status(400).json({ error: 'Pick a username without spaces or ":" (and not "admin").' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Passwords need at least 8 characters.' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPassword(password, salt);

  try {
    const result = await new Promise((resolve, reject) => {
      db.run(
        'INSERT INTO users (username, password_hash, salt) VALUES (?, ?, ?)',
        [username, passwordHash, salt],
        function(err) {
          if (err) reject(err);
          else resolve(this.lastID);
        }
      );
    });

    res.status(201).json({ 
      message: 'User created successfully',
      userId: result
    });
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: 'Username already exists.' });
    } else {
      console.error('Error creating user:', err);
      res.status(500).json({ error: 'Internal server error.' });
    }
  }
});

app.get('/api/users', requireAdmin, (req, res) => {
  if (!accountsEnabled) {
    return res.json([]);
  }

  db.all(
    `SELECT u.id, u.username, u.created_at,
            COUNT(s.id) as active_sessions
     FROM users u
     LEFT JOIN sessions s ON u.id = s.user_id 
        AND s.expires_at > datetime('now') AND s.revoked = 0
     GROUP BY u.id
     ORDER BY u.created_at DESC`,
    [],
    (err, users) => {
      if (err) {
        console.error('Error fetching users:', err);
        return res.status(500).json({ error: 'Internal server error.' });
      }
      res.json(users);
    }
  );
});

app.delete('/api/users/:id', requireAdmin, (req, res) => {
  if (!accountsEnabled) {
    return res.status(400).json({ error: 'Authentication is disabled' });
  }

  const userId = parseInt(req.params.id, 10);
  
  if (isNaN(userId)) {
    return res.status(400).json({ error: 'Invalid user ID.' });
  }

  basicCache.clear();
  db.run("DELETE FROM users WHERE id = ? AND username <> 'admin'", [userId], function(err) {
    if (err) {
      console.error('Error deleting user:', err);
      return res.status(500).json({ error: 'Internal server error.' });
    }
    if (this.changes) {
      // Their sessions and live feed go too. (The table's ON DELETE CASCADE
      // never runs: SQLite has foreign keys off unless asked.)
      db.run('DELETE FROM sessions WHERE user_id = ?', [userId], (e) => {
        if (e) console.error('Error deleting the sessions of a deleted user:', e.message);
      });
      dropLiveConnections((d) => d.userId === userId);
    }
    res.json({ message: 'User deleted successfully.' });
  });
});

// Resolve a talk_groups column for a transcription row aliased `t`, scoped to the
// originating system. Talkgroup IDs collide across systems, so we prefer the row
// whose system matches the call's system and fall back to legacy ''-system rows.
// Using a correlated subquery (instead of a JOIN) guarantees exactly one value
// and never duplicates transcription rows.
function tgResolved(col) {
  // Resolve a talk_groups column system-aware, preferring an exact system match,
  // then a legacy blank-system row, then any row with that id.
  // NOTE: we deliberately avoid referencing the outer column (t.system) inside a
  // subquery ORDER BY — some SQLite builds fail to correlate it there
  // ("no such column: t.system"). COALESCE of prioritized subqueries is portable.
  return `COALESCE(
            (SELECT ${col} FROM talk_groups tg WHERE tg.id = t.talk_group_id AND tg.system = COALESCE(t.system,'') LIMIT 1),
            (SELECT ${col} FROM talk_groups tg WHERE tg.id = t.talk_group_id AND tg.system = '' LIMIT 1),
            (SELECT ${col} FROM talk_groups tg WHERE tg.id = t.talk_group_id LIMIT 1)
          )`;
}

// API Routes for call data
// The calls a request asks for, in Unix seconds: since/until (the page's
// custom range, at most 31 days long), else the last `hours` (minHours to 31
// days, 12 when not given).
function callWindow(query, minHours) {
  const now = Math.floor(Date.now() / 1000);
  const from = parseInt(query.since, 10);
  const to = parseInt(query.until, 10);
  if (Number.isInteger(from) && Number.isInteger(to) && from > 0 && to > from) {
    return { since: Math.max(from, to - 31 * 24 * 3600), until: to };
  }
  // No upper limit (as before): a recorder whose clock runs ahead still shows.
  const hours = Math.min(Math.max(parseFloat(query.hours) || 12, minHours), 24 * 31);
  return { since: Math.floor(now - hours * 3600), until: Number.MAX_SAFE_INTEGER };
}

app.get('/api/calls', (req, res) => {
  // 1 hour to 31 days (the search allows the same; the page asks for a week at most),
  // or the custom range's start and end.
  const { since: sinceTimestampUnix, until: untilTimestampUnix } = callWindow(req.query, 1);

  console.log(`Fetching calls from ${sinceTimestampUnix} to ${untilTimestampUnix} (Unix seconds)`);

  db.all(
    `
    SELECT t.*, ${tgResolved('alpha_tag')} AS talk_group_name, ${tgResolved('tag')} AS talk_group_tag
    FROM transcriptions t
    WHERE t.timestamp >= ? AND t.timestamp <= ? AND t.lat IS NOT NULL AND t.lon IS NOT NULL
    ORDER BY t.timestamp DESC
    `,
    [sinceTimestampUnix, untilTimestampUnix], // Use Unix timestamp for the query
    (err, rows) => {
      if (err) {
        console.error('Error fetching calls:', err);
        res.status(500).json({ error: err.message });
        return;
      }

      console.log(`Returning ${rows.length} calls`);
      // Timestamps are now already Unix seconds from the DB
      if (rows.length > 0) {
        console.log(`Oldest call in result (Unix ts): ${rows[rows.length - 1].timestamp}`);
        console.log(`Newest call in result (Unix ts): ${rows[0].timestamp}`);
      }

      // Unit traffic linked to those incidents (src/incidents.js). These calls
      // have no location of their own: the map lists them in the incident's popup.
      // CROSS JOIN keeps SQLite starting from the few links: left to itself it
      // could start from the calls and walk every call without a location.
      db.all(
        `
        SELECT t.*, ${tgResolved('alpha_tag')} AS talk_group_name, ${tgResolved('tag')} AS talk_group_tag,
               f.incident_id AS followup_incident, f.reason AS followup_reason
        FROM incident_followups f
        CROSS JOIN transcriptions t ON t.id = f.transcription_id
        WHERE t.lat IS NULL AND t.incident_id IS NULL
          AND f.incident_id IN (
            SELECT incident_id FROM transcriptions
            WHERE timestamp >= ? AND timestamp <= ? AND lat IS NOT NULL AND lon IS NOT NULL AND incident_id IS NOT NULL
          )
        ORDER BY t.timestamp DESC
        `,
        [sinceTimestampUnix, untilTimestampUnix],
        (followErr, followups) => {
          if (followErr) {
            // The map still works without them.
            console.error('Error fetching follow-up calls:', followErr.message);
            return res.json(rows);
          }
          const linked = followups.map(({ followup_incident, followup_reason, ...call }) => (
            { ...call, incident_id: followup_incident, link_reason: followup_reason }
          ));
          res.json(rows.concat(linked));
        }
      );
    }
  );
});

// The admin gate for Settings and every change. Until an admin password
// exists (first run) there is no one to ask, so then only this computer and
// the local network may use them, not visitors from the internet. (Session
// tokens in links, ?token=, are no longer taken: they ended up in proxy logs
// and browser history. The browser's own login covers download links.)
async function requireAdmin(req, res, next) {
  if (!accountsEnabled) {
    if (isLocalAddress(req.ip)) return next();
    return res.status(403).json({ error: 'Set an admin password first. Until then, Settings work only from the local network.' });
  }
  if (await isAdminRequest(req)) return next();
  return res.status(403).json({ error: 'Admin privileges required' });
}

// The recordings of deleted calls. Removed after the rows, so a failure
// leaves a file behind, never a call without its recording. (Before, they
// stayed on disk for good: the clean-up only looks at calls still stored.)
async function removeRecordings(rows) {
  for (const row of rows) {
    await dbRunP('DELETE FROM audio_files WHERE transcription_id = ?', [row.id]).catch(() => {});
    const key = row.storage_key || row.audio_file_path;
    if (!key || !storage) continue;
    try {
      await storage.delete(key);
    } catch (e) {
      console.warn(`[Markers] Could not delete the recording ${key}: ${e.message}`);
    }
  }
}

// A marker stands for every call of its incident (src/incidents.js), so
// deleting or moving it applies to all of them.
app.delete('/api/markers/:id', requireAdmin, async (req, res) => {
  const markerId = parseInt(req.params.id, 10);

  if (isNaN(markerId)) {
    return res.status(400).json({ error: 'Invalid marker ID' });
  }

  try {
    const call = await dbGetP('SELECT incident_id FROM transcriptions WHERE id = ?', [markerId]);
    let deletedCalls = 0;
    const recordings = !call ? [] : await dbAllP(
      call.incident_id
        ? 'SELECT id, storage_key, audio_file_path FROM transcriptions WHERE incident_id = ?'
        : 'SELECT id, storage_key, audio_file_path FROM transcriptions WHERE id = ?',
      [call.incident_id || markerId]
    );
    if (call && call.incident_id) {
      deletedCalls = await incidents.remove(db, call.incident_id);
    } else if (call) {
      await dbRunP('DELETE FROM call_radios WHERE transcription_id = ?', [markerId]);
      await dbRunP('DELETE FROM incident_followups WHERE transcription_id = ?', [markerId]);
      await dbRunP('DELETE FROM transcriptions WHERE id = ?', [markerId]);
      deletedCalls = 1;
    }
    res.json({ message: 'Marker deleted successfully', deletedCalls });
    removeRecordings(recordings).catch((e) => console.warn(`[Markers] ${e.message}`));
  } catch (err) {
    console.error('Error deleting marker:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/markers/:id/location', requireAdmin, async (req, res) => {
  const markerId = parseInt(req.params.id);
  const { lat, lon } = req.body;

  if (isNaN(markerId) || typeof lat !== 'number' || typeof lon !== 'number') {
    return res.status(400).json({ error: 'Invalid parameters' });
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return res.status(400).json({ error: 'Coordinates out of range' });
  }

  try {
    const call = await dbGetP('SELECT incident_id FROM transcriptions WHERE id = ?', [markerId]);
    if (call && call.incident_id) {
      await incidents.move(db, call.incident_id, lat, lon);
    } else {
      await dbRunP('UPDATE transcriptions SET lat = ?, lon = ? WHERE id = ?', [lat, lon, markerId]);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Error updating marker location:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// The search box: every call in the time range, also the ones with no pin (no
// address in the call, or one the lookup could not place). The map filters its
// pins itself; this finds the rest. ids= adds calls the AI summary is about,
// for a word that is only in the summary ("motorcycle" for a call that says MBC).
const SEARCH_LIMIT = 40;
app.get('/api/calls/search', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 80);
  const ids = String(req.query.ids || '').split(',')
    .map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 10);
  const byText = q.length >= 2;
  if (!byText && !ids.length) return res.json({ calls: [], more: false });

  const { since, until } = callWindow(req.query, 0.25);
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const where = [];
  const params = [];
  if (ids.length) where.push(`t.id IN (${ids.join(',')})`); // whole numbers only
  if (byText) {
    where.push(`(t.timestamp >= ? AND t.timestamp <= ? AND t.transcription IS NOT NULL AND (
         lower(t.transcription) LIKE ? ESCAPE '\\'
      OR lower(COALESCE(t.category, '')) LIKE ? ESCAPE '\\'
      OR lower(COALESCE(t.address, '')) LIKE ? ESCAPE '\\'
      OR lower(COALESCE(${tgResolved('alpha_tag')}, '')) LIKE ? ESCAPE '\\'))`);
    params.push(since, until, like, like, like, like);
  }
  db.all(
    `SELECT t.id, t.timestamp, t.category, t.transcription, t.page_tones, t.address,
            t.lat IS NOT NULL AS placed, t.incident_id,
            ${tgResolved('alpha_tag')} AS talk_group_name, ${tgResolved('tag')} AS talk_group_tag
     FROM transcriptions t
     WHERE ${where.join(' OR ')}
     ORDER BY t.timestamp DESC
     LIMIT ${SEARCH_LIMIT + 1}`,
    params,
    (err, rows) => {
      if (err) {
        console.error('Error searching calls:', err.message);
        return res.status(500).json({ error: 'Search failed' });
      }
      res.json({ calls: rows.slice(0, SEARCH_LIMIT), more: rows.length > SEARCH_LIMIT });
    }
  );
});

app.get('/api/additional-transcriptions/:callId', (req, res) => {
  const callId = parseInt(req.params.callId, 10);
  const skip = parseInt(req.query.skip, 10) || 0;

  if (isNaN(callId)) {
    return res.status(400).send('Invalid call ID.');
  }

  db.get(
    'SELECT talk_group_id FROM transcriptions WHERE id = ?',
    [callId],
    (err, row) => {
      if (err) {
        console.error('Error fetching talk group ID:', err);
        return res.status(500).json({ error: 'Internal Server Error' });
      }

      if (!row) {
        return res.status(404).json({ error: 'Call not found' });
      }

      const talkGroupId = row.talk_group_id;

      db.all(
        `
        SELECT t.id, t.transcription, t.page_tones, t.audio_file_path, t.timestamp, ${tgResolved('alpha_tag')} AS talk_group_name
        FROM transcriptions t
        WHERE t.talk_group_id = ? AND t.id > ?
        ORDER BY t.id ASC
        LIMIT 3 OFFSET ?
        `,
        [talkGroupId, callId, skip],
        (err, rows) => {
          if (err) {
            console.error('Error fetching additional transcriptions:', err);
            return res.status(500).json({ error: 'Internal Server Error' });
          }
          // ADD LOGGING HERE
          console.log(`[/api/additional-transcriptions] Responding with ${rows.length} rows. First row ID: ${rows.length > 0 ? rows[0].id : 'N/A'}`);
          res.json(rows);
        }
      );
    }
  );
});

// NEW Endpoint for Talkgroup History
app.get('/api/talkgroup/:talkgroupId/calls', (req, res) => {
  const talkgroupId = parseInt(req.params.talkgroupId, 10);
  const sinceId = parseInt(req.query.sinceId, 10) || 0; // For polling
  // The page's own polls: the calls recorded since then, newest first
  const sinceTime = parseInt(req.query.sinceTime, 10) || 0;
  // Default 30 (a page); up to 1000 when the page opens at an older call (offsetOf)
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 1000);
  const offsetOf = parseInt(req.query.offsetOf, 10) || 0;
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0); // Default offset 0

  if (isNaN(talkgroupId)) {
    return res.status(400).json({ error: 'Invalid talkgroup ID' });
  }

  // Where a call sits in this channel's history (newest first), so the page
  // can load down to it at once. null: not a call of this channel.
  if (offsetOf > 0) {
    return db.get(
      `SELECT COUNT(*) AS n, (SELECT 1 FROM transcriptions WHERE id = ? AND talk_group_id = ? AND transcription IS NOT NULL) AS here
       FROM transcriptions t, (SELECT timestamp AS ts FROM transcriptions WHERE id = ?) c
       WHERE t.talk_group_id = ? AND t.transcription IS NOT NULL
         AND (t.timestamp > c.ts OR (t.timestamp = c.ts AND t.id > ?))`,
      [offsetOf, talkgroupId, offsetOf, talkgroupId, offsetOf],
      (err, row) => {
        if (err) {
          console.error(`Error finding call ${offsetOf} in talkgroup ${talkgroupId}:`, err);
          return res.status(500).json({ error: 'Internal server error' });
        }
        res.json({ offset: row && row.here ? row.n : null });
      }
    );
  }

  let query;
  const params = [];
  // A call's row is there from the moment it arrives, before its text: the
  // list showed it as "No transcription" for good. It waits for its text now,
  // at most 10 minutes from its recording (a call stuck that way still shows).
  const notPending = `NOT (COALESCE(t.unfinished, 0) = 1 AND t.transcription = '' AND COALESCE(t.timestamp, 0) > ?)`;
  const pendingCutoff = Math.floor(Date.now() / 1000) - 600;

  if (sinceTime > 0) {
    query = `
      SELECT t.id, t.transcription, t.page_tones, t.timestamp, ${tgResolved('alpha_tag')} AS talk_group_name
      FROM transcriptions t
      WHERE t.talk_group_id = ? AND t.timestamp >= ?
        AND t.transcription IS NOT NULL AND ${notPending}
      ORDER BY t.timestamp DESC, t.id DESC
      LIMIT 200
    `;
    params.push(talkgroupId, sinceTime, pendingCutoff);
  } else if (sinceId > 0) {
    // Polling request: Get calls strictly newer than the last known ID (200 at a time)
    console.log(`Polling calls for talkgroup ${talkgroupId} since ID: ${sinceId}`);
    query = `
      SELECT t.id, t.transcription, t.page_tones, t.timestamp, ${tgResolved('alpha_tag')} AS talk_group_name
      FROM transcriptions t
      WHERE t.talk_group_id = ? AND t.id > ?
        AND t.transcription IS NOT NULL
      ORDER BY t.id ASC -- Fetch oldest first when polling since ID 
      LIMIT 200 -- the page polls again from the newest one it has
    `;
    params.push(talkgroupId, sinceId);
  } else {
    // Initial load or subsequent page request: Use LIMIT and OFFSET
    console.log(`Fetching calls for talkgroup ${talkgroupId} with limit: ${limit}, offset: ${offset}`);
    query = `
      SELECT t.id, t.transcription, t.page_tones, t.timestamp, ${tgResolved('alpha_tag')} AS talk_group_name
      FROM transcriptions t
      WHERE t.talk_group_id = ? 
        AND t.transcription IS NOT NULL AND ${notPending}
      ORDER BY t.timestamp DESC, t.id DESC -- newest first; the id keeps pages from overlapping
      LIMIT ? OFFSET ?
    `;
    params.push(talkgroupId, pendingCutoff, limit, offset);
  }

  db.all(query, params, (err, rows) => {
    if (err) {
      console.error(`Error fetching calls for talkgroup ${talkgroupId}:`, err);
      return res.status(500).json({ error: 'Internal server error' });
    }

    if (sinceTime > 0) {
      // polled every 5 s while a history window is open: not logged
    } else if (sinceId > 0) {
       console.log(`Poll returned ${rows.length} calls for talkgroup ${talkgroupId} since ID ${sinceId}`); 
    } else {
       console.log(`Paginated load returned ${rows.length} calls for talkgroup ${talkgroupId}`);
    }
    res.json(rows);
  });
});
// END NEW Endpoint

// NEW Endpoint to get details for a single call (for live feed retries)
app.get('/api/call/:id/details', (req, res) => {
  const callId = parseInt(req.params.id, 10);

  if (isNaN(callId)) {
    return res.status(400).json({ error: 'Invalid call ID' });
  }

  db.get(
    `
    SELECT t.id, t.transcription, t.page_tones, t.timestamp, t.talk_group_id, ${tgResolved('alpha_tag')} AS talk_group_name
    FROM transcriptions t
    WHERE t.id = ?
    `,
    [callId],
    (err, row) => {
      if (err) {
        console.error(`Error fetching details for call ${callId}:`, err);
        return res.status(500).json({ error: 'Internal server error' });
      }
      if (!row) {
        return res.status(404).json({ error: 'Call not found' });
      }
      // console.log(`[API Call Details] Returning details for ID: ${callId}`); // Optional: verbose log
      res.json(row);
    }
  );
});

// Socket.IO Setup
// The live feed needs the same login as the page. The browser's first
// (polling) request carries its login; the map also passes its session token.
// Each connection remembers whose it is (socket.data), so deleting a user or
// ending a session cuts it off (dropLiveConnections).
io.use(async (socket, next) => {
  if (!authEnabled) return next();
  try {
    const h = socket.handshake.headers.authorization || '';
    // The address as Express sees it behind the one trusted proxy.
    const forwarded = String(socket.handshake.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const ip = forwarded.length ? forwarded[forwarded.length - 1] : socket.handshake.address;
    const ua = socket.handshake.headers['user-agent'] || null;
    const token = (socket.handshake.auth && socket.handshake.auth.token) ||
      (h.startsWith('Bearer ') ? h.slice(7) : null);
    const session = token ? await validateSession(token) : null;
    if (session) {
      socket.data = { userId: session.user_id, sessionId: session.id, ip, ua };
      return next();
    }
    if (h.startsWith('Basic ')) {
      if (loginRefusedFor(ip, h)) return next(new Error('Too many wrong sign-in attempts'));
      const user = await verifyBasic(h, ip);
      if (user) {
        // A device whose session was ended in Settings signs in again first.
        const last = await dbGetP(
          `SELECT revoked FROM sessions WHERE user_id = ? AND ip_address IS ? AND user_agent IS ?
             AND expires_at > datetime('now') ORDER BY created_at DESC LIMIT 1`,
          [user.id, ip || null, ua]
        );
        if (!(last && last.revoked)) {
          socket.data = { userId: user.id, sessionId: null, ip, ua };
          return next();
        }
      }
    }
  } catch (_) { /* fall through */ }
  next(new Error('Authentication required'));
});

io.on('connection', (socket) => {
  console.log(`Client connected: ${socket.id}`);
  socket.on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id}`);
  });
});

// --- Start Polling Logic --- 

// State variables for polling
let lastLiveFeedCallId = 0; // For live feed updates

// Initialization functions
function initializeLastLiveFeedCallId() {
  db.get('SELECT MAX(id) AS maxId FROM transcriptions', (err, row) => {
    if (err) {
      console.error('Error initializing lastLiveFeedCallId:', err.message);
    } else {
      lastLiveFeedCallId = row.maxId || 0;
      console.log(`Initialized lastLiveFeedCallId (for feed) to ${lastLiveFeedCallId}`);
    }
  });
}


// Polling for MAP updates. The work queue is "located calls not in an incident
// yet": each gets a category, is put in an incident (src/incidents.js) and is
// announced to open maps. Going by that queue, not by call ID, also catches a
// call whose address lookup finishes after a later call's.
let mapPollBusy = false;
let followTick = 0;
const announcedCalls = new Set();
// Older calls (history on first start, an undone purge) are grouped quietly.
const ANNOUNCE_MAX_AGE_S = 30 * 60;

async function checkForNewCalls() {
  if (mapPollBusy) return;
  mapPollBusy = true;
  try {
    await schemaReady;
    await incidents.tidy(db);
    const queue = await incidents.pending(db, 50);
    for (const { id } of queue) {
      try {
        const row = await dbGetP(
          `SELECT t.*, ${tgResolved('alpha_tag')} AS talk_group_name, ${tgResolved('tag')} AS talk_group_tag
           FROM transcriptions t WHERE t.id = ?`,
          [id]
        );
        if (!row || row.lat == null || row.lon == null) continue;
        const recent = Date.now() / 1000 - row.timestamp <= ANNOUNCE_MAX_AGE_S;

        if (recent && !row.category && row.transcription) {
          try {
            const category = await generateShortSummary(row.transcription);
            if (category) {
              console.log(`Generated category for map call ID ${row.id}: "${category}"`);
              await dbRunP(`UPDATE transcriptions SET category = ? WHERE id = ?`, [category, row.id]);
              row.category = category;
            }
          } catch (categoryError) {
            console.error(`Error generating category for map call ID ${row.id}:`, categoryError);
          }
        }

        const link = await incidents.assign(db, row);
        row.incident_id = link.incidentId;
        row.link_reason = link.created ? null : 'place';

        if (!recent || announcedCalls.has(row.id)) continue;
        announcedCalls.add(row.id);
        io.emit('newCall', row.transcription ? row : { ...row, transcription: '[Transcription Pending...]' });
      } catch (rowErr) {
        // Left in the queue: tried again on the next pass.
        console.error(`Error handling new map call ID ${id}:`, rowErr.message);
      }
    }

    // Unit traffic for incidents (fire and EMS talkgroups). Every fifth pass
    // is enough: these calls are linked up to a few minutes after they arrive.
    followTick = (followTick + 1) % 5;
    if (followTick === 0) {
      const links = await incidents.follow(db);
      for (const link of links) {
        const row = await dbGetP(
          `SELECT t.*, ${tgResolved('alpha_tag')} AS talk_group_name, ${tgResolved('tag')} AS talk_group_tag
           FROM transcriptions t WHERE t.id = ?`,
          [link.callId]
        );
        if (!row || announcedCalls.has(row.id)) continue;
        if (Date.now() / 1000 - row.timestamp > ANNOUNCE_MAX_AGE_S) continue;
        announcedCalls.add(row.id);
        io.emit('newCall', { ...row, incident_id: link.incidentId, link_reason: link.reason });
      }
    }
  } catch (err) {
    console.error('Error checking for new map calls:', err.message);
  } finally {
    mapPollBusy = false;
  }
}

// Calls the Live Feed has seen but not sent yet, because their text was not
// ready: id -> when first seen. They are asked for again on every poll. (They
// used to be skipped for good as soon as a later call was sent.)
const heldLiveFeedCalls = new Map();

// Polling function specifically for the LIVE FEED (no location check)
function checkForLiveFeedCalls() {
  const heldIds = [...heldLiveFeedCalls.keys()];
  db.all(
    `
    SELECT t.id, t.talk_group_id, t.transcription, t.page_tones, t.timestamp,
           t.audio_file_path, -- Added audio_file_path for potential use
           ${tgResolved('alpha_tag')} AS talk_group_name
    FROM transcriptions t
    WHERE t.id > ? ${heldIds.length ? `OR t.id IN (${heldIds.map(() => '?').join(',')})` : ''}
    ORDER BY t.id ASC
    LIMIT ${10 + heldIds.length} -- Limit to prevent flooding
    `,
    [lastLiveFeedCallId, ...heldIds],
    (err, rows) => {
      if (err) {
        console.error('Error checking for live feed calls:', err.message);
        return;
      }
      
      let highestSeenId = lastLiveFeedCallId; // Everything up to here is either sent or held
      const now = Date.now();
      // A held call that is gone from the database is forgotten.
      const returned = new Set((rows || []).map((row) => row.id));
      heldIds.forEach((id) => { if (!returned.has(id)) heldLiveFeedCalls.delete(id); });

      if (rows && rows.length > 0) {
          rows.forEach(row => {
              // Timestamp from DB is now Unix seconds
              // const numericTimestamp = Math.floor(new Date(row.timestamp).getTime() / 1000);
              // if (isNaN(numericTimestamp)) {
              //  console.error(`Invalid timestamp in polling (liveFeedUpdate): ${row.timestamp} for call ID ${row.id}`);
              //  return; // Skip this iteration of forEach
              // }
              // const processedRow = { ...row, timestamp: numericTimestamp };

              let shouldEmit = false;
              // --- Emission Logic with Timeout ---
              let tonesOnly = false;
              try { tonesOnly = !!(row.page_tones && JSON.parse(row.page_tones).tonesOnly); } catch (_) {}
              if (row.transcription || tonesOnly) {
                   // Has transcription (or is a page with nothing to transcribe), emit immediately
                   shouldEmit = true;
              } else {
                   // No transcription yet, check age
                   // row.timestamp is Unix seconds, multiply by 1000 for JS Date
                  const callAgeMs = now - (row.timestamp * 1000);
                  // Also by our own clock, in case the recorder's clock is ahead.
                  const heldMs = heldLiveFeedCalls.has(row.id) ? now - heldLiveFeedCalls.get(row.id) : 0;
                  if (callAgeMs > 10000 || heldMs > 10000) { // 10 second timeout
                      // Timeout exceeded, emit with placeholder
                      // Create a new object for the row with placeholder to avoid modifying original row in loop
                      // const rowWithPlaceholder = { ...row, transcription: "[Transcription Pending...]" };
                      // io.emit('liveFeedUpdate', rowWithPlaceholder);
                      // shouldEmit = true; // This was incorrect, emission is handled below
                      row.transcription = "[Transcription Pending...]"; // Modify row for this emission
                      shouldEmit = true;
                  } else {
                      // Too new and no transcription, wait (DO NOTHING)
                  }
              }
              // --- End Emission Logic ---
              
              // Emit only if decided
              if (shouldEmit) {
                 io.emit('liveFeedUpdate', row); // row.timestamp is already Unix seconds
                 heldLiveFeedCalls.delete(row.id);
              } else if (!heldLiveFeedCalls.has(row.id)) {
                 heldLiveFeedCalls.set(row.id, now); // sent on a later poll
              }
              if (row.id > highestSeenId) {
                 highestSeenId = row.id;
              }
          });

          // Move on past everything seen: what was not sent is in heldLiveFeedCalls.
          if (highestSeenId > lastLiveFeedCallId) {
              lastLiveFeedCallId = highestSeenId;
          }
      }
    }
  );
}

// Initialize last IDs and start polling intervals
initializeLastLiveFeedCallId();
schemaReady.then(() => incidents.sweep(db)).catch((e) => console.error('[Webserver] incident sweep:', e.message));
setInterval(checkForNewCalls, 2000); // Poll for map updates every 2s
setInterval(checkForLiveFeedCalls, 2500); // Poll for live feed slightly offset, every 2.5s

// --- End Polling Logic ---

// Server Startup (once the sessions table has its revoked column)
authSchemaReady.then(() => server.listen(WEBSERVER_PORT, () => {
  console.log(`Web server running on port ${WEBSERVER_PORT}`);
  console.log(`Audio URL base: ${getPublicBaseUrl()}/audio/`);
  
  if (authEnabled) {
    console.log('Authentication: ENABLED (login required to view the map)');
  } else if (accountsEnabled) {
    console.log('Authentication: PUBLIC MAP (Settings and changes need the admin login)');
  } else {
    console.log('Authentication: DISABLED (no admin password yet)');
  }
  if (accountsEnabled) {
    console.log(`Session duration: ${SESSION_DURATION / (24 * 60 * 60 * 1000)} days`);
    console.log(`Max sessions per user: ${MAX_SESSIONS}`);
  }
}));

// Add correction logging endpoint
app.post('/api/log/correction', requireAdmin, (req, res) => {
  const { callId, originalAddress, newAddress } = req.body;

  if (!callId || !originalAddress || !newAddress) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const logData = {
    timestamp: new Date().toISOString(),
    callId,
    originalAddress,
    newAddress
  };

  const logFilePath = path.join(logsDir, `corrections_${new Date().toISOString().split('T')[0]}.json`);
  
  // Read existing logs
  let existingLogs = [];
  if (fs.existsSync(logFilePath)) {
    try {
      const fileContent = fs.readFileSync(logFilePath, 'utf8');
      existingLogs = JSON.parse(fileContent);
    } catch (err) {
      console.error('Error reading log file:', err);
    }
  }

  // Add new log entry
  existingLogs.push(logData);

  // Write back to file
  fs.writeFile(logFilePath, JSON.stringify(existingLogs, null, 2), (err) => {
    if (err) {
      console.error('Error writing to log file:', err);
      return res.status(500).json({ error: 'Failed to write to log' });
    }
    res.json({ success: true });
  });
});

// NEW Endpoint for logging deletions
app.post('/api/log/deletion', requireAdmin, (req, res) => {
  const { callId, category, transcription, location, address, action } = req.body;

  // Basic validation - check for essential fields
  if (!callId || action !== 'marker_deletion') {
    return res.status(400).json({ error: 'Missing required fields for deletion log' });
  }

  const logData = {
    timestamp: new Date().toISOString(),
    callId,
    category: category || 'UNKNOWN',
    transcription: transcription || 'N/A',
    location: location || null,
    address: address || 'N/A',
    action
  };

  const logFilePath = path.join(logsDir, `deletions_${new Date().toISOString().split('T')[0]}.json`);

  // Read existing logs for deletions
  let existingLogs = [];
  if (fs.existsSync(logFilePath)) {
    try {
      const fileContent = fs.readFileSync(logFilePath, 'utf8');
      if (fileContent) { // Check if file is not empty
           existingLogs = JSON.parse(fileContent);
           if (!Array.isArray(existingLogs)) { // Ensure it's an array
               console.warn('Deletion log file was not an array, resetting.');
               existingLogs = [];
           }
       } else {
           existingLogs = [];
       }
    } catch (err) {
      console.error('Error reading deletion log file:', err);
      existingLogs = []; // Reset if reading fails
    }
  }

  // Add new log entry
  existingLogs.push(logData);

  // Write back to file
  fs.writeFile(logFilePath, JSON.stringify(existingLogs, null, 2), (err) => {
    if (err) {
      console.error('Error writing to deletion log file:', err);
      // Still return success to client, as the main operation (deletion) likely succeeded
      // but log the server-side error.
      return res.status(500).json({ error: 'Failed to write to deletion log' });
    }
    console.log(`Deletion logged successfully for callId: ${callId}`);
    res.json({ success: true, message: 'Deletion logged.' });
  });
});

// Get all talkgroups for selection UI
app.get('/api/talkgroups', (req, res) => {
  db.all(
    `SELECT id, system, alpha_tag, tag 
     FROM talk_groups 
     ORDER BY alpha_tag ASC`, // Order alphabetically for easier browsing
    [], 
    (err, rows) => {
      if (err) {
        console.error('Error fetching talkgroups:', err);
        return res.status(500).json({ error: 'Internal server error' });
      }
      // Combine alpha_tag and tag for display if alpha_tag exists. Include the
      // system tag when present so overlapping IDs across systems are distinct.
      const talkgroups = rows.map(tg => {
        const base = tg.alpha_tag ? `${tg.alpha_tag} (${tg.tag || tg.id})` : (tg.tag || `ID: ${tg.id}`);
        return {
          id: tg.id,
          system: tg.system || '',
          name: tg.system ? `${base} [${tg.system}]` : base,
        };
      });
      res.json(talkgroups);
    }
  );
});

// Get all available categories for selection UI
app.get('/api/categories', (req, res) => {
  const categories = [
    'Medical Emergency', 'Injured Person', 'Disturbance', 'Vehicle Collision',
    'Burglary', 'Assault', 'Structure Fire', 'Missing Person', 'Medical Call',
    'Building Fire', 'Stolen Vehicle', 'Service Call', 'Vehicle Stop',
    'Unconscious Person', 'Reckless Driver', 'Person With A Gun',
    'Altered Level of Consciousness', 'Breathing Problems', 'Fight',
    'Carbon Monoxide', 'Abduction', 'Passed Out Person', 'Hazmat',
    'Fire Alarm', 'Traffic Hazard', 'Intoxicated Person', 'Mvc',
    'Animal Bite', 'Assist', 'Other'
  ];
  
  res.json(categories);
});

// Get count of calls that would be purged (Admin Only when auth is enabled)
// A list from the request: repeated (?a=1&a=2), comma-joined (?a=1,2, which is
// what the map sends) or a JSON array.
const listParam = (v) => (Array.isArray(v) ? v : (v == null ? [] : [v]))
  .flatMap((s) => String(s).split(','))
  .map((s) => s.trim())
  .filter(Boolean);

app.get('/api/calls/purge-count', requireAdmin, async (req, res) => {
  // (Several talkgroups were compared as one "101,102" value, so the count was
  // 0 and the map refused to purge.)
  const talkgroupIds = listParam(req.query.talkgroupIds);
  const categories = listParam(req.query.categories);
  
  // Handle timeRange parameters from query string
  const timeRangeStart = req.query.timeRangeStart;
  const timeRangeEnd = req.query.timeRangeEnd;

  // Validate input
  if (!timeRangeStart || !timeRangeEnd) {
    return res.status(400).json({ error: 'Time range is required' });
  }

  // Build the WHERE clause dynamically
  let whereConditions = ['lat IS NOT NULL AND lon IS NOT NULL']; // Only count calls that have coordinates
  let params = [];

  // Add talkgroup filter if specified
  if (talkgroupIds.length > 0) {
    whereConditions.push(`talk_group_id IN (${talkgroupIds.map(() => '?').join(',')})`);
    params.push(...talkgroupIds);
  }

  // Add category filter if specified
  if (categories.length > 0) {
    // Use UPPER() to make case-insensitive comparison
    whereConditions.push(`UPPER(category) IN (${categories.map(() => 'UPPER(?)').join(',')})`);
    params.push(...categories);
  }

  // Add time range filter
  whereConditions.push('timestamp BETWEEN ? AND ?');
  const startTime = parseInt(timeRangeStart);
  const endTime = parseInt(timeRangeEnd);
  
  // Validate parsed timestamps
  if (isNaN(startTime) || isNaN(endTime)) {
    console.error(`[Purge Count] Invalid timestamps: start=${timeRangeStart} (parsed: ${startTime}), end=${timeRangeEnd} (parsed: ${endTime})`);
    return res.status(400).json({ error: 'Invalid timestamp format' });
  }
  
  params.push(startTime, endTime);

  const whereClause = whereConditions.join(' AND ');

  // Execute the count query
  const countQuery = `SELECT COUNT(*) as count FROM transcriptions WHERE ${whereClause}`;
  
  // Check if database is available
  if (!db) {
    console.error('[Purge Count] Database not available');
    return res.status(500).json({ error: 'Database not available' });
  }
  
  db.get(countQuery, params, (err, row) => {
    if (err) {
      console.error('Error counting calls:', err);
      return res.status(500).json({ error: 'Failed to count calls' });
    }

    if (!row) {
      console.error('[Purge Count] No result from count query');
      return res.status(500).json({ error: 'Failed to count calls - no result' });
    }

    res.json({ 
      success: true, 
      count: row.count
    });
  });
});

// Purge calls by setting coordinates to NULL (Admin Only when auth is enabled)
app.post('/api/calls/purge', requireAdmin, async (req, res) => {
  try {
    const { timeRangeStart, timeRangeEnd } = req.body || {};
    const talkgroupIds = listParam((req.body || {}).talkgroupIds);
    const categories = listParam((req.body || {}).categories);

    // Validate input
    if (!timeRangeStart || !timeRangeEnd) {
      return res.status(400).json({ error: 'Time range is required' });
    }

    // Build the WHERE clause dynamically
    let whereConditions = ['lat IS NOT NULL AND lon IS NOT NULL']; // Only purge calls that have coordinates
    let params = [];

      // Add talkgroup filter if specified
  // If no talkgroups selected, it means "all talkgroups" (no filter applied)
  if (talkgroupIds && talkgroupIds.length > 0) {
    whereConditions.push(`talk_group_id IN (${talkgroupIds.map(() => '?').join(',')})`);
    params.push(...talkgroupIds);
  }
  // If no talkgroups selected, don't add any filter - this means "all talkgroups"

    // Add category filter if specified
    if (categories && categories.length > 0) {
      // Use UPPER() to make case-insensitive comparison
      whereConditions.push(`UPPER(category) IN (${categories.map(() => 'UPPER(?)').join(',')})`);
      params.push(...categories);
    }

    // Add time range filter
    whereConditions.push('timestamp BETWEEN ? AND ?');
    const startTime = parseInt(timeRangeStart);
    const endTime = parseInt(timeRangeEnd);
    
    // Validate parsed timestamps
    if (isNaN(startTime) || isNaN(endTime)) {
      console.error(`[Purge] Invalid timestamps: start=${timeRangeStart} (parsed: ${startTime}), end=${timeRangeEnd} (parsed: ${endTime})`);
      return res.status(400).json({ error: 'Invalid timestamp format' });
    }
    
    params.push(startTime, endTime);

    const whereClause = whereConditions.join(' AND ');

    // Check if database is available
    if (!db) {
      console.error('[Purge] Database not available');
      return res.status(500).json({ error: 'Database not available' });
    }

    // Store original coordinates before purging
    try {
      const originalCoords = await storeOriginalCoordinates(talkgroupIds, categories, startTime, endTime);
      
      // Execute the purge query
      const purgeQuery = `UPDATE transcriptions SET lat = NULL, lon = NULL WHERE ${whereClause}`;
      
      db.run(purgeQuery, params, function(err) {
        if (err) {
          console.error('Error purging calls:', err);
          return res.status(500).json({ error: 'Failed to purge calls' });
        }

        // Store the last purge details for undo functionality
        lastPurgeDetails = {
          talkgroupIds: talkgroupIds || [],
          categories: categories || [],
          timeRangeStart: startTime,
          timeRangeEnd: endTime,
          purgedCount: this.changes,
          timestamp: Date.now(),
          originalCoordinates: originalCoords
        };

        res.json({ 
          success: true, 
          purgedCount: this.changes,
          message: `Successfully purged ${this.changes} calls from the map`
        });
      });
    } catch (coordError) {
      console.error('Error storing original coordinates:', coordError);
      return res.status(500).json({ error: 'Failed to store original coordinates for undo' });
    }
  } catch (error) {
    console.error('Unexpected error in purge endpoint:', error);
    res.status(500).json({ error: 'Internal server error during purge operation' });
  }
});

// Check if there's a purge operation that can be undone
app.get('/api/calls/can-undo-purge', requireAdmin, async (req, res) => {
  if (!lastPurgeDetails) {
    return res.json({ canUndo: false, message: 'No purge operation to undo' });
  }

  // No time limit for undo operations

  res.json({
    canUndo: true,
    message: `Can undo purge of ${lastPurgeDetails.purgedCount} calls`
  });
});

// Undo the last purge: put back the coordinates the purge cleared. All in one
// transaction, answered when it is done (before: one update per call, and the
// answer came after a fixed 100 ms, so big undos reported too few and errors
// were lost). A call placed again since the purge keeps its new place, so an
// undo that failed part way can simply be run again.
app.post('/api/calls/undo-last-purge', requireAdmin, (req, res) => {
  if (!lastPurgeDetails) {
    return res.status(400).json({ error: 'No purge operation to undo' });
  }
  const coords = lastPurgeDetails.originalCoordinates || [];
  if (!coords.length) {
    return res.status(400).json({ error: 'No original coordinates available for restoration' });
  }
  const undoing = lastPurgeDetails;
  let restored = 0;
  let failure = null;
  const note = (err) => { if (err && !failure) failure = err; };
  // Queued together (serialize), so no other request's statement runs inside it.
  db.serialize(() => {
    db.run('BEGIN IMMEDIATE', note);
    for (const c of coords) {
      db.run(
        'UPDATE transcriptions SET lat = ?, lon = ? WHERE id = ? AND lat IS NULL AND lon IS NULL',
        [c.lat, c.lon, c.id],
        function (err) { if (err) note(err); else restored += this.changes; }
      );
    }
    db.run('COMMIT', (commitErr) => {
      note(commitErr);
      if (failure) {
        db.run('ROLLBACK', () => {}); // ends the transaction if it is still open
        console.error('[Undo Purge] failed:', failure.message);
        return res.status(500).json({ error: 'The purge could not be undone. Try again.' });
      }
      if (lastPurgeDetails === undoing) lastPurgeDetails = null;
      res.json({
        success: true,
        restoredCount: restored,
        message: `Successfully restored ${restored} calls to the map`
      });
    });
  });
});

// General error handling middleware
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// 404 handler for unmatched routes
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Graceful Shutdown
process.on('SIGINT', () => {
  console.log('Shutting down web server gracefully...');
  server.close(() => {
    console.log('Express server closed.');
    db.close((err) => {
      if (err) {
        console.error('Error closing database connection:', err);
      } else {
        console.log('Database connection closed.');
      }
      process.exit(0);
    });
  });
});