'use strict';

/**
 * Old calls removed for good: those older than CALL_RETENTION_DAYS (0 = keep
 * them forever), and the radio IDs heard on calls after RADIO_KEEP_DAYS,
 * whatever that setting is (the incident code reads only the last week).
 *
 * A call in an incident goes only once the whole incident is older than the
 * cutoff, so a marker never loses part of its calls; other calls go by their
 * own time. With a call go its recording (if one is still stored), its audio
 * blob, radio IDs and follow-up link; an incident goes with its last call.
 *
 * No transaction (the connection is shared with call saving): each step is a
 * plain statement, in an order (recording, links, call, incident) that leaves
 * nothing a later run cannot finish if a run is cut off halfway.
 */

const RADIO_KEEP_DAYS = 14;
const DAY_S = 24 * 60 * 60;
const BATCH = 500;
const RADIO_BATCH = 5000;

const all = (db, sql, params = []) => new Promise((resolve, reject) => {
  db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});
const run = (db, sql, params = []) => new Promise((resolve, reject) => {
  db.run(sql, params, function onRun(err) { if (err) reject(err); else resolve(this.changes || 0); });
});
// A table an older or newer database may not have yet.
const unlessNoTable = (err) => {
  if (/no such table/i.test(err.message)) return 0;
  throw err;
};
const marks = (list) => list.map(() => '?').join(',');

/** The stored recording of a call, as pruneOldRecordings in bot.js reads it. */
function recordingKey(row) {
  if (row.storage_key) return row.storage_key;
  return row.storage_mode == null ? row.audio_file_path || null : null;
}

async function removeCalls(db, rows) {
  const ids = rows.map((row) => row.id);
  await run(db, `DELETE FROM audio_files WHERE transcription_id IN (${marks(ids)})`, ids).catch(unlessNoTable);
  await run(db, `DELETE FROM incident_followups WHERE transcription_id IN (${marks(ids)})`, ids).catch(unlessNoTable);
  await run(db, `DELETE FROM call_radios WHERE transcription_id IN (${marks(ids)})`, ids).catch(unlessNoTable);
  const calls = await run(db, `DELETE FROM transcriptions WHERE id IN (${marks(ids)})`, ids);
  const incidentIds = [...new Set(rows.map((row) => row.incident_id).filter((id) => id != null))];
  let incidents = 0;
  if (incidentIds.length) {
    incidents = await run(
      db,
      `DELETE FROM incidents WHERE id IN (${marks(incidentIds)})
         AND NOT EXISTS (SELECT 1 FROM transcriptions t WHERE t.incident_id = incidents.id)`,
      incidentIds,
    ).catch(unlessNoTable);
    await run(
      db,
      `DELETE FROM incident_followups WHERE incident_id IN (${marks(incidentIds)})
         AND incident_id NOT IN (SELECT id FROM incidents)`,
      incidentIds,
    ).catch(unlessNoTable);
  }
  return { calls, incidents };
}

/**
 * Removes the calls older than `days` days (nothing when days is 0) and the
 * radio IDs older than RADIO_KEEP_DAYS. storage: the audio storage backend (or
 * null). Returns { calls, incidents, radios, kept } (kept: calls left because
 * their recording would not delete; the next run tries again).
 */
async function pruneOldCalls(db, { days = 0, storage = null, now = Math.floor(Date.now() / 1000), log = null } = {}) {
  const out = { calls: 0, incidents: 0, radios: 0, kept: 0 };

  if (days > 0) {
    const cutoff = now - days * DAY_S;
    // A cursor (timestamp, id), so a call that is kept is not met again this run.
    let lastTs = -1;
    let lastId = 0;
    for (;;) {
      const rows = await all(
        db,
        `SELECT t.id, t.timestamp, t.incident_id, t.storage_key, t.storage_mode, t.audio_file_path
           FROM transcriptions t
          WHERE t.timestamp >= ? AND t.timestamp < ?
            AND (t.timestamp > ? OR t.id > ?)
            AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.id = t.incident_id AND i.last_ts >= ?)
          ORDER BY t.timestamp, t.id
          LIMIT ${BATCH}`,
        [lastTs, cutoff, lastTs, lastId, cutoff],
      );
      if (!rows.length) break;
      lastTs = rows[rows.length - 1].timestamp;
      lastId = rows[rows.length - 1].id;
      const removable = [];
      for (const row of rows) {
        const key = storage ? recordingKey(row) : null;
        if (key) {
          try {
            await storage.delete(key);
          } catch (err) {
            out.kept += 1;
            if (log && out.kept === 1) log.warn(`Retention: could not delete the recording ${key}: ${err.message} (its call is kept for now)`);
            continue;
          }
        }
        removable.push(row);
      }
      if (removable.length) {
        const gone = await removeCalls(db, removable);
        out.calls += gone.calls;
        out.incidents += gone.incidents;
      }
    }
  }

  // Radio IDs by call id: every call before the first one of the last 14 days.
  const [first] = await all(db, 'SELECT MIN(id) AS id FROM transcriptions WHERE timestamp >= ?', [now - RADIO_KEEP_DAYS * DAY_S]);
  if (first && first.id != null) {
    for (;;) {
      const removed = await run(
        db,
        `DELETE FROM call_radios WHERE rowid IN (
           SELECT rowid FROM call_radios WHERE transcription_id < ? LIMIT ${RADIO_BATCH})`,
        [first.id],
      ).catch(unlessNoTable);
      out.radios += removed;
      if (removed < RADIO_BATCH) break;
    }
  }
  return out;
}

module.exports = { pruneOldCalls, RADIO_KEEP_DAYS };
