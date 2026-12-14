'use strict';

/**
 * Incidents: calls about the same event, grouped.
 *
 * Calls are linked by place only: a located call joins an incident that is at
 * the same spot and still active, on any talkgroup; otherwise it starts a new
 * one. transcriptions.link_reason says why a call was linked ('place'; empty
 * for the call that started the incident), so less certain kinds of link can
 * be told apart later.
 *
 * Follow-ups: on fire and EMS talkgroups, traffic from the units sent to an
 * incident is linked to it as well, although it has no address. A unit is tied
 * to the incident when it answers the page by name ('unit'), and its radio is
 * then followed ('radio') until it is released, goes quiet, or answers another
 * page. These links live in incident_followups, apart from the place links,
 * so they can be dropped and rebuilt without touching the map's markers.
 *
 * Each call's radio IDs are saved in call_radios, in their own table so the
 * map's "SELECT t.*" queries never send them to browsers.
 *
 * Every function takes an open sqlite3 Database (callback API).
 */

const units = require('./units');

const num = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

// Same spot: within this many metres of the incident's first call.
const RADIUS_M = num(process.env.INCIDENT_RADIUS_M, 200);
// Still active: this long since the incident's last call.
const QUIET_S = num(process.env.INCIDENT_QUIET_MINUTES, 60) * 60;
// An incident never spans more than this, so a busy address (a hospital, a
// station) does not chain a whole day into one.
const MAX_S = num(process.env.INCIDENT_MAX_HOURS, 12) * 3600;
// The same address geocodes to the same point; this allows for rounding.
const SAME_SPOT_M = 25;

// --- Follow-ups ---
// Talkgroup tags whose unit traffic is followed (a tag that starts with one of
// these). Empty turns follow-ups off. Law talkgroups are left out on purpose:
// an officer moves from one call to the next, so following a radio mislinks.
const FOLLOW_TAGS = String(process.env.INCIDENT_FOLLOW_TAGS === undefined ? 'Fire,EMS' : process.env.INCIDENT_FOLLOW_TAGS)
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
// A followed radio is dropped after this long without a call.
const FOLLOW_QUIET_S = num(process.env.INCIDENT_FOLLOW_QUIET_MINUTES, 20) * 60;
// ...and this long after it was tied to the incident, whatever happens.
const FOLLOW_MAX_S = 90 * 60;
// A unit answers its page within this long.
const ANSWER_S = 20 * 60;
// A call is looked at once its own address lookup has had time to finish, and
// again on later passes until it is this old.
const SETTLE_S = 20;
const RETRY_S = 5 * 60;
// The unit's first words ("Dispatch, Medic 5") often come just before the call
// that ties it: those join too.
const BACKFILL_S = 120;
// Dispatchers are never followed. A radio counts as one when it makes located
// calls, answers many different radios, has a dispatcher's name, or is listed.
const DISPATCH_RADIOS = new Set(String(process.env.INCIDENT_DISPATCH_RADIOS || '').split(',').map((s) => s.trim()).filter(Boolean));
const DISPATCH_ALIAS = /disp|dsp|console|pag(e|ing)\b/i;
const DISPATCH_PARTNERS = 4;
const DISPATCH_WINDOW_S = 2 * 3600;
const DISPATCH_LOCATED_S = 7 * 86400;
const REPLY_S = 15;
// A unit saying it is done with the incident.
const RELEASED = /\b(available|returning|in quarters|back in (service|quarters)|cancel\w*|clear(ed|ing)? (of|from|the)|off duty)\b/i;

const run = (db, sql, params = []) => new Promise((resolve, reject) => {
  db.run(sql, params, function onRun(err) { if (err) reject(err); else resolve(this); });
});
const all = (db, sql, params = []) => new Promise((resolve, reject) => {
  db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});

/**
 * A query that must use one of the small partial indexes (migrations.js).
 * These run every few seconds; left to itself SQLite picks an index that
 * walks every call without a location. sql(hint) builds the query; if the
 * index is missing (an upgrade that has not finished) it runs without the hint.
 */
async function allIndexed(db, index, sql, params = []) {
  try {
    return await all(db, sql(`INDEXED BY ${index}`), params);
  } catch (err) {
    if (!/no such index|no query solution/i.test(err.message)) throw err;
    return all(db, sql(''), params);
  }
}

/** Metres between two { lat, lon } points (flat-earth: fine at this scale). */
function distanceM(a, b) {
  const dLat = (a.lat - b.lat) * 111320;
  const dLon = (a.lon - b.lon) * 111320 * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  return Math.hypot(dLat, dLon);
}

