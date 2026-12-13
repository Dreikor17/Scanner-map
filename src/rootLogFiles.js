'use strict';

/**
 * error.log and combined.log in the app folder: written by both bot.js and
 * geocoding.js. They share these two transports so the files can be capped in
 * size. (Two transports that each rotate the same file would rename it under
 * each other.) Each logger formats its own lines, as before.
 *
 * At most 5 files of 10 MB per log, the same as src/logger.js.
 */

const winston = require('winston');

const limits = { maxsize: 10 * 1024 * 1024, maxFiles: 5 };

module.exports = {
  errorFile: new winston.transports.File({ filename: 'error.log', level: 'error', ...limits }),
  combinedFile: new winston.transports.File({ filename: 'combined.log', ...limits }),
};
