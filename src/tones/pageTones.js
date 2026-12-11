'use strict';

/**
 * Pager tones: the long steady tones a dispatcher sends to set off pagers
 * (two-tone sequential pages, long-tone pages). They are much louder than the
 * voice that follows, and Whisper hears a call that is only tones as "you".
 *
 * When a call arrives we look for steady tones and then, per PAGE_TONES:
 *   cut    (default) remove them from the saved audio
 *   quiet  turn them down (about -26 dB) so the page is still audible
 *   off    leave the audio alone
 * A call that is nothing but tones is quieted instead of cut (nothing would be left).
 */

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const RATE = 8000;           // analysis sample rate
const WIN = 400;             // 50 ms windows
const WIN_S = WIN / RATE;
const MIN_HZ = 280;          // pager tone plans sit between ~280 and ~3000 Hz
const MAX_HZ = 3000;
const STEP_HZ = 10;
const MIN_LEVEL_DB = -35;    // quieter windows never count as a tone
const MIN_PURITY = 0.3;      // share of a window's power at its strongest frequency
const SAME_TONE_HZ = 40;     // tones through a digital vocoder wobble by ~20 Hz
const MAX_GAP = 2;           // windows a tone may drop out for and still be one tone
const SHORT_FIRST_TONE = 0.4; // seconds, for the first tone of a two-tone page
const QUIET_GAIN = 0.05;     // about -26 dB

const NFFT = 512;            // coarse search; the peak is then refined in STEP_HZ steps
const BIN_HZ = RATE / NFFT;
const LO_BIN = Math.floor(MIN_HZ / BIN_HZ);
const HI_BIN = Math.ceil(MAX_HZ / BIN_HZ);
const TW_RE = new Float64Array(NFFT / 2);
const TW_IM = new Float64Array(NFFT / 2);
for (let k = 0; k < NFFT / 2; k++) {
  TW_RE[k] = Math.cos((-2 * Math.PI * k) / NFFT);
  TW_IM[k] = Math.sin((-2 * Math.PI * k) / NFFT);
}
const BITREV = new Uint16Array(NFFT);
for (let i = 0, bits = Math.log2(NFFT); i < NFFT; i++) {
  let r = 0;
  for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
  BITREV[i] = r;
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'buffer', maxBuffer: 1 << 28 }, (err, stdout, stderr) => {
      if (err) {
        err.message += ` ${String(stderr || '').trim().slice(0, 300)}`;
        reject(err);
      } else resolve(stdout);
    });
  });
}

async function decode(file) {
  const pcm = await run('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-']);
  const n = Math.floor(pcm.length / 2);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = pcm.readInt16LE(i * 2) / 32768;
  return x;
}

// Power of one frequency in x[s .. s+WIN), scaled so a pure tone's equals the window's total power.
function goertzel(x, s, hz) {
  const c = 2 * Math.cos((2 * Math.PI * hz) / RATE);
  let a = 0;
  let b = 0;
  for (let i = 0; i < WIN; i++) {
    const y = x[s + i] + c * a - b;
    b = a;
    a = y;
  }
  return (a * a + b * b - c * a * b) / (WIN / 2);
}

// Strongest FFT bin between MIN_HZ and MAX_HZ, as a frequency.
function coarsePeak(x, s, re, im) {
  re.fill(0);
  im.fill(0);
  for (let i = 0; i < WIN; i++) re[BITREV[i]] = x[s + i];
  for (let size = 2; size <= NFFT; size <<= 1) {
    const half = size >> 1;
    const step = NFFT / size;
    for (let start = 0; start < NFFT; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = TW_RE[k * step];
        const wi = TW_IM[k * step];
        const j = start + k + half;
        const tr = wr * re[j] - wi * im[j];
        const ti = wr * im[j] + wi * re[j];
        re[j] = re[start + k] - tr;
        im[j] = im[start + k] - ti;
        re[start + k] += tr;
        im[start + k] += ti;
      }
    }
  }
  let best = -1;
  let bin = LO_BIN;
  for (let k = LO_BIN; k <= HI_BIN; k++) {
    const p = re[k] * re[k] + im[k] * im[k];
    if (p > best) {
      best = p;
      bin = k;
    }
  }
  return bin * BIN_HZ;
}

// Level, strongest frequency and the share of the power at it, per window.
// Yields to the event loop now and then: a long call must not stall uploads.
async function analyse(x) {
  const out = [];
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  for (let s = 0, n = 0; s + WIN <= x.length; s += WIN, n++) {
    if (n % 100 === 99) await new Promise((r) => setImmediate(r));
    let total = 0;
    for (let i = 0; i < WIN; i++) total += x[s + i] * x[s + i];
    const db = 10 * Math.log10(total / WIN + 1e-12);
    if (db < MIN_LEVEL_DB) {
      out.push({ db, hz: 0, purity: 0 });
      continue;
    }
    const near = Math.round(coarsePeak(x, s, re, im) / STEP_HZ) * STEP_HZ;
    let best = 0;
    let bestHz = near;
    for (let hz = Math.max(MIN_HZ, near - 30); hz <= Math.min(MAX_HZ, near + 30); hz += STEP_HZ) {
      const p = goertzel(x, s, hz);
      if (p > best) {
        best = p;
        bestHz = hz;
      }
    }
    out.push({ db, hz: bestHz, purity: total > 0 ? best / total : 0 });
  }
  return out;
}

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}

