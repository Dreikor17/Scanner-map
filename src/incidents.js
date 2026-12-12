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
 * Each call's radio IDs are saved too (call_radios). Nothing reads them yet:
 * they are what linking follow-up traffic by unit will need. They sit in their
 * own table so the map's "SELECT t.*" queries never send them to browsers.
 *
 * Every function takes an open sqlite3 Database (callback API).
 */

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
  await run(db, `UPDATE transcriptions SET incident_id = NULL, link_reason = NULL WHERE incident_id IS NOT NULL AND lat IS NULL`);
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
  return gone.changes;
}

/** Leftovers of calls deleted some other way. */
async function sweep(db) {
  await run(db, `DELETE FROM incidents WHERE id NOT IN (SELECT incident_id FROM transcriptions WHERE incident_id IS NOT NULL)`);
  await run(db, `DELETE FROM call_radios WHERE transcription_id NOT IN (SELECT id FROM transcriptions)`);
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

/** Save a call's radios. Never throws: a call is worth more than its radio IDs. */
async function saveRadios(db, callId, upload) {
  try {
    const radios = radiosOf(upload);
    for (let i = 0; i < radios.length; i += 1) {
      await run(
        db,
        `INSERT OR REPLACE INTO call_radios (transcription_id, seq, radio_id, alias) VALUES (?, ?, ?, ?)`,
        [callId, i, radios[i].id, radios[i].alias],
      );
    }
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
  radiosOf,
  saveRadios,
};
