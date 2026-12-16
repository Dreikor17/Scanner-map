// bot.js - Call ingestion, transcription, geocoding and AI summaries; also launches the webserver

require('dotenv').config();

// Get environment variables first, before any usage
const {
  BOT_PORT: PORT,  
  PUBLIC_DOMAIN,
  TIMEZONE,
  API_KEY_FILE,
  SUMMARY_LOOKBACK_HOURS,
  TRANSCRIPTION_MODE,
  FASTER_WHISPER_SERVER_URL,
  WHISPER_MODEL,
  STORAGE_MODE,
  S3_ENDPOINT,
  S3_BUCKET_NAME,
  S3_ACCESS_KEY_ID,
  S3_SECRET_ACCESS_KEY,
  ASK_AI_LOOKBACK_HOURS,
  MAX_CONCURRENT_TRANSCRIPTIONS,
  // --- NEW: AI Provider Env Vars ---
  AI_PROVIDER,
  OPENAI_API_KEY,
  OPENAI_MODEL,
  OLLAMA_URL,
  OLLAMA_MODEL,
  TRANSCRIPTION_DEVICE,
  // --- NEW: Python Command Override ---
  PYTHON_COMMAND,
  // --- NEW: Auto-update Control ---
  // Off unless set to true (as .env.example says): installs and upgrades
  // Python packages at every start.
  AUTO_UPDATE_PYTHON_PACKAGES = 'false',
  // --- NEW: ICAD Transcription Env Vars ---
  ICAD_URL,
  ICAD_PROFILE,
  ICAD_API_KEY,
  // --- NEW: OpenAI Transcription Prompting ---
  OPENAI_TRANSCRIPTION_PROMPT,
  OPENAI_TRANSCRIPTION_MODEL,
  OPENAI_TRANSCRIPTION_TEMPERATURE,
  // --- Webserver Env Vars ---
  WEBSERVER_PORT = '3001',
  WEBSERVER_PASSWORD,
  ENABLE_AUTH = 'false',
  SESSION_DURATION_DAYS = '7',
  MAX_SESSIONS_PER_USER = '5',
  // --- NEW: Two-Tone Detection Env Vars ---
  ENABLE_TWO_TONE_MODE = 'false',
  TWO_TONE_TALK_GROUPS: twoToneTalkGroupsString,
  TWO_TONE_QUEUE_SIZE,
  TONE_DETECTION_TYPE,
  TWO_TONE_MIN_TONE_LENGTH,
  TWO_TONE_MAX_TONE_LENGTH,
  PULSED_MIN_CYCLES,
  PULSED_MIN_ON_MS,
  PULSED_MAX_ON_MS,
  PULSED_MIN_OFF_MS,
  PULSED_MAX_OFF_MS,
  PULSED_BANDWIDTH_HZ,
  LONG_TONE_MIN_LENGTH,
  LONG_TONE_BANDWIDTH_HZ,
  TONE_DETECTION_THRESHOLD,
  TONE_FREQUENCY_BAND,
  TONE_TIME_RESOLUTION_MS
} = process.env;

// --- VALIDATE AI-RELATED ENV VARS ---
if (!AI_PROVIDER) {
  console.error("FATAL: AI_PROVIDER is not set in the .env file. Please specify 'ollama' or 'openai'.");
  process.exit(1);
}

if (AI_PROVIDER.toLowerCase() === 'openai') {
  if (!OPENAI_API_KEY || !OPENAI_MODEL) {
      console.error("FATAL: AI_PROVIDER is 'openai', but OPENAI_API_KEY or OPENAI_MODEL is missing in the .env file.");
      process.exit(1);
  }
} else if (AI_PROVIDER.toLowerCase() === 'ollama') {
  if (!OLLAMA_URL || !OLLAMA_MODEL) {
      console.error("FATAL: AI_PROVIDER is 'ollama', but OLLAMA_URL or OLLAMA_MODEL is missing in the .env file.");
      process.exit(1);
  }
} else {
  console.error(`FATAL: Invalid AI_PROVIDER specified in .env file: '${AI_PROVIDER}'. Must be 'openai' or 'ollama'.`);
  process.exit(1);
}
// --- END VALIDATION ---

// --- VALIDATE TRANSCRIPTION-RELATED ENV VARS ---
const effectiveTranscriptionMode = TRANSCRIPTION_MODE || 'local'; // Keep this to ensure a default
if (!['local', 'remote', 'openai', 'icad'].includes(effectiveTranscriptionMode)) {
  console.error(`FATAL: Invalid TRANSCRIPTION_MODE specified in .env file: '${TRANSCRIPTION_MODE}'. Must be 'local', 'remote', 'openai', or 'icad'.`);
  process.exit(1);
}
if (effectiveTranscriptionMode === 'local' && !TRANSCRIPTION_DEVICE) {
  console.error("FATAL: TRANSCRIPTION_MODE is 'local', but TRANSCRIPTION_DEVICE is missing in the .env file. Please set it to 'cuda' for a GPU or 'cpu' for CPU.");
  process.exit(1);
}
if (effectiveTranscriptionMode === 'remote' && !FASTER_WHISPER_SERVER_URL) {
  console.error("FATAL: TRANSCRIPTION_MODE is 'remote', but FASTER_WHISPER_SERVER_URL is missing in the .env file.");
  process.exit(1);
}
if (effectiveTranscriptionMode === 'openai' && !OPENAI_API_KEY) {
  console.error("FATAL: TRANSCRIPTION_MODE is 'openai', but OPENAI_API_KEY is missing in the .env file. This is required for OpenAI transcriptions.");
  process.exit(1);
}
if (effectiveTranscriptionMode === 'icad' && !ICAD_URL) {
  console.error("FATAL: TRANSCRIPTION_MODE is 'icad', but ICAD_URL is missing in the .env file. Please set it to your ICAD API endpoint URL.");
  process.exit(1);
}
// --- END VALIDATION ---

// Now initialize derived variables
const express = require('express');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { createStorage, isDbMode } = require('./src/storage');
const { runMigrations } = require('./src/db/migrations');
const { setUpDatabaseFile } = require('./src/db/pragmas');
const retention = require('./src/db/retention');
const incidents = require('./src/incidents');
const pageTones = require('./src/tones/pageTones');
// Words Whisper gets wrong ("Czech person" for "check person"), put right
// as each call's text comes back.
const { fixHeardWords } = require('./src/transcriptFixes');
// Once an admin password is set the admin account exists (and guards Settings).
const HAS_ADMIN_PASSWORD = !!(WEBSERVER_PASSWORD && String(WEBSERVER_PASSWORD).trim());
// PAGE_TONES: cut (default) | quiet | off. See src/tones/pageTones.js.
const PAGE_TONES_MODE = String(process.env.PAGE_TONES || 'cut').toLowerCase();
const PAGE_TONES_MIN_SECONDS = parseFloat(process.env.PAGE_TONES_MIN_SECONDS) || 0.8;
const { v4: uuidv4 } = require('uuid');
const busboy = require('busboy');
const sqlite3 = require('sqlite3').verbose();
const { spawn } = require('child_process');
const fetch = require('node-fetch');
const winston = require('winston');
const rootLogFiles = require('./src/rootLogFiles');
const moment = require('moment-timezone');
const readline = require('readline');
const FormData = require('form-data');
const csv = require('csv-parser');
const crypto = require('crypto');
const SUMMARY_INTERVAL = 10 * 60 * 1000; // Changed from 5 to 10 minutes in milliseconds
let lastSummaryUpdate = 0;

// Parse lookback hours from environment with fallback to 1 hour
const parsedLookbackHours = parseFloat(SUMMARY_LOOKBACK_HOURS);
const LOOKBACK_HOURS = isNaN(parsedLookbackHours) ? 1 : parsedLookbackHours;
const LOOKBACK_PERIOD = LOOKBACK_HOURS * 60 * 60 * 1000; // Convert hours to milliseconds

// Talkgroup lists. These are re-read whenever .env changes, so ticking
// talkgroups in Settings takes effect without a restart. Entries may be plain
// ids or "system:id" pairs.
const splitList = (s) => (s ? String(s).split(',').map((x) => x.trim()).filter(Boolean) : []);
let MAPPED_TALK_GROUPS = [];
let IS_MAPPED_TALK_GROUPS_ENABLED = true;
let IS_SUMMARY_TALK_GROUPS_ENABLED = false; // AI summary limited to some talkgroups?
let SUMMARY_TALK_GROUPS = [];
// Transcription filtering: TrunkRecorder sends every call (it can't pre-filter
// like SDRTrunk), so allow a whitelist/blacklist of talkgroups to transcribe.
let TRANSCRIBE_MODE_VALUE = 'all';
let TRANSCRIBE_TALK_GROUPS = [];

function applyTalkGroupSettings(env) {
  MAPPED_TALK_GROUPS = splitList(env.MAPPED_TALK_GROUPS);
  IS_MAPPED_TALK_GROUPS_ENABLED = String(env.ENABLE_MAPPED_TALK_GROUPS ?? 'true').toLowerCase() === 'true';
  IS_SUMMARY_TALK_GROUPS_ENABLED = String(env.ENABLE_SUMMARY_TALK_GROUPS).toLowerCase() === 'true';
  SUMMARY_TALK_GROUPS = splitList(env.SUMMARY_TALK_GROUPS);
  const mode = String(env.TRANSCRIBE_MODE || 'all').toLowerCase();
  TRANSCRIBE_MODE_VALUE = ['all', 'whitelist', 'blacklist'].includes(mode) ? mode : 'all';
  TRANSCRIBE_TALK_GROUPS = splitList(env.TRANSCRIBE_TALK_GROUPS);
}
applyTalkGroupSettings(process.env);

const ENV_FILE_PATH = path.join(process.cwd(), '.env');
fs.watchFile(ENV_FILE_PATH, { interval: 3000 }, (curr, prev) => {
  if (curr.mtimeMs === prev.mtimeMs || !curr.mtimeMs) return;
  try {
    const parsed = require('dotenv').parse(fs.readFileSync(ENV_FILE_PATH));
    applyTalkGroupSettings({ ...process.env, ...parsed });
    logger.info(`Reloaded talkgroup settings from .env (${MAPPED_TALK_GROUPS.length || 'all'} mapped)`);
  } catch (e) {
    logger.warn(`Could not reload talkgroup settings from .env: ${e.message}`);
  }
});

// Decide whether a given call should be transcribed at all.
function shouldTranscribe(talkGroupID, systemName) {
  if (TRANSCRIBE_MODE_VALUE === 'all' || !TRANSCRIBE_TALK_GROUPS.length) return true;
  const id = String(talkGroupID);
  const sys = String(systemName || '').trim().toLowerCase();
  const scoped = sys ? `${sys}:${id}` : null;
  const inList = TRANSCRIBE_TALK_GROUPS.includes(id) || (scoped && TRANSCRIBE_TALK_GROUPS.includes(scoped));
  return TRANSCRIBE_MODE_VALUE === 'whitelist' ? inList : !inList;
}

// Parse Two-Tone configuration
const IS_TWO_TONE_MODE_ENABLED = ENABLE_TWO_TONE_MODE.toLowerCase() === 'true';
const TWO_TONE_TALK_GROUPS = twoToneTalkGroupsString
  ? twoToneTalkGroupsString.split(',').map(id => id.trim())
  : [];
const TWO_TONE_QUEUE_SIZE_VALUE = parseInt(TWO_TONE_QUEUE_SIZE, 10) || 1;
// Validate required two-tone environment variables if two-tone mode is enabled
if (ENABLE_TWO_TONE_MODE && ENABLE_TWO_TONE_MODE.toLowerCase() === 'true') {
  const requiredTwoToneVars = [
    'ENABLE_TWO_TONE_MODE', 'TWO_TONE_TALK_GROUPS', 'TWO_TONE_QUEUE_SIZE',
    'TONE_DETECTION_TYPE', 'TWO_TONE_MIN_TONE_LENGTH', 'TWO_TONE_MAX_TONE_LENGTH',
    'PULSED_MIN_CYCLES', 'PULSED_MIN_ON_MS', 'PULSED_MAX_ON_MS',
    'PULSED_MIN_OFF_MS', 'PULSED_MAX_OFF_MS', 'PULSED_BANDWIDTH_HZ',
    'LONG_TONE_MIN_LENGTH', 'LONG_TONE_BANDWIDTH_HZ', 'TONE_DETECTION_THRESHOLD',
    'TONE_FREQUENCY_BAND', 'TONE_TIME_RESOLUTION_MS'
  ];
  
  const missingVars = requiredTwoToneVars.filter(varName => !process.env[varName]);
  if (missingVars.length > 0) {
    console.error(`FATAL: Two-tone mode is enabled but missing required environment variables: ${missingVars.join(', ')}`);
    console.error('Please add these variables to your .env file. See TWO_TONE_ENV_ADDITIONS.txt for the complete list.');
    process.exit(1);
  }
}

const TWO_TONE_CONFIG = {
  detectionType: TONE_DETECTION_TYPE,
  minToneLength: parseFloat(TWO_TONE_MIN_TONE_LENGTH),
  maxToneLength: parseFloat(TWO_TONE_MAX_TONE_LENGTH),
  pulsedMinCycles: parseInt(PULSED_MIN_CYCLES, 10),
  pulsedMinOnMs: parseInt(PULSED_MIN_ON_MS, 10),
  pulsedMaxOnMs: parseInt(PULSED_MAX_ON_MS, 10),
  pulsedMinOffMs: parseInt(PULSED_MIN_OFF_MS, 10),
  pulsedMaxOffMs: parseInt(PULSED_MAX_OFF_MS, 10),
  pulsedBandwidthHz: parseInt(PULSED_BANDWIDTH_HZ, 10),
  longToneMinLength: parseFloat(LONG_TONE_MIN_LENGTH),
  longToneBandwidthHz: parseInt(LONG_TONE_BANDWIDTH_HZ, 10),
  detectionThreshold: parseFloat(TONE_DETECTION_THRESHOLD),
  frequencyBand: TONE_FREQUENCY_BAND,
  timeResolutionMs: parseInt(TONE_TIME_RESOLUTION_MS, 10)
};

// Parse MAX_CONCURRENT_TRANSCRIPTIONS from env or use default
const parsedMaxConcurrent = parseInt(MAX_CONCURRENT_TRANSCRIPTIONS, 10);
const MAX_CONCURRENT_TRANSCRIPTIONS_VALUE = !isNaN(parsedMaxConcurrent) && parsedMaxConcurrent > 0 ? parsedMaxConcurrent : 3;

// High-volume system optimizations
const MAX_QUEUE_SIZE = 50; // Limit queue size to prevent memory issues
const QUEUE_DRAIN_THRESHOLD = 40; // Start warning when queue gets large
const PRIORITY_QUEUE_THRESHOLD = 30; // Start prioritizing newer items

// NOTE: For very busy systems with lots of concurrent calls, consider:
// 1. Increasing MAX_CONCURRENT_TRANSCRIPTIONS in .env (default is 3, try 5-8 for busy systems)
// 2. Using a faster GPU for local transcription or switching to 'remote' mode
// 3. Monitoring memory usage and adjusting MAX_QUEUE_SIZE if needed
// 4. Consider using 'openai' transcription mode for highest reliability under load

// Two-Tone Detection System
let twoToneQueue = []; // Queue to track calls after two-tone detection
let lastTwoToneTime = 0; // Timestamp of last detected two-tone
let lastDetectedToneGroup = null; // Talk group where last tone was detected

// *** NEW: Tone Detection Queue to prevent race conditions ***
let toneDetectionQueue = []; // Queue for tone detection requests
let isProcessingToneDetection = false; // Flag to prevent concurrent processing

function addToTwoToneQueue(callInfo) {
  logger.info(`Adding call to two-tone queue: ${callInfo.id} (TG ${callInfo.talkGroupID})`);
  twoToneQueue.push({
    ...callInfo,
    addedAt: Date.now()
  });
  
  // Keep queue size manageable - remove old calls for the same talk group
  const sameTgCalls = twoToneQueue.filter(call => call.talkGroupID === callInfo.talkGroupID);
  if (sameTgCalls.length > TWO_TONE_QUEUE_SIZE_VALUE) {
    // Find and remove the oldest call for this talk group
    const oldestIndex = twoToneQueue.findIndex(call => call.talkGroupID === callInfo.talkGroupID);
    if (oldestIndex !== -1) {
      const removed = twoToneQueue.splice(oldestIndex, 1)[0];
      logger.info(`Removed old call from two-tone queue: ${removed.id} (TG ${removed.talkGroupID})`);
    }
  }
}

function shouldCheckForAddress(talkGroupID, transcriptionId, systemName) {
  let shouldCheck = false;
  
  // Check 1: Traditional mapped talk groups (if enabled). Entries may be a plain
  // id (matches that id on any system) or a system-scoped "system:id" pair, so
  // overlapping ids across systems can be mapped independently.
  // An empty list means "every talkgroup", so a fresh install maps calls
  // before anyone has picked talkgroups.
  if (IS_MAPPED_TALK_GROUPS_ENABLED) {
    const sysKey = normalizeSystemLabel(systemName);
    const scoped = sysKey ? `${sysKey}:${talkGroupID}` : null;
    if (!MAPPED_TALK_GROUPS.length || MAPPED_TALK_GROUPS.includes(String(talkGroupID)) || (scoped && MAPPED_TALK_GROUPS.includes(scoped))) {
      shouldCheck = true;
      logger.info(`Address check: Talk group ${talkGroupID}${sysKey ? ` (system ${sysKey})` : ''} is in mapped talk groups`);
    }
  }
  
  // Check 2: Two-tone queue (if two-tone mode is enabled)
  if (IS_TWO_TONE_MODE_ENABLED) {
    const queueIndex = twoToneQueue.findIndex(call => call.id === transcriptionId);
    if (queueIndex !== -1) {
      // Remove from queue since we're processing it
      twoToneQueue.splice(queueIndex, 1);
      shouldCheck = true;
      logger.info(`Address check: Call ${transcriptionId} found in two-tone queue`);
    }
  }
  
  if (!shouldCheck) {
    logger.info(`Address check: Skipping - not in mapped groups (${IS_MAPPED_TALK_GROUPS_ENABLED}) and not in two-tone queue`);
  }
  
  return shouldCheck;
}

function handleToneDetectionResult(hasTwoTone, detectedTones, transcriptionId, talkGroupID, detectedType = 'unknown') {
  if (hasTwoTone) {
    lastTwoToneTime = Date.now();
    lastDetectedToneGroup = talkGroupID; // Store which talk group had the tone
    
    // Clear any existing queue entries for this talk group to start fresh
    const initialQueueLength = twoToneQueue.length;
    twoToneQueue = twoToneQueue.filter(call => call.talkGroupID !== talkGroupID);
    const removedCount = initialQueueLength - twoToneQueue.length;
    if (removedCount > 0) {
      logger.info(`Cleared ${removedCount} existing queue entries for TG ${talkGroupID} after new tone detection`);
    }
    
    // *** NEW: Check if this call needs address extraction ***
    // If this call was skipped for address extraction earlier, process it now
    if (IS_TWO_TONE_MODE_ENABLED && TWO_TONE_TALK_GROUPS.includes(talkGroupID)) {
      // Get the transcription text from the database to check if it has content
      db.get(`SELECT transcription, system FROM transcriptions WHERE id = ?`, [transcriptionId], async (err, row) => {
        if (!err && row && row.transcription && row.transcription.length >= 15) {
          logger.info(`Tone detected on call ID ${transcriptionId} - checking if address extraction was skipped`);
          
          // Check if this call already has coordinates (meaning address was already processed)
          db.get(`SELECT lat, lon FROM transcriptions WHERE id = ?`, [transcriptionId], async (err2, coordRow) => {
            if (!err2 && coordRow && (coordRow.lat === null || coordRow.lon === null)) {
              logger.info(`Address extraction was skipped for tone call ID ${transcriptionId} - processing now`);
              
              try {
                await extractAndProcessAddress(transcriptionId, row.transcription, talkGroupID, row.system);
                logger.info(`Successfully processed address extraction for tone call ID ${transcriptionId}`);
              } catch (addressError) {
                logger.error(`Error processing address extraction for tone call ID ${transcriptionId}: ${addressError.message}`);
              }
            } else if (!err2 && coordRow && coordRow.lat !== null && coordRow.lon !== null) {
              logger.info(`Address extraction already completed for tone call ID ${transcriptionId}`);
            }
          });
        }
      });
    }

    // Build tone details for the main message
    let toneDetails = '';
    if (detectedTones && detectedTones.length > 0) {
      // Build comprehensive tone details including all detected tones
      const toneDetailsList = [];
      
      detectedTones.forEach((tone, index) => {
        if (tone.tone_a && tone.tone_b) {
          // Two-tone sequence with separate fields
          toneDetailsList.push(`${tone.tone_a?.toFixed(1)}Hz + ${tone.tone_b?.toFixed(1)}Hz`);
        } else if (tone.detected) {
          // Handle both single tones and two-tone arrays
          if (Array.isArray(tone.detected)) {
            // Two-tone sequence with array format [freq1, freq2]
            const freq1 = Math.round(tone.detected[0]);
            const freq2 = Math.round(tone.detected[1]);
            const length1 = tone.tone_a_length ? `${tone.tone_a_length.toFixed(1)}s` : '';
            const length2 = tone.tone_b_length ? `${tone.tone_b_length.toFixed(1)}s` : '';
            toneDetailsList.push(`${freq1}Hz (${length1}) + ${freq2}Hz (${length2})`);
          } else {
            // Single frequency (long tone)
            const length = tone.length ? `${tone.length.toFixed(1)}s` : '';
            toneDetailsList.push(`${Math.round(tone.detected)}Hz (${length})`);
          }
        } else if (tone.frequency) {
          // Alternative frequency field
          const length = tone.length ? `${tone.length.toFixed(1)}s` : '';
          toneDetailsList.push(`${tone.frequency?.toFixed(1)}Hz (${length})`);
        }
      });
      
      if (toneDetailsList.length > 0) {
        toneDetails = ` TONE_DETAILS[${detectedType}: ${toneDetailsList.join(' | ')}]TONE_DETAILS`;
      }
    }
    
    logger.info(`Dispatch tone detected on TG ${talkGroupID}!${toneDetails} Next ${TWO_TONE_QUEUE_SIZE_VALUE} calls from this talk group will be checked for addresses`);
    
    // Log additional detected tone frequencies if any
    if (detectedTones && detectedTones.length > 0) {
      detectedTones.forEach((tone, index) => {
        if (tone.tone_a && tone.tone_b) {
          logger.info(`  Tone ${index + 1}: ${tone.tone_a?.toFixed(1)}Hz → ${tone.tone_b?.toFixed(1)}Hz`);
        } else if (tone.detected) {
          // Handle both single tones and two-tone arrays
          if (Array.isArray(tone.detected)) {
            // Two-tone sequence with array format [freq1, freq2]
            const freq1 = tone.detected[0]?.toFixed(1);
            const freq2 = tone.detected[1]?.toFixed(1);
            const length1 = tone.tone_a_length ? `${tone.tone_a_length.toFixed(1)}s` : '';
            const length2 = tone.tone_b_length ? `${tone.tone_b_length.toFixed(1)}s` : '';
            logger.info(`  Tone ${index + 1}: ${freq1}Hz (${length1}) → ${freq2}Hz (${length2})`);
          } else {
            // Single frequency (long tone)
            logger.info(`  Tone ${index + 1}: ${tone.detected?.toFixed(1)}Hz (${tone.length?.toFixed(1)}s)`);
          }
        } else if (tone.frequency) {
          logger.info(`  Pulse ${index + 1}: ${tone.frequency?.toFixed(1)}Hz`);
        }
      });
    }
  } else {
    logger.info(`No dispatch tone detected for TG ${talkGroupID} (ID: ${transcriptionId})`);
    
    // Clean up stale queue entries when no tone is detected
    cleanStaleQueueEntries();
  }
}

// Clean up stale queue entries (older than 10 minutes)
function cleanStaleQueueEntries() {
  const now = Date.now();
  const staleThreshold = 10 * 60 * 1000; // 10 minutes
  const initialLength = twoToneQueue.length;
  
  twoToneQueue = twoToneQueue.filter(call => {
    const age = now - call.addedAt;
    return age < staleThreshold;
  });
  
  const removedCount = initialLength - twoToneQueue.length;
  if (removedCount > 0) {
    logger.info(`Cleaned ${removedCount} stale queue entries (older than 10 minutes)`);
  }
}

// *** NEW: Queue-based tone detection to prevent race conditions ***
function detectTwoToneQueued(audioFilePath, transcriptionId, talkGroupID, callback) {
  // Pager tones already found (and cut) on arrival are not in the audio any more: use those.
  db.get('SELECT page_tones FROM transcriptions WHERE id = ?', [transcriptionId], (err, row) => {
    let found = null;
    try { found = !err && row && row.page_tones ? JSON.parse(row.page_tones) : null; } catch (_) { found = null; }
    if (found && Array.isArray(found.tones) && found.tones.length) {
      logger.info(`Two-tone check for ID ${transcriptionId}: page tones ${pageTones.label(found.tones)} found on arrival`);
      const asDetected = found.tones.map((t) => ({ frequency: t.hz, length: t.end - t.start }));
      if (callback) callback(true, asDetected, found.tones.length >= 2 ? 'two_tone' : 'long_tone');
      return;
    }
    queueTwoToneDetection(audioFilePath, transcriptionId, talkGroupID, callback);
  });
}

function queueTwoToneDetection(audioFilePath, transcriptionId, talkGroupID, callback) {
  // Add to queue instead of running immediately
  toneDetectionQueue.push({
    audioFilePath,
    transcriptionId,
    talkGroupID,
    callback,
    addedAt: Date.now()
  });
  
  logger.info(`Queued tone detection for ID ${transcriptionId} (queue length: ${toneDetectionQueue.length})`);
  
  // Start processing if not already running
  if (!isProcessingToneDetection) {
    processNextToneDetection();
  }
}

