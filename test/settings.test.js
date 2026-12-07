'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SettingsStore, DEFAULTS, sanitize } = require('../src/main/settings');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scu-set-')), 'settings.json');

test('first run uses defaults', () => {
  assert.deepEqual(new SettingsStore(tmp()).get(), DEFAULTS);
});

test('updates persist across instances', () => {
  const f = tmp();
  new SettingsStore(f).update({ theme: 'light', verify: 'sha256', speedLimit: 100 });
  const s = new SettingsStore(f).get();
  assert.equal(s.theme, 'light');
  assert.equal(s.verify, 'sha256');
  assert.equal(s.speedLimit, 100);
});

test('invalid values and unknown keys are dropped', () => {
  const s = sanitize({ theme: 'neon', turbo: 'yes', collision: 'overwrite', evil: 1, speedLimit: 7 });
  assert.equal(s.theme, DEFAULTS.theme);
  assert.equal(s.turbo, DEFAULTS.turbo);
  assert.equal(s.speedLimit, DEFAULTS.speedLimit);
  assert.equal(s.collision, 'overwrite');
  assert.ok(!('evil' in s));
});

test('a corrupt settings file is moved aside and defaults are used', () => {
  const f = tmp();
  fs.writeFileSync(f, '{ this is not json');
  const store = new SettingsStore(f);
  assert.deepEqual(store.get(), DEFAULTS);
  assert.ok(fs.readdirSync(path.dirname(f)).some((n) => n.includes('.corrupt-')));
  store.update({ theme: 'dark' });
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).theme, 'dark');
});

test('no temp file is left after saving', () => {
  const f = tmp();
  new SettingsStore(f).update({ turbo: false });
  assert.deepEqual(fs.readdirSync(path.dirname(f)), ['settings.json']);
});
