'use strict';

/**
 * SQLite write-ahead log (WAL) for botdata.db.
 *
 * Both processes use the same database file: bot.js saves every call, and the
 * map server reads it every 2 seconds. In SQLite's default mode a reader holds
 * off every writer (and the other way round), and each commit waits for the
 * disk several times. In WAL mode readers and the writer no longer block each
 * other, and with synchronous=NORMAL a commit no longer waits for the disk (a
 * power cut can lose the last commits, never the database).
 *
 * WAL needs the database on a local disk: its shared-memory file does not work
 * on network shares or FUSE (such as Unraid's /mnt/user without exclusive
 * shares). On those the database stays in its old mode. SQLITE_WAL=on forces
 * WAL, SQLITE_WAL=off keeps the old mode; the default is auto.
 */

const fs = require('fs');
const path = require('path');

// statfs() filesystem types where WAL is unsafe.
const UNSAFE_FILESYSTEMS = new Map([
  [0x65735546, 'FUSE'],
  [0x6969, 'NFS'],
  [0xff534d42, 'SMB'],
  [0xfe534d42, 'SMB'],
  [0x517b, 'SMB'],
  [0x01021997, '9p'],
]);

const get = (db, sql) => new Promise((resolve, reject) => {
  db.get(sql, (err, row) => (err ? reject(err) : resolve(row || {})));
});
const run = (db, sql) => new Promise((resolve, reject) => {
  db.run(sql, (err) => (err ? reject(err) : resolve()));
});

/** The statfs type of the disk holding file (the real file, not a link to it), or null. */
function filesystemType(file) {
  return new Promise((resolve) => {
    if (typeof fs.statfs !== 'function') return resolve(null);
    let target = file;
    try { target = fs.realpathSync(file); } catch (_) { target = path.dirname(path.resolve(file)); }
    fs.statfs(target, (err, stats) => resolve(err ? null : stats.type));
  });
}

/**
 * Which journal mode the database should use: { mode: 'wal'|'delete', why }.
 * why is set when WAL is not used.
 */
async function wantedMode(file, setting = process.env.SQLITE_WAL) {
  const choice = String(setting || 'auto').trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(choice)) return { mode: 'delete', why: 'SQLITE_WAL=off' };
  if (['on', 'true', '1', 'yes'].includes(choice)) return { mode: 'wal' };
  const type = await filesystemType(file);
  if (type == null) return { mode: 'delete', why: 'the type of its disk could not be read' };
  const unsafe = UNSAFE_FILESYSTEMS.get(type);
  if (unsafe) return { mode: 'delete', why: `it is on ${unsafe} storage (set SQLITE_WAL=on to use WAL anyway)` };
  return { mode: 'wal' };
}

/**
 * Called once by bot.js before anything else uses the database (the map server
 * is started after it). Switches the file to WAL, or back out of it when its
 * disk is unsafe for WAL. Never throws: on any problem the mode stays as it was.
 * Returns { mode, changed, why, error }.
 */
async function setUpDatabaseFile(db, file) {
  const result = { mode: null, changed: false, why: null, error: null };
  try {
    const wanted = await wantedMode(file);
    result.why = wanted.why || null;
    const current = String((await get(db, 'PRAGMA journal_mode')).journal_mode || '').toLowerCase();
    result.mode = current;
    // Only WAL <-> the default mode; a mode someone chose on purpose otherwise stays.
    if ((wanted.mode === 'wal' && current !== 'wal') || (wanted.mode === 'delete' && current === 'wal')) {
      const row = await get(db, `PRAGMA journal_mode = ${wanted.mode.toUpperCase()}`);
      result.mode = String(row.journal_mode || '').toLowerCase();
      result.changed = result.mode !== current;
    }
    await setUpConnection(db, result.mode);
  } catch (err) {
    result.error = err.message;
  }
  return result;
}

/**
 * Per connection (both processes): in WAL mode a commit need not wait for the
 * disk; in any other mode it must (SQLite's default, FULL). Never throws.
 * Returns the journal mode.
 */
async function setUpConnection(db, mode = null) {
  try {
    const current = mode || String((await get(db, 'PRAGMA journal_mode')).journal_mode || '').toLowerCase();
    await run(db, `PRAGMA synchronous = ${current === 'wal' ? 'NORMAL' : 'FULL'}`);
    return current;
  } catch (_) {
    return null;
  }
}

module.exports = { setUpDatabaseFile, setUpConnection, wantedMode, UNSAFE_FILESYSTEMS };