function processNextToneDetection() {
  if (toneDetectionQueue.length === 0 || isProcessingToneDetection) {
    return;
  }
  
  isProcessingToneDetection = true;
  const request = toneDetectionQueue.shift();
  
  logger.info(`Processing tone detection for ID ${request.transcriptionId} (queue length: ${toneDetectionQueue.length})`);
  
  // Use the standalone detection function
  detectTwoToneStandalone(request.audioFilePath, request.transcriptionId, request.talkGroupID, (hasTwoTone, detectedTones, detectedType) => {
    // Call the original callback
    if (request.callback) {
      request.callback(hasTwoTone, detectedTones, detectedType);
    }
    
    // Mark as done and process next
    isProcessingToneDetection = false;
    
    // Process next request if any
    if (toneDetectionQueue.length > 0) {
      setImmediate(() => processNextToneDetection());
    }
  });
}

function detectTwoToneStandalone(audioFilePath, transcriptionId, talkGroupID, callback) {
  const { spawn } = require('child_process');
  
  logger.info(`Starting standalone tone detection for ID ${transcriptionId}`);
  
  // Create the Python command to run tone detection
  const pythonCommand = PYTHON_COMMAND || 'python';
  
  logger.info(`Using Python command: ${pythonCommand}`);
  logger.info(`Running: ${pythonCommand} tone_detect.py "${audioFilePath}"`);
  const toneArgs = [
    'tone_detect.py',
    audioFilePath
  ];
  
  // Set environment variables for the Python process
  const env = {
    ...process.env,
    TONE_DETECTION_TYPE: TWO_TONE_CONFIG.detectionType,
    TWO_TONE_MIN_TONE_LENGTH: TWO_TONE_CONFIG.minToneLength.toString(),
    TWO_TONE_MAX_TONE_LENGTH: TWO_TONE_CONFIG.maxToneLength.toString(),
    PULSED_MIN_CYCLES: TWO_TONE_CONFIG.pulsedMinCycles.toString(),
    PULSED_MIN_ON_MS: TWO_TONE_CONFIG.pulsedMinOnMs.toString(),
    PULSED_MAX_ON_MS: TWO_TONE_CONFIG.pulsedMaxOnMs.toString(),
    PULSED_MIN_OFF_MS: TWO_TONE_CONFIG.pulsedMinOffMs.toString(),
    PULSED_MAX_OFF_MS: TWO_TONE_CONFIG.pulsedMaxOffMs.toString(),
    PULSED_BANDWIDTH_HZ: TWO_TONE_CONFIG.pulsedBandwidthHz.toString(),
    LONG_TONE_MIN_LENGTH: TWO_TONE_CONFIG.longToneMinLength.toString(),
    LONG_TONE_BANDWIDTH_HZ: TWO_TONE_CONFIG.longToneBandwidthHz.toString(),
    TONE_DETECTION_THRESHOLD: TWO_TONE_CONFIG.detectionThreshold.toString(),
    TONE_FREQUENCY_BAND: TWO_TONE_CONFIG.frequencyBand,
    TONE_TIME_RESOLUTION_MS: TWO_TONE_CONFIG.timeResolutionMs.toString()
  };
  
  try {
    const toneProcess = spawn(pythonCommand, toneArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env,
      timeout: 30000 // 30 second timeout
    });
    
    let output = '';
    let errorOutput = '';
    
    toneProcess.stdout.on('data', (data) => {
      output += data.toString();
    });
    
    toneProcess.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });
    
    toneProcess.on('close', (code) => {
      if (code === 0) {
        try {
          const result = JSON.parse(output);
          const hasTwoTone = result.has_two_tone || false;
          
          // Extract tones from the CLI output JSON
          let detectedTones = [];
          let detectedType = result.detected_type || 'unknown';
          if (result.detection_result && result.detection_result.cli_output) {
            try {
              const cliResult = JSON.parse(result.detection_result.cli_output);
              // Combine all detected tone types into one array
              detectedTones = [
                ...(cliResult.long_tone || []),
                ...(cliResult.two_tone || []),
                ...(cliResult.pulsed || [])
              ];
            } catch (cliParseError) {
              logger.warn(`Error parsing CLI output: ${cliParseError.message}`);
            }
          }
          
          logger.info(`Standalone tone detection result for ID ${transcriptionId}: ${hasTwoTone} (${detectedTones.length} tones)`);
          
          // Log stderr output for debugging
          if (errorOutput.trim()) {
            logger.info(`Tone detection stderr output: ${errorOutput.trim()}`);
          }
          
          // Log stdout for debugging
          if (output.trim()) {
            logger.info(`Tone detection stdout output: ${output.trim()}`);
          }
          
          // Note: Don't process the result here - let the callback handle it via handleToneDetectionResult()
          
          if (callback) {
            callback(hasTwoTone, detectedTones, detectedType);
          }
        } catch (parseError) {
          logger.error(`Error parsing tone detection output: ${parseError.message}`);
          logger.error(`Raw output: ${output}`);
          if (callback) callback(false, null, 'unknown');
        }
      } else {
        logger.error(`Standalone tone detection failed with code ${code}`);
        logger.error(`Error output: ${errorOutput}`);
        if (callback) callback(false, null, 'unknown');
      }
    });
    
    toneProcess.on('error', (error) => {
      logger.error(`Standalone tone detection process error: ${error.message}`);
      if (callback) callback(false, null, 'unknown');
    });
    
  } catch (error) {
    logger.error(`Error starting standalone tone detection: ${error.message}`);
    if (callback) callback(false, null, 'unknown');
  }
}

// Whitelist patterns for console INFO messages
const allowedPatterns = [
  // Core dispatch information
  /^--- Incoming Request ---$/,
  /^Talk Group: .+ - .+$/,
  /^Geocoded Address: ".+" with coordinates \(.+, .+\) in .+$/,
  /^Extracted Address:/,

  // Startup & shutdown messages
  /^Shutting down gracefully...$/,
  /^Express server closed.$/,
  /^Database connection closed.$/,
  /^Loaded \d+ talk groups from environment variables$/,
  /^Using upload directory: .+$/,
  /^Loaded \d+ API keys.$/,
  /^Reloaded \d+ API keys /,
  /^Starting persistent transcription process \(local mode\)...$/,
  /^Local transcription process spawned, waiting for ready signal...$/,
  /^Local transcription service ready$/,
  /^Bot server is running on port \d+$/,
  /^Connected to SQLite database.$/,
  /^Database journal mode: /,
  /^Database stays in /,
  /^Retention: /,
  /^Using talk groups from environment variables. Found \d+ talk groups$/,
  /^Loaded \d+ talk groups for geocoding$/,
  /^Initializing local transcription process...$/,
  /^Transcription mode set to 'remote'/,
  /^FATAL: TRANSCRIPTION_MODE is remote, but FASTER_WHISPER_SERVER_URL is not set!/,

  // Transcription Text - KEEP THIS
  /^Transcription Text:/,

  // Essential Processing Messages (Uncomment the ones you want to see)
  // /^Received SDRTrunk audio:/,
  // /^Received TrunkRecorder audio:/,
  // /^Saved audio blob for transcription ID/,
  // /^Initiating transcription for/, // <--- COMMENTED OUT THIS LINE
  // /^Updated DB transcription for ID/,
  // /^Successfully processed:/,
  // /^Requesting remote model:/,
  // /^Sending remote transcription request for/,
  // /^Received remote transcription for/,

  // Add specific essential INFO messages you *do* want to see below:
  
  // Two-tone detection messages (only the main alert)
  /^Dispatch tone detected on TG \d+!/,

  // Pager tones cut or turned down on arrival (src/tones/pageTones.js)
  /^Page tones /,

];

// Custom Winston format to filter INFO messages based on allowedPatterns
const infoFilter = winston.format((info, opts) => {
  // Only filter 'info' level messages
  if (info.level === 'info') {
    // Check if the message matches any allowed pattern
    const allow = opts.allowedPatterns.some(pattern => pattern.test(info.message));
    // If it doesn't match any pattern, filter it out by returning false
    if (!allow) {
      return false;
    }
  }
  // If it's not 'info' level OR it matched a pattern, pass it through
  return info;
});

// Logger setup
const logger = winston.createLogger({
  level: 'info', // Log info and above to files
  format: winston.format.combine(
    // Default format for files (timestamp + standard json/logfmt)
    winston.format.timestamp({
      format: () => moment().tz(TIMEZONE).format('MM/DD/YYYY HH:mm:ss.SSS')
    }),
    winston.format.errors({ stack: true }), // Log stack traces for errors
    winston.format.splat(),
    winston.format.json() // Log to files as JSON
  ),
  transports: [
    // File transports log everything (info and above) as JSON
    // error.log and combined.log: shared with geocoding.js and capped in size
    // (src/rootLogFiles.js). The format above already writes each line as JSON.
    rootLogFiles.errorFile,
    rootLogFiles.combinedFile,

    // Console transport has special filtering and coloring
    new winston.transports.Console({
      level: 'info', // Process info and above for the console
      format: winston.format.combine(
        // 1. Add timestamp
        winston.format.timestamp({
          format: () => moment().tz(TIMEZONE).format('MM/DD/YYYY HH:mm:ss.SSS')
        }),
        // 2. Apply the custom info whitelist filter *for console only*
        infoFilter({ allowedPatterns }), // Pass the patterns here
        // 3. Apply coloring/printf format
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
            let color = '\x1b[37m'; // Default white
            let formattedMessage = message;

            // Apply colors based on level first
             if (level === 'error') {
               color = '\x1b[31m'; // Red
             } else if (level === 'warn') {
               color = '\x1b[33m'; // Yellow
             } else if (level === 'debug') { // Debug messages will still be colored if level is set lower
               color = '\x1b[36m'; // Cyan
             }

            // Apply specific content colors (if message is a string)
            if (typeof message === 'string') {
                if (message.includes('Talk Group:') || message.includes('Incoming Request')) {
                    color = '\x1b[33m'; // Yellow overrides level color
                } else if (message.includes('Extracted Address') || message.includes('Geocoded Address')) {
                    color = '\x1b[32m'; // Green overrides level color
                } else if (message.includes('Dispatch tone detected on TG')) {
                    // Special handling for tone detection messages with blue details
                    if (message.includes('TONE_DETAILS')) {
                        // Split the message at the tone details markers
                        const parts = message.split('TONE_DETAILS');
                        if (parts.length === 3) {
                            // parts[0] = "Dispatch tone detected on TG 4005! "
                            // parts[1] = "[long: 436Hz, 1.0s]"  
                            // parts[2] = " Next 1 calls..."
                            formattedMessage = `\x1b[33m${parts[0]}\x1b[34m${parts[1]}\x1b[33m${parts[2]}\x1b[0m`;
                            color = ''; // Don't apply additional color since we handle it inline
                        } else {
                            color = '\x1b[33m'; // Yellow fallback
                        }
                    } else {
                        color = '\x1b[33m'; // Yellow for tone detection alerts without details
                    }
                }

                // Handle Transcription Text coloring separately
                const transcriptionPrefix = 'Transcription Text:';
                if (message.startsWith(transcriptionPrefix)) {
                    const actualText = message.substring(transcriptionPrefix.length).trim();
                    
                    // Check if the text has the new format with talker alias: (alias) text
                    const aliasMatch = actualText.match(/^\(([^)]+)\)\s+(.+)$/);
                    if (aliasMatch) {
                        const [, alias, transcriptionText] = aliasMatch;
                        // Format: Timestamp [LEVEL] Prefix (Default Color) (Red Alias) (Cyan Text)
                        formattedMessage = `\x1b[37m${transcriptionPrefix}\x1b[0m (\x1b[31m${alias}\x1b[0m) \x1b[36m${transcriptionText}\x1b[0m`;
                    } else {
                        // Fallback for old format without alias
                        formattedMessage = `\x1b[37m${transcriptionPrefix}\x1b[0m \x1b[36m${actualText}\x1b[0m`;
                    }
                    // Return directly without applying default level color to the whole line
                     return `${timestamp} [${level.toUpperCase()}] ${formattedMessage}`;
                }
            }

            // Fallback for other messages that passed the filter
            // If it's an error object, stringify it
            if (typeof formattedMessage !== 'string') {
                 formattedMessage = JSON.stringify(formattedMessage);
            }
            return `${timestamp} ${color}[${level.toUpperCase()}]\x1b[0m ${color}${formattedMessage}\x1b[0m`;
        })
      ) // End of combine for Console
    })
  ]
});

// --- Storage backend (local | s3 | r2 | b2 | minio | db) ---
let storage = null;
const STORAGE_USES_DB = isDbMode(process.env);
try {
  storage = createStorage(process.env); // null only when STORAGE_MODE=db
  logger.info(`[Bot] Storage mode: ${STORAGE_MODE || 'local'}${storage ? ` (${storage.type})` : ' (sqlite blob)'}`);
} catch (e) {
  logger.error(`[Bot] Storage init failed: ${e.message}. Falling back to local.`);
  storage = createStorage({ STORAGE_MODE: 'local' });
}
// True when audio lives on local disk (temp file becomes the permanent file).
const STORAGE_IS_LOCAL = !!storage && storage.type === 'local';
// When NOT local (remote object storage OR sqlite blob), keep the temp file
// until transcription finishes and use the in-memory buffer for local Whisper.
const STORAGE_DEFERS_TEMP_CLEANUP = !STORAGE_IS_LOCAL;
// --- END Storage Setup ---

// --- INITIALIZATION FUNCTIONS ---

// Function to check if talkgroups have been imported
function checkTalkGroupsImported() {
  return new Promise((resolve, reject) => {
    db.get('SELECT COUNT(*) as count FROM talk_groups', (err, row) => {
      if (err) {
        reject(err);
      } else {
        resolve(row.count > 0);
      }
    });
  });
}

// Function to import talkgroups from CSV
function importTalkGroups() {
  return new Promise((resolve, reject) => {
    const talkGroupsFile = path.join(__dirname, 'talkgroups.csv');
    
    if (!fs.existsSync(talkGroupsFile)) {
      logger.warn('talkgroups.csv not found. Skipping talkgroup import.');
      resolve();
      return;
    }

    logger.info('Importing talkgroups from CSV...');
    let importCount = 0;

    fs.createReadStream(talkGroupsFile)
      .pipe(csv({
        headers: ['DEC', 'HEX', 'Alpha Tag', 'Mode', 'Description', 'Tag', 'County'],
        skipLines: 0,
      }))
      .on('data', (row) => {
        const id = parseInt(row['DEC'], 10);
        const hex = row['HEX'];
        const alphaTag = row['Alpha Tag'];
        const mode = row['Mode'];
        const description = row['Description'];
        const tag = row['Tag'];
        const county = row['County'];

        db.run(
          `INSERT OR REPLACE INTO talk_groups (id, system, hex, alpha_tag, mode, description, tag, county) VALUES (?, '', ?, ?, ?, ?, ?, ?)`,
          [id, hex, alphaTag, mode, description, tag, county],
          (err) => {
            if (err) {
              logger.error('Error inserting talk group:', err.message);
            } else {
              importCount++;
            }
          }
        );
      })
      .on('end', () => {
        logger.info(`Successfully imported ${importCount} talkgroups.`);
        resolve();
      })
      .on('error', (err) => {
        logger.error('Error importing talkgroups:', err);
        reject(err);
      });
  });
}

// Function to ensure API key exists
function ensureApiKey() {
  return new Promise((resolve, reject) => {
    try {
      // Ensure directory exists
      const apiKeyDir = path.dirname(API_KEY_FILE);
      if (!fs.existsSync(apiKeyDir)) {
        fs.mkdirSync(apiKeyDir, { recursive: true });
      }

      if (!fs.existsSync(API_KEY_FILE)) {
        // Create a default API key
        const defaultKey = uuidv4();
        const hashedKey = bcrypt.hashSync(defaultKey, 10);
        const initialApiKeys = [{ 
          key: hashedKey, 
          name: 'Default', 
          disabled: false,
          created_at: new Date().toISOString(),
          description: 'Auto-generated API key for first boot'
        }];
        
        fs.writeFileSync(API_KEY_FILE, JSON.stringify(initialApiKeys, null, 2));
        
        logger.info(`Created default API key: ${defaultKey}`);
        logger.info(`API key saved to: ${API_KEY_FILE}`);
        logger.warn('IMPORTANT: Save this API key as it won\'t be shown again!');
        resolve(defaultKey);
      } else {
        logger.info('API key file already exists.');
        resolve(null);
      }
    } catch (err) {
      logger.error('Error ensuring API key:', err);
      reject(err);
    }
  });
}

// Function to initialize database tables
function initializeDatabase() {
  return new Promise((resolve, reject) => {
    logger.info('Initializing database tables...');
    
    db.serialize(() => {
      let tablesCreated = 0;
      let totalTables = HAS_ADMIN_PASSWORD ? 7 : 5;
      
      const tableCreated = (err, tableName) => {
        if (err) {
          logger.error(`Error creating ${tableName} table:`, err);
          reject(err);
          return;
        }
        tablesCreated++;
        if (tablesCreated === totalTables) {
          logger.info('Database tables initialized successfully.');
          resolve();
        }
      };

      db.run(`CREATE TABLE IF NOT EXISTS transcriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        talk_group_id TEXT,
        system TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        transcription TEXT,
        audio_file_path TEXT,
        address TEXT,
        lat REAL,
        lon REAL,
        category TEXT
      )`, (err) => tableCreated(err, 'transcriptions'));

      db.run(`CREATE TABLE IF NOT EXISTS global_keywords (
        keyword TEXT UNIQUE,
        talk_group_id TEXT
      )`, (err) => tableCreated(err, 'global_keywords'));

      // Talkgroup IDs are only unique WITHIN a radio system, so the key is the
      // pair (system, id). 'system' defaults to '' for legacy/single-system data,
      // which the lookups treat as a wildcard for backward compatibility.
      db.run(`CREATE TABLE IF NOT EXISTS talk_groups (
        id TEXT NOT NULL,
        system TEXT NOT NULL DEFAULT '',
        hex TEXT,
        alpha_tag TEXT,
        mode TEXT,
        description TEXT,
        tag TEXT,
        county TEXT,
        PRIMARY KEY (system, id)
      )`, (err) => tableCreated(err, 'talk_groups'));

      db.run(`CREATE TABLE IF NOT EXISTS frequencies (
        id INTEGER PRIMARY KEY,
        frequency TEXT,
        description TEXT
      )`, (err) => tableCreated(err, 'frequencies'));

      db.run(`CREATE TABLE IF NOT EXISTS audio_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transcription_id INTEGER,
        audio_data BLOB,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(transcription_id) REFERENCES transcriptions(id)
      )`, (err) => tableCreated(err, 'audio_files'));

      // Account tables (the admin always has one once an admin password is set)
      if (HAS_ADMIN_PASSWORD) {
        db.run(`CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          salt TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`, (err) => tableCreated(err, 'users'));

        db.run(`CREATE TABLE IF NOT EXISTS sessions (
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
        )`, (err) => tableCreated(err, 'sessions'));
      }
    });
  });
}

// Function to create admin user if authentication is enabled
// The admin account ("admin", password WEBSERVER_PASSWORD) always exists once a
// password is set; it guards Settings whether or not the map itself is public.
function createAdminUser() {
  return new Promise((resolve, reject) => {
    if (!HAS_ADMIN_PASSWORD) {
      logger.warn('No admin password is set yet: Settings stay open until you set one in Settings.');
      if (ENABLE_AUTH?.toLowerCase() === 'true') {
        logger.error('ENABLE_AUTH=true needs an admin password (WEBSERVER_PASSWORD); the map stays open until one is set.');
      }
      resolve();
      return;
    }

    if (WEBSERVER_PASSWORD === 'changeme' || WEBSERVER_PASSWORD.length < 8) {
      logger.error('The admin password is weak or the public default ("changeme"). Set a new one in Settings.');
    }

    // Check if admin user already exists
    db.get('SELECT id FROM users WHERE username = ?', ['admin'], (err, row) => {
      if (err) {
        logger.error('Error checking for admin user:', err);
        reject(err);
        return;
      }

      if (row) {
        // The admin password lives in WEBSERVER_PASSWORD (Settings). Keep the
        // stored account in step with it, and sign out the old sessions when
        // it changes.
        db.get('SELECT password_hash, salt FROM users WHERE id = ?', [row.id], (err2, cur) => {
          if (err2 || !cur) { resolve(); return; }
          const same = crypto.pbkdf2Sync(WEBSERVER_PASSWORD, cur.salt, 10000, 64, 'sha512').toString('hex') === cur.password_hash;
          if (same) { logger.info('Admin user already exists in database.'); resolve(); return; }
          const salt = crypto.randomBytes(16).toString('hex');
          const hash = crypto.pbkdf2Sync(WEBSERVER_PASSWORD, salt, 10000, 64, 'sha512').toString('hex');
          db.run('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?', [hash, salt, row.id], (err3) => {
            if (err3) { logger.error('Error updating admin password:', err3); resolve(); return; }
            db.run('DELETE FROM sessions WHERE user_id = ?', [row.id], () => {
              logger.info('Admin password changed in Settings: updated the admin account and signed out its sessions.');
              resolve();
            });
          });
        });
        return;
      }

      // Create admin user
      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = crypto
        .pbkdf2Sync(WEBSERVER_PASSWORD, salt, 10000, 64, 'sha512')
        .toString('hex');

      db.run(
        'INSERT INTO users (username, password_hash, salt) VALUES (?, ?, ?)',
        ['admin', passwordHash, salt],
        function(err) {
          if (err) {
            logger.error('Error creating admin user:', err);
            reject(err);
          } else {
            logger.info('Created admin user for webserver authentication (username=admin).');
            resolve();
          }
        }
      );
    });
  });
}

// The map server runs as a child process. If it stops on its own it is
// started again (before, the map stayed down while calls kept coming in):
// after 5 s, then longer each time it stops again within 10 minutes (60 s at most).
let shuttingDown = false;
let webserverStops = [];
function restartWebserverIfItStops(child) {
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    const now = Date.now();
    webserverStops = webserverStops.filter((t) => now - t < 10 * 60 * 1000);
    const delay = Math.min(60, 5 * 2 ** webserverStops.length) * 1000;
    webserverStops.push(now);
    logger.error(`Map server stopped (code ${code}, signal ${signal}); starting it again in ${delay / 1000} s`);
    setTimeout(() => {
      if (shuttingDown) return;
      startWebserver().catch((e) => logger.error(`Could not restart the map server: ${e.message}`));
    }, delay);
  });
}

// Function to start webserver as child process
function startWebserver() {
  return new Promise((resolve, reject) => {
    logger.info('Starting webserver...');
    
    const webserverProcess = spawn('node', ['webserver.js'], {
      stdio: 'inherit',
      env: { ...process.env }
    });

    webserverProcess.on('error', (err) => {
      logger.error('Failed to start webserver:', err);
      reject(err);
    });
    restartWebserverIfItStops(webserverProcess);

    // Give the webserver a moment to start
    setTimeout(() => {
      logger.info(`Webserver started on port ${WEBSERVER_PORT}`);
      resolve(webserverProcess);
    }, 2000);
  });
}

// Main initialization function
async function initializeBot() {
  try {
    logger.info('Starting bot initialization...');

    // Step 0: WAL mode when the disk allows it (src/db/pragmas.js). First, while
    // nothing else has the database open: the map server is started later.
    const journal = await setUpDatabaseFile(db, './botdata.db');
    if (journal.error) {
      logger.warn(`Could not set the database journal mode: ${journal.error}`);
    } else if (journal.mode !== 'wal' && journal.why) {
      logger.info(`Database stays in ${journal.mode} mode: ${journal.why}`);
    } else if (journal.changed) {
      logger.info(`Database journal mode: ${journal.mode} (changed now)`);
    } else {
      logger.info(`Database journal mode: ${journal.mode}`);
    }

    // Step 1: Initialize database
    await initializeDatabase();

    // Step 1b: Ensure performance indexes + storage columns
    await runMigrations(db).catch((e) => logger.error(`Migrations failed: ${e.message}`));

    // Step 2: Ensure API key exists
    const newApiKey = await ensureApiKey();
    if (newApiKey) {
      // Log the new API key one more time for visibility
      console.log('='.repeat(60));
      console.log('NEW API KEY GENERATED:');
      console.log(newApiKey);
      console.log('Please save this key - it will not be shown again!');
      console.log('='.repeat(60));
    }

    // Step 3: Check and import talkgroups if needed
    const talkGroupsExist = await checkTalkGroupsImported();
    if (!talkGroupsExist) {
      await importTalkGroups();
    } else {
      logger.info('Talkgroups already imported, skipping CSV import.');
    }

    // Step 4: Load talkgroups for geocoding (and again every 10 minutes, so
    // channels added or edited later get their town; see learnTalkGroup too)
    const talkGroups = await loadTalkGroups(db);
    logger.info(`Loaded ${Object.keys(talkGroups).length} talk groups for geocoding`);
    setInterval(reloadGeocodingTalkGroups, 10 * 60 * 1000);

    // Step 5: Load API keys
    loadApiKeys();

    // Step 6: Create (or update) the admin account from WEBSERVER_PASSWORD
    await createAdminUser();

    // Step 7: Start bot services (call ingestion API, transcription, summaries)
    await startBotServices();

    // Step 8: Start webserver last (it serves the map UI and the setup wizard).
    if (WEBSERVER_PORT) {
      await startWebserver();
    } else {
      logger.warn('Webserver not started: WEBSERVER_PORT not configured');
    }

    logger.info('Bot initialization completed successfully!');
    return true;
  } catch (error) {
    logger.error('Bot initialization failed:', error);
    throw error;
  }
}

// --- END INITIALIZATION FUNCTIONS ---

// Import the geocoding module
const { extractAddress, geocodeAddress, loadTalkGroups } = require('./geocoding');

// Express app setup
const app = express();
const PORT_NUM = parseInt(PORT, 10);

// Global variables
const UPLOAD_DIR = path.join(__dirname, 'audio');
let transcriptionQueue = [];
let activeTranscriptions = 0;
let transcriptionProcess = null;
let isProcessingTranscription = false;
let currentTranscriptionId = null; // Track current transcription for timeout
let transcriptionTimeout = null; // Timeout for current transcription
const TRANSCRIPTION_TIMEOUT_MS = 90000; // 1.5 minutes timeout per transcription (reduced for busy systems)
let processHealthCheck = null; // Health check interval
let lastProcessActivity = Date.now(); // Track when we last heard from Python process
let queueWarningLogged = false; // Prevent spam logging of queue warnings
let lastQueueSizeLog = 0; // Track last queue size for change detection

// Ensure upload directory exists
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

logger.info(`Using upload directory: ${UPLOAD_DIR}`);