/**
 * The incident a located call belongs to, or null to start a new one.
 * call: { timestamp (Unix seconds), lat, lon }
 */
async function findIncident(db, call) {
  const t = Number(call.timestamp);
  const dLat = RADIUS_M / 111320;
  const dLon = RADIUS_M / (111320 * Math.max(0.2, Math.cos(call.lat * (Math.PI / 180))));
  const rows = await all(
    db,
    `SELECT id, first_ts, last_ts, lat, lon FROM incidents
      WHERE last_ts >= ? AND first_ts <= ?
        AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?`,
    [t - QUIET_S, t + QUIET_S, call.lat - dLat, call.lat + dLat, call.lon - dLon, call.lon + dLon],
  );
  const near = rows
    .map((r) => ({ ...r, metres: distanceM(r, call), gap: Math.max(0, r.first_ts - t, t - r.last_ts) }))
    .filter((r) => r.metres <= RADIUS_M && Math.max(r.last_ts, t) - Math.min(r.first_ts, t) <= MAX_S);
  if (!near.length) return null;
  // The same address wins, the most recently active one first.
  const sameSpot = near.filter((r) => r.metres <= SAME_SPOT_M).sort((a, b) => a.gap - b.gap || b.id - a.id);
  if (sameSpot.length) return sameSpot[0];
  // Nearby but not the same address: only when there is no doubt which one.
  return near.length === 1 ? near[0] : null;
}

/**
 * Put a located call into an incident.
 * Returns { incidentId, created } (created: the call started a new incident).
 */
async function assign(db, call) {
  const found = await findIncident(db, call);
  if (found) {
    await run(db, `UPDATE transcriptions SET incident_id = ?, link_reason = 'place' WHERE id = ?`, [found.id, call.id]);
    await refresh(db, found.id);
    return { incidentId: found.id, created: false };
  }
  const t = Number(call.timestamp);
  const made = await run(
    db,
    `INSERT INTO incidents (first_ts, last_ts, lat, lon, address, call_count) VALUES (?, ?, ?, ?, ?, 1)`,
    [t, t, call.lat, call.lon, call.address || null],
  );
  try {
    await run(db, `UPDATE transcriptions SET incident_id = ?, link_reason = NULL WHERE id = ?`, [made.lastID, call.id]);
  } catch (err) {
    // Don't leave an incident with no call behind; the call is tried again.
    await run(db, `DELETE FROM incidents WHERE id = ?`, [made.lastID]).catch(() => {});
    throw err;
  }
  return { incidentId: made.lastID, created: true };
}

/** Recompute an incident from its calls; an incident with none is removed. */
async function refresh(db, incidentId) {
  const calls = await all(
    db,
    `SELECT timestamp, lat, lon, address FROM transcriptions
      WHERE incident_id = ? AND lat IS NOT NULL AND lon IS NOT NULL
      ORDER BY timestamp ASC, id ASC`,
    [incidentId],
  );
  if (!calls.length) {
    await run(db, `DELETE FROM incidents WHERE id = ?`, [incidentId]);
    await run(db, `DELETE FROM incident_followups WHERE incident_id = ?`, [incidentId]).catch(() => {});
    return null;
  }
  const first = calls[0];
  await run(
    db,
    `UPDATE incidents SET first_ts = ?, last_ts = ?, lat = ?, lon = ?, address = ?, call_count = ? WHERE id = ?`,
    [first.timestamp, calls[calls.length - 1].timestamp, first.lat, first.lon, first.address || null, calls.length, incidentId],
  );
  return calls.length;
}

/**
 * Calls that lost their location (purged from the map) leave their incident;
 * if the location comes back they are grouped again like new calls.
 */
async function tidy(db) {
  const left = await allIndexed(
    db,
    'idx_transcriptions_detached',
    (hint) => `SELECT DISTINCT incident_id AS id FROM transcriptions ${hint} WHERE incident_id IS NOT NULL AND lat IS NULL`,
  );
  if (!left.length) return 0;
  // By incident: SQLite finds those calls through the incident index at once.
  const ids = left.map((row) => row.id);
  await run(
    db,
    `UPDATE transcriptions SET incident_id = NULL, link_reason = NULL
      WHERE incident_id IN (${ids.map(() => '?').join(',')}) AND lat IS NULL`,
    ids,
  );
  for (const row of left) await refresh(db, row.id);
  return left.length;
}

/** Located calls not in an incident yet, oldest first. */
function pending(db, limit = 50) {
  return allIndexed(
    db,
    'idx_transcriptions_unlinked',
    (hint) => `SELECT id FROM transcriptions ${hint}
      WHERE incident_id IS NULL AND lat IS NOT NULL AND lon IS NOT NULL
        AND lat BETWEEN -90 AND 90 AND lon BETWEEN -180 AND 180
      ORDER BY timestamp ASC, id ASC LIMIT ?`,
    [limit],
  );
}

