'use strict';

const { createLogger } = require('../logger');

const log = createLogger('db:migrate');

/**
 * Idempotent schema upgrades + performance indexes.
 * Accepts an open sqlite3 Database handle (callback API) and returns a Promise.
 *
 * Safe to run on every boot.
 */
function runMigrations(db) {
  const statements = [
    // ----- Performance indexes (the big win: these queries were full scans) -----
    `CREATE INDEX IF NOT EXISTS idx_transcriptions_talkgroup
       ON transcriptions(talk_group_id)`,
    `CREATE INDEX IF NOT EXISTS idx_transcriptions_timestamp
       ON transcriptions(timestamp)`,
    `CREATE INDEX IF NOT EXISTS idx_transcriptions_tg_ts
       ON transcriptions(talk_group_id, timestamp)`,
    // Located calls only: the map, the purge and the incident code ask for the
    // located calls of a time window, a small share of all calls.
    `CREATE INDEX IF NOT EXISTS idx_transcriptions_located
       ON transcriptions(timestamp) WHERE lat IS NOT NULL`,
    // No query used these; each cost a little on every saved call. The
    // coordinates one made SQLite walk every call without a location.
    `DROP INDEX IF EXISTS idx_transcriptions_latlon`,
    `DROP INDEX IF EXISTS idx_transcriptions_category`,
    `DROP INDEX IF EXISTS idx_transcriptions_system`,
    `CREATE INDEX IF NOT EXISTS idx_audio_files_transcription
       ON audio_files(transcription_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_token
       ON sessions(token)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_user
       ON sessions(user_id)`,
    // Multi-system support: talkgroups are keyed by (system, id). The
    // transcriptions(system) index is created later, after the column is added.
    `CREATE INDEX IF NOT EXISTS idx_talk_groups_id
       ON talk_groups(id)`,

    // ----- Incidents: calls about the same event, grouped (src/incidents.js) -----
    `CREATE TABLE IF NOT EXISTS incidents (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       first_ts INTEGER NOT NULL,
       last_ts INTEGER NOT NULL,
       lat REAL NOT NULL,
       lon REAL NOT NULL,
       address TEXT,
       call_count INTEGER NOT NULL DEFAULT 1
     )`,
    `CREATE INDEX IF NOT EXISTS idx_incidents_last
       ON incidents(last_ts)`,
    // The radios heard on each call. Its own table, so "SELECT t.*" map
    // queries never send radio IDs to browsers.
    `CREATE TABLE IF NOT EXISTS call_radios (
       transcription_id INTEGER NOT NULL,
       seq INTEGER NOT NULL DEFAULT 0,
       radio_id TEXT NOT NULL,
       alias TEXT,
       PRIMARY KEY (transcription_id, seq)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_call_radios_radio
       ON call_radios(radio_id)`,
    // Unit traffic linked to an incident although it has no address. reason:
    // 'unit' (the unit answered the page by name) or 'radio' (its radio was
    // followed from there); ends: the unit said it was done; tie_ts: when the
    // radio was tied to the incident.
    `CREATE TABLE IF NOT EXISTS incident_followups (
       transcription_id INTEGER PRIMARY KEY,
       incident_id INTEGER NOT NULL,
       radio_id TEXT NOT NULL,
       ts INTEGER NOT NULL,
       reason TEXT NOT NULL,
       ends INTEGER NOT NULL DEFAULT 0,
       tie_ts INTEGER
     )`,
    `CREATE INDEX IF NOT EXISTS idx_incident_followups_incident
       ON incident_followups(incident_id)`,
    `CREATE INDEX IF NOT EXISTS idx_incident_followups_ts
       ON incident_followups(ts)`,

    // ----- New columns for externalized audio storage (nullable, backwards compatible) -----
    // storage_key  : object key in the configured storage backend
    // storage_mode : which backend the audio lives in (local/s3/r2/b2/minio/db)
  ];

  return new Promise((resolve, reject) => {
    db.serialize(() => {
      let pending = statements.length;
      let failed = false;

      const done = (err) => {
        if (failed) return;
        if (err && !/no such table/i.test(err.message)) {
          failed = true;
          log.error(`migration failed: ${err.message}`);
          return reject(err);
        }
        // "no such table" just means the schema hasn't been created yet; the
        // index will be created on a later run once tables exist.
        if (--pending === 0) {
          // Add nullable columns separately (ALTER TABLE errors if column exists).
          // category: the AI's one-word kind of call (older databases lack it).
          addColumnIfMissing(db, 'transcriptions', 'category', 'TEXT', () => {
          addColumnIfMissing(db, 'transcriptions', 'storage_key', 'TEXT', () => {
            addColumnIfMissing(db, 'transcriptions', 'storage_mode', 'TEXT', () => {
              addColumnIfMissing(db, 'transcriptions', 'system', 'TEXT', () => {
                // page_tones: JSON of the pager tones cut from a call (src/tones/pageTones.js).
                addColumnIfMissing(db, 'transcriptions', 'page_tones', 'TEXT', () => {
                  addIncidentLinks(db, () => {
                    migrateTalkGroupsToComposite(db, () => {
                      addCallProgress(db, () => {
                        log.info('migrations complete (indexes + storage + multi-system + incidents ensured)');
                        resolve();
                      });
                    });
                  });
                });
              });
            });
          });
          });
        }
      };

      for (const sql of statements) db.run(sql, done);
      if (statements.length === 0) done();
    });
  });
}