// Database setup (will be initialized properly in initializeBot function)
const db = new sqlite3.Database('./botdata.db', (err) => {
  if (err) {
    logger.error('Error opening database:', err.message);
    process.exit(1);
  } else {
    logger.info('Connected to SQLite database.');
    // Trigger initialization after database connection
    initializeBot().catch((error) => {
      logger.error('Fatal error during bot initialization:', error);
      process.exit(1);
    });
  }
});
// The web server writes to this database too: wait for its lock, don't fail.
db.configure('busyTimeout', 5000);

// Load API keys (will be called from initialization)
let apiKeys = [];
const loadApiKeys = () => {
  try {
    if (fs.existsSync(API_KEY_FILE)) {
      const data = fs.readFileSync(API_KEY_FILE, 'utf8');
      apiKeys = JSON.parse(data);
      forgetCheckedKeys();
      logger.info(`Loaded ${apiKeys.length} API keys.`);
    } else {
      logger.warn('API key file not found. This should have been created during initialization.');
      apiKeys = [];
    }
  } catch (err) {
    logger.error('Error loading API keys:', err);
    apiKeys = [];
  }
};

// Keys made or replaced in Settings are used at once (before, only after a
// restart, and a replaced key kept working until then). A file that cannot
// be read at that moment keeps the keys in use.
if (API_KEY_FILE) fs.watchFile(API_KEY_FILE, { interval: 3000 }, (curr, prev) => {
  if (curr.mtimeMs === prev.mtimeMs || !curr.mtimeMs) return;
  try {
    const fresh = JSON.parse(fs.readFileSync(API_KEY_FILE, 'utf8'));
    if (!Array.isArray(fresh)) throw new Error('not a list of keys');
    apiKeys = fresh;
    forgetCheckedKeys();
    logger.info(`Reloaded ${apiKeys.length} API keys (the key file changed).`);
  } catch (e) {
    logger.warn(`Could not reload API keys, keeping the current ones: ${e.message}`);
  }
});

// An upload over this size is refused (real call recordings are well under
// 1 MB). Before, any size was read into memory before the key was checked.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

// Upload keys. Checking a key runs a slow bcrypt comparison per stored key, so
// a key's answer is remembered by its fingerprint for 10 minutes, right or
// wrong (loadApiKeys forgets them when the key file changes). Each address may
// try 20 different wrong keys in 10 minutes; after that it gets 429 until the
// 10 minutes are up. One stale key sent over and over counts once, so a
// misconfigured recorder never shuts anyone out.
const KEY_MEMORY_MS = 10 * 60 * 1000;
const WRONG_KEY_LIMIT = 20;
const verifiedKeys = new Map(); // key fingerprint -> { apiKey, until }
const wrongKeyFingerprints = new Map(); // key fingerprint -> until
const wrongKeysByAddress = new Map(); // address -> Map(key fingerprint -> when)
const forgetCheckedKeys = () => {
  verifiedKeys.clear();
  wrongKeyFingerprints.clear();
};
const keyFingerprint = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
const wrongKeysFrom = (address) => {
  const seen = wrongKeysByAddress.get(address);
  if (!seen) return 0;
  const cutoff = Date.now() - KEY_MEMORY_MS;
  for (const [fingerprint, when] of seen) if (when < cutoff) seen.delete(fingerprint);
  if (!seen.size) wrongKeysByAddress.delete(address);
  return seen.size;
};

// Helper Functions
// Returns the key's entry, null for a wrong or disabled key, or 'too-many'.
const validateApiKey = async (key, address) => {
  const now = Date.now();
  const fingerprint = keyFingerprint(key);
  const known = verifiedKeys.get(fingerprint);
  if (known && known.until > now && apiKeys.includes(known.apiKey) && !known.apiKey.disabled) return known.apiKey;
  if ((wrongKeyFingerprints.get(fingerprint) || 0) > now) return null;
  if (address && wrongKeysFrom(address) >= WRONG_KEY_LIMIT) return 'too-many';
  for (let apiKey of apiKeys) {
    if (!apiKey.disabled) {
      const match = await bcrypt.compare(key, apiKey.key);
      if (match) {
        if (verifiedKeys.size > 100) verifiedKeys.clear();
        verifiedKeys.set(fingerprint, { apiKey, until: now + KEY_MEMORY_MS });
        return apiKey;
      }
    }
  }
  logger.error('API key validation failed');
  if (wrongKeyFingerprints.size > 10000) wrongKeyFingerprints.clear();
  wrongKeyFingerprints.set(fingerprint, now + KEY_MEMORY_MS);
  if (address) {
    if (!wrongKeysByAddress.has(address)) {
      if (wrongKeysByAddress.size > 10000) wrongKeysByAddress.clear();
      wrongKeysByAddress.set(address, new Map());
    }
    wrongKeysByAddress.get(address).set(fingerprint, now);
  }
  return null;
};

// The file name is built from what the sender says, so only letters and digits
// get into it (anything else could point outside the audio folder).
const safeNamePart = (value, fallback) => {
  const cleaned = String(value == null ? '' : value).replace(/[^a-zA-Z0-9]/g, '_').slice(0, 64);
  return cleaned || fallback;
};

// Two calls can come out with the same name (same second, channel and radio):
// the second one used to replace the first one's recording. A name already in
// use gets "_2", "_3"... instead.
const namesBeingSaved = new Set();
const uploadNameTaken = (name) => namesBeingSaved.has(name)
  || fs.existsSync(path.join(UPLOAD_DIR, name))
  || (STORAGE_IS_LOCAL && fs.existsSync(path.join(storage.baseDir, name)));
const reserveUploadName = (filename) => {
  const ext = path.extname(filename);
  const base = filename.slice(0, filename.length - ext.length);
  let name = filename;
  for (let n = 2; n < 1000 && uploadNameTaken(name); n++) name = `${base}_${n}${ext}`;
  namesBeingSaved.add(name);
  return name;
};

const generateCustomFilename = (fields, originalFilename) => {
  const date = new Date(parseInt(fields.dateTime) * 1000);
  const dateStr = date
    .toISOString()
    .replace(/[-:]/g, '')
    .split('.')[0]
    .replace('T', '_');
  const systemName = fields.systemLabel
    ? fields.systemLabel.replace(/[^a-zA-Z0-9]/g, '_')
    : 'Unknown_System';
  const talkgroupInfo = fields.talkgroupLabel
    ? fields.talkgroupLabel.replace(/[^a-zA-Z0-9]/g, '_')
    : 'Unknown_Talkgroup';
  const talkgroup = safeNamePart(fields.talkgroup, 'Unknown');
  const source = safeNamePart(fields.source, 'Unknown');
  
  // Get the file extension - either from the original file or use appropriate default
  // TrunkRecorder sends M4A files, others typically send MP3
  let extension;
  if (originalFilename) {
    extension = path.extname(originalFilename).toLowerCase();
    if (!/^\.[a-z0-9]{1,5}$/.test(extension)) {
      // Missing, or not a plain extension (the sender chose this name too)
      extension = fields.audioType === 'audio/mp4' ? '.m4a' : '.mp3';
    }
  } else {
    extension = fields.audioType === 'audio/mp4' ? '.m4a' : '.mp3';
  }
  
  // Force mp3 extension for PCM files
  if (isIgnoredFileType(originalFilename)) {
    extension = '.mp3';
  }

  return `${dateStr}_${systemName}_${talkgroupInfo}_TO_${talkgroup}_FROM_${source}${extension}`;
};

// Express Middleware
app.use(express.json());

app.use((req, res, next) => {
  // Avoid logging full headers (they can contain API keys / auth tokens).
  logger.debug(`Incoming ${req.method} ${req.url} from ${req.ip || req.connection?.remoteAddress || 'unknown'}`);
  next();
});

const isIgnoredFileType = (filename) => {
  // A file part can arrive without a name.
  const extension = path.extname(String(filename || '')).toLowerCase();
  return extension === '.pcm'; // Only ignore PCM files, allow MP3 and M4A
};

// Health check for call intake. Docker asks this one as well as the map's, so
// a stuck intake no longer shows as healthy.
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', uptimeSec: Math.round(process.uptime()), time: new Date().toISOString() });
});

// Route: /api/call-upload
app.post('/api/call-upload', (req, res) => {
  logger.info(`Handling /api/call-upload`);
  
  // Create a simple flag to track if we've sent a response
  let hasResponded = false;
  
  // Function to safely send a response (prevents multiple response errors)
  const sendResponse = (status, message) => {
    if (!hasResponded) {
      hasResponded = true;
      res.status(status).send(message);
    }
  };
  
  // Create a very simple test request detector
  if (req.headers['user-agent'] === 'sdrtrunk') {
    // Set up a parser just for SDRTrunk requests
    const bb = busboy({ headers: req.headers, limits: { fileSize: MAX_UPLOAD_BYTES } });
    let isTestRequest = false;
    let hasFields = false;
    let hasFile = false;
    let fields = {};
    let fileInfo = null;
    let fileBuffer = null;
    
    // A cut-off or malformed upload is answered, not left to end the app.
    bb.on('error', (err) => {
      logger.warn(`SDRTrunk upload could not be read: ${err.message}`);
      sendResponse(400, 'Malformed upload.');
    });

    // Fast detection of test field
    bb.on('field', (name, val) => {
      hasFields = true;
      fields[name] = val;
      
      if (name === 'test' && val === '1') {
        isTestRequest = true;
        // Immediately respond to test requests
        logger.info('SDRTrunk test request detected, sending response');
        sendResponse(200, 'incomplete call data: no talkgroup');
        // The rest of the request is read and dropped. Stopping the parser here
        // (bb.destroy()) raised an error nothing caught, which ended the app.
      }
    });
    
    bb.on('file', (name, file, info) => {
      // A cut-off upload ends its file part with an error as well: without a
      // listener here that error ended the app. The parser's 'error' answers it.
      file.on('error', () => {});
      file.on('limit', () => {
        logger.warn(`Upload refused: recording over ${MAX_UPLOAD_BYTES / 1048576} MB (${info.filename})`);
        sendResponse(413, 'Recording too large.');
      });
      hasFile = true;
      fileInfo = { originalFilename: info.filename };
      
      if (isTestRequest) {
        file.resume(); // Skip processing for test requests
        return;
      }
      
      // ADD CHECK for field name
      if (name !== 'file' && name !== 'audio') {
          logger.warn(`Ignoring unexpected file part with fieldname: ${name}`);
          file.resume(); // Consume the stream but do nothing
          return;
      }
      // END ADD CHECK

      if (isIgnoredFileType(info.filename)) {
        logger.info(`Ignoring unsupported file type: ${info.filename}`);
        file.resume();
        return;
      }
      
      const chunks = [];
      file.on('data', (chunk) => {
        chunks.push(chunk);
      });
      file.on('end', () => {
        fileBuffer = Buffer.concat(chunks);
      });
    });
    
    bb.on('close', async () => {
      // If we already responded to a test request, just return
      if (hasResponded) return;
      
      // If it's a test request or has no fields/file, respond with no talkgroup
      if (isTestRequest || !hasFields || !hasFile) {
        logger.info('SDRTrunk request without proper data, sending test response');
        return sendResponse(200, 'incomplete call data: no talkgroup');
      }
      
      // This is a real SDRTrunk upload, process it
      logger.info('Processing SDRTrunk audio upload');
      
      // Extract source from filename if it's in the SDRTrunk format
      if (fileInfo && fileInfo.originalFilename && fileInfo.originalFilename.includes('FROM_')) {
        const fromMatch = fileInfo.originalFilename.match(/FROM_(\d+)/);
        if (fromMatch && fromMatch[1]) {
          fields.source = fromMatch[1];
        }
      }
      
      // API key validation
      if (!fields.key) {
        return sendResponse(400, 'API key is missing.');
      }
      
      try {
        const apiKey = await validateApiKey(fields.key, req.ip);
        if (apiKey === 'too-many') {
          return sendResponse(429, 'Too many wrong API keys from this address. Try again later.');
        }
        if (!apiKey) {
          return sendResponse(401, 'Invalid or disabled API key.');
        }
        
        if (fileInfo && fileBuffer) {
          const customFilename = reserveUploadName(generateCustomFilename(fields, fileInfo.originalFilename));
          const saveTo = path.join(UPLOAD_DIR, customFilename);
          
          fs.writeFile(saveTo, fileBuffer, (err) => {
            namesBeingSaved.delete(customFilename); // written: the file itself holds the name now
            if (err) {
              logger.error('Error saving file:', err);
              return sendResponse(500, 'Error saving file');
            }
            
            logger.info(`Received SDRTrunk audio: ${customFilename}`);
            
            handleNewAudio({
              filename: customFilename,
              path: saveTo,
              talkGroupID: fields.talkgroup,
              systemName: fields.systemLabel,
              talkGroupName: fields.talkgroupLabel,
              dateTime: fields.dateTime, // Pass the original fields.dateTime for SDRTrunk
              source: fields.source,
              talkerAlias: fields.talkerAlias, // Add talkerAlias field from SDRTrunk
              frequency: fields.frequency,
              talkGroupGroup: fields.talkgroupGroup,
              talkGroupTag: fields.talkgroupTag,
              isTrunkRecorder: false
            });
            
            return sendResponse(200, 'Call imported successfully.');
          });
        } else {
          return sendResponse(200, 'incomplete call data: no audio file');
        }
      } catch (error) {
        logger.error('Error processing SDRTrunk request:', error);
        return sendResponse(500, 'Error processing request');
      }
    });
    
    req.pipe(bb);
  } else {
    // Handle TrunkRecorder or other uploads
    const bb = busboy({
      headers: req.headers,
      limits: { fileSize: MAX_UPLOAD_BYTES }
    });
    
    let fields = {};
    let fileInfo = null;
    let fileBuffer = null;
    let isTrunkRecorder = true; // Default to TrunkRecorder for non-SDRTrunk requests
    let uploadFailed = false;

    // A cut-off or malformed upload is answered, not left to end the app.
    bb.on('error', (err) => {
      uploadFailed = true;
      logger.warn(`Upload could not be read: ${err.message}`);
      sendResponse(400, 'Malformed upload.');
    });
    
    bb.on('file', (name, file, info) => {
      // A cut-off upload ends its file part with an error as well: without a
      // listener here that error ended the app. The parser's 'error' answers it.
      file.on('error', () => { uploadFailed = true; });
      file.on('limit', () => {
        uploadFailed = true;
        logger.warn(`Upload refused: recording over ${MAX_UPLOAD_BYTES / 1048576} MB (${info.filename})`);
        sendResponse(413, 'Recording too large.');
      });
      fileInfo = { originalFilename: info.filename };
      
      if (isIgnoredFileType(info.filename)) {
        logger.info(`Ignoring unsupported file type: ${info.filename}`);
        file.resume();
        return;
      }
      
      const chunks = [];
      file.on('data', (chunk) => {
        chunks.push(chunk);
      });
      file.on('end', () => {
        fileBuffer = Buffer.concat(chunks);
      });
    });
    
    bb.on('field', (name, val) => {
      fields[name] = val;
      
      // Log all field names to see what we're receiving (for debugging)
      if (name === 'meta' || name === 'srcList' || name === 'freqList' || name === 'sources') {
        logger.info(`[FIELD RECEIVED] Field: ${name}, length: ${val ? val.length : 0}, preview: ${val ? val.substring(0, 200) : 'null'}`);
      }
      
      // Log first few fields to understand the structure
      const fieldCount = Object.keys(fields).length;
      if (fieldCount <= 5) {
        logger.info(`[FIELDS PROGRESS] Received ${fieldCount} fields so far: ${Object.keys(fields).join(', ')}`);
      }
      
      // Handle TrunkRecorder's meta field (full JSON metadata)
      if (name === 'meta' && val && val.trim() !== '') {
        try {
          const metaData = JSON.parse(val);
          logger.info(`[META PARSE] Parsed TrunkRecorder meta field, has srcList: ${!!metaData.srcList}, has freqList: ${!!metaData.freqList}`);
          if (metaData.srcList) {
            logger.info(`[META PARSE] srcList is array: ${Array.isArray(metaData.srcList)}, length: ${metaData.srcList.length}`);
          }
          
          // Extract all useful metadata from the JSON
          if (metaData.freq) fields.frequency = metaData.freq;
          if (metaData.freq_error !== undefined) fields.freq_error = metaData.freq_error;
          if (metaData.signal !== undefined) fields.signal = metaData.signal;
          if (metaData.noise !== undefined) fields.noise = metaData.noise;
          if (metaData.emergency !== undefined) fields.emergency = metaData.emergency;
          if (metaData.priority !== undefined) fields.priority = metaData.priority;
          if (metaData.encrypted !== undefined) fields.encrypted = metaData.encrypted;
          if (metaData.call_length !== undefined) fields.call_length = metaData.call_length;
          if (metaData.start_time) fields.start_time = metaData.start_time;
          if (metaData.stop_time) fields.stop_time = metaData.stop_time;
          if (metaData.tdma_slot !== undefined) fields.tdma_slot = metaData.tdma_slot;
          if (metaData.phase2_tdma !== undefined) fields.phase2_tdma = metaData.phase2_tdma;
          if (metaData.color_code !== undefined) fields.color_code = metaData.color_code;
          
          // Store the full meta JSON for later processing
          fields.meta = val;
          
          // Extract source from srcList (better than sources field)
          if (metaData.srcList && Array.isArray(metaData.srcList) && metaData.srcList.length > 0) {
            // Find the first valid source (not -1)
            const validSource = metaData.srcList.find(src => src.src && src.src !== -1);
            if (validSource) {
              fields.source = validSource.src.toString();
              logger.info(`Extracted source ID from srcList: ${fields.source}`);
              
              // Extract OTA alias tag if available (Motorola OTA feature)
              if (validSource.tag && validSource.tag.trim() !== '') {
                fields.talkerAlias = validSource.tag.trim();
                logger.info(`Extracted OTA alias from srcList: ${fields.talkerAlias}`);
              }
            }
            
            // Store srcList for detailed source tracking
            fields.srcList = JSON.stringify(metaData.srcList);
            logger.info(`[META PARSE] Stored srcList with ${metaData.srcList.length} entries for merged call detection`);
          } else {
            logger.warn(`[META PARSE] srcList not found or empty in meta field`);
          }
          
          // Extract freqList for error/spike analysis
          if (metaData.freqList && Array.isArray(metaData.freqList)) {
            fields.freqList = JSON.stringify(metaData.freqList);
            logger.info(`Extracted freqList with ${metaData.freqList.length} entries`);
          }
          
        } catch (error) {
          logger.error('Error parsing TrunkRecorder meta JSON:', error);
        }
      }
      
      // Handle TrunkRecorder's sources JSON field
      // IMPORTANT: TrunkRecorder sends "sources" field, not "srcList"!
      if (name === 'sources') {
        logger.info(`[SOURCES FIELD] Received sources field, length: ${val ? val.length : 0}, preview: ${val ? val.substring(0, 150) : 'null'}`);
        if (val && val.trim() !== '' && val.trim() !== '[]') {
          try {
            const sources = JSON.parse(val);
            if (sources && Array.isArray(sources) && sources.length > 0) {
              // Store as srcList for merged call detection
              fields.srcList = val;
              logger.info(`[SOURCES FIELD] Stored sources as srcList with ${sources.length} entries for merged call detection`);
            
            // Extract source if not already set
            if (!fields.source && sources[0].src) {
              fields.source = sources[0].src.toString();
              logger.info(`Extracted source ID from TrunkRecorder sources field: ${fields.source}`);
              
              // Extract OTA alias tag if available (Motorola OTA feature)
              if (sources[0].tag && sources[0].tag.trim() !== '') {
                fields.talkerAlias = sources[0].tag.trim();
                logger.info(`Extracted OTA alias from TrunkRecorder sources: ${fields.talkerAlias}`);
              }
            }
          }
        } catch (error) {
          logger.error('Error parsing TrunkRecorder sources JSON:', error);
        }
        } else {
          logger.warn(`[SOURCES FIELD] sources field is empty or just "[]"`);
        }
      }
      
      // Also check for srcList as a direct field (alternative format - NOT used by TrunkRecorder)
      // NOTE: TrunkRecorder transforms its internal srcList into "sources" field format.
      // This check is only for other potential upload formats that might send srcList directly.
      if (name === 'srcList' && val && val.trim() !== '' && val.trim() !== '[]') {
        try {
          const srcList = JSON.parse(val);
          if (Array.isArray(srcList) && srcList.length > 0) {
            // Only extract source if not already set
            if (!fields.source) {
              const validSource = srcList.find(src => src.src && src.src !== -1);
              if (validSource) {
                fields.source = validSource.src.toString();
                logger.info(`Extracted source ID from srcList field: ${fields.source}`);
                
                if (validSource.tag && validSource.tag.trim() !== '') {
                  fields.talkerAlias = validSource.tag.trim();
                  logger.info(`Extracted OTA alias from srcList field: ${fields.talkerAlias}`);
                }
              }
            }
            // Always store srcList for merged call detection, even if source was already set
            fields.srcList = val;
            logger.info(`[DIRECT FIELD] Stored srcList from direct field with ${srcList.length} entries`);
          }
        } catch (error) {
          logger.error('Error parsing TrunkRecorder srcList JSON:', error);
        }
      }
      
      // Handle frequencies field (TrunkRecorder sends "frequencies", not "freqList")
      // IMPORTANT: TrunkRecorder sends "frequencies" field, not "freqList"!
      if (name === 'frequencies' && val && val.trim() !== '' && val.trim() !== '[]') {
        try {
          const freqList = JSON.parse(val);
          if (Array.isArray(freqList)) {
            // Store as freqList for consistency
            fields.freqList = val;
            // Also store as frequencies for backward compatibility
            fields.frequencies = val;
            logger.info(`[FREQUENCIES FIELD] Stored frequencies as freqList with ${freqList.length} entries`);
          }
        } catch (error) {
          logger.error('Error parsing TrunkRecorder frequencies JSON:', error);
        }
      }
      
      // Also check for freqList as a direct field (alternative format - if someone sends it)
      if (name === 'freqList' && val && val.trim() !== '' && val.trim() !== '[]') {
        try {
          const freqList = JSON.parse(val);
          if (Array.isArray(freqList)) {
            fields.freqList = val;
            logger.info(`Extracted freqList field with ${freqList.length} entries`);
          }
        } catch (error) {
          logger.error('Error parsing TrunkRecorder freqList JSON:', error);
        }
      }
    });
    
    bb.on('close', async () => {
      if (uploadFailed) return; // already answered; a partial recording is not kept
      // Log all fields we received for debugging
      const allFieldNames = Object.keys(fields);
      logger.info(`[FIELDS SUMMARY] Total fields received: ${allFieldNames.length}`);
      logger.info(`[FIELDS SUMMARY] Field names: ${allFieldNames.join(', ')}`);
      logger.info(`[FIELDS SUMMARY] Has meta: ${!!fields.meta}, Has srcList: ${!!fields.srcList}, Has freqList: ${!!fields.freqList}, Has sources: ${!!fields.sources}`);
      if (fields.meta) {
        logger.info(`[FIELDS SUMMARY] meta field length: ${fields.meta.length}, preview: ${fields.meta.substring(0, 200)}`);
      }
      
      // Fallback: If we have meta but srcList wasn't extracted, try to extract it now
      if (fields.meta && !fields.srcList) {
        try {
          logger.info(`[FALLBACK] Attempting to extract srcList from meta field (meta length: ${fields.meta.length})`);
          const metaData = JSON.parse(fields.meta);
          logger.info(`[FALLBACK] Parsed meta, has srcList: ${!!metaData.srcList}, isArray: ${Array.isArray(metaData.srcList)}`);
          if (metaData.srcList && Array.isArray(metaData.srcList)) {
            fields.srcList = JSON.stringify(metaData.srcList);
            logger.info(`[FALLBACK] Extracted srcList from meta field on close with ${metaData.srcList.length} entries`);
          } else {
            logger.warn(`[FALLBACK] meta.srcList is not an array or doesn't exist`);
          }
          if (metaData.freqList && Array.isArray(metaData.freqList) && !fields.freqList) {
            fields.freqList = JSON.stringify(metaData.freqList);
            logger.info(`[FALLBACK] Extracted freqList from meta field on close with ${metaData.freqList.length} entries`);
          }
        } catch (error) {
          logger.warn(`[FALLBACK] Error extracting srcList/freqList from meta on close: ${error.message}`);
        }
      } else if (!fields.meta && !fields.srcList) {
        // Only warn if srcList is actually missing (not just that meta is missing)
        // TrunkRecorder sends sources directly, not in meta, so this is normal
        logger.debug(`[FALLBACK] No meta field and no srcList - TrunkRecorder may send sources directly (this is normal)`);
      } else if (fields.srcList) {
        logger.debug(`[FALLBACK] srcList already exists, no fallback needed`);
      }
      
      // API key validation
      if (!fields.key) {
        return sendResponse(400, 'API key is missing.');
      }
      
      try {
        const apiKey = await validateApiKey(fields.key, req.ip);
        if (apiKey === 'too-many') {
          return sendResponse(429, 'Too many wrong API keys from this address. Try again later.');
        }
        if (!apiKey) {
          return sendResponse(401, 'Invalid or disabled API key.');
        }

        // --- START: dateTime Parsing Logic ---
        let callDateTime;
        let inferredSourceSystem = 'TrunkRecorder'; // Default assumption
        if (fields.dateTime) {
            // Try parsing as Unix timestamp (seconds)
            const timestampSeconds = parseInt(fields.dateTime, 10);
            if (!isNaN(timestampSeconds) && timestampSeconds > 1000000000) { // Basic sanity check for Unix timestamp
                callDateTime = new Date(timestampSeconds * 1000);
                // Keep inferredSourceSystem as 'TrunkRecorder'
            } else {
                // Try parsing as ISO/RFC3339 string
                callDateTime = new Date(fields.dateTime);
                if (!isNaN(callDateTime.getTime())) {
                    // Successfully parsed as ISO string, likely rdio-scanner
                    inferredSourceSystem = 'rdio-scanner';
                }
            }
            // Final validation
            if (isNaN(callDateTime.getTime())) {
                logger.warn(`Could not parse dateTime field: ${fields.dateTime}. Using current time.`);
                callDateTime = new Date(); // Fallback to now if parsing fails
                inferredSourceSystem = 'Unknown (dateTime parse failed)'; // Update source if parsing failed
            }
        } else {
             logger.warn('dateTime field missing. Using current time.');
             callDateTime = new Date(); // Fallback if field is missing
             inferredSourceSystem = 'Unknown (dateTime missing)';
        }
        // --- END: dateTime Parsing Logic ---
        
        // Handle source field explicitly
        // ... (rest of the existing logic for source, audioName) ...
        // Map audioName to filename for TrunkRecorder if original isn't available
        if (fields.audioName && (!fileInfo || !fileInfo.originalFilename)) {
          fileInfo = fileInfo || {};
          fileInfo.originalFilename = fields.audioName;
        }
        
        if (fileInfo && fileBuffer) {
          // Use the parsed callDateTime when generating filename and calling handleNewAudio
          const customFilename = reserveUploadName(generateCustomFilename({...fields, dateTime: callDateTime.getTime() / 1000}, fileInfo.originalFilename)); // Pass seconds for filename generator
          const saveTo = path.join(UPLOAD_DIR, customFilename);
          
          fs.writeFile(saveTo, fileBuffer, (err) => {
            namesBeingSaved.delete(customFilename); // written: the file itself holds the name now
            if (err) {
              logger.error('Error saving file:', err);
              return sendResponse(500, 'Error saving file');
            }
            
            // Use the inferred source system for logging
            logger.info(`Received audio via ${inferredSourceSystem}: ${customFilename}`);
            
            // Log fields before passing to handleNewAudio
            logger.info(`[UPLOAD] Preparing to call handleNewAudio, fields.srcList=${fields.srcList ? (typeof fields.srcList === 'string' ? `string(${fields.srcList.length} chars)` : `object`) : 'null/undefined'}, fields.freqList=${fields.freqList ? 'exists' : 'null/undefined'}`);
            
            handleNewAudio({
              filename: customFilename,
              path: saveTo,
              talkGroupID: fields.talkgroup,
              systemName: fields.systemLabel,
              talkGroupName: fields.talkgroupLabel,
              dateTime: Math.floor(callDateTime.getTime() / 1000), // Pass Unix timestamp (seconds)
              source: fields.source,
              talkerAlias: fields.talkerAlias, // <-- OTA alias from Trunk Recorder
              frequency: fields.frequency,
              talkGroupGroup: fields.talkgroupGroup,
              talkGroupTag: fields.talkgroupTag,
              // Detect TrunkRecorder more reliably: check for TrunkRecorder-specific fields
              isTrunkRecorder: inferredSourceSystem === 'TrunkRecorder' || 
                               (fields.srcList && fields.srcList.trim() !== '' && fields.srcList.trim() !== '[]') ||
                               (fields.freqList && fields.freqList.trim() !== '' && fields.freqList.trim() !== '[]'),
              frequencies: fields.frequencies, // <-- Legacy frequencies field
              freqList: fields.freqList, // <-- New freqList field (preferred)
              srcList: fields.srcList, // <-- New srcList field
              emergency: fields.emergency,
              priority: fields.priority,
              encrypted: fields.encrypted,
              call_length: fields.call_length,
              freq_error: fields.freq_error,
              signal: fields.signal,
              noise: fields.noise,
              start_time: fields.start_time,
              stop_time: fields.stop_time,
              tdma_slot: fields.tdma_slot,
              phase2_tdma: fields.phase2_tdma,
              color_code: fields.color_code
            });
            
            return sendResponse(200, 'Call imported successfully.');
          });
        } else {
          return sendResponse(200, 'incomplete call data: no audio file');
        }
      } catch (error) {
        logger.error('Error processing TrunkRecorder request:', error);
        return sendResponse(500, 'Error processing request');
      }
    });
    
    req.pipe(bb);
  }
});