/** Move every call of an incident (an admin corrected the marker). */
async function move(db, incidentId, lat, lon) {
  await run(db, `UPDATE transcriptions SET lat = ?, lon = ? WHERE incident_id = ?`, [lat, lon, incidentId]);
  return refresh(db, incidentId);
}

/** Delete every call of an incident (an admin deleted the marker). Returns how many. */
async function remove(db, incidentId) {
  await run(db, `DELETE FROM call_radios WHERE transcription_id IN (SELECT id FROM transcriptions WHERE incident_id = ?)`, [incidentId]);
  const gone = await run(db, `DELETE FROM transcriptions WHERE incident_id = ?`, [incidentId]);
  await run(db, `DELETE FROM incidents WHERE id = ?`, [incidentId]);
  // Its follow-ups are only unlinked: they are ordinary calls without it.
  await run(db, `DELETE FROM incident_followups WHERE incident_id = ?`, [incidentId]).catch(() => {});
  return gone.changes;
}

/** Leftovers of calls deleted some other way. */
async function sweep(db) {
  await run(db, `DELETE FROM incidents WHERE id NOT IN (SELECT incident_id FROM transcriptions WHERE incident_id IS NOT NULL)`);
  await run(db, `DELETE FROM call_radios WHERE transcription_id NOT IN (SELECT id FROM transcriptions)`);
  await run(db, `DELETE FROM incident_followups
                  WHERE incident_id NOT IN (SELECT id FROM incidents)
                     OR transcription_id NOT IN (SELECT id FROM transcriptions)`).catch(() => {});
}

// ---------------------------------------------------------------------------
// Follow-ups
// ---------------------------------------------------------------------------

let tagCache = { at: 0, map: null };
let locatedCache = { bucket: null, ids: [] };

/** Talkgroup tags, looked up the way the map does: the call's own system first. */
async function talkgroupTags(db) {
  if (tagCache.map && Date.now() - tagCache.at < 5 * 60 * 1000) return tagCache.map;
  const rows = await all(db, `SELECT id, system, tag FROM talk_groups`);
  const map = new Map();
  for (const row of rows) {
    const id = String(row.id);
    map.set(`${id}|${row.system || ''}`, row.tag || '');
    if (!map.has(`${id}|*`)) map.set(`${id}|*`, row.tag || '');
  }
  tagCache = { at: Date.now(), map };
  return map;
}

function tagOf(tags, call) {
  const id = String(call.talk_group_id);
  const exact = tags.get(`${id}|${call.system || ''}`);
  if (exact !== undefined) return exact;
  const legacy = tags.get(`${id}|`);
  return legacy !== undefined ? legacy : (tags.get(`${id}|*`) || '');
}

/** Is this call on a talkgroup whose unit traffic is followed? */
function followed(tags, call) {
  const tag = tagOf(tags, call).trim().toLowerCase();
  return !!tag && FOLLOW_TAGS.some((word) => tag.startsWith(word));
}

/**
 * Radios that dispatch rather than respond, as of `now`.
 * calls: followed-talkgroup calls of the last DISPATCH_WINDOW_S, oldest first,
 * each { talk_group_id, system, timestamp, radio_id }.
 */
async function dispatchers(db, now, calls) {
  const found = new Set(DISPATCH_RADIOS);
  // Whoever gives out addresses is a dispatcher. (Looked up every few minutes:
  // it reads a week of located calls.)
  const bucket = Math.floor(now / 300);
  if (locatedCache.bucket !== bucket) {
    const located = await all(
      db,
      `SELECT DISTINCT r.radio_id AS id FROM transcriptions t
         JOIN call_radios r ON r.transcription_id = t.id
        WHERE t.incident_id IS NOT NULL AND t.lat IS NOT NULL AND t.timestamp BETWEEN ? AND ?`,
      [now - DISPATCH_LOCATED_S, now],
    );
    locatedCache = { bucket, ids: located.map((row) => String(row.id)) };
  }
  for (const id of locatedCache.ids) found.add(id);
  // So is whoever talks back and forth with many different radios.
  const last = new Map();
  const partners = new Map();
  const pair = (a, b) => {
    if (!partners.has(a)) partners.set(a, new Set());
    partners.get(a).add(b);
  };
  for (const call of calls) {
    const key = `${call.talk_group_id}|${call.system || ''}`;
    const prev = last.get(key);
    if (prev && prev.radio_id !== call.radio_id && call.timestamp - prev.timestamp <= REPLY_S) {
      pair(prev.radio_id, call.radio_id);
      pair(call.radio_id, prev.radio_id);
    }
    last.set(key, call);
  }
  for (const [radio, others] of partners) if (others.size >= DISPATCH_PARTNERS) found.add(radio);
  return found;
}

