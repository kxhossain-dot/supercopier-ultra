'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { CopyEngine, STATUS } = require('../src/main/copy-engine');

let root, src, dst;

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const write = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listAll = (dir) =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { recursive: true }).map((p) => p.toString().split(path.sep).join('/')).sort()
    : [];
const make = (opts = {}) =>
  new CopyEngine({ sources: [src], dest: dst, fsync: false, chunkSize: 64 * 1024, ...opts });
const bigFile = (p, mb = 24) => write(p, crypto.randomBytes(mb * 1024 * 1024));
/** Throttled to 16 MB/s so a "slow" copy is deterministic on any machine. */
const slow = (opts = {}) => make({ speedLimitBps: 16 * 1024 * 1024, ...opts });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'scu-'));
  src = path.join(root, 'src');
  dst = path.join(root, 'dst');
  fs.mkdirSync(src);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('copies a folder tree byte-for-byte and preserves mtime', async () => {
  write(path.join(src, 'a.txt'), 'hello');
  write(path.join(src, 'sub/b.bin'), crypto.randomBytes(300_000));
  write(path.join(src, 'sub/deep/c.txt'), '');
  fs.mkdirSync(path.join(src, 'empty'));
  const old = new Date('2020-01-02T03:04:05Z');
  fs.utimesSync(path.join(src, 'a.txt'), old, old);

  const r = await make().run();

  assert.equal(r.state, 'completed');
  assert.equal(r.failed, 0);
  assert.equal(r.copied, 3);
  assert.deepEqual(listAll(path.join(dst, 'src')), ['a.txt', 'empty', 'sub', 'sub/b.bin', 'sub/deep', 'sub/deep/c.txt']);
  assert.equal(sha(path.join(dst, 'src/sub/b.bin')), sha(path.join(src, 'sub/b.bin')));
  assert.equal(fs.statSync(path.join(dst, 'src/a.txt')).mtimeMs, old.getTime());
});

test('copies individual files and leaves no temp files behind', async () => {
  write(path.join(src, 'one.txt'), '1');
  write(path.join(src, 'two.txt'), '2');
  const r = await new CopyEngine({
    sources: [path.join(src, 'one.txt'), path.join(src, 'two.txt')],
    dest: dst,
    fsync: false,
  }).run();
  assert.equal(r.copied, 2);
  assert.deepEqual(listAll(dst), ['one.txt', 'two.txt']);
});

test('handles many small files', async () => {
  for (let i = 0; i < 400; i++) write(path.join(src, `d${i % 10}/f${i}.txt`), `file ${i}`);
  const r = await make().run();
  assert.equal(r.copied, 400);
  assert.equal(r.failed, 0);
});

test('turbo (double-buffered) and eco modes both produce identical output', async () => {
  bigFile(path.join(src, 'big.bin'), 5);
  for (const turbo of [true, false]) {
    fs.rmSync(dst, { recursive: true, force: true });
    const r = await make({ turbo }).run();
    assert.equal(r.state, 'completed');
    assert.equal(sha(path.join(dst, 'src/big.bin')), sha(path.join(src, 'big.bin')));
  }
});

test('collision: skip keeps the existing file', async () => {
  write(path.join(src, 'a.txt'), 'NEW');
  write(path.join(dst, 'src/a.txt'), 'OLD');
  const r = await make({ collision: 'skip' }).run();
  assert.equal(r.skipped, 1);
  assert.equal(fs.readFileSync(path.join(dst, 'src/a.txt'), 'utf8'), 'OLD');
});

test('collision: overwrite replaces the existing file', async () => {
  write(path.join(src, 'a.txt'), 'NEW');
  write(path.join(dst, 'src/a.txt'), 'OLD');
  const r = await make({ collision: 'overwrite' }).run();
  assert.equal(r.copied, 1);
  assert.equal(fs.readFileSync(path.join(dst, 'src/a.txt'), 'utf8'), 'NEW');
});

test('collision: rename keeps both files', async () => {
  write(path.join(src, 'a.txt'), 'NEW');
  write(path.join(dst, 'src/a.txt'), 'OLD');
  await make({ collision: 'rename' }).run();
  assert.equal(fs.readFileSync(path.join(dst, 'src/a.txt'), 'utf8'), 'OLD');
  assert.equal(fs.readFileSync(path.join(dst, 'src/a (1).txt'), 'utf8'), 'NEW');
});

test('collision: newer only overwrites older destination files', async () => {
  write(path.join(src, 'newer.txt'), 'SRC-NEW');
  write(path.join(src, 'older.txt'), 'SRC-OLD');
  write(path.join(dst, 'src/newer.txt'), 'DST');
  write(path.join(dst, 'src/older.txt'), 'DST');
  const t = (s) => new Date(Date.now() + s * 1000);
  fs.utimesSync(path.join(src, 'newer.txt'), t(0), t(0));
  fs.utimesSync(path.join(dst, 'src/newer.txt'), t(-3600), t(-3600));
  fs.utimesSync(path.join(src, 'older.txt'), t(-3600), t(-3600));
  fs.utimesSync(path.join(dst, 'src/older.txt'), t(0), t(0));

  const r = await make({ collision: 'newer' }).run();
  assert.equal(r.copied, 1);
  assert.equal(r.skipped, 1);
  assert.equal(fs.readFileSync(path.join(dst, 'src/newer.txt'), 'utf8'), 'SRC-NEW');
  assert.equal(fs.readFileSync(path.join(dst, 'src/older.txt'), 'utf8'), 'DST');
});