// Function to start the transcription process
// Function to start the transcription process
async function startTranscriptionProcess() {
  // *** ADD THIS CHECK AT THE TOP ***
  if (effectiveTranscriptionMode !== 'local') {
    logger.info('Transcription mode is not local, skipping Python process start.');
    return; // Don't start if mode is remote
  }
  // *** END ADDED CHECK ***

  // Clean up existing process if it exists
  if (transcriptionProcess) {
    logger.info('Cleaning up existing transcription process before restart');
    cleanupTranscriptionProcess();
  }

  logger.info('🚀 Starting persistent transcription process (local mode)...');
  logger.info('⏳ Checking Python environment and packages...'); // Updated log message

  // Reset state variables
  isProcessingTranscription = false;
  currentTranscriptionId = null;
  if (transcriptionTimeout) {
    clearTimeout(transcriptionTimeout);
    transcriptionTimeout = null;
  }

  // Spawn the Python process with better error handling and version detection
  let pythonCommand = PYTHON_COMMAND || 'python';

  // Auto-heal: if PYTHON_COMMAND is unset or just a bare default (e.g. after a
  // reset wiped .env but kept the project .venv), prefer a working local .venv.
  const isBareDefault = !PYTHON_COMMAND || /^python(3(\.\d+)?)?$/i.test(String(PYTHON_COMMAND).trim());
  if (isBareDefault) {
    try {
      const { detectExistingVenv } = require('./src/setup/pythonEnv');
      const venvPy = detectExistingVenv();
      if (venvPy) {
        pythonCommand = venvPy;
        logger.info(`Using detected project .venv Python: ${venvPy}`);
      }
    } catch (e) {
      logger.warn(`venv auto-detect skipped: ${e.message}`);
    }
  }

  // If user specified a custom Python command, use it directly
  if (PYTHON_COMMAND && pythonCommand === PYTHON_COMMAND) {
    logger.info(`Using user-specified Python command: ${PYTHON_COMMAND}`);
  } else if (pythonCommand !== (PYTHON_COMMAND || 'python')) {
    // Already resolved to a detected .venv above.
  } else {
    // Try different Python commands to find the right version
    const pythonCommands = [
      'python3.12', 
      'python3', 
      'python'
    ];
    
    logger.info(`AUTO_UPDATE_PYTHON_PACKAGES is set to: ${AUTO_UPDATE_PYTHON_PACKAGES}`);
  
    // Function to test Python version and dependencies
    const testPythonVersion = (cmd) => {
      return new Promise((resolve) => {
        const testProcess = spawn(cmd, ['--version'], { stdio: 'pipe' });
        let output = '';
        
        testProcess.stdout.on('data', (data) => {
          output += data.toString();
        });
        
        testProcess.stderr.on('data', (data) => {
          output += data.toString();
        });
        
        testProcess.on('close', (code) => {
          if (code === 0) {
            const versionMatch = output.match(/Python (\d+)\.(\d+)/);
            if (versionMatch) {
              const major = parseInt(versionMatch[1]);
              const minor = parseInt(versionMatch[2]);
              logger.info(`Detected ${cmd}: Python ${major}.${minor} (major: ${major}, minor: ${minor})`);
              resolve({ cmd, version: `${major}.${minor}`, major, minor });
            } else {
              logger.warn(`Could not parse version from output: ${output}`);
            }
          } else {
            logger.info(`Command ${cmd} failed with code ${code}`);
          }
          resolve(null);
        });
        
        testProcess.on('error', () => {
          resolve(null);
        });
      });
    };
    
    // Function to test if Python has required packages
    const testPythonPackages = (cmd) => {
      return new Promise((resolve) => {
        const testProcess = spawn(cmd, ['-c', 'import pydub, faster_whisper; print("OK")'], { stdio: 'pipe' });
        let output = '';
        
        testProcess.stdout.on('data', (data) => {
          output += data.toString();
        });
        
        testProcess.stderr.on('data', (data) => {
          output += data.toString();
        });
        
        testProcess.on('close', (code) => {
          if (code === 0 && output.includes('OK')) {
            logger.info(`✓ Package test passed for ${cmd}`);
            resolve(true);
          } else {
            logger.info(`✗ Package test failed for ${cmd} (code: ${code}, output: '${output.trim()}')`);
            resolve(false);
          }
        });
        
        testProcess.on('error', () => {
          resolve(false);
        });
      });
    };
    
    // Function to auto-install Python packages
    const autoInstallPythonPackages = (cmd) => {
      return new Promise((resolve) => {
        logger.info(`Installing required Python packages using ${cmd}...`);
        
        // Detect CUDA availability for appropriate PyTorch installation
        const commands = [
          // Try CUDA first (most common for transcription)
          `${cmd} -m pip install --upgrade pip`,
          `${cmd} -m pip install torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu121`,
          `${cmd} -m pip install faster-whisper>=0.10.0`,
          `${cmd} -m pip install pydub>=0.25.0`,
          `${cmd} -m pip install python-dotenv>=1.0.0`,
          `${cmd} -m pip install numpy>=1.24.0`
        ];
        
        // If CUDA fails, fallback to CPU
        const fallbackCommands = [
          `${cmd} -m pip install torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cpu`,
          `${cmd} -m pip install faster-whisper>=0.10.0`,
          `${cmd} -m pip install pydub>=0.25.0`,
          `${cmd} -m pip install python-dotenv>=1.0.0`,
          `${cmd} -m pip install numpy>=1.24.0`
        ];
        
        let currentCommandIndex = 0;
        let usingFallback = false;
        
        const runNextCommand = () => {
          const commandList = usingFallback ? fallbackCommands : commands;
          
          if (currentCommandIndex >= commandList.length) {
            // All commands completed, test if packages are now available
            testPythonPackages(cmd).then(hasPackages => {
              if (hasPackages) {
                logger.info(`✓ Successfully installed all required packages for ${cmd}`);
                resolve(true);
              } else if (!usingFallback) {
                // Try fallback to CPU-only PyTorch
                logger.warn('CUDA PyTorch installation may have failed, trying CPU version...');
                usingFallback = true;
                currentCommandIndex = 1; // Skip pip upgrade for fallback
                runNextCommand();
              } else {
                logger.error(`Failed to install required packages for ${cmd}`);
                resolve(false);
              }
            });
            return;
          }
          
          const command = commandList[currentCommandIndex];
          logger.info(`Running: ${command}`);
          
          const installProcess = spawn(command, { 
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: true,
            timeout: 300000 // 5 minute timeout for each command
          });
          
          let output = '';
          let errorOutput = '';
          
          installProcess.stdout.on('data', (data) => {
            const text = data.toString();
            output += text;
            // Log installation progress for user feedback
            if (text.includes('Successfully installed') || text.includes('Requirement already satisfied')) {
              logger.info(`Package install progress: ${text.trim()}`);
            }
          });
          
          installProcess.stderr.on('data', (data) => {
            const text = data.toString();
            errorOutput += text;
            // Log important errors during installation
            if (text.includes('ERROR') || text.includes('FAILED')) {
              logger.warn(`Package install error: ${text.trim()}`);
            }
          });
          
          installProcess.on('close', (code) => {
            if (code === 0) {
              logger.info(`✓ Command completed successfully`);
            } else {
              logger.warn(`Command failed with code ${code}: ${errorOutput.slice(0, 200)}...`);
              if (currentCommandIndex === 1 && !usingFallback) {
                // PyTorch CUDA install failed, switch to fallback
                logger.warn('CUDA PyTorch installation failed, switching to CPU version...');
                usingFallback = true;
                currentCommandIndex = 0; // Reset to start fallback sequence
              }
            }
            currentCommandIndex++;
            setTimeout(runNextCommand, 2000); // Slightly longer delay between commands
          });
          
          installProcess.on('error', (err) => {
            logger.error(`Error running command: ${err.message}`);
            currentCommandIndex++;
            setTimeout(runNextCommand, 2000);
          });
        };
        
        runNextCommand();
      });
    };
    
    // Function to auto-update Python packages
    const autoUpdatePythonPackages = (cmd) => {
      return new Promise((resolve) => {
        logger.info(`🔄 Updating Python packages to latest versions using ${cmd}...`);
        
        const updateCommands = [
          `${cmd} -m pip install --upgrade pip`,
          `${cmd} -m pip install --upgrade torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu121`,
          `${cmd} -m pip install --upgrade faster-whisper`,
          `${cmd} -m pip install --upgrade pydub`,
          `${cmd} -m pip install --upgrade python-dotenv`,
          `${cmd} -m pip install --upgrade numpy`
        ];
        
        let currentCommandIndex = 0;
        
        const runNextUpdate = () => {
          if (currentCommandIndex >= updateCommands.length) {
            logger.info(`✅ Package updates completed for ${cmd}`);
            resolve(true);
            return;
          }
          
          const command = updateCommands[currentCommandIndex];
          logger.info(`Updating: ${command}`);
          
          const updateProcess = spawn(command, { 
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: true 
          });
          
          updateProcess.on('close', (code) => {
            if (code === 0) {
              logger.info(`✅ Update step ${currentCommandIndex + 1}/${updateCommands.length} completed`);
            } else {
              logger.warn(`⚠️ Update step ${currentCommandIndex + 1}/${updateCommands.length} failed (code ${code}), continuing...`);
            }
            currentCommandIndex++;
            setTimeout(runNextUpdate, 1000);
          });
          
          updateProcess.on('error', (err) => {
            logger.error(`Error during update: ${err.message}`);
            currentCommandIndex++;
            setTimeout(runNextUpdate, 1000);
          });
        };
        
        runNextUpdate();
      });
    };
    
    // Find the best Python version and auto-install/update packages
    logger.info('Detecting Python version and checking packages...');
    let foundValidPython = false;
    
    for (const cmd of pythonCommands) {
      logger.info(`Checking Python command: ${cmd}`);
      const result = await testPythonVersion(cmd);
      if (result && result.major >= 3 && result.minor >= 8) {
        logger.info(`✓ Found compatible Python: ${result.cmd} (version ${result.version})`);
        logger.info(`Testing ${result.cmd} (version ${result.version}) for required packages...`);
        
        // Test if this Python has the required packages
        const hasPackages = await testPythonPackages(result.cmd);
        if (hasPackages) {
          pythonCommand = result.cmd;
          logger.info(`✓ Found Python with all required packages: ${pythonCommand} (version ${result.version})`);
          
          // Auto-update packages to latest versions (if enabled)
          if (AUTO_UPDATE_PYTHON_PACKAGES?.toLowerCase() === 'true') {
            logger.info('🔄 Checking for Python package updates (this may take a moment)...');
            await autoUpdatePythonPackages(result.cmd);
            logger.info('✅ Package update check completed');
          } else {
            logger.info('Auto-update disabled, skipping package updates');
          }
          
          foundValidPython = true;
          break;
        } else {
          logger.warn(`${result.cmd} (version ${result.version}) is missing required packages.`);
          
          // Try to auto-install packages (if enabled)
          if (AUTO_UPDATE_PYTHON_PACKAGES?.toLowerCase() === 'true') {
            logger.info('📦 Installing required Python packages (this will take several minutes)...');
            logger.info('⏳ Please wait while PyTorch, faster-whisper, and dependencies are downloaded...');
            const installed = await autoInstallPythonPackages(result.cmd);
            if (installed) {
              pythonCommand = result.cmd;
              logger.info(`✅ Successfully auto-installed all packages for: ${pythonCommand} (version ${result.version})`);
              foundValidPython = true;
              break;
            } else {
              logger.warn(`❌ Failed to auto-install packages for ${result.cmd}, trying next Python...`);
            }
          } else {
            logger.warn('Auto-install disabled, skipping package installation for this Python');
          }
        }
      } else if (result) {
        logger.warn(`Found ${result.cmd} version ${result.version} but need Python 3.8+`);
      } else {
        logger.info(`Command ${cmd} not found or failed to execute`);
      }
    }
    
    if (!foundValidPython) {
      logger.error('No suitable Python installation found and auto-installation failed!');
      logger.error('Please manually install Python 3.8+ and required packages.');
      logger.error('Or set PYTHON_COMMAND in .env to specify the correct Python executable');
    }
  }
  
  try {
    transcriptionProcess = spawn(pythonCommand, ['transcribe.py'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: false,
      cwd: __dirname // Ensure we're in the right directory
    });
    
    logger.info(`Spawned Python process with PID: ${transcriptionProcess.pid} using command: ${pythonCommand}`);
  } catch (err) {
    logger.error(`Failed to spawn transcription process: ${err.message}`);
    transcriptionProcess = null;
    return;
  }
  // This worker, for the handlers below: when one of them runs, the global may
  // already point at a newer worker.
  const worker = transcriptionProcess;
  // Writing to a worker that has just stopped raises an error on its input;
  // unhandled, that ended the app.
  worker.stdin.on('error', (err) => logger.warn(`Local transcription process input closed: ${err.message}`));

  // Set up process error handling first
  transcriptionProcess.on('error', (err) => {
    logger.error(`Failed to start local transcription process: ${err.message}`);
    if (transcriptionProcess !== worker) return; // already replaced
    cleanupTranscriptionProcess();
    if (effectiveTranscriptionMode === 'local') restartTranscriptionWorkerLater('it could not start');
  });

  // Create interface to read line-by-line from stdout
  const rl = readline.createInterface({
    input: transcriptionProcess.stdout,
    crlfDelay: Infinity
  });

  // Handle each line of output with improved error handling
  rl.on('line', (line) => {
    try {
      // Update activity timestamp (process is alive and responding)
      lastProcessActivity = Date.now();
      
      // Check if line is empty or just whitespace before parsing
      if (!line || line.trim() === '') {
          return;
      }

      logger.info(`Local transcription process output: ${line}`);
      const response = JSON.parse(line);

      if (response.ready) {
        logger.info('Local transcription service ready');
        // Start health check monitoring after ready signal
        startProcessHealthCheck();
        processNextTranscription(); // Process queue on ready
      } else if (response.heartbeat) {
        // Heartbeat received - process is alive during radio silence
        logger.debug(`Transcription process heartbeat received (${new Date(response.timestamp * 1000).toLocaleTimeString()})`);
        // Activity is already updated above, no need to do anything else
      } else if (response.id && response.transcription !== undefined) {
        logger.info(`Received local transcription for ID: ${response.id}`);

        // Clear timeout if this is the current transcription
        if (currentTranscriptionId === response.id) {
          clearTranscriptionTimeout();
        }

        // Find the item and its callback in the queue
        const pendingItemIndex = transcriptionQueue.findIndex(item => item.id === response.id);

        if (pendingItemIndex !== -1) {
            const pendingItem = transcriptionQueue[pendingItemIndex];
            logger.info(`Found callback for local transcription ID: ${response.id}, executing`);

            // Execute the callback defined in handleNewAudio
            // Pass both transcription text and segments (if available) for source matching
            if (pendingItem.callback) {
                try {
                  pendingItem.callback(response.transcription, response.segments);
                } catch (callbackError) {
                  logger.error(`Error executing callback for ID ${response.id}: ${callbackError.message}`);
                }
            } else {
                 logger.error(`No callback function found for local transcription ID: ${response.id}`);
            }

            // Remove this item from the queue
            transcriptionQueue.splice(pendingItemIndex, 1);

            // Reset processing state and process next item
            resetProcessingState();
            processNextTranscription();
        } else {
          logger.error(`No pending item found for local transcription ID: ${response.id}`);
          // Still allow queue to continue if an unexpected ID comes back
          resetProcessingState();
          processNextTranscription();
        }
      } else if (response.error) {
         logger.error(`Local transcription error for ID ${response.id}: ${response.error}`);

         // Clear timeout if this is the current transcription
         if (currentTranscriptionId === response.id) {
           clearTranscriptionTimeout();
         }

         const pendingItemIndex = transcriptionQueue.findIndex(item => item.id === response.id);
         if (pendingItemIndex !== -1) {
             const pendingItem = transcriptionQueue[pendingItemIndex];
             // Execute callback with empty string on error
             if (pendingItem.callback) {
                 try {
                   pendingItem.callback(""); // Indicate failure
                 } catch (callbackError) {
                   logger.error(`Error executing error callback for ID ${response.id}: ${callbackError.message}`);
                 }
             }
             // Remove problematic item from queue
             transcriptionQueue.splice(pendingItemIndex, 1);
             logger.info(`Removed item with error from local queue: ID ${response.id}`);
         } else {
              logger.error(`Received error for unknown local transcription ID: ${response.id}`);
         }

         // Reset processing state and allow queue to continue
         resetProcessingState();
         processNextTranscription();

      } else {
        logger.warn(`Unrecognized response from local transcription process: ${line}`);
        // Reset processing state just in case to prevent stall
        resetProcessingState();
        processNextTranscription();
      }
    } catch (err) {
      logger.error(`Error parsing local transcription process output: ${err.message}, line: ${line}`);
      // Reset processing state and allow queue to continue on parsing error
      resetProcessingState();
      processNextTranscription();
    }
  });

  // Handle stderr with selective logging - only show important messages
  transcriptionProcess.stderr.on('data', (data) => {
    const errorMsg = data.toString().trim();
    if (errorMsg) {
       // Only log important messages, not routine processing info
       const isImportant = errorMsg.includes('ERROR') || 
                          errorMsg.includes('FATAL') || 
                          errorMsg.includes('WARNING') ||
                          errorMsg.includes('WARN') ||
                          errorMsg.includes('Exception') ||
                          errorMsg.includes('Traceback') ||
                          errorMsg.includes('ModuleNotFoundError') ||
                          errorMsg.includes('ImportError') ||
                          errorMsg.includes('CUDA') ||
                          errorMsg.includes('torch') ||
                          errorMsg.includes('faster_whisper') ||
                          errorMsg.includes('Environment validation') ||
                          errorMsg.includes('available') ||
                          errorMsg.includes('Loaded model') ||
                          errorMsg.includes('Using device');
       
       if (isImportant) {
         logger.warn(`Local transcription process: ${errorMsg}`);
       }
       
       // Check for specific Python errors that indicate critical issues
       if (errorMsg.includes('ModuleNotFoundError') || errorMsg.includes('ImportError')) {
         logger.error('PYTHON IMPORT ERROR DETECTED - Missing required Python packages!');
       } else if (errorMsg.includes('CUDA') && errorMsg.includes('error')) {
         logger.error('CUDA ERROR DETECTED - GPU may not be available or drivers are outdated!');
       } else if (errorMsg.includes('torch') && errorMsg.includes('error')) {
         logger.error('PYTORCH ERROR DETECTED - Check PyTorch installation!');
       } else if (errorMsg.includes('faster_whisper') && errorMsg.includes('error')) {
         logger.error('FASTER-WHISPER ERROR DETECTED - Check faster-whisper installation!');
       }
    }
  });

  // Handle process exit with cleanup and better diagnostics
  transcriptionProcess.on('close', (code, signal) => {
    clearTimeout(readyTimeout); // a stale timer must not stop a later worker
    // Stopped on purpose (health check, ready timeout, shutdown): whoever
    // stopped it decides what happens next.
    if (transcriptionProcess !== worker) {
      logger.info(`Local transcription process ${worker.pid} stopped (code ${code}, signal ${signal})`);
      return;
    }
    logger.error(`Local transcription process exited with code ${code}, signal: ${signal}`);
    
    // More specific error handling based on exit conditions
    if (code === null && signal) {
      logger.error(`Python process was killed by signal: ${signal}`);
    } else if (code === 1) {
      logger.error('Python process exited with error code 1 - likely a Python runtime error');
      logger.error('Check that Python, faster-whisper, torch, and other dependencies are properly installed');
    }
    
    cleanupTranscriptionProcess();
    if (effectiveTranscriptionMode === 'local') restartTranscriptionWorkerLater('it stopped');
  });

  logger.info('🔄 Python transcription process started, loading AI model...');
  logger.info('⏳ Please wait while the large-v3 model loads (this takes 10-30 seconds)...');
  
  // Add a timeout to detect if Python process never sends ready signal.
  // 5 minutes: the first start may download the model. A worker that never
  // gets ready is started again (before, local transcription stayed off).
  const readyTimeout = setTimeout(() => {
    if (transcriptionProcess === worker) {
      logger.error('TIMEOUT: Python process started but never sent ready signal after 5 minutes');
      logger.error('This indicates the Python process is stuck during model loading or initialization');
      logger.error('Common causes: GPU memory issues, model download problems, or dependency conflicts');
      logger.error('Try running: python transcribe.py manually to see detailed error output');
      cleanupTranscriptionProcess();
      if (effectiveTranscriptionMode === 'local') restartTranscriptionWorkerLater('it never got ready');
    }
  }, 5 * 60 * 1000);
  
  // Clear the timeout when we receive any valid JSON response (including ready signal)
  const originalHandler = rl.listeners('line')[0];
  if (originalHandler) {
    rl.removeListener('line', originalHandler);
    rl.on('line', (line) => {
      // Clear timeout on any valid JSON response from Python
      try {
        if (line && line.trim()) {
          const response = JSON.parse(line);
          if (response.ready || response.id) {
            clearTimeout(readyTimeout);
          }
        }
      } catch (e) {
        // Ignore JSON parse errors
      }
      // Call the original handler
      originalHandler(line);
    });
  }
}

// A worker that stops by itself is started again after 15 s, unless it has
// stopped 4 times within 15 minutes: then it stays off (see the log), so a
// broken Python setup does not loop forever.
let transcriptionWorkerStops = [];
function restartTranscriptionWorkerLater(why) {
  const now = Date.now();
  transcriptionWorkerStops = transcriptionWorkerStops.filter((t) => now - t < 15 * 60 * 1000);
  transcriptionWorkerStops.push(now);
  if (transcriptionWorkerStops.length >= 4) {
    logger.error(`Local transcription stopped ${transcriptionWorkerStops.length} times in 15 minutes (${why}); not starting it again. Run "python transcribe.py" by hand to see the error, then restart Scanner Map.`);
    return;
  }
  logger.info(`Will attempt to restart local transcription process in 15 seconds (${why})...`);
  setTimeout(startTranscriptionProcess, 15000);
}

// Helper function to cleanup transcription process and state
function cleanupTranscriptionProcess() {
  // Stop health check
  if (processHealthCheck) {
    clearInterval(processHealthCheck);
    processHealthCheck = null;
  }

  // Clear current transcription timeout
  clearTranscriptionTimeout();

  // Handle any pending items (call callbacks with empty string)
  if (transcriptionQueue.length > 0) {
      logger.warn(`${transcriptionQueue.length} local transcription requests were pending when process was cleaned up. Failing them.`);
      for (const item of transcriptionQueue) {
          if (item.callback) {
              try {
                  item.callback(""); // Indicate failure
              } catch (callbackError) {
                   logger.error(`Error executing pending callback on cleanup for ID ${item.id}: ${callbackError.message}`);
              }
          }
      }
      transcriptionQueue = []; // Clear the queue
  }

  // Reset all state variables
  resetProcessingState();
  
  // Clean up process reference
  if (transcriptionProcess) {
    try {
      transcriptionProcess.kill('SIGTERM');
    } catch (err) {
      logger.warn(`Error killing transcription process: ${err.message}`);
    }
    transcriptionProcess = null;
  }
}

