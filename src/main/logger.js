'use strict';
/** Tiny rotating file logger (1 MB x 2 files). Never throws. */
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 1024 * 1024;

function createLogger(dir) {
  const file = path.join(dir, 'supercopier-ultra.log');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* ignore */
  }
  const write = (level, msg) => {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
      const text = msg instanceof Error ? msg.stack || msg.message : String(msg);
      fs.appendFileSync(file, `${new Date().toISOString()} [${level}] ${text}\n`);
    } catch {
      /* logging must never crash the app */
    }
  };
  return {
    file,
    info: (m) => write('info', m),
    warn: (m) => write('warn', m),
    error: (m) => write('error', m),
  };
}

module.exports = { createLogger };