function addColumnIfMissing(db, table, column, type, cb) {
  db.all(`PRAGMA table_info(${table})`, (err, rows) => {
    if (err) {
      // Table may not exist yet on a brand-new DB; ignore and continue.
      return cb();
    }
    // PRAGMA table_info returns an empty set (no error) when the table doesn't
    // exist yet — e.g. during first-time setup before the bot creates schema.
    // Skip silently so we don't emit "no such table" warnings.
    if (!rows || rows.length === 0) return cb();
    const exists = rows.some((r) => r.name === column);
    if (exists) return cb();
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`, (alterErr) => {
      if (alterErr && !/duplicate column/i.test(alterErr.message)) {
        log.warn(`could not add ${table}.${column}: ${alterErr.message}`);
      } else if (!alterErr) {
        log.info(`added column ${table}.${column}`);
      }
      cb();
    });
  });
}

/**
 * unfinished: 1 while a call's text and address are still being worked out,
 * NULL once they are settled (and on every older row). A call that a restart
 * cut off is found by it and finished at the next start. The partial index
 * holds only those few rows.
 * heard_address: the address the AI heard when the lookup could not place it.
 */
function addCallProgress(db, cb) {
  addColumnIfMissing(db, 'transcriptions', 'unfinished', 'INTEGER', () => {
    addColumnIfMissing(db, 'transcriptions', 'heard_address', 'TEXT', () => {
      // An error (no transcriptions table yet on a new install) is retried on the next start.
      db.run(
        `CREATE INDEX IF NOT EXISTS idx_transcriptions_unfinished
           ON transcriptions(id) WHERE unfinished = 1`,
        () => cb()
      );
    });
  });
}

/**
 * A call's incident (incident_id) and why it was linked to it (link_reason),
 * with the indexes the grouping uses. All three are partial, so they hold only
 * the few calls they are for and stay small however many calls are stored:
 * calls in an incident, located calls not grouped yet, and grouped calls that
 * lost their location. (The first used to hold every call: SQLite then used
 * it to walk all calls without an incident.)
 */
function addIncidentLinks(db, cb) {
  addColumnIfMissing(db, 'transcriptions', 'incident_id', 'INTEGER', () => {
    addColumnIfMissing(db, 'transcriptions', 'link_reason', 'TEXT', () => {
      const indexes = [
        `CREATE INDEX IF NOT EXISTS idx_transcriptions_in_incident
           ON transcriptions(incident_id) WHERE incident_id IS NOT NULL`,
        `DROP INDEX IF EXISTS idx_transcriptions_incident`,
        `CREATE INDEX IF NOT EXISTS idx_transcriptions_unlinked
           ON transcriptions(timestamp) WHERE incident_id IS NULL AND lat IS NOT NULL`,
        `CREATE INDEX IF NOT EXISTS idx_transcriptions_detached
           ON transcriptions(incident_id) WHERE incident_id IS NOT NULL AND lat IS NULL`,
      ];
      // Errors (no transcriptions table yet on a new install) are retried on the next start.
      const next = () => {
        const sql = indexes.shift();
        if (!sql) return cb();
        return db.run(sql, () => next());
      };
      next();
    });
  });
}

/**
 * Rebuild the talk_groups table so its primary key is (system, id) instead of
 * just id. Talkgroup IDs collide across radio systems, and the old PK(id) caused
 * INSERT OR REPLACE to silently overwrite one system's talkgroup with another's.
 *
 * Idempotent: if the table already has a `system` column we assume it's migrated.
 * If the table doesn't exist yet (fresh DB), bot.js creates it with the new
 * schema directly, so there's nothing to do here.
 */
function migrateTalkGroupsToComposite(db, cb) {
  db.all(`PRAGMA table_info(talk_groups)`, (err, rows) => {
    if (err || !rows || rows.length === 0) {
      // Table doesn't exist yet; the CREATE TABLE in bot.js handles new schema.
      return cb();
    }
    const hasSystem = rows.some((r) => r.name === 'system');
    if (hasSystem) return cb(); // already migrated

    log.info('migrating talk_groups to composite key (system, id)...');
    const sql = `
      BEGIN TRANSACTION;
      CREATE TABLE talk_groups_new (
        id TEXT NOT NULL,
        system TEXT NOT NULL DEFAULT '',
        hex TEXT,
        alpha_tag TEXT,
        mode TEXT,
        description TEXT,
        tag TEXT,
        county TEXT,
        PRIMARY KEY (system, id)
      );
      INSERT INTO talk_groups_new (id, system, hex, alpha_tag, mode, description, tag, county)
        SELECT id, '', hex, alpha_tag, mode, description, tag, county FROM talk_groups;
      DROP TABLE talk_groups;
      ALTER TABLE talk_groups_new RENAME TO talk_groups;
      CREATE INDEX IF NOT EXISTS idx_talk_groups_id ON talk_groups(id);
      COMMIT;
    `;
    db.exec(sql, (execErr) => {
      if (execErr) {
        log.error(`talk_groups migration failed, rolling back: ${execErr.message}`);
        db.exec('ROLLBACK;', () => cb());
      } else {
        log.info('talk_groups migrated to (system, id) key');
        cb();
      }
    });
  });
}

module.exports = { runMigrations, addColumnIfMissing };
