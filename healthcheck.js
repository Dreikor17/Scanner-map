'use strict';

/**
 * Docker's health check (see Dockerfile).
 *
 * Healthy means the map answers and, once setup is done, call intake answers
 * too. During first-run setup there is no call intake yet, so only the setup
 * page is asked.
 */

const http = require('http');

const MAP_PORT = parseInt(process.env.WEBSERVER_PORT, 10) || 8080;
const INTAKE_PORT = parseInt(process.env.BOT_PORT, 10) || 3306;
const TIMEOUT_MS = 4000;

function ask(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: TIMEOUT_MS }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 65536) body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`port ${port} answered ${res.statusCode}`));
        let json = null;
        try { json = JSON.parse(body); } catch (_) { /* not JSON: the 200 is enough */ }
        return resolve(json);
      });
    });
    req.on('timeout', () => req.destroy(new Error(`no answer in ${TIMEOUT_MS / 1000} s`)));
    req.on('error', (err) => reject(new Error(`port ${port}: ${err.message}`)));
  });
}

(async () => {
  const map = await ask(MAP_PORT);
  if (map && map.setupComplete === false) return; // first-run setup: no call intake yet
  await ask(INTAKE_PORT);
})().then(
  () => process.exit(0),
  (err) => {
    console.error(`unhealthy: ${err.message}`);
    process.exit(1);
  }
);