// Helper function to reset processing state
function resetProcessingState() {
  isProcessingTranscription = false;
  currentTranscriptionId = null;
  clearTranscriptionTimeout();
}

// Helper function to clear transcription timeout
function clearTranscriptionTimeout() {
  if (transcriptionTimeout) {
    clearTimeout(transcriptionTimeout);
    transcriptionTimeout = null;
  }
}

// Helper function to start process health check
function startProcessHealthCheck() {
  if (processHealthCheck) {
    clearInterval(processHealthCheck);
  }
  
  processHealthCheck = setInterval(() => {
    const timeSinceActivity = Date.now() - lastProcessActivity;
    const queueSize = transcriptionQueue.length;
    
    // Only restart if there's BOTH no activity AND items in queue (indicating a real problem)
    // Radio silence (no queue items) is normal and shouldn't trigger restart
    if (timeSinceActivity > 600000 && queueSize > 0) { // 10 minutes + queue items = real problem
      logger.error(`Transcription process appears stuck (no activity for 10 minutes with ${queueSize} items queued). Restarting...`);
      cleanupTranscriptionProcess();
      if (effectiveTranscriptionMode === 'local') {
        setTimeout(startTranscriptionProcess, 5000);
      }
      return;
    }
    // Quiet time with nothing queued is radio silence, not a problem. (The
    // worker was restarted after every 30 quiet minutes, because it can only
    // send its "still alive" line between requests.)
    
    // High-volume system monitoring
    if (queueSize > QUEUE_DRAIN_THRESHOLD && !queueWarningLogged) {
      logger.warn(`HIGH VOLUME: Transcription queue is backing up with ${queueSize} items. Consider increasing MAX_CONCURRENT_TRANSCRIPTIONS or checking system resources.`);
      queueWarningLogged = true;
    } else if (queueSize <= QUEUE_DRAIN_THRESHOLD / 2) {
      queueWarningLogged = false; // Reset warning when queue drains
    }
    
    // Log queue status with more detail for busy systems
    if (queueSize > 0 && Math.abs(queueSize - lastQueueSizeLog) >= 5) {
      const oldestItem = transcriptionQueue[0];
      const queueAge = oldestItem ? Math.round((Date.now() - oldestItem.queuedAt) / 1000) : 0;
      logger.info(`Transcription queue: ${queueSize} items pending, processing: ${isProcessingTranscription}, oldest item: ${queueAge}s`);
      lastQueueSizeLog = queueSize;
    }
    
    // Force restart if queue is definitely stuck (more conservative)
    if (queueSize > 15 && !isProcessingTranscription && timeSinceActivity > 300000) { // 5 minutes + 15+ items = real stuck
      logger.error(`Queue definitely stuck with ${queueSize} items and no processing for 5 minutes. Force restarting transcription process...`);
      cleanupTranscriptionProcess();
      if (effectiveTranscriptionMode === 'local') {
        setTimeout(startTranscriptionProcess, 2000);
      }
    }
  }, 60000); // Check every 60 seconds (less frequent)
}

// Function to process the next transcription in the queue
function processNextTranscription() {
  // Add a check for the process existence early
  if (!transcriptionProcess) {
      logger.warn('Local transcription process not running. Cannot process queue.');
      return;
  }

  if (isProcessingTranscription || transcriptionQueue.length === 0) {
    return;
  }

  // Get the next item but don't remove it from the queue yet
  const nextItem = transcriptionQueue[0];

  // Additional validation for file-based transcriptions
  if (nextItem.payload && nextItem.payload.path) {
    if (!fs.existsSync(nextItem.payload.path)) {
      logger.error(`Audio file missing when processing queue: ${nextItem.payload.path}. Skipping item.`);
      // Remove the item and try next
      transcriptionQueue.shift();
      if (nextItem.callback) {
        try {
          nextItem.callback(""); // Indicate failure
        } catch (callbackError) {
          logger.error(`Error executing callback for missing file: ${callbackError.message}`);
        }
      }
      processNextTranscription(); // Try next item
      return;
    }
  }

  // Validate payload size for buffer-based transcriptions  
  if (nextItem.payload && nextItem.payload.audio_data_base64) {
    const estimatedSize = nextItem.payload.audio_data_base64.length * 0.75; // Rough base64 to binary size
    if (estimatedSize > 50 * 1024 * 1024) { // 50MB limit
      logger.error(`Audio buffer too large for transcription: ${Math.round(estimatedSize / 1024 / 1024)}MB. Skipping item.`);
      transcriptionQueue.shift();
      if (nextItem.callback) {
        try {
          nextItem.callback(""); // Indicate failure
        } catch (callbackError) {
          logger.error(`Error executing callback for oversized file: ${callbackError.message}`);
        }
      }
      processNextTranscription(); // Try next item
      return;
    }
  }

  // Mark as processing and set timeout
  isProcessingTranscription = true;
  currentTranscriptionId = nextItem.id;
  
  // Set timeout for this transcription
  transcriptionTimeout = setTimeout(() => {
    logger.error(`Transcription timeout for ID ${currentTranscriptionId}. Restarting process...`);
    // Force restart the process on timeout
    cleanupTranscriptionProcess();
    if (effectiveTranscriptionMode === 'local') {
      setTimeout(startTranscriptionProcess, 5000);
    }
  }, TRANSCRIPTION_TIMEOUT_MS);

  // Send the pre-constructed payload to the python process
  try {
    const payload = JSON.stringify(nextItem.payload) + '\n';
    transcriptionProcess.stdin.write(payload);
    logger.info(`Sent payload to local transcription process for ID: ${nextItem.id} (payload size: ${payload.length} chars)`);
    lastProcessActivity = Date.now(); // Update activity timestamp
  } catch (error) {
      logger.error(`Error writing to local transcription process stdin for ID ${nextItem.id}: ${error.message}`);
      // Clear timeout and reset state
      clearTranscriptionTimeout();
      resetProcessingState();
      
      // Remove the failed item from queue
      transcriptionQueue.shift();
      if (nextItem.callback) {
        try {
          nextItem.callback(""); // Indicate failure
        } catch (callbackError) {
          logger.error(`Error executing callback for stdin error: ${callbackError.message}`);
        }
      }
      
      // Try next item
      processNextTranscription();
  }
}

// A transcription request that failed for a passing reason (the server was
// busy, restarting or out of reach, or took too long) is tried again, twice at
// most, before the call is left without text.
const TRANSCRIBE_RETRY_DELAYS_MS = [5000, 20000];
const isPassingHttpError = (status) => status === 408 || status === 429 || status >= 500;
function retryTranscription(transcribe, filePath, callback, attempt, why) {
  const delay = TRANSCRIBE_RETRY_DELAYS_MS[attempt - 1];
  if (delay === undefined) return false;
  logger.warn(`Transcription of ${path.basename(filePath)} failed (${why}); trying again in ${delay / 1000} s (try ${attempt + 1} of ${TRANSCRIBE_RETRY_DELAYS_MS.length + 1})`);
  setTimeout(() => transcribe(filePath, callback, attempt + 1), delay);
  return true;
}

// At most MAX_CONCURRENT_TRANSCRIPTIONS requests (default 3) go to the
// transcription server at once; the others wait here for a free slot. Sending
// a whole burst at once ran the later ones out of time in the server's queue.
let transcriptionSlotsBusy = 0;
const transcriptionSlotWaiters = [];
function takeTranscriptionSlot() {
  if (transcriptionSlotsBusy < MAX_CONCURRENT_TRANSCRIPTIONS_VALUE) {
    transcriptionSlotsBusy++;
    return Promise.resolve();
  }
  return new Promise((resolve) => transcriptionSlotWaiters.push(resolve));
}
function giveBackTranscriptionSlot() {
  const next = transcriptionSlotWaiters.shift();
  if (next) next(); // the slot goes straight to the next request
  else transcriptionSlotsBusy--;
}

// *** NEW FUNCTION for Remote Transcription ***
async function transcribeAudioRemotely(filePath, callback, attempt = 1) {
  let timeoutId = null; // cleared when the request ends, however it ends
  // Ensure URL is configured for remote mode
  if (!FASTER_WHISPER_SERVER_URL) {
    logger.error('FATAL: FASTER_WHISPER_SERVER_URL is not configured for remote mode.');
    if (callback) callback(""); // Fail gracefully
    return;
  }

  // Check file existence
  if (!fs.existsSync(filePath)) {
    logger.warn(`Remote Transcription: Audio file does not exist: ${filePath}`);
    if (callback) callback("");
    return;
  }

  // Optional: Check file size (prevent sending tiny/empty files)
  try {
      const stats = fs.statSync(filePath);
      if (stats.size < 1000) { // Example threshold: 1KB
          logger.warn(`Remote Transcription: Audio file too small, skipping: ${filePath} (${stats.size} bytes)`);
          if (callback) callback("");
          return;
      }
  } catch (statError) {
       logger.error(`Remote Transcription: Error getting file stats for ${filePath}: ${statError.message}`);
       if (callback) callback(""); // Fail if stats cannot be read
       return;
  }


  // Wait for a free slot (see takeTranscriptionSlot); the time limit below
  // starts when the request is actually sent.
  await takeTranscriptionSlot();
  try {
    const form = new FormData();
    form.append('file', fs.createReadStream(filePath));
    // Append model if specified in environment
    if (WHISPER_MODEL) {
      form.append('model', WHISPER_MODEL);
      logger.info(`Requesting remote model: ${WHISPER_MODEL}`);
    }
    // Without this, Whisper guesses the language and turns garbled audio into Icelandic or Chinese.
    form.append('language', 'en');
    // Ask for voice detection rather than relying on the server's default: on radio
    // hiss without it, Whisper writes "you" or "Thank you". Servers that don't know
    // the field ignore it.
    form.append('vad_filter', 'true');

    const apiEndpoint = `${FASTER_WHISPER_SERVER_URL}/v1/audio/transcriptions`;
    const filenameForLog = path.basename(filePath);
    logger.info(`Sending remote transcription request for ${filenameForLog} to ${apiEndpoint}`);

    // Configure fetch options, including timeout (e.g., 120 seconds)
    const fetchOptions = {
         method: 'POST',
         body: form,
         headers: {
             // Add Authorization header ONLY if your remote server requires it
             // 'Authorization': `Bearer YOUR_SERVER_API_KEY_IF_NEEDED`,
             ...form.getHeaders() // Necessary for form-data
         },
         // signal: AbortSignal.timeout(120000) // Requires Node 16+
    };

    // Use a manual timeout for broader Node version compatibility
    const controller = new AbortController();
    timeoutId = setTimeout(() => {
        logger.error(`Remote transcription request timed out after 120s for ${filenameForLog}`);
        controller.abort();
    }, 120000); // 120 seconds


    fetchOptions.signal = controller.signal; // Assign the signal

    // The time limit stays on while the answer is read (cleared in finally):
    // a server that stalls halfway through its answer no longer hangs the call.
    const response = await fetch(apiEndpoint, fetchOptions);

    if (!response.ok) {
      let errorBody = `Status: ${response.status} ${response.statusText}`;
      try {
          errorBody = await response.text();
      } catch (e) { /* ignore */ }
      logger.error(`Remote transcription server error for ${filenameForLog}: ${errorBody}`);
      if (isPassingHttpError(response.status) && retryTranscription(transcribeAudioRemotely, filePath, callback, attempt, `HTTP ${response.status}`)) return;
      if (callback) callback(""); // Indicate failure
      return;
    }

    const result = await response.json();
    // Assuming OpenAI compatible response { "text": "..." }
    const transcriptionText = result.text || "";

    logger.info(`Received remote transcription for ${filenameForLog} (${transcriptionText.length} chars)`);
    if (callback) {
      callback(transcriptionText);
    }

  } catch (error) {
     clearTimeout(timeoutId);
     if (error.name === 'AbortError') {
         // Timeout already logged by the timeout handler
         if (retryTranscription(transcribeAudioRemotely, filePath, callback, attempt, 'no answer in 120 s')) return;
         if (callback) callback(""); // Indicate failure on timeout
     } else {
        const filenameForLog = path.basename(filePath);
        logger.error(`Error during remote transcription API call for ${filenameForLog}: ${error.message}`, { stack: error.stack });
        if (retryTranscription(transcribeAudioRemotely, filePath, callback, attempt, error.message)) return;
        if (callback) callback(""); // Indicate failure on other errors
     }
  } finally {
    clearTimeout(timeoutId);
    giveBackTranscriptionSlot();
  }
}

async function transcribeWithOpenAIAPI(filePath, callback, attempt = 1) {
  let timeoutId = null; // cleared when the request ends, however it ends
  // Check for API Key
  if (!OPENAI_API_KEY) {
    logger.error('FATAL: TRANSCRIPTION_MODE is openai, but OPENAI_API_KEY is not configured.');
    if (callback) callback(""); // Fail gracefully
    return;
  }

  // Check file existence
  if (!fs.existsSync(filePath)) {
    logger.warn(`OpenAI Transcription: Audio file does not exist: ${filePath}`);
    if (callback) callback("");
    return;
  }

  // Wait for a free slot (see takeTranscriptionSlot); the time limit below
  // starts when the request is actually sent.
  await takeTranscriptionSlot();
  try {
    const form = new FormData();
    form.append('file', fs.createReadStream(filePath));
    
    // Use the model from environment variable, fallback to whisper-1 if not set
    const modelToUse = OPENAI_TRANSCRIPTION_MODEL || 'whisper-1';
    form.append('model', modelToUse);
    
    // Force language to English for better scanner audio transcription
    form.append('language', 'en');
    
    // Add temperature parameter for transcription consistency (if supported)
    const temperature = OPENAI_TRANSCRIPTION_TEMPERATURE || '0.0';
    form.append('temperature', temperature);
    
    const filenameForLog = path.basename(filePath);
    
    // Add custom prompt if configured to improve scanner audio transcription
    if (OPENAI_TRANSCRIPTION_PROMPT) {
      form.append('prompt', OPENAI_TRANSCRIPTION_PROMPT);
      logger.info(`Using custom OpenAI transcription prompt for ${filenameForLog}`);
    }
    
    logger.info(`Using temperature ${temperature} for transcription consistency`);

    const apiEndpoint = `https://api.openai.com/v1/audio/transcriptions`;
    logger.info(`Sending OpenAI transcription request for ${filenameForLog} to ${apiEndpoint} using model: ${modelToUse} with temperature: ${temperature}`);

    const controller = new AbortController();
    timeoutId = setTimeout(() => {
        logger.error(`OpenAI transcription request timed out after 120s for ${filenameForLog}`);
        controller.abort();
    }, 120000); // 120 seconds

    const response = await fetch(apiEndpoint, {
         method: 'POST',
         body: form,
         headers: {
             'Authorization': `Bearer ${OPENAI_API_KEY}`,
             ...form.getHeaders()
         },
         signal: controller.signal
    });

    // The time limit stays on while the answer is read (cleared in finally).

    if (!response.ok) {
      let errorBody = `Status: ${response.status} ${response.statusText}`;
      try {
          errorBody = await response.text();
      } catch (e) { /* ignore */ }
      logger.error(`OpenAI transcription API error for ${filenameForLog}: ${errorBody}`);
      if (isPassingHttpError(response.status) && retryTranscription(transcribeWithOpenAIAPI, filePath, callback, attempt, `HTTP ${response.status}`)) return;
      if (callback) callback("");
      return;
    }

    const result = await response.json();
    const transcriptionText = result.text || "";

    logger.info(`Received OpenAI transcription for ${filenameForLog} (${transcriptionText.length} chars)`);
    if (callback) {
      callback(transcriptionText);
    }

  } catch (error) {
     clearTimeout(timeoutId);
     if (error.name === 'AbortError') {
         if (retryTranscription(transcribeWithOpenAIAPI, filePath, callback, attempt, 'no answer in 120 s')) return;
         if (callback) callback("");
     } else {
        const filenameForLog = path.basename(filePath);
        logger.error(`Error during OpenAI transcription API call for ${filenameForLog}: ${error.message}`, { stack: error.stack });
        if (retryTranscription(transcribeWithOpenAIAPI, filePath, callback, attempt, error.message)) return;
        if (callback) callback("");
     }
  } finally {
    clearTimeout(timeoutId);
    giveBackTranscriptionSlot();
  }
}

async function transcribeWithICADAPI(filePath, callback, attempt = 1) {
  let timeoutId = null; // cleared when the request ends, however it ends
  // Check for ICAD URL
  if (!ICAD_URL) {
    logger.error('FATAL: TRANSCRIPTION_MODE is icad, but ICAD_URL is not configured.');
    if (callback) callback(""); // Fail gracefully
    return;
  }

  // Check file existence
  if (!fs.existsSync(filePath)) {
    logger.warn(`ICAD Transcription: Audio file does not exist: ${filePath}`);
    if (callback) callback("");
    return;
  }

  // Wait for a free slot (see takeTranscriptionSlot); the time limit below
  // starts when the request is actually sent.
  await takeTranscriptionSlot();
  try {
    const form = new FormData();
    form.append('file', fs.createReadStream(filePath));
    
    // Set model based on ICAD_PROFILE if provided, otherwise use default
    const modelToUse = ICAD_PROFILE || 'whisper-1';
    form.append('model', modelToUse);
    
    // Add standard OpenAI Whisper API parameters that ICAD should understand
    form.append('response_format', 'json');
    form.append('language', 'en');
    
    // Explicitly disable clip_timestamps to override any profile settings
    form.append('clip_timestamps', '');

    const apiEndpoint = `${ICAD_URL}/v1/audio/transcriptions`;
    const filenameForLog = path.basename(filePath);
    const authStatus = ICAD_API_KEY ? 'with authentication' : 'without authentication';
    logger.info(`Sending ICAD transcription request for ${filenameForLog} to ${apiEndpoint} using model/profile: ${modelToUse} (${authStatus})`);

    const controller = new AbortController();
    timeoutId = setTimeout(() => {
        logger.error(`ICAD transcription request timed out after 120s for ${filenameForLog}`);
        controller.abort();
    }, 120000); // 120 seconds

    const headers = {
      ...form.getHeaders()
    };
    
    // Add authorization header if ICAD_API_KEY is provided
    if (ICAD_API_KEY) {
      headers['Authorization'] = `Bearer ${ICAD_API_KEY}`;
    }

    const response = await fetch(apiEndpoint, {
         method: 'POST',
         body: form,
         headers: headers,
         signal: controller.signal
    });

    // The time limit stays on while the answer is read (cleared in finally).

    if (!response.ok) {
      let errorBody = `Status: ${response.status} ${response.statusText}`;
      try {
          errorBody = await response.text();
      } catch (e) { /* ignore */ }
      logger.error(`ICAD transcription API error for ${filenameForLog}: ${errorBody}`);
      if (isPassingHttpError(response.status) && retryTranscription(transcribeWithICADAPI, filePath, callback, attempt, `HTTP ${response.status}`)) return;
      if (callback) callback("");
      return;
    }

    const result = await response.json();
    const transcriptionText = result.text || "";

    logger.info(`Received ICAD transcription for ${filenameForLog} (${transcriptionText.length} chars)`);
    if (callback) {
      callback(transcriptionText);
    }

  } catch (error) {
     clearTimeout(timeoutId);
     if (error.name === 'AbortError') {
         if (retryTranscription(transcribeWithICADAPI, filePath, callback, attempt, 'no answer in 120 s')) return;
         if (callback) callback("");
     } else {
        const filenameForLog = path.basename(filePath);
        logger.error(`Error during ICAD transcription API call for ${filenameForLog}: ${error.message}`, { stack: error.stack });
        if (retryTranscription(transcribeWithICADAPI, filePath, callback, attempt, error.message)) return;
        if (callback) callback("");
     }
  } finally {
    clearTimeout(timeoutId);
    giveBackTranscriptionSlot();
  }
}

// Function to handle new audio (routes to local or remote transcription)
// Normalize a radio system label so it matches consistently between incoming
// calls (fields.systemLabel) and imported talkgroups (talk_groups.system).
// Empty/unknown -> '' which the lookups treat as a legacy wildcard.
function normalizeSystemLabel(s) {
  return String(s || '').trim().toLowerCase();
}

// Talkgroups add themselves: SDRTrunk / TrunkRecorder / rdio-scanner send the
// talkgroup's name (and tag/group) with every call, so a RadioReference CSV
// import is optional. A talkgroup already in the table (imported or learned,
// for this system or system-less) is left alone. Each talkgroup is checked at
// most every 10 minutes, so one cleared in Settings comes back on its own.
const learnedTalkGroups = new Map(); // "system:id" -> last checked (ms)
const LEARN_RECHECK_MS = 10 * 60 * 1000;

// Channel info for the address lookup (town, county) is loaded at start and
// reloaded every 10 minutes, and 10 s after a new channel is learned.
let talkGroupReloadTimer = null;
function reloadGeocodingTalkGroups() {
  loadTalkGroups(db).catch((e) => logger.warn(`Could not reload talk groups for geocoding: ${e.message}`));
}
function reloadGeocodingTalkGroupsSoon() {
  if (talkGroupReloadTimer) return;
  talkGroupReloadTimer = setTimeout(() => {
    talkGroupReloadTimer = null;
    reloadGeocodingTalkGroups();
  }, 10000);
}

function learnTalkGroup({ talkGroupID, systemName, talkGroupName, talkGroupTag, talkGroupGroup }) {
  const id = String(talkGroupID || '').trim();
  if (!/^\d+$/.test(id)) return;
  const sys = normalizeSystemLabel(systemName);
  const key = `${sys}:${id}`;
  const now = Date.now();
  if (now - (learnedTalkGroups.get(key) || 0) < LEARN_RECHECK_MS) return;
  learnedTalkGroups.set(key, now);
  const clean = (v) => (v == null ? null : String(v).trim() || null);
  db.run(
    `INSERT INTO talk_groups (id, system, alpha_tag, description, tag)
     SELECT ?, ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM talk_groups WHERE id = ? AND (system = ? OR system = ''))`,
    [id, sys, clean(talkGroupName), clean(talkGroupGroup), clean(talkGroupTag), id, sys],
    function onLearn(err) {
      if (err) {
        learnedTalkGroups.delete(key);
        logger.warn(`Could not save talkgroup ${id}${sys ? ` (${sys})` : ''}: ${err.message}`);
      } else if (this.changes) {
        logger.info(`New talkgroup: ${id}${sys ? ` on ${sys}` : ''} "${clean(talkGroupName) || ''}"`);
        reloadGeocodingTalkGroupsSoon();
      }
    }
  );
}