test('sha256 verification passes on a healthy copy', async () => {
  bigFile(path.join(src, 'v.bin'), 2);
  const r = await make({ verify: 'sha256' }).run();
  assert.equal(r.state, 'completed');
  assert.equal(r.copied, 1);
});

test('sha256 verification detects corruption, retries, then fails without leaving a file', async () => {
  write(path.join(src, 'v.bin'), crypto.randomBytes(200_000));
  const e = make({ verify: 'sha256' });
  let attempts = 0;
  e.on('phase', ({ tmp }) => {
    attempts++;
    const fd = fs.openSync(tmp, 'r+');
    fs.writeSync(fd, Buffer.from([0xff, 0xfe, 0xfd]), 0, 3, 10); // flip bytes on disk
    fs.closeSync(fd);
  });
  const r = await e.run();
  assert.equal(attempts, 3, 'tries 3 times');
  assert.equal(r.failed, 1);
  assert.equal(r.errors[0].code, 'EVERIFY');
  assert.deepEqual(listAll(path.join(dst, 'src')), [], 'no corrupt or partial file remains');
});

test('a failed verification of an overwrite never destroys the old destination file', async () => {
  write(path.join(src, 'v.bin'), crypto.randomBytes(100_000));
  write(path.join(dst, 'src/v.bin'), 'PRECIOUS OLD DATA');
  const e = make({ verify: 'sha256', collision: 'overwrite' });
  e.on('phase', ({ tmp }) => fs.appendFileSync(tmp, 'garbage'));
  await e.run();
  assert.equal(fs.readFileSync(path.join(dst, 'src/v.bin'), 'utf8'), 'PRECIOUS OLD DATA');
  assert.deepEqual(listAll(path.join(dst, 'src')), ['v.bin']);
});

test('cancel stops quickly and leaves no partial or temp files', async () => {
  bigFile(path.join(src, 'big.bin'));
  write(path.join(src, 'zz-after.txt'), 'x');
  const e = slow();
  e.on('progress', (s) => s.transferred > 1024 * 1024 && e.cancel());
  const t0 = Date.now();
  const r = await e.run();
  assert.equal(r.state, 'cancelled');
  assert.ok(Date.now() - t0 < 5000);
  assert.deepEqual(listAll(path.join(dst, 'src')), [], 'nothing left in destination');
});

test('pause really pauses, resume completes the copy', async () => {
  bigFile(path.join(src, 'big.bin'), 12);
  const e = slow({ speedLimitBps: 24 * 1024 * 1024 });
  const run = e.run();
  while (e.transferred < 512 * 1024) await sleep(5);
  assert.ok(e.pause());
  await sleep(150); // let any in-flight chunk land
  const frozen = e.transferred;
  await sleep(400);
  assert.equal(e.transferred, frozen, 'no bytes move while paused');
  assert.equal(e.snapshot().speedBps, 0);
  assert.equal(e.snapshot().state, 'paused');
  assert.ok(e.resume());
  const r = await run;
  assert.equal(r.state, 'completed');
  assert.equal(sha(path.join(dst, 'src/big.bin')), sha(path.join(src, 'big.bin')));
});

test('cancel works while paused', async () => {
  bigFile(path.join(src, 'big.bin'), 24);
  const e = slow();
  const run = e.run();
  while (e.transferred < 512 * 1024) await sleep(5);
  e.pause();
  await sleep(100);
  e.cancel();
  const r = await run;
  assert.equal(r.state, 'cancelled');
  assert.deepEqual(listAll(path.join(dst, 'src')), []);
});

test('skip abandons only the current file and keeps going', async () => {
  bigFile(path.join(src, 'a-big.bin'), 24);
  write(path.join(src, 'b-small.txt'), 'small');
  const e = slow();
  const run = e.run();
  while (e.transferred < 512 * 1024) await sleep(5);
  assert.ok(e.skipCurrent());
  const r = await run;
  assert.equal(r.state, 'completed');
  assert.equal(r.skipped, 1);
  assert.equal(r.copied, 1);
  assert.deepEqual(listAll(path.join(dst, 'src')), ['b-small.txt']);
  const final = e.snapshot();
  assert.equal(final.percent, 100, 'bar still reaches 100% after a skip');
});

test('skip works while paused', async () => {
  bigFile(path.join(src, 'a-big.bin'), 24);
  write(path.join(src, 'b-small.txt'), 'small');
  const e = slow();
  const run = e.run();
  while (e.transferred < 512 * 1024) await sleep(5);
  e.pause();
  await sleep(100);
  e.skipCurrent();
  await sleep(100);
  assert.equal(e.state, 'paused', 'still paused after skipping');
  e.resume();
  const r = await run;
  assert.equal(r.skipped, 1);
  assert.equal(r.copied, 1);
});

