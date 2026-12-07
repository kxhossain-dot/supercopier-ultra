'use strict';
/**
 * Persistent user settings.
 *  - Every value is validated; unknown keys and bad values are dropped.
 *  - Writes are atomic (temp file + rename), so a crash can't corrupt the file.
 *  - A corrupt file is moved aside and defaults are used instead of crashing.
 * No Electron dependency, so it is unit-testable.
 */
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({
  theme: 'system', // system | dark | light
  turbo: true,
  collision: 'newer', // newer | overwrite | rename | skip
  whenDone: 'keep', // keep | close | open | shutdown
  verify: 'size', // none | size | sha256
  speedLimit: 0, // MB/s, 0 = unlimited
  alwaysOnTop: false,
  lastDest: '',
});

const oneOf = (...vals) => (v) => vals.includes(v);
const VALIDATORS = {
  theme: oneOf('system', 'dark', 'light'),
  turbo: (v) => typeof v === 'boolean',
  collision: oneOf('newer', 'overwrite', 'rename', 'skip'),
  whenDone: oneOf('keep', 'close', 'open', 'shutdown'),
  verify: oneOf('none', 'size', 'sha256'),
  speedLimit: oneOf(0, 10, 50, 100, 250, 500),
  alwaysOnTop: (v) => typeof v === 'boolean',
  lastDest: (v) => typeof v === 'string' && v.length < 4096,
};

function sanitize(input, base = DEFAULTS) {
  const out = { ...base };
  if (input && typeof input === 'object') {
    for (const key of Object.keys(VALIDATORS)) {
      if (key in input && VALIDATORS[key](input[key])) out[key] = input[key];
    }
  }
  return out;
}

class SettingsStore {
  constructor(file) {
    this.file = file;
    this.data = { ...DEFAULTS };
    this.load();
  }

  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return; // first run
    }
    try {
      this.data = sanitize(JSON.parse(raw));
    } catch {
      try {
        fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
      } catch {
        /* ignore */
      }
      this.data = { ...DEFAULTS };
    }
  }

  get() {
    return { ...this.data };
  }

  update(partial) {
    this.data = sanitize(partial, this.data);
    this.save();
    return this.get();
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch {
      /* a settings write failure must never break copying */
    }
  }
}

module.exports = { SettingsStore, DEFAULTS, sanitize };