function handleNewAudio(audioData) {
  // First pass: cut or quiet pager tones before anything stores or transcribes
  // the file, then come back here with the result.
  if (!audioData.pageTonesChecked) {
    const done = (result) => handleNewAudio({ ...audioData, pageTonesChecked: true, pageTones: result });
    if (PAGE_TONES_MODE === 'off' || isIgnoredFileType(audioData.filename) || !fs.existsSync(audioData.path)) return done(null);
    const hasSrcList = audioData.srcList && String(audioData.srcList).trim() !== '' && String(audioData.srcList).trim() !== '[]';
    pageTones
      .processFile(audioData.path, { mode: PAGE_TONES_MODE, minSeconds: PAGE_TONES_MIN_SECONDS, keepTiming: !!hasSrcList })
      .then((result) => {
        if (result) {
          logger.info(`Page tones ${pageTones.label(result.tones)} in ${audioData.filename}: ${result.mode === 'cut' ? 'cut out' : 'turned down'}${result.tonesOnly ? ' (tones only, not transcribed)' : ''}`);
        }
        done(result);
      })
      .catch((e) => {
        logger.warn(`Page tone check failed for ${audioData.filename}, keeping the audio as is: ${e.message}`);
        done(null);
      });
    return;
  }
  const pageTonesFound = audioData.pageTones;
  learnTalkGroup(audioData);
  const {
    filename, // The custom generated filename (e.g., with timestamp)
    path: tempPath, // The temporary path where the file was saved (KEEP AS CONST)
    talkGroupID,
    systemName,
    talkGroupName,
    dateTime,
    source,
    talkerAlias, // Add talkerAlias field
    frequency,
    talkGroupGroup,
    isTrunkRecorder,
    freqList, // New: freqList field (preferred over frequencies)
    srcList, // New: srcList field
    emergency,
    priority,
    encrypted,
    call_length,
    freq_error,
    signal,
    noise,
    start_time,
    stop_time,
    tdma_slot,
    phase2_tdma,
    color_code
  } = audioData;
  
  // Log srcList for debugging
  logger.info(`[handleNewAudio] Received audio data for ${filename}, srcList=${srcList ? (typeof srcList === 'string' ? `string(${srcList.substring(0, 100)}...)` : `object`) : 'null/undefined'}, isTrunkRecorder=${isTrunkRecorder}`);

  // --- Enhanced: Parse Frequencies for Errors/Spikes (Trunk Recorder) --- 
  let totalErrors = 0;
  let totalSpikes = 0;
  let signalQuality = null;
  
  // Prefer freqList over frequencies (freqList uses snake_case: error_count, spike_count)
  if (isTrunkRecorder && freqList) {
    try {
      const freqListData = JSON.parse(freqList);
      if (Array.isArray(freqListData)) {
        freqListData.forEach(freqInfo => {
          // Use snake_case field names from TrunkRecorder JSON
          totalErrors += freqInfo.error_count || 0;
          totalSpikes += freqInfo.spike_count || 0;
        });
        if (totalErrors > 0 || totalSpikes > 0) {
          logger.info(`Parsed signal quality from freqList: ${totalErrors} errors, ${totalSpikes} spikes`);
        }
      }
    } catch (parseError) {
      logger.warn(`Failed to parse freqList JSON for ${filename}: ${parseError.message}`);
    }
  }
  // Fallback to legacy frequencies field (camelCase)
  else if (isTrunkRecorder && audioData.frequencies) {
    try {
      const frequenciesData = JSON.parse(audioData.frequencies);
      if (Array.isArray(frequenciesData)) {
        frequenciesData.forEach(freqInfo => {
          totalErrors += freqInfo.errorCount || freqInfo.error_count || 0;
          totalSpikes += freqInfo.spikeCount || freqInfo.spike_count || 0;
        });
      if (totalErrors > 0 || totalSpikes > 0) {
          logger.info(`Parsed signal quality from frequencies field: ${totalErrors} errors, ${totalSpikes} spikes`);
        }
      }
    } catch (parseError) {
      logger.warn(`Failed to parse frequencies JSON for ${filename}: ${parseError.message}`);
    }
  }
  
  // Calculate signal quality metrics if available
  if (signal !== undefined && noise !== undefined) {
    signalQuality = {
      signal: signal,
      noise: noise,
      snr: signal !== 999 && noise !== 999 ? (signal - noise) : null // Calculate SNR if valid values
    };
  }
  // --- END Enhanced --- 

  // Double-check file extension before processing (keep this validation)
  if (isIgnoredFileType(filename)) {
    logger.info(`Skipping processing of unsupported file type: ${filename}`);
    fs.unlink(tempPath, (err) => {
      if (err) logger.error(`Error deleting unsupported file ${tempPath}:`, err);
      else logger.info(`Deleted unsupported file: ${filename}`);
    });
    return;
  }

  // Verify the file exists before proceeding (Moved here from processNextTranscription)
  if (!fs.existsSync(tempPath)) {
    logger.error(`Audio file doesn't exist when starting handleNewAudio: ${tempPath}`);
    return;
  }

  // Read file into buffer (This is needed for DB blob AND for S3->Local transcription)
  fs.readFile(tempPath, (err, fileBuffer) => {
    if (err) {
      logger.error(`Error reading audio file ${tempPath}:`, err);
      // Clean up temp file if read fails
       fs.unlink(tempPath, (errUnlink) => {
           if (errUnlink) logger.error(`Error deleting temp file after read error ${tempPath}:`, errUnlink);
       });
      return;
    }

    // --- Start DB Operations ---
    // Storage object key / local relative path (same value for all backends).
    const storagePath = filename;
    logger.debug(`[Storage] key for new call: ${storagePath}`);

    // Insert initial record into transcriptions table
    const unixTimestampSeconds = Number(dateTime); // Directly use dateTime, ensuring it's a number
    if (isNaN(unixTimestampSeconds)) {
      logger.error(`Invalid dateTime encountered in handleNewAudio: ${dateTime} for filename ${filename}. Cannot insert into DB.`);
      // Clean up temp file if timestamp is invalid
      fs.unlink(tempPath, (errUnlink) => {
          if (errUnlink) logger.error(`Error deleting temp file after invalid dateTime ${tempPath}:`, errUnlink);
      });
      return;
    }

    // The map server uses the same database and can hold it for a moment:
    // a busy database is tried again rather than losing the call.
    const INSERT_RETRY_DELAYS_MS = [1000, 3000, 10000];
    // unfinished = 1 until its text and address are worked out: a call cut off
    // by a restart is finished at the next start (finishInterruptedCalls).
    // Local storage: the upload is already in the audio folder, so the storage
    // columns are set here too, not by one more write once it is saved.
    const insertCallRow = (attempt) => db.run(
      `INSERT INTO transcriptions (talk_group_id, system, timestamp, transcription, audio_file_path, address, lat, lon, page_tones, unfinished, storage_key, storage_mode)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 1, ?, ?)`,
      [talkGroupID, normalizeSystemLabel(systemName), unixTimestampSeconds, '', storagePath, // Use the Unix timestamp
       pageTonesFound ? JSON.stringify(pageTonesFound) : null,
       STORAGE_IS_LOCAL ? storagePath : null, STORAGE_IS_LOCAL ? storage.type : null],
      function (err) {
        if (err) {
          const delay = INSERT_RETRY_DELAYS_MS[attempt - 1];
          if ((err.code === 'SQLITE_BUSY' || err.code === 'SQLITE_LOCKED') && delay !== undefined) {
            logger.warn(`Database busy saving ${filename}; trying again in ${delay / 1000} s`);
            setTimeout(() => insertCallRow(attempt + 1), delay);
            return;
          }
          // The recording is kept, so the call can still be recovered by hand.
          logger.error(`Error inserting initial transcription record for ${filename} (recording kept at ${tempPath}):`, err);
          return;
        }

        const transcriptionId = this.lastID; // Get the ID from the database insert
        logger.info(`Created transcription record ID ${transcriptionId} using storage path: ${storagePath}`);
        // Who was talking: kept for linking a unit's later calls to an incident.
        incidents.saveRadios(db, transcriptionId, { source, talkerAlias, srcList });

        // Only store an audio BLOB in SQLite for the legacy "db" storage mode.
        // File/object backends (local/s3/r2/b2/minio) keep audio out of the DB
        // to avoid database bloat (audio is served via the storage backend).
        if (STORAGE_USES_DB) {
            db.run(
              `INSERT INTO audio_files (transcription_id, audio_data) VALUES (?, ?)`,
              [transcriptionId, fileBuffer],
              (err) => {
                if (err) {
                  logger.error(`Error inserting audio blob for transcription ID ${transcriptionId}:`, err);
                } else {
                  logger.info(`Saved audio blob for transcription ID ${transcriptionId}`);
                }
              }
            );
        }

        // --- NEW: Define function to handle transcription *after* storage is complete ---
        // wholeCall: handle a merged call as one recording (its split failed).
        const afterStorageComplete = (finalPathIfLocal, wholeCall = false) => { // finalPathIfLocal is null for S3, path string for local

            // Check if this is a merged call (multiple sources)
            // Also check if srcList exists even if isTrunkRecorder is false (might be mis-detected)
            // IMPORTANT: srcList is captured from the outer scope (handleNewAudio parameters)
            logger.info(`[MERGED CHECK] Starting merged call check for ID ${transcriptionId}`);
            logger.info(`[MERGED CHECK] isTrunkRecorder=${isTrunkRecorder}, srcList=${srcList ? (typeof srcList === 'string' ? `string(${srcList.length} chars, preview: ${srcList.substring(0, 100)})` : `object(${JSON.stringify(srcList).substring(0, 100)})`) : 'null/undefined'}`);
            logger.info(`[MERGED CHECK] srcList variable exists: ${typeof srcList !== 'undefined'}, value: ${srcList === null ? 'null' : srcList === undefined ? 'undefined' : 'has value'}`);
            
            const hasSrcList = srcList && (typeof srcList === 'string' ? srcList.trim() !== '' && srcList.trim() !== '[]' : (srcList !== null && srcList !== undefined));
            /* logger.info(`[MERGED CHECK] hasSrcList=${hasSrcList}, srcList type=${typeof srcList}`); */
            
            if (!hasSrcList) {
              /* logger.warn(`[MERGED CHECK] No srcList available for ID ${transcriptionId}, skipping merged call detection`); */
            }
            
            const merged = !wholeCall && (isTrunkRecorder || hasSrcList) && isMergedCall(srcList);
            logger.info(`[MERGED CHECK] Result for ID ${transcriptionId}: merged=${merged}`);
            
            // Normal processing for non-merged calls (or fallback)
            // Define the common callback for processing transcription results
            const processingCallback = async (transcriptionText) => {
                transcriptionText = fixHeardWords(transcriptionText);
                if (!transcriptionText) {
                  // Check if this might be a tone file by looking at the talk group
                  const possibleToneFile = IS_TWO_TONE_MODE_ENABLED && TWO_TONE_TALK_GROUPS.includes(talkGroupID);
                  const warningMsg = possibleToneFile ? 
                    `No transcription obtained for ID ${transcriptionId} (${filename}) - likely tone file or too short` :
                    `No transcription obtained for ID ${transcriptionId} (${filename}) - file too short or no speech`;
                  
                  logger.warn(warningMsg);
                  finishCallWithoutText(transcriptionId, async () => {
                    logger.info(`Updated DB with empty transcription for ID ${transcriptionId}`);
                    
                    // *** IMPORTANT: Check for two-tone even with empty transcription ***
                    // Tone files might contain only tones without voice content
                    if (IS_TWO_TONE_MODE_ENABLED && TWO_TONE_TALK_GROUPS.includes(talkGroupID)) {
                      logger.info(`Checking for two-tone in talk group ${talkGroupID} (ID: ${transcriptionId}) - empty transcription`);
                      
                      // Use a local audio path for tone detection (works for all
                      // storage backends because the temp file is still present).
                      const audioPathForTones = finalPathIfLocal || tempPath;
                      
                      // Wait for tone detection to complete before continuing
                      await new Promise((resolve) => {
                        detectTwoToneQueued(audioPathForTones, transcriptionId, talkGroupID, (hasTwoTone, detectedTones, detectedType) => {
                          handleToneDetectionResult(hasTwoTone, detectedTones, transcriptionId, talkGroupID, detectedType);
                          resolve();
                        });
                      });
                      
                      logger.info(`Tone detection completed for ID ${transcriptionId} (empty transcription)`);
                    }
                    
                    // Clean up temp file for non-local storage (local already moved it)
                    if (STORAGE_DEFERS_TEMP_CLEANUP) {
                      // Use setImmediate to avoid file handle race conditions
                      setImmediate(() => {
                         fs.unlink(tempPath, (errUnlink) => {
                           if (errUnlink && errUnlink.code !== 'ENOENT') {
                             logger.error(`Error deleting temp file (after empty transcription) ${tempPath}:`, errUnlink);
                           } else if (!errUnlink) {
                             logger.info(`Deleted temp file (after empty transcription): ${path.basename(tempPath)}`);
                           }
                         });
                      });
                    }
                  });
                  return;
                }

                // Format talker alias for display - use talkerAlias if available, otherwise use source, fallback to talkgroup
                const displayAlias = talkerAlias || (source && source !== 'Unknown' ? `Unit-${source}` : `TG-${talkGroupID}`);
                logger.info(`Transcription Text: (${displayAlias}) ${transcriptionText}`);
                // We got transcription text, update the database
                updateTranscription(transcriptionId, transcriptionText, async () => {
                  logger.info(`Updated DB transcription for ID ${transcriptionId}`);

                  // Now handle the logic that uses the transcription - WAIT for it to complete
                  await handleNewTranscription(
                    transcriptionId, transcriptionText, talkGroupID, systemName,
                    talkGroupName, source, talkerAlias, talkGroupGroup, storagePath, // Pass storagePath
                    totalErrors, totalSpikes, // <-- Pass error/spike counts
                    emergency, priority, encrypted, call_length, // <-- Pass call metadata
                    freq_error, signalQuality, // <-- Pass signal quality
                    frequency, start_time, stop_time, // <-- Pass timing/frequency
                    tdma_slot, phase2_tdma, color_code // <-- Pass TDMA/color code
                  );

                  // Clean up temp file for non-local storage (local already moved it)
                  if (STORAGE_DEFERS_TEMP_CLEANUP) {
                    // Use setImmediate to avoid file handle race conditions
                    setImmediate(() => {
                      fs.unlink(tempPath, (errUnlink) => {
                         if (errUnlink && errUnlink.code !== 'ENOENT') {
                           logger.error(`Error deleting temp file (after successful transcription) ${tempPath}:`, errUnlink);
                         } else if (!errUnlink) {
                           logger.info(`Deleted temp file (after successful transcription): ${path.basename(tempPath)}`);
                         }
                      });
                    });
                  }
                  markCallFinished(transcriptionId);
                  logger.info(`Successfully processed: ${filename}`);
                });
            };
            // --- End common callback definition ---

            // A call that is only pager tones has nothing to transcribe (Whisper would write "you").
            if (pageTonesFound && pageTonesFound.tonesOnly) {
              logger.info(`Skipping transcription for ID ${transcriptionId}: page tones only (${pageTones.label(pageTonesFound.tones)})`);
              processingCallback('');
              return;
            }

            // --- Transcription whitelist/blacklist gate ---
            // Lets TrunkRecorder users (who can't pre-filter what they upload)
            // skip transcribing noisy/irrelevant talkgroups. The call record and
            // audio are still stored; we just don't run AI transcription on it.
            if (!shouldTranscribe(talkGroupID, systemName)) {
              logger.info(`Skipping transcription for ID ${transcriptionId} (TG ${talkGroupID}${systemName ? '/' + systemName : ''}) per TRANSCRIBE_MODE=${TRANSCRIBE_MODE_VALUE}`);
              processingCallback('');
              return;
            }

            // A merged call (several radios in one recording) is split here, after
            // the checks above, and each part is transcribed on its own.
            if (merged) {
              // Handle merged call: split audio and transcribe each segment separately
              logger.info(`Detected merged call for ID ${transcriptionId}, splitting audio into segments`);
              logger.info(`srcList: ${srcList ? (typeof srcList === 'string' ? srcList.substring(0, 200) : JSON.stringify(srcList).substring(0, 200)) : 'null'}`);
              
              const segmentDefinitions = createSegmentDefinitions(srcList, freqList, source, talkerAlias);
              
              if (!segmentDefinitions || segmentDefinitions.length === 0) {
                logger.warn(`Could not create segment definitions for merged call ${transcriptionId}, falling back to normal processing`);
                logger.warn(`srcList: ${srcList}, freqList: ${freqList}`);
                // Fall through to normal processing
              } else {
                logger.info(`Created ${segmentDefinitions.length} segment definitions for merged call ${transcriptionId}`);
                segmentDefinitions.forEach((seg, idx) => {
                  logger.info(`Segment ${idx}: ${seg.sourceDisplay} (${seg.sourceId}) from ${seg.startPos}s to ${seg.endPos}s (${seg.errors}E/${seg.spikes}S)`);
                });
                // Use the final path for splitting (or tempPath if S3)
                const audioPathForSplitting = finalPathIfLocal || tempPath;
                
                // Split the audio file
                splitAudioFile(audioPathForSplitting, segmentDefinitions, async (segmentsWithAudio) => {
                  if (segmentsWithAudio.length === 0) {
                    logger.error(`Failed to split audio for merged call ${transcriptionId}, transcribing it as one recording`);
                    afterStorageComplete(finalPathIfLocal, true);
                    return;
                  }
                  markCallFinished(transcriptionId); // its segments are handled as a whole
                  
                  // Sort segments by position since ffmpeg runs in parallel and may complete out of order
                  segmentsWithAudio.sort((a, b) => (a.startPos || 0) - (b.startPos || 0));
                  logger.info(`Successfully split audio into ${segmentsWithAudio.length} segments for ID ${transcriptionId} (sorted by position)`);
                  
                  // Transcribe each segment separately
                  const segmentTranscriptions = [];
                  let completedTranscriptions = 0;
                  
                  segmentsWithAudio.forEach((segment, index) => {
                    // Transcribe this segment
                    const segmentCallback = (segmentTranscription) => {
                      segmentTranscription = fixHeardWords(segmentTranscription);
                      // The part's own file is done with once it has its text (retries
                      // included). A fixed 30 s timer deleted it while still waiting.
                      fs.unlink(segment.audioPath, (err) => {
                        if (err && err.code !== 'ENOENT') logger.warn(`Error deleting temp segment file ${segment.audioPath}: ${err.message}`);
                      });
                      completedTranscriptions++;
                      
                      if (segmentTranscription) {
                        segmentTranscriptions.push({
                          ...segment,
                          transcription: segmentTranscription
                        });
                      }
                      
                      // When all segments are transcribed, process them
                      if (completedTranscriptions === segmentsWithAudio.length) {
                        processMergedCallSegments(
                          transcriptionId,
                          segmentTranscriptions,
                          talkGroupID,
                          systemName,
                          talkGroupName,
                          talkGroupGroup,
                          storagePath,
                          audioPathForSplitting,
                          tempPath,
                          finalPathIfLocal
                        );
                      }
                    };
                    
                    // Transcribe based on mode (use the same mode as the main call)
                    const segmentTranscriptionMode = effectiveTranscriptionMode || 'local';
                    if (segmentTranscriptionMode === 'openai') {
                      transcribeWithOpenAIAPI(segment.audioPath, segmentCallback);
                    } else if (segmentTranscriptionMode === 'remote') {
                      transcribeAudioRemotely(segment.audioPath, segmentCallback);
                    } else if (segmentTranscriptionMode === 'icad') {
                      transcribeWithICADAPI(segment.audioPath, segmentCallback);
                    } else {
                      // Local mode
                      transcribeAudio(segment.audioPath, segmentCallback);
                    }
                  });
                });
                
                return; // Don't process normally for merged calls
              }
            }

            // --- Choose transcription method based on mode ---
            logger.info(`Initiating transcription for ID ${transcriptionId} using mode: ${effectiveTranscriptionMode}`);

            if (effectiveTranscriptionMode === 'openai') {
                // OpenAI API transcription mode
                const pathToUse = STORAGE_IS_LOCAL ? finalPathIfLocal : tempPath;
                transcribeWithOpenAIAPI(pathToUse, processingCallback);
            } else if (effectiveTranscriptionMode === 'remote') {
                // Use the remote function for faster-whisper server
                const pathToUseForRemote = STORAGE_IS_LOCAL ? finalPathIfLocal : tempPath;
                transcribeAudioRemotely(pathToUseForRemote, processingCallback);
            } else if (effectiveTranscriptionMode === 'icad') {
                // ICAD API transcription mode (OpenAI-compatible interface)
                const pathToUse = STORAGE_IS_LOCAL ? finalPathIfLocal : tempPath;
                transcribeWithICADAPI(pathToUse, processingCallback);
            } else { // 'local' transcription mode
                const localRequestId = uuidv4();
                let payload;

                if (STORAGE_DEFERS_TEMP_CLEANUP) {
                    // Remote object storage / DB blob + Local Transcription: Send buffer
                    logger.info(`Queueing local transcription (ID: ${localRequestId}) for DB ID ${transcriptionId} using BASE64 BUFFER`);
                    
                    // Check buffer size before encoding to prevent memory issues
                    const bufferSizeMB = fileBuffer.length / (1024 * 1024);
                    if (bufferSizeMB > 45) { // Leave some headroom under the 50MB limit
                      logger.error(`Audio buffer too large for local transcription: ${bufferSizeMB.toFixed(2)}MB. Failing transcription for ID ${transcriptionId}.`);
                      processingCallback(""); // Fail the transcription
                      return;
                    }
                    
                    payload = {
                        command: 'transcribe',
                        id: localRequestId,
                        audio_data_base64: fileBuffer.toString('base64') // Send the buffer directly
                    };
                    // NOTE: tempPath will be deleted later in processingCallback
                } else {
                    // Local Storage + Local Transcription: Send path
                    // Use the final path if available, otherwise use tempPath for local mode
                    const pathToUse = finalPathIfLocal || tempPath;
                    
                    // Double-check file exists before queuing (race condition protection)
                    if (!fs.existsSync(pathToUse)) {
                         logger.error(`Local audio file ${pathToUse} missing before queuing for local transcription (ID ${transcriptionId}). Aborting.`);
                         processingCallback(""); // Fail the transcription
                         return; // Don't queue
                    }
                    
                    // Verify file is readable
                    try {
                      fs.accessSync(pathToUse, fs.constants.R_OK);
                    } catch (accessError) {
                      logger.error(`Local audio file ${pathToUse} not readable before queuing: ${accessError.message}`);
                      processingCallback(""); // Fail the transcription
                      return;
                    }
                    
                    logger.info(`Queueing local transcription (ID: ${localRequestId}) for DB ID ${transcriptionId} using PATH: ${pathToUse}`);
                    payload = {
                        command: 'transcribe',
                        id: localRequestId,
                        path: pathToUse // Send the final path or temp path
                    };
                }

                // Check if queue is getting too large (high-volume protection)
                if (transcriptionQueue.length >= MAX_QUEUE_SIZE) {
                  logger.error(`Transcription queue full (${MAX_QUEUE_SIZE} items). Dropping oldest items to prevent memory issues.`);
                  
                  // Remove oldest items beyond threshold, keeping newer ones
                  const itemsToRemove = transcriptionQueue.length - PRIORITY_QUEUE_THRESHOLD;
                  for (let i = 0; i < itemsToRemove; i++) {
                    const droppedItem = transcriptionQueue.shift();
                    if (droppedItem && droppedItem.callback) {
                      try {
                        droppedItem.callback(""); // Fail the dropped transcription
                        logger.warn(`Dropped transcription ID ${droppedItem.dbTranscriptionId} due to queue overflow`);
                      } catch (callbackError) {
                        logger.error(`Error executing callback for dropped item: ${callbackError.message}`);
                      }
                    }
                  }
                }

                // Add the job with its specific payload to the queue
                const queueItem = {
                   id: localRequestId, // ID for matching response from Python
                   payload: payload, // Contains either path or base64 data
                   callback: processingCallback,
                   dbTranscriptionId: transcriptionId,
                   queuedAt: Date.now(), // Track when item was queued for debugging
                   priority: Date.now() // Use timestamp as priority (newer = higher priority for busy systems)
                };
                
                // For very busy systems, add to front if queue is large (prioritize recent calls)
                if (transcriptionQueue.length > PRIORITY_QUEUE_THRESHOLD) {
                  transcriptionQueue.unshift(queueItem); // Add to front
                  logger.info(`HIGH VOLUME: Added transcription to front of queue (current size: ${transcriptionQueue.length})`);
                } else {
                  transcriptionQueue.push(queueItem); // Normal operation
                }
                
                // Use setImmediate to avoid potential race conditions in queue processing
                setImmediate(() => {
                  processNextTranscription(); // Trigger the local queue processor
                });
            }
            // --- End mode choice ---
        };
        // --- End afterStorageComplete function definition ---

        // --- Handle Audio Storage via the storage abstraction ---
        // STORAGE_USES_DB: audio already lives in the SQLite blob (inserted above).
        // Temp file is kept (not deleted here) so transcription can read it;
        // it is cleaned up later in processingCallback.
        if (STORAGE_USES_DB) {
          afterStorageComplete(null);
        } else {
          const ext = path.extname(storagePath).toLowerCase();
          const contentType = ext === '.m4a' ? 'audio/mp4' : 'audio/mpeg';
          // A failed save is tried twice more; after that the call is kept (its
          // text and place) without the recording, instead of being deleted.
          const STORE_RETRY_DELAYS_MS = [5000, 30000];
          const saveAudio = (attempt) => storage
            .save(storagePath, fileBuffer, contentType)
            .then(() => {
              if (!STORAGE_IS_LOCAL) { // (local: set by the INSERT)
                db.run(
                  'UPDATE transcriptions SET storage_key = ?, storage_mode = ? WHERE id = ?',
                  [storagePath, storage.type, transcriptionId],
                  () => {}
                );
              }
              logger.info(`Stored audio for ID ${transcriptionId} in ${storage.type}: ${storagePath}`);
              if (STORAGE_IS_LOCAL) {
                const finalLocal = path.join(storage.baseDir, storagePath);
                // The upload is written straight into the audio dir, so tempPath
                // is usually the SAME file as the stored destination. Only delete
                // it when it's a genuinely separate temp copy — otherwise we'd be
                // deleting the very file the transcriber is about to read.
                if (path.resolve(tempPath) !== path.resolve(finalLocal)) {
                  fs.unlink(tempPath, () => {});
                }
                afterStorageComplete(finalLocal);
              } else {
                // Remote object storage: keep temp file for transcription input.
                afterStorageComplete(null);
              }
            }, (storeErr) => { // (not .catch: an error after a good save must not save again)
              const delay = STORE_RETRY_DELAYS_MS[attempt - 1];
              if (delay !== undefined) {
                logger.warn(`Could not store audio for ID ${transcriptionId} (${storage.type}): ${storeErr.message}; trying again in ${delay / 1000} s`);
                setTimeout(() => saveAudio(attempt + 1), delay);
                return;
              }
              logger.error(`Error storing audio for ID ${transcriptionId} (${storage.type}, key ${storagePath}): ${storeErr.message}. Keeping the call without its recording.`);
              if (STORAGE_IS_LOCAL) { // the INSERT counted on this save
                db.run('UPDATE transcriptions SET storage_key = NULL, storage_mode = NULL WHERE id = ?', [transcriptionId], () => {});
              }
              afterStorageComplete(STORAGE_IS_LOCAL ? tempPath : null);
            });
          saveAudio(1);
        }
        // --- End Storage Handling ---

        // REMOVED: Original transcription initiation logic moved inside handleStorageAndTranscription

      } // End of db.run callback for transcriptions insert
    ); // End of db.run call for transcriptions
    insertCallRow(1);
  }); // End of fs.readFile
}

// The call's text and address are settled (see finishInterruptedCalls). The
// address step usually did this already, in the same write as its result;
// then this matches no row and writes nothing.
function markCallFinished(id) {
  db.run('UPDATE transcriptions SET unfinished = NULL WHERE id = ? AND unfinished IS NOT NULL', [id], () => {});
}

// No text came back: the call is done, in one write.
function finishCallWithoutText(id, callback) {
  db.run(`UPDATE transcriptions SET transcription = '', unfinished = NULL WHERE id = ?`, [id], (err) => {
    if (err) logger.error('Error updating transcription:', err);
    if (callback) callback();
  });
}

// Calls that a restart cut off: received, but their text or address was never
// worked out. Shortly after each start the recent ones are finished, one at a
// time. (A call split into segments is not among them: handleNewAudio marks it
// finished when the split begins. Local transcription is not used here, as
// its own process is still starting up.)
const INTERRUPTED_CALL_MAX_AGE_S = 2 * 60 * 60;
async function finishInterruptedCalls() {
  const transcribeByMode = {
    remote: transcribeAudioRemotely,
    openai: transcribeWithOpenAIAPI,
    icad: transcribeWithICADAPI,
  }[effectiveTranscriptionMode];
  const since = Math.floor(Date.now() / 1000) - INTERRUPTED_CALL_MAX_AGE_S;
  let rows;
  try {
    rows = await new Promise((resolve, reject) => db.all(
      `SELECT id, talk_group_id, system, transcription, audio_file_path, storage_key, page_tones, lat
       FROM transcriptions WHERE unfinished = 1 AND timestamp >= ? ORDER BY id LIMIT 200`,
      [since],
      (err, found) => (err ? reject(err) : resolve(found || []))
    ));
  } catch (err) {
    logger.warn(`Could not look for calls cut off by the restart: ${err.message}`);
    return;
  }
  if (!rows.length) return;
  logger.info(`Finishing ${rows.length} call(s) that the restart cut off`);
  for (const row of rows) {
    // Marked first: each call gets this one try, whatever happens.
    markCallFinished(row.id);
    try {
      let text = row.transcription || '';
      if (!text) {
        let tonesOnly = false;
        try { tonesOnly = !!(row.page_tones && JSON.parse(row.page_tones).tonesOnly); } catch (_) { /* not JSON */ }
        const name = row.storage_key || row.audio_file_path || '';
        const file = [STORAGE_IS_LOCAL ? path.join(storage.baseDir, name) : null, path.join(UPLOAD_DIR, name)]
          .find((candidate) => name && candidate && fs.existsSync(candidate));
        if (tonesOnly || !transcribeByMode || !file || !shouldTranscribe(row.talk_group_id, row.system)) continue;
        text = await new Promise((resolve) => transcribeByMode(file, (result) => resolve(fixHeardWords(result || ''))));
        if (!text) continue;
        await new Promise((resolve) => updateTranscription(row.id, text, resolve));
      } else if (row.lat != null) {
        continue; // its text and place were both done
      }
      await handleNewTranscription(row.id, text, row.talk_group_id, row.system, null, null, null, null, row.audio_file_path);
      logger.info(`Finished call ID ${row.id} after the restart`);
    } catch (err) {
      logger.warn(`Could not finish call ID ${row.id} after the restart: ${err.message}`);
    }
  }
}