test('speed limit holds the average rate near the limit', async () => {
  bigFile(path.join(src, 'big.bin'), 6);
  const t0 = Date.now();
  const r = await make({ speedLimitBps: 8 * 1024 * 1024 }).run();
  const secs = (Date.now() - t0) / 1000;
  assert.equal(r.state, 'completed');
  assert.ok(secs > 0.6 && secs < 2.5, `6 MB at 8 MB/s should take ~0.75 s, took ${secs}s`);
});

test('rejects copying a folder into itself', async () => {
  write(path.join(src, 'a.txt'), 'a');
  const r = await new CopyEngine({ sources: [src], dest: path.join(src, 'nested') }).run();
  assert.equal(r.state, 'failed');
  assert.equal(r.fatal.code, 'EDESTINSIDE');
  assert.deepEqual(listAll(src), ['a.txt'], 'source untouched');
});

test('copying a file onto itself is skipped, not truncated', async () => {
  write(path.join(src, 'a.txt'), 'precious');
  const r = await new CopyEngine({ sources: [path.join(src, 'a.txt')], dest: src, collision: 'overwrite' }).run();
  assert.equal(r.skipped, 1);
  assert.equal(fs.readFileSync(path.join(src, 'a.txt'), 'utf8'), 'precious');
});

test('a missing source is reported but does not stop the other sources', async () => {
  write(path.join(src, 'ok.txt'), 'ok');
  const r = await new CopyEngine({
    sources: [path.join(root, 'does-not-exist'), path.join(src, 'ok.txt')],
    dest: dst,
  }).run();
  assert.equal(r.copied, 1);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].code, 'ENOENT');
});

test('nothing to copy is a clean failure, not a crash', async () => {
  const r = await new CopyEngine({ sources: [path.join(root, 'nope')], dest: dst }).run();
  assert.equal(r.state, 'failed');
});

test('a file in the way of the destination folder fails only that file', async () => {
  write(path.join(src, 'a/x.txt'), 'x');
  write(path.join(src, 'b.txt'), 'b');
  write(path.join(dst, 'src/a'), 'I am a file, not a folder');
  const r = await make().run();
  assert.equal(r.state, 'completed');
  assert.equal(r.failed, 1);
  assert.equal(r.copied, 1);
});

test('a destination that is a file is a clean failure', async () => {
  write(path.join(src, 'a.txt'), 'a');
  write(path.join(root, 'afile'), 'x');
  const r = await new CopyEngine({ sources: [src], dest: path.join(root, 'afile') }).run();
  assert.equal(r.state, 'failed');
});

test('symbolic links are skipped, never followed', { skip: process.platform === 'win32' }, async () => {
  write(path.join(src, 'real.txt'), 'real');
  fs.symlinkSync(path.join(src, 'real.txt'), path.join(src, 'link.txt'));
  const warnings = [];
  const e = make();
  e.on('warning', (w) => warnings.push(w));
  const r = await e.run();
  assert.equal(r.copied, 1);
  assert.ok(warnings.some((w) => /symbolic link/i.test(w)));
});

test('progress is monotonic, bounded and ends at exactly 100%', async () => {
  bigFile(path.join(src, 'a.bin'), 8);
  write(path.join(src, 'b.txt'), 'b');
  const e = make({ verify: 'sha256' });
  const seen = [];
  e.on('progress', (s) => seen.push(s));
  const r = await e.run();
  assert.equal(r.state, 'completed');
  let last = -1;
  for (const s of seen) {
    assert.ok(s.percent >= 0 && s.percent <= 100, `percent in range: ${s.percent}`);
    assert.ok(s.percent >= last - 1e-9, 'never goes backwards');
    last = s.percent;
  }
  const end = seen[seen.length - 1];
  assert.equal(end.percent, 100);
  assert.equal(end.state, 'completed');
});

test('queue status changes are reported to listeners', async () => {
  write(path.join(src, 'a.txt'), 'a');
  const e = make();
  const changes = [];
  let queue;
  e.on('queue', (q) => (queue = q));
  e.on('progress', (s) => changes.push(...s.changes));
  await e.run();
  assert.equal(queue.items.length, 1);
  assert.ok(changes.some(([i, st]) => i === 0 && st === STATUS.ACTIVE));
  assert.ok(changes.some(([i, st]) => i === 0 && st === STATUS.DONE));
});

test('invalid options are rejected up front', () => {
  assert.throws(() => new CopyEngine({ sources: [], dest: dst }), TypeError);
  assert.throws(() => new CopyEngine({ sources: [src], dest: '' }), TypeError);
  assert.throws(() => new CopyEngine({ sources: [src], dest: dst, collision: 'bogus' }), TypeError);
  assert.throws(() => new CopyEngine({ sources: [src], dest: dst, verify: 'md5' }), TypeError);
});

test('an engine can only be run once', async () => {
  write(path.join(src, 'a.txt'), 'a');
  const e = make();
  await e.run();
  await assert.rejects(() => e.run());
});