/**
 * Steady tones of at least minSeconds, plus a shorter first tone (from
 * SHORT_FIRST_TONE seconds) that runs straight into a long one, as in a
 * two-tone page. Times are seconds into the clip.
 * Returns { tones: [{ hz, start, end }], duration, voiceSeconds }.
 *
 * On real dispatch audio, voice never held one frequency for more than
 * 0.65 s, while page tones ran 1 s and 3 s; hence the 0.8 s default.
 */
async function findTones(x, minSeconds = 0.8) {
  const wins = await analyse(x);
  const runs = [];
  let cur = null;
  wins.forEach((w, i) => {
    const tonal = w.db >= MIN_LEVEL_DB && w.purity >= MIN_PURITY;
    if (tonal && cur && i - cur.last - 1 <= MAX_GAP && Math.abs(w.hz - median(cur.hzs)) <= SAME_TONE_HZ) {
      cur.last = i;
      cur.hzs.push(w.hz);
    } else if (tonal) {
      if (cur) runs.push(cur);
      cur = { first: i, last: i, hzs: [w.hz] };
    } else if (cur && i - cur.last > MAX_GAP) {
      runs.push(cur);
      cur = null;
    }
  });
  if (cur) runs.push(cur);

  const len = (r) => (r.last - r.first + 1) * WIN_S;
  const tones = runs
    .filter((r, i) => {
      if (len(r) >= minSeconds) return true;
      const next = runs[i + 1];
      return len(r) >= SHORT_FIRST_TONE && next && next.first - r.last - 1 <= MAX_GAP + 1 && len(next) >= minSeconds;
    })
    .map((r) => ({
      hz: Math.round(median(r.hzs)),
      start: +(r.first * WIN_S).toFixed(2),
      end: +((r.last + 1) * WIN_S).toFixed(2),
    }));

  // Sound outside the tones (anything above the noise floor), to tell a
  // tones-only page from a page followed by voice.
  const inTone = (i) => tones.some((t) => i * WIN_S >= t.start - 0.1 && (i + 1) * WIN_S <= t.end + 0.15);
  const voiceSeconds = wins.reduce((n, w, i) => n + (w.db >= MIN_LEVEL_DB && !inTone(i) ? WIN_S : 0), 0);

  return { tones, duration: x.length / RATE, voiceSeconds: +voiceSeconds.toFixed(2) };
}

async function probe(file) {
  try {
    const out = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,sample_rate,channels,bit_rate', '-of', 'json', file,
    ]);
    return (JSON.parse(out.toString()).streams || [])[0] || {};
  } catch (_) {
    return {};
  }
}

function encodeArgs(ext, info) {
  const args = [];
  if (info.sample_rate) args.push('-ar', String(info.sample_rate));
  if (info.channels) args.push('-ac', String(info.channels));
  const kbps = info.bit_rate ? `${Math.max(16, Math.round(Number(info.bit_rate) / 1000))}k` : null;
  if (ext === '.mp3') args.push('-c:a', 'libmp3lame', ...(kbps ? ['-b:a', kbps] : ['-q:a', '6']));
  else if (ext === '.m4a' || ext === '.aac' || ext === '.mp4') args.push('-c:a', 'aac', ...(kbps ? ['-b:a', kbps] : []));
  else if (ext === '.wav') args.push('-c:a', 'pcm_s16le');
  return args;
}

/**
 * Find pager tones in `file` and cut or quiet them in place.
 * Returns null when there are none (or mode is off), otherwise
 * { tones, tonesOnly, mode } where mode is what was done to the audio.
 */
async function processFile(file, { mode = 'cut', minSeconds = 0.8, keepTiming = false } = {}) {
  mode = String(mode || 'cut').toLowerCase();
  if (mode === 'off' || mode === 'false') return null;

  const found = await findTones(await decode(file), minSeconds);
  if (!found.tones.length) return null;

  const tonesOnly = found.voiceSeconds < 0.4;
  // Nothing would be left of a tones-only call, and a call whose parts are
  // located by time (merged TrunkRecorder calls) must keep its length.
  const applied = mode === 'cut' && (tonesOnly || keepTiming) ? 'quiet' : mode === 'quiet' ? 'quiet' : 'cut';

  const spans = found.tones.map((t) => [Math.max(0, t.start - 0.05), Math.min(found.duration, t.end + 0.1)]);
  const expr = spans.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join('+');
  const filter = applied === 'cut'
    ? `aselect='not(${expr})',asetpts=N/SR/TB`
    : `volume=${QUIET_GAIN}:enable='${expr}'`;

  const ext = path.extname(file).toLowerCase();
  const tmp = path.join(path.dirname(file), `.${path.basename(file, ext)}.tones${ext}`);
  try {
    await run('ffmpeg', ['-v', 'error', '-y', '-i', file, '-af', filter, ...encodeArgs(ext, await probe(file)), tmp]);
    await fs.promises.rename(tmp, file);
  } catch (e) {
    fs.unlink(tmp, () => {});
    throw e;
  }
  return { tones: found.tones, tonesOnly, mode: applied };
}

/** "1157 / 570 Hz" */
function label(tones) {
  return `${tones.map((t) => t.hz).join(' / ')} Hz`;
}

module.exports = { processFile, findTones, decode, label };