// Function to update transcription
function updateTranscription(id, transcriptionText, callback) {
  logger.info(`Calling updateTranscription for ID ${id}`);
  db.run(
    `UPDATE transcriptions SET transcription = ? WHERE id = ?`,
    [transcriptionText, id],
    (err) => {
      if (err) {
        logger.error('Error updating transcription:', err);
      } else {
        logger.info(`Updated transcription for ID ${id}`);
      }
      if (callback) callback();
    }
  );
}

// Retention window for audio (days). 0 = keep forever.
const AUDIO_RETENTION_DAYS = parseInt(process.env.AUDIO_RETENTION_DAYS, 10);
const RETENTION_DAYS = Number.isFinite(AUDIO_RETENTION_DAYS) ? AUDIO_RETENTION_DAYS : 30;

// Days to keep calls (text, pins, incidents); 0 = keep forever (src/db/retention.js).
const CALL_RETENTION_DAYS = Math.max(0, parseInt(process.env.CALL_RETENTION_DAYS, 10) || 0);

// Old audio (DB blobs AND objects in the storage backend), then old calls.
async function cleanupOldData() {
  // Always prune the legacy listen-live blobs after 7 days.
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  db.run(`DELETE FROM audio_files WHERE created_at < ?`, [sevenDaysAgo], (err) => {
    if (err) logger.error('Error cleaning up old audio blobs:', err);
    else logger.debug('Pruned old audio blobs.');
  });

  // Prune stored audio objects/files older than the retention window.
  if (RETENTION_DAYS > 0 && storage) await pruneOldRecordings();
  await pruneOldCalls();
}

// Calls older than CALL_RETENTION_DAYS, and radio IDs older than 14 days.
let pruningCalls = false;
async function pruneOldCalls() {
  if (pruningCalls) return;
  pruningCalls = true;
  try {
    const gone = await retention.pruneOldCalls(db, { days: CALL_RETENTION_DAYS, storage, log: logger });
    if (gone.calls || gone.incidents) {
      logger.info(`Retention: removed ${gone.calls} calls and ${gone.incidents} incidents older than ${CALL_RETENTION_DAYS} days.`);
    }
    if (gone.kept) logger.warn(`Retention: kept ${gone.kept} old calls whose recording would not delete; the next run tries again.`);
    if (gone.radios) logger.info(`Retention: removed ${gone.radios} radio IDs older than ${retention.RADIO_KEEP_DAYS} days.`);
  } catch (err) {
    logger.error(`Call retention run failed: ${err.message}`);
  } finally {
    pruningCalls = false;
  }
}

// Removes every stored recording older than the retention window, a batch at a
// time. The call's row stays; it just has no audio any more. Rows from before
// storage_key existed carry only audio_file_path: once their file is gone they
// are marked through storage_mode, so no later run looks at them again.
let pruningRecordings = false;
async function pruneOldRecordings() {
  if (pruningRecordings) return;
  pruningRecordings = true;
  const all = (sql, params) => new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
  const run = (sql, params) => new Promise((resolve, reject) => db.run(sql, params, (err) => (err ? reject(err) : resolve())));
  const cutoffSec = Math.floor((Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000) / 1000);
  let removed = 0;
  let lastId = 0;
  try {
    for (;;) {
      // By id, so a recording that will not delete is passed over, not met again
      // and again in the same run.
      const rows = await all(
        `SELECT id, storage_key, audio_file_path FROM transcriptions
         WHERE id > ? AND timestamp < ?
           AND (storage_key IS NOT NULL OR (storage_mode IS NULL AND audio_file_path IS NOT NULL))
         ORDER BY id LIMIT 200`,
        [lastId, cutoffSec]
      );
      if (!rows.length) break;
      lastId = rows[rows.length - 1].id;
      const done = [];
      for (const row of rows) {
        const key = row.storage_key || row.audio_file_path;
        try {
          await storage.delete(key);
          done.push(row.id);
        } catch (e) {
          // Left as it is: the next run tries again.
          logger.warn(`Retention: could not delete ${key}: ${e.message}`);
        }
      }
      if (done.length) {
        await run(
          `UPDATE transcriptions SET storage_key = NULL, storage_mode = COALESCE(storage_mode, 'removed')
           WHERE id IN (${done.map(() => '?').join(',')})`,
          done
        );
        removed += done.length;
      }
    }
    if (removed) logger.info(`Retention: removed ${removed} audio objects older than ${RETENTION_DAYS} days.`);
  } catch (err) {
    logger.error(`Retention run failed: ${err.message}`);
  } finally {
    pruningRecordings = false;
  }
}

// Run cleanup a few minutes after every start, and then every day. (With only
// the daily timer, an app restarted more often than that never cleaned up.)
setTimeout(cleanupOldData, 3 * 60 * 1000);
setInterval(cleanupOldData, 24 * 60 * 60 * 1000);

// Function to transcribe audio
function transcribeAudio(filePath, callback) {
  // First check if the file exists before attempting transcription
  if (!fs.existsSync(filePath)) {
    logger.warn(`Audio file does not exist when starting transcription: ${filePath}`);
    if (callback) {
      callback(""); // Return empty string for non-existent files
    }
    return;
  }
  
  // Add file validation step
  try {
    // Check file size - skip files that are too small or too large
    const stats = fs.statSync(filePath);
    if (stats.size < 1000) { // Less than 1KB
      logger.warn(`Audio file too small, likely corrupted: ${filePath} (${stats.size} bytes)`);
      if (callback) callback("");
      return;
    }
    
    // You could add additional validation here if needed
  } catch (error) {
    logger.error(`Error validating audio file: ${error.message}`);
    if (callback) callback("");
    return;
  }
  
  if (!transcriptionProcess) {
    startTranscriptionProcess();
  }
  
  const requestId = uuidv4();
  
  // Create a wrapper callback to match your existing flow
  const processCallback = (transcriptionText) => {
    if (callback) {
      callback(transcriptionText);
    }
  };
  
  // Add to queue with a payload matching what processNextTranscription expects
  // ({ id, payload, callback }). Previously this pushed { path } which produced
  // an undefined payload and broke merged-call segment transcription.
  transcriptionQueue.push({
    id: requestId,
    payload: { command: 'transcribe', id: requestId, path: filePath },
    callback: processCallback,
    retries: 0,
    maxRetries: 2
  });
  
  // Try to process
  processNextTranscription();
}


// Helper function to check if a call is merged (has multiple sources)
function isMergedCall(srcList) {
  if (!srcList) {
    logger.debug('isMergedCall: No srcList provided');
    return false;
  }
  
  try {
    const srcListData = typeof srcList === 'string' ? JSON.parse(srcList) : srcList;
    
    if (!Array.isArray(srcListData) || srcListData.length === 0) {
      logger.debug('isMergedCall: srcList is not a valid array or is empty');
      return false;
    }
    
    // Get unique valid sources (excluding -1)
    const uniqueSources = new Set();
    for (const srcEntry of srcListData) {
      if (srcEntry.src && srcEntry.src !== -1) {
        uniqueSources.add(srcEntry.src);
      }
    }
    
    const isMerged = uniqueSources.size > 1;
    logger.info(`isMergedCall: Found ${uniqueSources.size} unique sources: ${Array.from(uniqueSources).join(', ')} - Merged: ${isMerged}`);
    
    // If we have more than one unique source, it's a merged call
    return isMerged;
    
  } catch (error) {
    logger.warn(`Error checking if call is merged: ${error.message}`);
    return false;
  }
}

// Helper function to create segment definitions from srcList and freqList
function createSegmentDefinitions(srcList, freqList, defaultSource, defaultTalkerAlias) {
  if (!srcList || !freqList) {
    return null;
  }
  
  try {
    const srcListData = typeof srcList === 'string' ? JSON.parse(srcList) : srcList;
    const freqListData = typeof freqList === 'string' ? JSON.parse(freqList) : freqList;
    
    if (!Array.isArray(srcListData) || !Array.isArray(freqListData) || srcListData.length === 0) {
      return null;
    }
    
    // Create segments: group consecutive srcList entries with the same source
    const segments = [];
    let currentSegment = null;
    
    for (let i = 0; i < srcListData.length; i++) {
      const srcEntry = srcListData[i];
      
      // Skip invalid sources (-1 means unknown/unavailable)
      if (!srcEntry.src || srcEntry.src === -1) {
        continue;
      }
      
      // Get source display name - prioritize tag (OTA alias) over source ID
      const sourceDisplay = srcEntry.tag && srcEntry.tag.trim() !== '' 
        ? srcEntry.tag.trim() 
        : (srcEntry.src ? `Unit-${srcEntry.src}` : defaultSource);
      
      // Calculate end position: use len if available, otherwise use next entry's pos, or estimate
      let segmentEndPos;
      if (srcEntry.len && srcEntry.len > 0) {
        // Use explicit length
        segmentEndPos = (srcEntry.pos || 0) + srcEntry.len;
      } else {
        // No len field - find the next entry with a different source or use next entry's pos
        let nextPos = null;
        for (let j = i + 1; j < srcListData.length; j++) {
          const nextEntry = srcListData[j];
          if (nextEntry.src && nextEntry.src !== -1) {
            // If different source, use its position as end
            if (nextEntry.src !== srcEntry.src) {
              nextPos = nextEntry.pos || 0;
              break;
            }
            // If same source, continue to find where it changes
          }
        }
        
        if (nextPos !== null && nextPos > (srcEntry.pos || 0)) {
          segmentEndPos = nextPos;
        } else {
          // No next entry found - estimate 5 seconds as default duration
          // This will be adjusted when we have the actual audio file duration
          segmentEndPos = (srcEntry.pos || 0) + 5.0;
        }
      }
      
      // Find freqList entries that overlap with this srcEntry's position
      const segmentFreqs = freqListData.filter(freq => {
        const freqStart = freq.pos || 0;
        const freqEnd = freqStart + (freq.len || 0);
        const srcPos = srcEntry.pos || 0;
        return freqStart <= srcPos && freqEnd > srcPos;
      });
      
      // Calculate errors and spikes for this segment's frequency entries
      // Handle both camelCase (TrunkRecorder) and snake_case formats
      let segmentErrors = 0;
      let segmentSpikes = 0;
      segmentFreqs.forEach(freq => {
        segmentErrors += freq.errorCount || freq.error_count || 0;
        segmentSpikes += freq.spikeCount || freq.spike_count || 0;
      });
      
      // Check if this is a continuation of the current segment (same source)
      // For same source, we extend the segment to include all entries from that source
      const isSameSource = currentSegment && 
                           currentSegment.sourceId === srcEntry.src;
      
      if (isSameSource) {
        // Extend current segment - update end position to include this entry
        // The endPos will be set to the next different source's position (or estimated)
        currentSegment.endPos = Math.max(currentSegment.endPos || 0, segmentEndPos);
        // Accumulate errors/spikes from overlapping freqs for this entry
        // Handle both camelCase (TrunkRecorder) and snake_case formats
        segmentFreqs.forEach(freq => {
          currentSegment.errors += freq.errorCount || freq.error_count || 0;
          currentSegment.spikes += freq.spikeCount || freq.spike_count || 0;
        });
      } else {
        // Start new segment (different source, first segment, or gap too large)
        if (currentSegment) {
          segments.push(currentSegment);
        }
        currentSegment = {
          sourceDisplay: sourceDisplay,
          sourceId: srcEntry.src,
          startPos: srcEntry.pos || 0,
          endPos: segmentEndPos,
          errors: segmentErrors,
          spikes: segmentSpikes
        };
      }
    }
    
    // Add the last segment
    if (currentSegment) {
      segments.push(currentSegment);
    }
    
    return segments.length > 1 ? segments : null;
    
  } catch (error) {
    logger.warn(`Error creating segment definitions: ${error.message}`);
    return null;
  }
}

// Helper function to get audio file duration using ffprobe
function getAudioDuration(audioFilePath, callback) {
  const { spawn } = require('child_process');
  const ffprobeArgs = [
    '-v', 'quiet',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    audioFilePath
  ];
  
  const ffprobeProcess = spawn('ffprobe', ffprobeArgs);
  let output = '';
  let errorOutput = '';
  
  ffprobeProcess.stdout.on('data', (data) => {
    output += data.toString();
  });
  
  ffprobeProcess.stderr.on('data', (data) => {
    errorOutput += data.toString();
  });
  
  ffprobeProcess.on('close', (code) => {
    if (code === 0) {
      const duration = parseFloat(output.trim());
      if (!isNaN(duration) && duration > 0) {
        callback(null, duration);
      } else {
        callback(new Error(`Invalid duration: ${output.trim()}`));
      }
    } else {
      callback(new Error(`ffprobe failed with code ${code}: ${errorOutput}`));
    }
  });
  
  ffprobeProcess.on('error', (error) => {
    callback(error);
  });
}

// Function to split audio file into segments using ffmpeg
function splitAudioFile(audioFilePath, segments, callback) {
  if (!segments || segments.length === 0) {
    callback([]);
    return;
  }
  
  const { spawn } = require('child_process');
  const tempSegments = [];
  let completedSegments = 0;
  let hasError = false;
  
  // First, get the audio file duration to fix the last segment's endPos if needed
  getAudioDuration(audioFilePath, (err, audioDuration) => {
    if (err) {
      logger.warn(`Could not get audio duration: ${err.message}, proceeding with segments as-is`);
    }
    
    segments.forEach((segment, index) => {
      let startTime = segment.startPos || 0;
      let endTime = segment.endPos || 0;
      
      // If this is the last segment and endPos seems wrong (estimated), use actual audio duration
      if (index === segments.length - 1 && audioDuration && endTime < audioDuration && (endTime - startTime) < 1.0) {
        endTime = audioDuration;
        logger.info(`Adjusting last segment endPos from ${segment.endPos} to ${audioDuration} (actual audio duration)`);
      }
      
      const duration = endTime - startTime;
      
      // Skip segments with invalid duration
      if (duration <= 0) {
        logger.warn(`Skipping segment ${index} (${segment.sourceDisplay}): invalid duration ${duration}s (start: ${startTime}, end: ${endTime})`);
        completedSegments++;
        if (completedSegments === segments.length && !hasError) {
          callback(tempSegments);
        }
        return;
      }
      
      // Create temp file for this segment
      const tempSegmentPath = path.join(UPLOAD_DIR, `segment_${Date.now()}_${index}_${path.basename(audioFilePath)}`);
      
      // Use ffmpeg to extract the segment
      const ffmpegArgs = [
        '-i', audioFilePath,
        '-ss', startTime.toString(),
        '-t', duration.toString(),
        '-c', 'copy', // Copy codec (faster, no re-encoding)
        '-y', // Overwrite output file
        tempSegmentPath
      ];
      
      const ffmpegProcess = spawn('ffmpeg', ffmpegArgs);
      
      ffmpegProcess.on('close', (code) => {
        completedSegments++;
        
        if (code === 0 && fs.existsSync(tempSegmentPath)) {
          tempSegments.push({
            ...segment,
            audioPath: tempSegmentPath
          });
          logger.info(`Created audio segment ${index}: ${segment.sourceDisplay} (${startTime.toFixed(2)}s-${endTime.toFixed(2)}s, ${duration.toFixed(2)}s)`);
        } else {
          logger.warn(`Failed to create audio segment ${index} (${segment.sourceDisplay}): ffmpeg exited with code ${code}`);
          hasError = true;
        }
        
        // When all segments are processed, call callback
        if (completedSegments === segments.length) {
          if (!hasError || tempSegments.length > 0) {
            callback(tempSegments);
          } else {
            callback([]);
          }
        }
      });
      
      ffmpegProcess.on('error', (error) => {
        logger.error(`Error spawning ffmpeg for segment ${index} (${segment.sourceDisplay}): ${error.message}`);
        completedSegments++;
        hasError = true;
        
        if (completedSegments === segments.length) {
          callback(tempSegments.length > 0 ? tempSegments : []);
        }
      });
      
      // Suppress ffmpeg output
      ffmpegProcess.stdout.on('data', () => {});
      ffmpegProcess.stderr.on('data', () => {});
    });
  });
}

// Function to process merged call segments after transcription
async function processMergedCallSegments(
  transcriptionId,
  segmentTranscriptions,
  talkGroupID,
  systemName,
  talkGroupName,
  talkGroupGroup,
  storagePath,
  audioPathForSplitting,
  tempPath,
  finalPathIfLocal
) {
  logger.info(`Processing ${segmentTranscriptions.length} segments for merged call ID ${transcriptionId}`);
  
  // Sort segments by their start position to ensure correct order
  const sortedSegments = [...segmentTranscriptions].sort((a, b) => (a.startPos || 0) - (b.startPos || 0));
  logger.info(`Sorted ${sortedSegments.length} segments by position for merged call ID ${transcriptionId}`);
  
  // Combine all transcriptions for the database (full call transcription)
  const fullTranscription = sortedSegments
    .map(seg => seg.transcription || '')
    .filter(text => text.trim() !== '')
    .join(' ')
    .trim();
  
  // Update database with combined transcription
  updateTranscription(transcriptionId, fullTranscription, async () => {
    logger.info(`Updated DB transcription for merged call ID ${transcriptionId}`);

    // Merged calls get the same address extraction as single-talker calls so
    // they can land on the map.
    try {
      if (fullTranscription.length >= 15 && shouldCheckForAddress(talkGroupID, transcriptionId, systemName)) {
        await extractAndProcessAddress(transcriptionId, fullTranscription, talkGroupID, systemName);
      }
    } catch (e) {
      logger.error(`Address extraction failed for merged call ID ${transcriptionId}: ${e.message}`);
    }

    // Clean up temp file for non-local storage (local already moved it)
    if (STORAGE_DEFERS_TEMP_CLEANUP) {
      setImmediate(() => {
        fs.unlink(tempPath, (errUnlink) => {
          if (errUnlink && errUnlink.code !== 'ENOENT') {
            logger.error(`Error deleting temp file (after merged call processing) ${tempPath}:`, errUnlink);
          } else if (!errUnlink) {
            logger.info(`Deleted temp file (after merged call processing): ${path.basename(tempPath)}`);
          }
        });
      });
    }
    
    logger.info(`Successfully processed merged call: ${transcriptionId}`);
  });
}

async function handleNewTranscription(
  id,
  transcriptionText,
  talkGroupID,
  systemName,
  talkGroupName,
  source,
  talkerAlias,
  talkGroupGroup,
  audioFilePath,
  totalErrors,
  totalSpikes,
  emergency,
  priority,
  encrypted,
  call_length,
  freq_error,
  signalQuality,
  frequency,
  start_time,
  stop_time,
  tdma_slot,
  phase2_tdma,
  color_code
) {
  logger.info(`Starting handleNewTranscription for ID ${id}`);
  logger.info(`Transcription text length: ${transcriptionText.length} characters`);
  logger.info(`Talk Group: ${talkGroupID} - ${talkGroupName}`);

  // Auto-queue calls after two-tone detection (if in two-tone mode)
  if (IS_TWO_TONE_MODE_ENABLED && lastTwoToneTime > 0 && lastDetectedToneGroup) {
    const timeSinceTwoTone = Date.now() - lastTwoToneTime;
    const isSameTalkGroup = talkGroupID === lastDetectedToneGroup;
    const sameTgQueueCount = twoToneQueue.filter(call => call.talkGroupID === talkGroupID).length;
    
    const shouldAutoQueue = timeSinceTwoTone < 60000 && // Within 1 minute of two-tone
                           isSameTalkGroup && // Same talk group as tone detection
                           sameTgQueueCount < TWO_TONE_QUEUE_SIZE_VALUE; // Queue not full for this TG
    
    if (shouldAutoQueue) {
      logger.info(`Auto-queuing call ID ${id} from TG ${talkGroupID} for address extraction (${timeSinceTwoTone}ms after tone)`);
      addToTwoToneQueue({
        id: id,
        talkGroupID: talkGroupID,
        talkGroupName: talkGroupName,
        transcriptionText: transcriptionText
      });
    } else if (IS_TWO_TONE_MODE_ENABLED && lastTwoToneTime > 0) {
      if (!isSameTalkGroup) {
        logger.info(`Skipping auto-queue for ID ${id}: Different talk group (${talkGroupID} vs ${lastDetectedToneGroup})`);
      } else if (sameTgQueueCount >= TWO_TONE_QUEUE_SIZE_VALUE) {
        logger.info(`Skipping auto-queue for ID ${id}: Queue full for TG ${talkGroupID}`);
      }
    }
  }

  // Only a warning: the AI address step alone may take up to AI_EXTRACT_TIMEOUT_MS.
  const timeout = setTimeout(() => {
    logger.warn(`handleNewTranscription for ID ${id} is still running after 150 s`);
  }, 150000);

  try {
    // Handle address extraction based on mode
    if (transcriptionText.length >= 15 && shouldCheckForAddress(talkGroupID, id, systemName)) {
      await extractAndProcessAddress(id, transcriptionText, talkGroupID, systemName);
    } else if (transcriptionText.length < 15) {
      logger.info(`Skipping address extraction for short transcription (ID ${id}): ${transcriptionText.length} characters`);
    } else if (!IS_TWO_TONE_MODE_ENABLED) {
      logger.info(`Skipping address extraction for non-whitelisted talk group: ${talkGroupID}`);
    }

    // Handle two-tone detection if enabled and this is a monitored talk group
    if (IS_TWO_TONE_MODE_ENABLED && TWO_TONE_TALK_GROUPS.includes(talkGroupID) && audioFilePath) {
      logger.info(`Checking for two-tone in talk group ${talkGroupID} (ID: ${id})`);

      // Tone detection needs a local file. For local storage use it directly;
      // for remote object storage, materialize a short-lived temp copy.
      const localBase = (storage && storage.baseDir) ? storage.baseDir : path.join(__dirname, 'audio');
      let audioPathForTones = path.join(localBase, audioFilePath);
      let toneTempToClean = null;
      if (!STORAGE_IS_LOCAL && storage) {
        try {
          const buf = await storage.getBuffer(audioFilePath);
          const tmp = path.join(localBase, `.tone_${id}_${path.basename(audioFilePath)}`);
          fs.writeFileSync(tmp, buf);
          audioPathForTones = tmp;
          toneTempToClean = tmp;
        } catch (e) {
          logger.warn(`Could not fetch audio for tone detection (ID ${id}): ${e.message}`);
        }
      }

      // Wait for tone detection to complete before continuing
      await new Promise((resolve) => {
        detectTwoToneQueued(audioPathForTones, id, talkGroupID, (hasTwoTone, detectedTones, detectedType) => {
          handleToneDetectionResult(hasTwoTone, detectedTones, id, talkGroupID, detectedType);
          resolve();
        });
      });
      if (toneTempToClean) fs.unlink(toneTempToClean, () => {});

      logger.info(`Tone detection completed for ID ${id}`);
    }

    logger.info(`Finished handling transcription for ID ${id}`);
  } catch (error) {
    logger.error(`Error in handleNewTranscription for ID ${id}: ${error.message}`, { stack: error.stack });
  } finally {
    clearTimeout(timeout);
  }
}

async function extractAndProcessAddress(id, transcriptionText, talkGroupID, systemName) {
  logger.info(`Starting address extraction for ID ${id}`);
  
  try {
    const extractedAddress = await extractAddress(transcriptionText, talkGroupID, systemName);

    if (extractedAddress) {
      logger.info(`Extracted Address for ID ${id}: ${extractedAddress}`);
      const geocodeResult = await geocodeAddress(extractedAddress, {
        transcript: transcriptionText,
        talkGroupId: talkGroupID,
        systemName,
      });
      
      if (geocodeResult) {
        await updateDatabaseWithCoordinates(id, geocodeResult);
        logger.info(`Successfully geocoded address for ID ${id}: ${geocodeResult.formatted_address}`);
      } else {
        logger.info(`Failed to geocode address for ID ${id}: ${extractedAddress}`);
        await updateDatabaseWithNullCoordinates(id, extractedAddress);
      }
    } else {
      logger.info(`No address found for ID ${id}. Skipping geocoding.`);
      await updateDatabaseWithNullCoordinates(id);
    }
  } catch (error) {
    logger.error(`Error in address extraction for ID ${id}: ${error.message}`, {
      stack: error.stack,
      transcriptionTextLength: transcriptionText.length,
      transcriptionTextSample: transcriptionText.substring(0, 100)
    });
    await updateDatabaseWithNullCoordinates(id);
  }

  logger.info(`Finished address extraction and processing for ID ${id}`);
}

