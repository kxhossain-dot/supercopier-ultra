'use strict';
/**
 * Supercopier Ultra - copy engine.
 *
 * Pure Node.js (no Electron, no dependencies) so it can be unit-tested anywhere.
 *
 * Safety model
 *  - Every file is written to a hidden ".<name>.<rand>.scpart" file next to its
 *    destination and only renamed into place after it was fully written (and
 *    verified, if requested). A crash, cancel or error never leaves a half
 *    written file under the real name, and never destroys an existing file.
 *  - run() never rejects: it always resolves with a result object.
 *  - Transient I/O errors are retried; "disk full" style errors stop the job
 *    cleanly; any other error only fails the file it happened on.
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const MiB = 1024 * 1024;
const TURBO_CHUNK = 16 * MiB;
const ECO_CHUNK = 1 * MiB;
const MAX_ATTEMPTS = 3;
const NEWER_TOLERANCE_MS = 2000; // FAT stores mtimes with 2 s granularity
const MAX_RECORDED_ERRORS = 500;
const TICK_MS = 100;
const SPEED_WINDOW_MS = 2000;

const STATUS = Object.freeze({ QUEUED: 0, ACTIVE: 1, DONE: 2, SKIPPED: 3, FAILED: 4 });
const COLLISION = ['newer', 'overwrite', 'rename', 'skip'];
const VERIFY = ['none', 'size', 'sha256'];

const TRANSIENT_CODES = new Set([
  'EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'EIO', 'ETIMEDOUT', 'EPERM',
  'ECONNRESET', 'ENETDOWN', 'ENETUNREACH', 'EVERIFY',
]);
const FATAL_CODES = new Set(['ENOSPC', 'EDQUOT', 'EROFS']);

const FRIENDLY = {
  EACCES: 'Permission denied',
  EPERM: 'Operation not permitted (file may be locked or read-only)',
  EBUSY: 'File is in use by another program',
  ENOENT: 'File or folder no longer exists',
  ENOSPC: 'Not enough free space on the destination',
  EDQUOT: 'Disk quota exceeded on the destination',
  EROFS: 'Destination is read-only',
  EISDIR: 'A folder with the same name already exists at the destination',
  ENOTDIR: 'A file with the same name as a folder already exists at the destination',
  ENAMETOOLONG: 'Path is too long',
  EIO: 'Disk read/write error',
  EVERIFY: 'Verification failed: copied data does not match',
  EDESTINSIDE: 'The destination is inside the folder being copied',
};

class CancelSignal extends Error {}
class SkipSignal extends Error {}
class FatalError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function describeError(err) {
  const code = err && err.code ? err.code : 'EUNKNOWN';
  return { code, message: FRIENDLY[code] || (err && err.message) || String(err) };
}

const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const samePath = (a, b) => norm(a) === norm(b);
function isInside(child, parent) {
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
}

async function statOrNull(p) {
  try {
    return await fsp.stat(p);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

async function writeAll(fh, buf, len) {
  let off = 0;
  while (off < len) {
    const { bytesWritten } = await fh.write(buf, off, len - off, null);
    off += bytesWritten;
  }
}

async function uniqueName(target) {
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  for (let i = 1; i < 10000; i++) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!(await statOrNull(candidate))) return candidate;
  }
  throw Object.assign(new Error('Could not find a free file name'), { code: 'EEXIST' });
}

class CopyEngine extends EventEmitter {
  /**
   * @param {object} o
   * @param {string[]} o.sources     files and/or folders
   * @param {string}   o.dest        destination folder (created if missing)
   * @param {'newer'|'overwrite'|'rename'|'skip'} [o.collision='newer']
   * @param {'none'|'size'|'sha256'} [o.verify='size']
   * @param {boolean}  [o.turbo=true]  16 MiB double-buffered I/O instead of 1 MiB
   * @param {boolean}  [o.fsync=true]  flush every file to disk before renaming
   * @param {number}   [o.speedLimitBps=0]  throttle in bytes/second (0 = unlimited)
   * @param {number}   [o.chunkSize]   override the buffer size (tests)
   */
  constructor(o = {}) {
    super();
    if (!Array.isArray(o.sources) || o.sources.length === 0) throw new TypeError('sources must be a non-empty array');
    if (typeof o.dest !== 'string' || !o.dest) throw new TypeError('dest must be a path');
    const collision = o.collision ?? 'newer';
    const verify = o.verify ?? 'size';
    if (!COLLISION.includes(collision)) throw new TypeError(`invalid collision rule: ${collision}`);
    if (!VERIFY.includes(verify)) throw new TypeError(`invalid verify mode: ${verify}`);

    this.sources = o.sources.map((p) => path.resolve(p));
    this.dest = path.resolve(o.dest);
    this.collision = collision;
    this.verify = verify;
    this.turbo = o.turbo ?? true;
    this.fsync = o.fsync ?? true;
    this.chunkOverride = o.chunkSize || 0;
    this.speedLimit = Math.max(0, Number(o.speedLimitBps) || 0);
    this._limitStart = 0;
    this._limitBytes = 0;

    this.state = 'idle'; // idle|scanning|running|paused|completed|cancelled|failed
    this.items = []; // {kind:'file'|'dir', src, rel, size, mtimeMs}
    this.status = [];
    this.errors = [];
    this.fatal = null;

    this.totalBytes = 0;
    this.transferred = 0;
    this.fileTotal = 0;
    this.filePos = 0;
    this.counts = { done: 0, skipped: 0, failed: 0 };
    this.cur = null;
    this.scanInfo = { files: 0, bytes: 0 };

    this._workTotal = 0;
    this._workDone = 0;
    this._ioBytes = 0;
    this._samples = [];
    this._speed = 0;
    this._peak = 0;
    this._etaSpeed = 0;
    this._activeMs = 0;
    this._lastTick = 0;
    this._changes = [];

    this._paused = false;
    this._cancelled = false;
    this._gate = null;
    this._wake = null;
    this._token = null;
    this._bufs = null;
    this._startedAt = 0;
    this._ticker = null;
    this._result = null;
  }

  // ---------------------------------------------------------------- control

  isActive() {
    return ['scanning', 'running', 'paused'].includes(this.state);
  }

  pause() {
    if (this.state !== 'running') return false;
    this._paused = true;
    this._gate = new Promise((r) => (this._wake = r));
    this._setState('paused');
    return true;
  }

  resume() {
    if (this.state !== 'paused') return false;
    this._paused = false;
    this._wake();
    this._samples = [];
    this._limitReset();
    this._setState('running');
    return true;
  }

  skipCurrent() {
    if (!this._token || !this.isActive()) return false;
    this._token.skip = true;
    this._poke();
    return true;
  }

  cancel() {
    if (!this.isActive()) return false;
    this._cancelled = true;
    this._poke();
    return true;
  }

  setTurbo(on) {
    this.turbo = !!on;
  }

  setSpeedLimit(bps) {
    this.speedLimit = Math.max(0, Number(bps) || 0);
    this._limitReset();
  }

  _limitReset() {
    this._limitStart = performance.now();
    this._limitBytes = 0;
  }

  /** Sleeps just long enough to hold the average rate under the limit. */
  async _throttle(token) {
    while (this.speedLimit > 0) {
      const due = (this._limitBytes / this.speedLimit) * 1000;
      const wait = due - (performance.now() - this._limitStart);
      if (wait <= 1) return;
      await this._sleep(Math.min(wait, 100));
      await this._checkpoint(token);
    }
  }

  /** Wake anything waiting on the pause gate without un-pausing. */
  _poke() {
    if (this._wake) {
      this._wake();
      if (this._paused) this._gate = new Promise((r) => (this._wake = r));
    }
  }

  async _hold(token) {
    while (this._paused && !this._cancelled && !(token && token.skip)) await this._gate;
  }

  async _checkpoint(token) {
    await this._hold(token);
    if (this._cancelled) throw new CancelSignal();
    if (token && token.skip) throw new SkipSignal();
  }

  _sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // ------------------------------------------------------------------- run

  /** Runs the job. Never rejects - inspect result.state / result.fatal. */
  async run() {
    if (this.state !== 'idle') throw new Error('A CopyEngine can only be run once');
    this._startedAt = Date.now();
    this._lastTick = performance.now();
    this._ticker = setInterval(() => this._tick(), TICK_MS);
    let final = 'completed';
    try {
      this._setState('scanning');
      await this._scan();
      await this._preflight();
      this.emit('queue', { items: this.items.map((i) => [i.rel, i.size, i.kind]) });
      this._setState('running');
      this._limitReset();
      for (let i = 0; i < this.items.length; i++) {
        await this._hold(null);
        if (this._cancelled) throw new CancelSignal();
        await this._processItem(i);
      }
    } catch (err) {
      if (err instanceof CancelSignal) {
        final = 'cancelled';
      } else {
        final = 'failed';
        this.fatal = err instanceof FatalError ? { code: err.code, message: err.message } : describeError(err);
      }
    } finally {
      clearInterval(this._ticker);
      this._bufs = null;
    }
    this._paused = false;
    this._setState(final);
    this._tick(true);
    this._result = this._buildResult();
    this.emit('done', this._result);
    return this._result;
  }

  async _scan() {
    for (const src of this.sources) {
      if (this._cancelled) throw new CancelSignal();
      let st;
      try {
        st = await fsp.lstat(src);
      } catch (e) {
        this._recordError(src, e);
        continue;
      }
      if (st.isSymbolicLink()) {
        this.emit('warning', `Skipped symbolic link: ${src}`);
        continue;
      }
      let base = path.basename(src);
      if (!base) base = path.parse(src).root.replace(/[:\\/]/g, '') || 'root';
      if (st.isDirectory()) {
        if (isInside(this.dest, src)) {
          throw new FatalError(FRIENDLY.EDESTINSIDE, 'EDESTINSIDE');
        }
        await this._walk(src, base);
      } else if (st.isFile()) {
        this._addFile(src, base, st);
      } else {
        this.emit('warning', `Skipped unsupported item: ${src}`);
      }
    }
    if (this.items.length === 0) {
      throw new FatalError(
        this.errors.length ? 'None of the selected items could be read' : 'Nothing to copy',
        'ENOENT',
      );
    }
  }

  _addFile(abs, rel, st) {
    this.items.push({ kind: 'file', src: abs, rel, size: st.size, mtimeMs: st.mtimeMs });
    this.status.push(STATUS.QUEUED);
    this.totalBytes += st.size;
    this.fileTotal++;
    this.scanInfo.files++;
    this.scanInfo.bytes += st.size;
  }

  async _walk(abs, rel) {
    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch (e) {
      this._recordError(abs, e);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let count = 0;
    for (const ent of entries) {
      if (this._cancelled) throw new CancelSignal();
      const a = path.join(abs, ent.name);
      const r = path.join(rel, ent.name);
      if (ent.isSymbolicLink()) {
        this.emit('warning', `Skipped symbolic link: ${a}`);
        continue;
      }
      if (ent.isDirectory()) {
        count++;
        await this._walk(a, r);
      } else if (ent.isFile()) {
        try {
          this._addFile(a, r, await fsp.stat(a));
          count++;
        } catch (e) {
          this._recordError(a, e);
        }
      }
    }
    if (count === 0) {
      this.items.push({ kind: 'dir', src: abs, rel, size: 0, mtimeMs: 0 });
      this.status.push(STATUS.QUEUED);
    }
  }

  async _preflight() {
    try {
      await fsp.mkdir(this.dest, { recursive: true });
      const st = await fsp.stat(this.dest);
      if (!st.isDirectory()) throw Object.assign(new Error('Destination is not a folder'), { code: 'ENOTDIR' });
    } catch (e) {
      throw new FatalError(`Cannot use destination: ${describeError(e).message}`, e.code || 'EACCES');
    }
    this._workTotal = this.totalBytes * (this.verify === 'sha256' ? 2 : 1);
    if (typeof fsp.statfs === 'function' && this.totalBytes > 0) {
      let free = Infinity;
      try {
        const s = await fsp.statfs(this.dest);
        free = Number(s.bavail) * Number(s.bsize);
      } catch {
        /* statfs unsupported on this volume: rely on ENOSPC handling */
      }
      if (this.totalBytes > free) {
        throw new FatalError(
          `Not enough free space: ${this.totalBytes} bytes needed, ${free} available`,
          'ENOSPC',
        );
      }
    }
  }

  // ------------------------------------------------------------ per item

  async _processItem(i) {
    const it = this.items[i];
    const token = (this._token = { skip: false });
    this.cur = { index: i, name: it.rel, size: it.size, done: 0, verified: 0, phase: 'copy' };
    if (it.kind === 'file') this.filePos++;
    this._setStatus(i, STATUS.ACTIVE);
    try {
      if (it.kind === 'dir') {
        await fsp.mkdir(path.join(this.dest, it.rel), { recursive: true });
        this._setStatus(i, STATUS.DONE);
        return;
      }
      const outcome = await this._copyWithRetry(it, token);
      if (outcome === 'skipped') this._finishUnsuccessful(i, it, STATUS.SKIPPED);
      else this._setStatus(i, STATUS.DONE);
    } catch (e) {
      if (e instanceof CancelSignal) {
        this._finishUnsuccessful(i, it, STATUS.QUEUED);
        throw e;
      }
      if (e instanceof SkipSignal) {
        this._finishUnsuccessful(i, it, STATUS.SKIPPED);
        return;
      }
      this._recordError(it.src, e);
      this._finishUnsuccessful(i, it, STATUS.FAILED);
      if (e instanceof FatalError) throw e;
    } finally {
      this._token = null;
    }
  }

  /** Takes an item that did not complete out of the totals so the bars still reach 100%. */
  _finishUnsuccessful(i, it, status) {
    this._rollback();
    const mult = this.verify === 'sha256' ? 2 : 1;
    this.totalBytes -= it.size;
    this._workTotal -= it.size * mult;
    this._setStatus(i, status);
  }

  _rollback() {
    if (!this.cur) return;
    this.transferred -= this.cur.done;
    this._workDone -= this.cur.done + this.cur.verified;
    this.cur.done = 0;
    this.cur.verified = 0;
    this.cur.phase = 'copy';
  }

  async _copyWithRetry(it, token) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._copyOne(it, token);
      } catch (e) {
        this._rollback();
        if (e instanceof CancelSignal || e instanceof SkipSignal || e instanceof FatalError) throw e;
        if (FATAL_CODES.has(e.code)) throw new FatalError(describeError(e).message, e.code);
        if (attempt >= MAX_ATTEMPTS || !TRANSIENT_CODES.has(e.code)) throw e;
        this.emit('warning', `Retrying "${it.rel}" (${attempt}/${MAX_ATTEMPTS - 1}): ${describeError(e).message}`);
        await this._sleep(250 * attempt);
        await this._checkpoint(token);
      }
    }
  }

  _chunk() {
    const base = this.chunkOverride || (this.turbo ? TURBO_CHUNK : ECO_CHUNK);
    return this.speedLimit > 0 ? Math.max(16 * 1024, Math.min(base, Math.floor(this.speedLimit / 10))) : base;
  }

  _buffers() {
    if (!this._bufs) {
      const size = this.chunkOverride || TURBO_CHUNK;
      this._bufs = [Buffer.allocUnsafe(size), Buffer.allocUnsafe(size)];
    }
    return this._bufs;
  }

  _account(n, phase) {
    this._ioBytes += n;
    this._limitBytes += n;
    this._workDone += n;
    if (phase === 'copy') {
      this.cur.done += n;
      this.transferred += n;
    } else {
      this.cur.verified += n;
    }
  }

  async _copyOne(it, token) {
    const finalPath = path.join(this.dest, it.rel);
    if (samePath(finalPath, it.src)) {
      this.emit('warning', `Source and destination are the same file: ${it.src}`);
      return 'skipped';
    }
    await fsp.mkdir(path.dirname(finalPath), { recursive: true });

    let target = finalPath;
    const existing = await statOrNull(finalPath);
    if (existing) {
      if (existing.isDirectory()) throw Object.assign(new Error('dir exists'), { code: 'EISDIR' });
      if (this.collision === 'skip') return 'skipped';
      if (this.collision === 'newer' && !(it.mtimeMs - existing.mtimeMs > NEWER_TOLERANCE_MS)) return 'skipped';
      if (this.collision === 'rename') target = await uniqueName(finalPath);
    }

    const tmp = path.join(
      path.dirname(target),
      `.${path.basename(target).slice(0, 100)}.${crypto.randomBytes(4).toString('hex')}.scpart`,
    );
    let src = null;
    let dst = null;
    let renamed = false;
    try {
      src = await fsp.open(it.src, 'r');
      const st = await src.stat();
      if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'EISDIR' });
      if (st.size !== it.size) {
        this.totalBytes += st.size - it.size;
        this._workTotal += (st.size - it.size) * (this.verify === 'sha256' ? 2 : 1);
        it.size = this.cur.size = st.size;
      }
      dst = await fsp.open(tmp, 'wx');

      const hash = this.verify === 'sha256' ? crypto.createHash('sha256') : null;
      const bufs = this._buffers();
      let pos = 0;
      const readInto = async (buf) => {
        const want = Math.min(this._chunk(), buf.length);
        const { bytesRead } = await src.read(buf, 0, want, pos);
        pos += bytesRead;
        return bytesRead;
      };

      let idx = 0;
      let nextP = null;
      try {
        let n = await readInto(bufs[0]);
        while (n > 0) {
          const buf = bufs[idx];
          const overlap = this.turbo;
          nextP = overlap ? readInto(bufs[idx ^ 1]) : null;
          await writeAll(dst, buf, n);
          if (hash) hash.update(buf.subarray(0, n));
          this._account(n, 'copy');
          await this._checkpoint(token);
          await this._throttle(token);
          n = nextP ? await nextP : await readInto(buf);
          if (overlap) idx ^= 1;
        }
      } finally {
        if (nextP) nextP.catch(() => {});
      }

      if (this.fsync) await dst.sync();
      await dst.close();
      dst = null;
      await src.close();
      src = null;

      await fsp.utimes(tmp, st.atime, st.mtime);
      await this._verify(tmp, pos, hash && hash.digest('hex'), token);

      await this._rename(tmp, target);
      renamed = true;
      try {
        await fsp.chmod(target, st.mode & 0o777);
      } catch {
        /* permissions are best effort (FAT/exFAT, network shares) */
      }
      return 'done';
    } finally {
      if (src) await src.close().catch(() => {});
      if (dst) await dst.close().catch(() => {});
      if (!renamed) await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async _verify(tmp, bytesWritten, expectedSha, token) {
    if (this.verify === 'none') return;
    this.cur.phase = 'verifying';
    this.emit('phase', { phase: 'verifying', index: this.cur.index, tmp });
    const st = await fsp.stat(tmp);
    if (st.size !== bytesWritten) {
      throw Object.assign(new Error('size mismatch'), { code: 'EVERIFY' });
    }
    if (this.verify === 'sha256') {
      const buf = this._buffers()[0];
      const h = crypto.createHash('sha256');
      const fh = await fsp.open(tmp, 'r');
      try {
        let p = 0;
        for (;;) {
          const { bytesRead } = await fh.read(buf, 0, Math.min(this._chunk(), buf.length), p);
          if (!bytesRead) break;
          p += bytesRead;
          h.update(buf.subarray(0, bytesRead));
          this._account(bytesRead, 'verify');
          await this._checkpoint(token);
          await this._throttle(token);
        }
      } finally {
        await fh.close().catch(() => {});
      }
      if (h.digest('hex') !== expectedSha) {
        throw Object.assign(new Error('checksum mismatch'), { code: 'EVERIFY' });
      }
    }
  }

  async _rename(tmp, target) {
    try {
      await fsp.rename(tmp, target);
    } catch (e) {
      if (!['EPERM', 'EACCES', 'EEXIST'].includes(e.code)) throw e;
      // Existing read-only file (Windows): clear the flag and retry once.
      await fsp.chmod(target, 0o666);
      await fsp.rename(tmp, target);
    }
  }

  // ------------------------------------------------------------ reporting

  _setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.emit('state', s);
  }

  _setStatus(i, s) {
    const prev = this.status[i];
    this.status[i] = s;
    this._changes.push([i, s]);
    if (this.items[i].kind === 'file') {
      if (s === STATUS.DONE && prev !== STATUS.DONE) this.counts.done++;
      if (s === STATUS.SKIPPED && prev !== STATUS.SKIPPED) this.counts.skipped++;
      if (s === STATUS.FAILED && prev !== STATUS.FAILED) this.counts.failed++;
    }
  }

  _recordError(p, err) {
    const d = describeError(err);
    if (this.errors.length < MAX_RECORDED_ERRORS) this.errors.push({ path: p, code: d.code, message: d.message });
    this.emit('warning', `${d.message}: ${p}`);
  }

  _tick(force = false) {
    const now = performance.now();
    const dt = now - this._lastTick;
    this._lastTick = now;
    if (this.state === 'running') {
      this._activeMs += dt;
      this._samples.push([now, this._ioBytes]);
      while (this._samples.length > 2 && now - this._samples[0][0] > SPEED_WINDOW_MS) this._samples.shift();
      const first = this._samples[0];
      const span = now - first[0];
      if (span >= 250) this._speed = ((this._ioBytes - first[1]) / span) * 1000;
      if (span >= 500 && this._speed > this._peak) this._peak = this._speed;
      if (this._speed > 0) this._etaSpeed = this._etaSpeed ? this._etaSpeed * 0.9 + this._speed * 0.1 : this._speed;
    } else {
      this._speed = 0;
    }
    if (force || this.state !== 'idle') this.emit('progress', this.snapshot());
  }

  snapshot() {
    const mult = this.verify === 'sha256' ? 2 : 1;
    const workLeft = Math.max(0, this._workTotal - this._workDone);
    const c = this.cur;
    let filePercent = 0;
    let fileLeft = 0;
    if (c) {
      const progress = c.phase === 'verifying' ? c.verified : c.done;
      filePercent = c.size > 0 ? Math.min(100, (progress / c.size) * 100) : 100;
      fileLeft = Math.max(0, c.size * mult - c.done - c.verified);
    }
    const finished = this.state === 'completed';
    const percent = finished
      ? 100
      : this._workTotal > 0
        ? Math.min(100, Math.max(0, (this._workDone / this._workTotal) * 100))
        : 0;
    const changes = this._changes;
    this._changes = [];
    return {
      state: this.state,
      percent,
      filePercent: finished ? 100 : filePercent,
      fileIndex: Math.min(this.filePos, this.fileTotal),
      fileCount: this.fileTotal,
      current: c ? { index: c.index, name: c.name, size: c.size, phase: c.phase } : null,
      totalBytes: Math.max(0, this.totalBytes),
      transferred: Math.max(0, this.transferred),
      speedBps: this._speed,
      peakBps: this._peak,
      avgBps: this._activeMs > 0 ? (this._ioBytes / this._activeMs) * 1000 : 0,
      etaSec: this._etaSpeed > 0 && this.state === 'running' ? workLeft / this._etaSpeed : null,
      fileEtaSec: this._etaSpeed > 0 && this.state === 'running' ? fileLeft / this._etaSpeed : null,
      counts: { ...this.counts },
      scan: { ...this.scanInfo },
      elapsedMs: Date.now() - this._startedAt,
      changes,
    };
  }

  _buildResult() {
    const elapsed = Date.now() - this._startedAt;
    return {
      state: this.state,
      copied: this.counts.done,
      skipped: this.counts.skipped,
      failed: this.counts.failed,
      bytes: Math.max(0, this.transferred),
      durationMs: elapsed,
      avgBps: this._activeMs > 0 ? (this._ioBytes / this._activeMs) * 1000 : 0,
      errors: this.errors,
      fatal: this.fatal,
    };
  }
}

module.exports = { CopyEngine, STATUS, COLLISION, VERIFY, describeError };