const unitCache = new Map();
function unitsOf(call) {
  const key = `${call.id}|${(call.transcription || '').length}`;
  if (!unitCache.has(key)) {
    if (unitCache.size > 5000) unitCache.clear();
    unitCache.set(key, units.read(call.transcription));
  }
  return unitCache.get(key);
}

/**
 * Link unit traffic to incidents. Meant to run every few seconds; `now` is
 * Unix seconds (passed in so a saved day can be replayed).
 * Returns the links made: [{ callId, incidentId, reason }].
 */
async function follow(db, now = Math.floor(Date.now() / 1000)) {
  if (!FOLLOW_TAGS.length) return [];
  const tags = await talkgroupTags(db);
  const from = now - Math.max(DISPATCH_WINDOW_S, ANSWER_S + RETRY_S + FOLLOW_MAX_S);

  // Place wins: a follow-up that got its own address is an ordinary map call.
  await run(db, `DELETE FROM incident_followups
                  WHERE ts >= ? AND transcription_id IN (SELECT id FROM transcriptions WHERE timestamp >= ? AND incident_id IS NOT NULL)`,
  [from, from]);

  // Only the followed talkgroups are read (the exact check, by system, is followed()).
  const ids = new Set();
  for (const [key, tag] of tags) {
    const t = String(tag).trim().toLowerCase();
    if (t && FOLLOW_TAGS.some((word) => t.startsWith(word))) ids.add(key.split('|')[0]);
  }
  if (!ids.size) return [];
  const idList = Array.from(ids).filter((id) => /^-?\d+$/.test(id));
  const onTalkgroups = idList.length && idList.length === ids.size && idList.length <= 500
    ? `AND t.talk_group_id IN (${idList.join(',')})` : '';

  const recent = (await all(
    db,
    `SELECT t.id, t.talk_group_id, t.system, t.timestamp, t.transcription, t.lat, t.incident_id,
            r.radio_id, r.alias
       FROM transcriptions t
       LEFT JOIN call_radios r ON r.transcription_id = t.id AND r.seq = 0
      WHERE t.timestamp BETWEEN ? AND ? ${onTalkgroups}
      ORDER BY t.timestamp ASC, t.id ASC`,
    [from, now],
  )).filter((call) => followed(tags, call));
  if (!recent.length) return [];
  for (const call of recent) if (call.radio_id != null) call.radio_id = String(call.radio_id);

  const dispatch = await dispatchers(db, now, recent.filter((c) => c.radio_id && c.timestamp >= now - DISPATCH_WINDOW_S));
  const isDispatch = (call) => dispatch.has(call.radio_id) || DISPATCH_ALIAS.test(call.alias || '');

  // A radio that turned out to be a dispatcher takes its links back.
  const links = await all(db, `SELECT transcription_id, incident_id, radio_id, ts, reason, ends, tie_ts FROM incident_followups WHERE ts >= ? ORDER BY ts ASC`, [from]);
  const byRadio = new Map();
  const linked = new Set();
  for (const link of links) {
    if (dispatch.has(String(link.radio_id))) {
      await run(db, `DELETE FROM incident_followups WHERE transcription_id = ?`, [link.transcription_id]);
      continue;
    }
    linked.add(link.transcription_id);
    if (!byRadio.has(link.radio_id)) byRadio.set(link.radio_id, []);
    byRadio.get(link.radio_id).push(link);
  }

  // Pages: the located calls that started or joined incidents.
  const pages = recent.filter((c) => c.incident_id != null && c.lat != null);
  const made = [];

  for (const call of recent) {
    if (call.incident_id != null || call.lat != null || linked.has(call.id)) continue;
    if (!call.radio_id || !call.transcription || !String(call.transcription).trim()) continue;
    if (call.timestamp > now - SETTLE_S || call.timestamp < now - RETRY_S) continue;
    if (isDispatch(call)) continue;

    const said = unitsOf(call);
    const mine = byRadio.get(call.radio_id) || [];
    let link = null;

    // 1. The unit answers a page: tied to that incident. Once it has said it
    // is done there, only a newer page can tie it to the same incident again.
    const doneAt = new Map();
    for (const l of mine) if (l.ends && l.ts <= call.timestamp) doneAt.set(l.incident_id, l.ts);
    const byIncident = new Map();
    for (const page of pages) {
      if (page.timestamp > call.timestamp || page.timestamp < call.timestamp - ANSWER_S) continue;
      if (doneAt.has(page.incident_id) && page.timestamp <= doneAt.get(page.incident_id)) continue;
      if (!byIncident.has(page.incident_id)) byIncident.set(page.incident_id, []);
      for (const unit of unitsOf(page).units) byIncident.get(page.incident_id).push(unit);
    }
    const named = [];
    const numbered = [];
    for (const [incidentId, paged] of byIncident) {
      const how = units.answers(paged, said, call.alias);
      if (how === 'named') named.push(incidentId);
      else if (how === 'number') numbered.push(incidentId);
    }
    // Two incidents it could be: neither.
    const answer = named.length ? named : numbered;
    if (answer.length === 1) link = { incidentId: answer[0], reason: 'unit', tie: call.timestamp };

    // 2. Otherwise its radio is followed from its last link.
    if (!link && !(named.length + numbered.length)) {
      const before = mine.filter((l) => l.ts <= call.timestamp).pop();
      if (before && !before.ends
          && call.timestamp - before.ts <= FOLLOW_QUIET_S
          && call.timestamp - (before.tie_ts || before.ts) <= FOLLOW_MAX_S) {
        link = { incidentId: before.incident_id, reason: 'radio', tie: before.tie_ts || before.ts };
      } else {
        // ...or from the tie it is about to make ("Dispatch, Medic 5." ... "Medic 5 en route.").
        const after = mine.find((l) => l.reason === 'unit' && l.ts > call.timestamp && l.ts - call.timestamp <= BACKFILL_S);
        if (after) link = { incidentId: after.incident_id, reason: 'radio', tie: after.ts };
      }
    }
    if (!link) continue;

    const row = {
      transcription_id: call.id,
      incident_id: link.incidentId,
      radio_id: call.radio_id,
      ts: call.timestamp,
      reason: link.reason,
      ends: RELEASED.test(call.transcription) ? 1 : 0,
      tie_ts: link.tie,
    };
    await run(
      db,
      `INSERT OR REPLACE INTO incident_followups (transcription_id, incident_id, radio_id, ts, reason, ends, tie_ts) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [row.transcription_id, row.incident_id, row.radio_id, row.ts, row.reason, row.ends, row.tie_ts],
    );
    linked.add(call.id);
    if (!byRadio.has(call.radio_id)) byRadio.set(call.radio_id, []);
    const list = byRadio.get(call.radio_id);
    list.push(row);
    list.sort((a, b) => a.ts - b.ts);
    made.push({ callId: call.id, incidentId: link.incidentId, reason: link.reason });
  }
  return made;
}

/**
 * The radios heard on a call, in order, without repeats.
 * source: the radio ID the upload names; srcList: a recorder's list of
 * { src, tag } per transmission (JSON text or an array); alias: the radio's
 * over-the-air name, when the upload has one.
 */
function radiosOf({ source, talkerAlias, srcList } = {}) {
  const valid = (id) => /^\d+$/.test(String(id)) && Number(id) > 0;
  const radios = [];
  const add = (id, alias) => {
    if (!valid(id) || radios.some((r) => r.id === String(id))) return;
    radios.push({ id: String(id), alias: alias ? String(alias).trim().slice(0, 80) || null : null });
  };
  let list = srcList;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (_) { list = null; }
  }
  if (Array.isArray(list)) for (const entry of list) if (entry) add(entry.src, entry.tag);
  if (valid(source)) {
    const known = radios.find((r) => r.id === String(source));
    if (known) known.alias = known.alias || (talkerAlias ? String(talkerAlias).trim().slice(0, 80) : null);
    else add(source, talkerAlias);
  }
  return radios;
}

/**
 * Save a call's radios, all in one statement (one write, not one per radio).
 * Never throws: a call is worth more than its radio IDs.
 */
async function saveRadios(db, callId, upload) {
  try {
    const radios = radiosOf(upload);
    if (!radios.length) return 0;
    await run(
      db,
      `INSERT OR REPLACE INTO call_radios (transcription_id, seq, radio_id, alias)
       VALUES ${radios.map(() => '(?, ?, ?, ?)').join(', ')}`,
      radios.flatMap((radio, i) => [callId, i, radio.id, radio.alias]),
    );
    return radios.length;
  } catch (_) {
    return 0;
  }
}

module.exports = {
  RADIUS_M,
  QUIET_S,
  MAX_S,
  distanceM,
  findIncident,
  assign,
  refresh,
  tidy,
  pending,
  move,
  remove,
  sweep,
  follow,
  radiosOf,
  saveRadios,
};