// The address step's result also settles the call (unfinished), in the same write.
async function updateDatabaseWithCoordinates(id, geocodeResult) {
  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE transcriptions SET lat = ?, lon = ?, address = ?, unfinished = NULL WHERE id = ?`,
      [geocodeResult.lat, geocodeResult.lng, geocodeResult.formatted_address, id],
      (err) => {
        if (err) {
          logger.error('Error updating transcription with coordinates:', err);
          reject(err);
        } else {
          logger.info(`Updated transcription ID ${id} with coordinates`);
          resolve();
        }
      }
    );
  });
}

// heardAddress: what the AI heard when the lookup could not place it. The call
// gets no pin, but what was heard is kept (heard_address).
async function updateDatabaseWithNullCoordinates(id, heardAddress = null) {
  return new Promise((resolve, reject) => {
    db.run(
      heardAddress == null
        ? `UPDATE transcriptions SET address = NULL, lat = NULL, lon = NULL, unfinished = NULL WHERE id = ?`
        : `UPDATE transcriptions SET address = NULL, lat = NULL, lon = NULL, heard_address = ?, unfinished = NULL WHERE id = ?`,
      heardAddress == null ? [id] : [heardAddress, id],
      (err) => {
        if (err) {
          logger.error('Error updating transcription to null coordinates:', err);
          reject(err);
        } else {
          logger.info(`Updated transcription ID ${id} with null coordinates`);
          resolve();
        }
      }
    );
  });
}

// Function to fetch recent transcriptions from the database
function getRecentTranscriptions() {
  return new Promise((resolve, reject) => {
    const thirtyMinutesAgoMs = Date.now() - LOOKBACK_PERIOD;
    // Convert to Unix timestamp (seconds) for the query
    const thirtyMinutesAgoUnix = Math.floor(thirtyMinutesAgoMs / 1000);
    
    logger.info(`Fetching transcriptions since Unix timestamp ${thirtyMinutesAgoUnix} (lookback: ${LOOKBACK_HOURS} hours)`);
    
    // Add some debug output
    logger.info(`LOOKBACK_PERIOD in milliseconds: ${LOOKBACK_PERIOD}`);

    // Optionally restrict the AI summary to specific talkgroups. We strip any
    // "system:" prefix here and match on the bare id (summary is descriptive, so
    // cross-system id overlap is acceptable and keeps the query simple).
    const summaryParams = [thirtyMinutesAgoUnix];
    let summaryFilterSql = '';
    if (IS_SUMMARY_TALK_GROUPS_ENABLED && SUMMARY_TALK_GROUPS.length) {
      const ids = SUMMARY_TALK_GROUPS.map((e) => (e.includes(':') ? e.split(':').pop() : e));
      summaryFilterSql = ` AND t.talk_group_id IN (${ids.map(() => '?').join(',')})`;
      summaryParams.push(...ids);
    }

    db.all(
      `SELECT t.id, t.talk_group_id, t.timestamp, t.transcription, t.address, t.lat, t.lon,
              COALESCE(
                (SELECT alpha_tag FROM talk_groups tg WHERE tg.id = t.talk_group_id AND tg.system = COALESCE(t.system,'') LIMIT 1),
                (SELECT alpha_tag FROM talk_groups tg WHERE tg.id = t.talk_group_id AND tg.system = '' LIMIT 1),
                (SELECT alpha_tag FROM talk_groups tg WHERE tg.id = t.talk_group_id LIMIT 1)
              ) AS talk_group_name,
              COALESCE(
                (SELECT description FROM talk_groups tg WHERE tg.id = t.talk_group_id AND tg.system = COALESCE(t.system,'') LIMIT 1),
                (SELECT description FROM talk_groups tg WHERE tg.id = t.talk_group_id AND tg.system = '' LIMIT 1),
                (SELECT description FROM talk_groups tg WHERE tg.id = t.talk_group_id LIMIT 1)
              ) AS talk_group_description,
              COALESCE(
                (SELECT county FROM talk_groups tg WHERE tg.id = t.talk_group_id AND tg.system = COALESCE(t.system,'') LIMIT 1),
                (SELECT county FROM talk_groups tg WHERE tg.id = t.talk_group_id AND tg.system = '' LIMIT 1),
                (SELECT county FROM talk_groups tg WHERE tg.id = t.talk_group_id LIMIT 1)
              ) AS county
       FROM transcriptions t
       WHERE t.timestamp > ?
       AND t.transcription != ''${summaryFilterSql}
       ORDER BY t.timestamp DESC`,
      // Unix timestamp + optional summary talkgroup filter params
      summaryParams,
      (err, rows) => {
        if (err) {
          logger.error('Error fetching recent transcriptions:', err);
          reject(err);
        } else {
          logger.info(`Retrieved ${rows.length} transcriptions spanning from ${thirtyMinutesAgoUnix} to now`);
          // Add some sample data to debug
          if (rows.length > 0) {
            logger.info(`Earliest transcription: ${rows[rows.length-1].timestamp}`);
            logger.info(`Latest transcription: ${rows[0].timestamp}`);
            logger.info(`Sample timestamp format in DB: ${rows[0].timestamp}`);
          } else {
            // Debug by querying without time filter to see what's in the database
            db.get('SELECT COUNT(*) AS count, MIN(timestamp) AS oldest, MAX(timestamp) AS newest FROM transcriptions WHERE transcription != ""', [], (err, info) => {
              if (!err && info) {
                logger.info(`Database has ${info.count} total transcriptions from ${info.oldest} to ${info.newest}`);
              }
            });
          }
          // Convert timestamp strings to Unix timestamps (seconds)
           const processedRows = rows.map(row => {
             let numericTimestampSeconds;
             if (typeof row.timestamp === 'string') {
                 const tsDate = new Date(row.timestamp);
                 if (!isNaN(tsDate.getTime())) {
                     numericTimestampSeconds = Math.floor(tsDate.getTime() / 1000);
                 } else {
                     logger.warn(`[getRecentTranscriptions] Failed to parse timestamp string: '${row.timestamp}' for row ID: ${row.id}. Setting to 0.`);
                     numericTimestampSeconds = 0;
                 }
             } else if (typeof row.timestamp === 'number') {
                 // If the number is very large (e.g. > 100000000000, which is roughly year 5138 in seconds), assume it's milliseconds.
                 // A more common threshold might be around 30_000_000_000 (year 2920 in seconds) if only expecting up to ms.
                 // For this context, timestamps from DB are expected to be seconds primarily.
                 // If a number is much larger than typical seconds timestamps (e.g. > 3 * 10^9, roughly year 2065), it might be ms.
                 if (row.timestamp > 4000000000) { // Heuristic: if it's a large number (e.g. > year 2096 in secs), likely ms
                      numericTimestampSeconds = Math.floor(row.timestamp / 1000);
                 } else { // Assumed to be seconds
                      numericTimestampSeconds = row.timestamp;
                 }
             } else {
                 logger.warn(`[getRecentTranscriptions] Unexpected timestamp type for row ID ${row.id}: ${typeof row.timestamp} value: ${row.timestamp}. Setting to 0.`);
                 numericTimestampSeconds = 0;
             }
             return { ...row, timestamp: numericTimestampSeconds };
           });
           resolve(processedRows);
        }
      }
    );
  });
}

// Function to send data to Ollama and get summary
async function generateSummary(transcriptions) {
  try {
    if (transcriptions.length === 0) {
      return { 
        summary: `No notable transmissions in the past ${LOOKBACK_HOURS} ${LOOKBACK_HOURS === 1 ? 'hour' : 'hours'}.`, 
        highlights: [] 
      };
    }
    
    // Prepare the transcriptions in a format useful for the AI
    const formattedTranscriptions = transcriptions
      .map(t => {
        // Format timestamp for human readability - Multiply by 1000
        const callDate = new Date(t.timestamp * 1000);
        const formattedTime = callDate.toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
          timeZone: TIMEZONE
        });
        
        // Add minutes ago for easier time reference - Multiply by 1000
        const minutesAgo = Math.floor((Date.now() - (t.timestamp * 1000)) / (60 * 1000));
        
        // Extract more meaningful information
        return {
          id: t.id,
          talk_group_id: t.talk_group_id,
          talk_group: t.talk_group_name || `TG ${t.talk_group_id}`,
          county: t.county || 'Unknown',
          timestamp: t.timestamp,
          formatted_time: formattedTime,
          minutes_ago: minutesAgo,
          transcription: t.transcription,
          location: t.address ? `${t.address} (${t.lat}, ${t.lon})` : 'Unknown'
        };
      });
    
    // Group transmissions by time periods to ensure distribution
    const now = new Date();
    const periodCount = 4; // Divide the hour into 4 quarters
    const periodLength = LOOKBACK_HOURS * 60 / periodCount; // in minutes
    
    const timeBuckets = Array(periodCount).fill().map(() => []);
    
    // Sort transcriptions into time buckets
    formattedTranscriptions.forEach(t => {
      // Assign minutes_ago to the object if it wasn't already done (it is done earlier)
      const minutesAgo = t.minutes_ago;
      
      const bucketIndex = Math.min(periodCount - 1, Math.floor(minutesAgo / periodLength));

      // --- DEBUG LOGGING ---
      // Use debug level for potentially verbose logs
      logger.debug(`[SummaryBucket] TS: ${t.timestamp}, MinutesAgo: ${minutesAgo}, PeriodLength: ${periodLength}, BucketIndex: ${bucketIndex}`);
      // --- END DEBUG LOGGING ---

      // --- GUARD CONDITION ---
      if (bucketIndex >= 0 && bucketIndex < periodCount && timeBuckets[bucketIndex]) {
        timeBuckets[bucketIndex].push(t);
      } else {
        logger.warn(`[SummaryBucket] Invalid bucketIndex (${bucketIndex}) or undefined bucket for timestamp ${t.timestamp}. Skipping push.`);
        // Optionally log the problematic transcription object:
        // logger.warn(`Problematic transcription object: ${JSON.stringify(t)}`);
      }
      // --- END GUARD CONDITION ---
    });
    
    // Get time range for the analyzed data
    const earliest = new Date(now.getTime() - LOOKBACK_PERIOD);
    const earliestTime = formattedTranscriptions.length > 0 ? 
      // Multiply by 1000
      new Date(Math.min(...formattedTranscriptions.map(t => t.timestamp * 1000))).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TIMEZONE }) : 
      new Date(Date.now() - LOOKBACK_PERIOD).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TIMEZONE });
    
    const latestTime = formattedTranscriptions.length > 0 ? 
      // Multiply by 1000
      new Date(Math.max(...formattedTranscriptions.map(t => t.timestamp * 1000))).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TIMEZONE }) : 
      new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TIMEZONE });
    
    // Generate time period descriptions for the AI
    const timePeriodsInfo = timeBuckets.map((bucket, index) => {
      const startMinutes = index * periodLength;
      const endMinutes = (index + 1) * periodLength;
      return {
        period: `Period ${index+1}: ${startMinutes}-${endMinutes} minutes ago`,
        count: bucket.length,
        sample_time: bucket.length > 0 ? bucket[0].formatted_time : 'none'
      };
    });
    
    logger.info(`Generating summary for ${formattedTranscriptions.length} transmissions from ${earliestTime} to ${latestTime}`);
    logger.info(`Time periods: ${JSON.stringify(timePeriodsInfo)}`);
    
    // Pre-select highlights from each time period to ensure distribution
    const preSelectedHighlights = [];
    
    // Try to select one from each time bucket
    timeBuckets.forEach((bucket, index) => {
      if (bucket.length > 0) {
        // Sort bucket by transcription length as a simple heuristic for "interestingness"
        bucket.sort((a, b) => b.transcription.length - a.transcription.length);
        
        // Take the longest transcription from each bucket (if available)
        const selection = bucket[0];
        preSelectedHighlights.push(selection);
        
        logger.info(`Selected highlight from Period ${index+1}: ID ${selection.id} at ${selection.formatted_time} (${selection.minutes_ago} min ago)`);
      }
    });
    
    // Limit to 5 highlights max, prioritizing newer ones if we have too many
    if (preSelectedHighlights.length > 5) {
      preSelectedHighlights.sort((a, b) => a.minutes_ago - b.minutes_ago);
      preSelectedHighlights.splice(5);
    }
    
    // Log our pre-selections
    logger.info(`Pre-selected ${preSelectedHighlights.length} highlights with timestamps: ${preSelectedHighlights.map(h => h.formatted_time).join(', ')}`);
    
    // Format for the AI to only analyze these specific transmissions
    const highlightSelections = preSelectedHighlights.map(h => ({
      id: h.id,
      talk_group: h.talk_group,
      timestamp: h.timestamp,
      formatted_time: h.formatted_time,
      minutes_ago: h.minutes_ago,
      transcription: h.transcription,
      location: h.location
    }));
    
    // Create the prompt for the AI - focus only on summarizing, not selecting
    const commonPrompt = `You are an experienced emergency dispatch analyst for a police and fire department. 

First, write a concise summary (2-3 sentences long max) of notable activity in the past ${LOOKBACK_HOURS} ${LOOKBACK_HOURS === 1 ? 'hour' : 'hours'} (from ${earliestTime} to ${latestTime}).

Then, I've selected ${highlightSelections.length} important transmissions from different time periods for you to analyze. For EACH of these transmissions, provide:
1) A clear, detailed description of what's happening (1 sentence long max)
2) Do not over generalize the details. Keep things like addresses, street names, license plate numbers/etc.
3) An importance rating (High/Medium/Low)

The transmissions I've selected span across the hour to give a representative view:
${JSON.stringify(highlightSelections)}

Return ONLY a JSON object with this format:
{
  "summary": "Brief overall summary of notable activity covering the full time period",
  "highlights": [
    {
      "id": transcription_id (use the exact id I provided),
      "talk_group": "Talk group name (use what I provided)",
      "importance": "High/Medium/Low based on urgency and public safety impact",
      "description": "Clear, detailed description of what's happening in this transmission and why it matters",
      "timestamp": "original timestamp (use what I provided)"
    }
  ]
}

Focus on providing insightful analysis of each transmission. The "description" field should help someone understand exactly what's happening without needing to listen to the audio.
Include no other text besides this JSON.`;

    // Call the AI provider with a timeout
    const controller = new AbortController();
    // A local model on a CPU needs well over 30 s for this; AI_SUMMARY_TIMEOUT_MS sets the limit.
    const summaryTimeoutMs = parseInt(process.env.AI_SUMMARY_TIMEOUT_MS, 10) || 120000;
    const timeout = setTimeout(() => controller.abort(), summaryTimeoutMs);
    let resultText = '';
    
    try {
      if (AI_PROVIDER.toLowerCase() === 'openai') {
        if (!OPENAI_API_KEY) {
            logger.error("[Bot] FATAL: AI_PROVIDER is set to openai, but OPENAI_API_KEY is not configured!");
            throw new Error("OpenAI API key is not configured.");
        }
        logger.info(`[Bot] Generating summary with OpenAI model: ${OPENAI_MODEL}`);

        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${OPENAI_API_KEY}`
            },
            body: JSON.stringify({
                model: OPENAI_MODEL,
                messages: [{ role: 'user', content: commonPrompt }],
                temperature: 0.3,
                response_format: { type: "json_object" } // Request JSON output
            }),
            signal: controller.signal
        });

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`OpenAI API error! status: ${response.status}. Body: ${errorBody}`);
        }
        const result = await response.json();
        if (result.choices && result.choices.length > 0 && result.choices[0].message) {
            resultText = result.choices[0].message.content;
        }

      } else { // Default to Ollama
        logger.info(`[Bot] Generating summary with Ollama model: ${OLLAMA_MODEL}`);

        const response = await fetch(`${OLLAMA_URL}/api/generate`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            model: OLLAMA_MODEL,
            prompt: commonPrompt,
            stream: false
          }),
          signal: controller.signal
        });

        if (!response.ok) {
          throw new Error(`Ollama API error! status: ${response.status}`);
        }
        
        const data = await response.json();
        resultText = data.response;
      }
      
      clearTimeout(timeout);
      
      // Extract the JSON part from the response (works for both providers)
      const jsonMatch = resultText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsedJson = JSON.parse(jsonMatch[0]);
          
          // Ensure summary reflects the correct time period
          if (parsedJson.summary && !parsedJson.summary.includes(`${LOOKBACK_HOURS}`)) {
            parsedJson.summary = parsedJson.summary.replace(
              /past hour|last hour|recent hour/, 
              `past ${LOOKBACK_HOURS} ${LOOKBACK_HOURS === 1 ? 'hour' : 'hours'}`
            );
          }
          
          // --- ADD THIS: Ensure timestamps in highlights are numbers ---
          if (parsedJson.highlights && Array.isArray(parsedJson.highlights)) {
            parsedJson.highlights.forEach(highlight => {
              if (highlight.timestamp && typeof highlight.timestamp === 'string') {
                const numericTimestamp = parseFloat(highlight.timestamp);
                if (!isNaN(numericTimestamp)) {
                  highlight.timestamp = numericTimestamp;
                } else {
                  logger.warn(`[generateSummary] Could not convert timestamp string "${highlight.timestamp}" to number for highlight ID ${highlight.id}. Leaving as is.`);
                }
              } else if (typeof highlight.timestamp !== 'number') {
                // If it's not a string and not a number, log a warning and attempt to parse or set to a default
                logger.warn(`[generateSummary] Timestamp for highlight ID ${highlight.id} is not a string or number: ${typeof highlight.timestamp}, value: ${highlight.timestamp}. Attempting to parse or default.`);
                const numericTimestamp = parseFloat(highlight.timestamp); // Attempt to parse whatever it is
                highlight.timestamp = !isNaN(numericTimestamp) ? numericTimestamp : 0; // Default to 0 if unparseable
              }
            });
          }
          // --- END ADDED CODE ---

          // Log summary creation success with time details
          logger.info(`Successfully generated summary with ${parsedJson.highlights?.length || 0} highlights`);
          
          // Add a check to verify time distribution
          if (parsedJson.highlights && parsedJson.highlights.length > 0) {
            const timestamps = parsedJson.highlights.map(h => new Date(Number(h.timestamp) * 1000).toLocaleTimeString('en-US', {
              hour: 'numeric',
              minute: '2-digit',
              hour12: true,
              timeZone: TIMEZONE || undefined
            }));
            logger.info(`Highlight timestamps: ${timestamps.join(', ')}`);
          }
          
          return parsedJson;
        } catch (e) {
          logger.error('Error parsing AI provider JSON response:', e);
          return { 
            summary: `Error processing summary for the past ${LOOKBACK_HOURS} ${LOOKBACK_HOURS === 1 ? 'hour' : 'hours'}.`, 
            highlights: [] 
          };
        }
      } else {
        logger.error('No JSON found in AI provider response');
        return { 
          summary: `Unable to generate a structured summary for the past ${LOOKBACK_HOURS} ${LOOKBACK_HOURS === 1 ? 'hour' : 'hours'}.`, 
          highlights: [] 
        };
      }
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new Error(`Request to AI provider timed out after ${Math.round((parseInt(process.env.AI_SUMMARY_TIMEOUT_MS, 10) || 120000) / 1000)} seconds`);
      }
      throw error;
    }
  } catch (error) {
    logger.error(`Error generating summary with AI provider: ${error.message}`);

    // Create a basic fallback summary. The summary is public: it says only
    // "connection error"; the error itself (which can name the AI server's
    // address) stays in the log above.
    const timeframe = `${LOOKBACK_HOURS} ${LOOKBACK_HOURS === 1 ? 'hour' : 'hours'}`;
    
    // If we have transcriptions, create a simple highlight of the most recent ones
    if (transcriptions.length > 0) {
      // Select highlights across different time periods for fallback
      const fallbackHighlights = [];
      
      // Sort by timestamp
      const sortedTranscriptions = [...transcriptions].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
      
      // Try to get one from each quarter of the time period
      const totalItems = sortedTranscriptions.length;
      if (totalItems > 0) {
        for (let i = 0; i < Math.min(5, totalItems); i++) {
          // Get index that's distributed across the array
          const index = Math.floor(i * totalItems / 5);
          fallbackHighlights.push({
            id: sortedTranscriptions[index].id,
            talk_group: sortedTranscriptions[index].talk_group_name || `TG ${sortedTranscriptions[index].talk_group_id}`,
            importance: "Medium",
            description: sortedTranscriptions[index].transcription.length > 100 ? 
              sortedTranscriptions[index].transcription.substring(0, 97) + '...' : 
              sortedTranscriptions[index].transcription,
            timestamp: sortedTranscriptions[index].timestamp
          });
        }
      }
      
      return { 
        summary: `There were ${transcriptions.length} transmissions in the past ${timeframe}. AI summary unavailable: connection error.`,
        highlights: fallbackHighlights 
      };
    }
    
    return { 
      summary: `Failed to generate summary for the past ${timeframe}: connection error.`,
      highlights: [] 
    };
  }
}

// Add this function to save the summary to a JSON file
function saveSummaryToJson(summary, highlights) {
  try {
    // Make sure the directory exists
    const publicDir = path.join(__dirname, 'public');
    if (!fs.existsSync(publicDir)) {
      fs.mkdirSync(publicDir, { recursive: true });
    }
    
    // Format highlights for the website (omitting audio links)
    const formattedHighlights = highlights.map(highlight => {
      let timestampDisplay;
      // Ensure highlight.timestamp is a number and not NaN
      if (typeof highlight.timestamp === 'number' && !isNaN(highlight.timestamp)) {
        try {
          const originalTimestamp = new Date(highlight.timestamp * 1000); // Multiply by 1000
          timestampDisplay = originalTimestamp.toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
            // The configured zone: without it the time is the server's (UTC in Docker).
            timeZone: TIMEZONE || undefined
          });

          if (timestampDisplay === 'Invalid Date') {
            logger.warn(`[saveSummaryToJson] Formatted time is \'Invalid Date\' for highlight ID ${highlight.id} (timestamp value: ${highlight.timestamp}). Original Date obj was: ${originalTimestamp.toISOString()}`);
            timestampDisplay = 'Time N/A';
          }
        } catch (err) {
          logger.error(`[saveSummaryToJson] Error formatting timestamp for highlight ID ${highlight.id} (timestamp value: ${highlight.timestamp}): ${err.message}`);
          timestampDisplay = 'Time N/A';
        }
      } else {
        logger.warn(`[saveSummaryToJson] highlight.timestamp (\'${highlight.timestamp}\') is invalid or missing for highlight ID ${highlight.id}. Full highlight: ${JSON.stringify(highlight)}`);
        timestampDisplay = 'Time N/A';
      }
      
      return {
        id: highlight.id,
        talk_group: highlight.talk_group,
        importance: highlight.importance,
        description: highlight.description,
        time: timestampDisplay // Use the processed timestampDisplay
      };
    });
    
    // Create the JSON object with timestamp
    const jsonData = {
      summary: summary,
      highlights: formattedHighlights,
      updated: new Date().toISOString(),
      time_range: `Past ${LOOKBACK_HOURS} ${LOOKBACK_HOURS === 1 ? 'Hour' : 'Hours'}`
    };
    
    // Write to file
    const jsonPath = path.join(publicDir, 'summary.json');
    fs.writeFileSync(jsonPath, JSON.stringify(jsonData, null, 2));
    
    logger.info(`Saved summary to ${jsonPath}`);
  } catch (error) {
    logger.error(`Error saving summary to JSON file: ${error.message}`);
  }
}

// Generate the AI summary of recent calls and write it to public/summary.json
// for the map's summary panel.
// One summary at a time: a slow AI server used to get a second and third
// request on top of the first (the check runs every minute).
let summaryRunning = false;
async function updateSummary() {
  if (summaryRunning) return;
  summaryRunning = true;
  try {
    const transcriptions = await getRecentTranscriptions();
    logger.info(`Found ${transcriptions.length} recent transcriptions for summary spanning past ${LOOKBACK_HOURS} hour(s).`);

    let summary;
    try {
      summary = await generateSummary(transcriptions);
    } catch (summaryError) {
      logger.error(`Error in summary generation: ${summaryError.message}`);
      summary = {
        // Public text: the error itself stays in the log.
        summary: 'Error generating summary: connection error. Please try again later.',
        highlights: []
      };
    }

    saveSummaryToJson(summary.summary, summary.highlights);
  } catch (error) {
    logger.error('Error updating summary:', error);
  } finally {
    summaryRunning = false;
    lastSummaryUpdate = Date.now();
  }
}

// Scheduler to update summary
function startSummaryScheduler() {
  // Run initial summary
  updateSummary();

  // Set up the interval
  setInterval(async () => {
    const timeSinceLastUpdate = Date.now() - lastSummaryUpdate;
    if (timeSinceLastUpdate >= SUMMARY_INTERVAL) {
      logger.info('Running scheduled summary update...');
      await updateSummary();
    }
  }, 60000); // Check every minute
}

// Global Error Handler for Express
app.use((err, req, res, next) => {
  logger.error('Global Error Handler:', { 
    error: err.message, 
    stack: err.stack,
    method: req.method,
    url: req.url
  });
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).send('File size is too large.');
  }
  return res.status(500).send('Internal Server Error.');
});

// Start the call-ingestion server, transcription and the summary scheduler
// (only after initialization is complete)
let server;

async function startBotServices() {
  try {
    // Start the Express server for bot API endpoints (call ingestion)
    server = app.listen(PORT_NUM, () => {
      logger.info(`Bot server is running on port ${PORT_NUM}`);
    });

    if (effectiveTranscriptionMode === 'local') {
      logger.info('Initializing local transcription process...');
      startTranscriptionProcess();
    } else {
      logger.info(`Transcription mode '${effectiveTranscriptionMode}' - no local Python process needed.`);
    }

    startSummaryScheduler();

    // Calls the last shutdown cut off are finished now, once the rest is up.
    setTimeout(() => {
      finishInterruptedCalls().catch((e) => logger.warn(`Finishing interrupted calls failed: ${e.message}`));
    }, 15000);
    logger.info('Services started. Ingestion + web map are live.');
  } catch (error) {
    logger.error('Error starting bot services:', error);
    throw error;
  }
}

// A failed step that nothing was waiting for used to end the whole app, and
// with it every call still being worked on. It is logged instead.
process.on('unhandledRejection', (reason) => {
  logger.error(`Unhandled promise rejection: ${reason && reason.stack ? reason.stack : reason}`);
});

// Handle process termination
process.on('SIGINT', () => {
  shuttingDown = true; // the map server is not restarted while stopping
  logger.info('Shutting down gracefully...');
  
  const shutdownPromises = [];
  
  // Clean up transcription process first
  if (transcriptionProcess) {
    logger.info('Cleaning up transcription process...');
    cleanupTranscriptionProcess();
  }
  
  // Close bot server if it exists
  if (server) {
    shutdownPromises.push(new Promise((resolve) => {
      server.close(() => {
        logger.info('Bot Express server closed.');
        resolve();
      });
    }));
  }
  
  // Wait for server shutdown, then close database
  Promise.all(shutdownPromises).then(() => {
    db.close((err) => {
      if (err) {
        logger.error('Error closing database connection:', err);
      } else {
        logger.info('Database connection closed.');
      }
      process.exit(0);
    });
  });
});