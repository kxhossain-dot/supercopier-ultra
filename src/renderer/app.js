'use strict';
/* Supercopier Ultra - renderer. All file operations happen in the main process;
 * this file only displays state and forwards user intent through window.sc. */
(() => {
  const sc = window.sc;
  const $ = (id) => document.getElementById(id);

  const BUSY = new Set(['scanning', 'running', 'paused']);
  const FINISHED = new Set(['completed', 'cancelled', 'failed']);
  const UNITS = [['MB/s', 1048576], ['GB/s', 1073741824], ['KB/s', 1024]];
  const ST = { QUEUED: 0, ACTIVE: 1, DONE: 2, SKIPPED: 3, FAILED: 4 };
  const QUEUE_ROWS = 60;
  const HISTORY = 48;

  const S = {
    phase: 'idle', // idle | scanning | running | paused | completed | cancelled | failed
    sources: [],
    dest: '',
    settings: null,
    snap: null,
    done: null,
    queue: { items: [], status: new Uint8Array(0) },
    hist: [],
    histAt: 0,
    unit: 0,
    drawer: false,
    pinned: false,
    queueDirty: true,
  };

  // ------------------------------------------------------------- formatting

  const MIB = 1048576;
  const GIB = 1073741824;
  function fmtBytes(b) {
    if (b >= GIB) return `${(b / GIB).toFixed(2)} GB`;
    if (b >= MIB) return `${(b / MIB).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.round(b / 1024)} KB`;
    return `${Math.round(b)} B`;
  }
  const fmtSpeed = (bps) =>
    (bps / UNITS[S.unit][1]).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtMBs = (bps) => `${Math.round(bps / MIB).toLocaleString('en-US')} MB/s`;
  function fmtDuration(sec) {
    const s = Math.max(0, Math.ceil(sec));
    return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((v) => String(v).padStart(2, '0')).join(':');
  }
  const baseName = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  const isBusy = () => BUSY.has(S.phase);
  const isFinished = () => FINISHED.has(S.phase);
  const canStart = () => S.sources.length > 0 && !!S.dest && !isBusy();

  function sourceLabel() {
    if (S.sources.length === 0) return '';
    if (S.sources.length === 1) return S.sources[0];
    return `${S.sources[0]}  +${S.sources.length - 1} more`;
  }
  function shortSource() {
    return S.sources.length === 1 ? baseName(S.sources[0]) : plural(S.sources.length, 'item');
  }

  // ---------------------------------------------------------------- toasts

  let toastTimer = null;
  function toast(msg) {
    $('toast-message').textContent = msg;
    $('toast').classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3200);
  }
  const announce = (msg) => ($('live').textContent = msg);

  // ----------------------------------------------------------- rendering

  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      try {
        render();
      } catch (e) {
        console.error(e);
      }
    });
  }

  function render() {
    renderPaths();
    renderProgress();
    renderTelemetry();
    renderButtons();
    renderSettings();
    if (S.drawer && S.queueDirty) renderQueue();
  }

  function renderPaths() {
    const busy = isBusy();
    $('from-text').textContent = sourceLabel() || 'Drop files here or add them';
    $('from-chip').title = S.sources.slice(0, 20).join('\n');
    $('to-text').textContent = S.dest || 'Choose a destination folder';
    $('to-chip').title = S.dest;
    for (const id of ['add-files', 'add-folder', 'pick-dest']) $(id).disabled = busy;
    $('clear-src').disabled = busy || S.sources.length === 0;
    $('open-dest').classList.toggle('hidden', !(isFinished() && S.dest));
  }

  function titleText() {
    const snap = S.snap;
    const pct = snap ? pctInt(snap) : 0;
    const where = S.dest ? ` to ${S.dest}` : '';
    switch (S.phase) {
      case 'scanning': return 'Scanning - Supercopier Ultra';
      case 'running': return `${pct}% - Copying ${shortSource()}${where}`;
      case 'paused': return `[Paused] ${pct}% - Copying ${shortSource()}${where}`;
      case 'completed':
        return S.done && S.done.failed > 0
          ? `Completed with ${plural(S.done.failed, 'error')} - ${shortSource()}${where}`
          : `100% - Completed copy of ${shortSource()}${where}`;
      case 'cancelled': return `Cancelled - ${shortSource()}${where}`;
      case 'failed': return `Failed - ${shortSource()}${where}`;
      default: return 'Supercopier Ultra';
    }
  }

  function pctInt(snap) {
    if (snap.state === 'completed') return 100;
    return Math.min(99, Math.floor(snap.percent));
  }

  function setBar(prefix, percent, text) {
    $(`${prefix}-bar-fill`).style.width = `${Math.max(0, Math.min(100, percent))}%`;
    $(`${prefix}-bar-inner-pct`).textContent = `${text} %`;
    $(`${prefix}-track`).setAttribute('aria-valuenow', String(text));
  }

  function renderProgress() {
    const snap = S.snap;
    document.title = titleText();
    $('window-title').textContent = document.title;

    const live = S.phase === 'running';
    const paused = S.phase === 'paused';
    const bad = S.phase === 'failed' || S.phase === 'cancelled';
    for (const p of ['total', 'file']) {
      $(`${p}-bar-shimmer`).classList.toggle('hidden', !live);
      $(`${p}-bar-fill`).classList.toggle('is-paused', paused);
      $(`${p}-bar-fill`).classList.toggle('is-error', bad);
    }

    if (!snap) {
      $('total-files-label').textContent = S.phase === 'scanning' ? 'Scanning' : 'Ready';
      $('total-size-label').textContent = 'Total: \u2014';
      $('total-percent-text').textContent = '0%';
      $('total-eta-text').textContent = S.phase === 'scanning' ? 'Scanning\u2026' : '\u00a0';
      setBar('total', 0, 0);
      $('current-file-name').textContent = 'No file yet';
      $('current-file-size').textContent = '\u00a0';
      $('file-percent-text').textContent = '0%';
      $('file-eta-text').textContent = '\u00a0';
      setBar('file', 0, 0);
      return;
    }

    const total = pctInt(snap);
    $('total-files-label').textContent = snap.fileCount ? `File ${snap.fileIndex}/${snap.fileCount}` : 'Scanning';
    $('total-size-label').textContent =
      S.phase === 'scanning'
        ? `Found ${snap.scan.files.toLocaleString('en-US')} files (${fmtBytes(snap.scan.bytes)})`
        : `Total: ${fmtBytes(snap.transferred)} / ${fmtBytes(snap.totalBytes)}`;
    $('total-percent-text').textContent = `${total}%`;
    setBar('total', S.phase === 'completed' ? 100 : snap.percent, total);

    const filePct = S.phase === 'completed' ? 100 : Math.min(99, Math.floor(snap.filePercent));
    const cur = snap.current;
    $('current-file-name').textContent = cur ? cur.name : 'No file yet';
    $('current-file-name').title = cur ? cur.name : '';
    $('current-file-size').textContent = cur ? `\u2022 ${fmtBytes(cur.size)}` : '\u00a0';
    $('file-percent-text').textContent = `${filePct}%`;
    setBar('file', S.phase === 'completed' ? 100 : snap.filePercent, filePct);

    let totalEta = '\u00a0';
    let fileEta = '\u00a0';
    if (S.phase === 'completed') { totalEta = snap.counts.failed ? 'Finished' : 'Completed'; fileEta = 'Done'; }
    else if (S.phase === 'cancelled') { totalEta = 'Cancelled'; }
    else if (S.phase === 'failed') { totalEta = 'Stopped'; }
    else if (S.phase === 'paused') { totalEta = 'Paused'; fileEta = 'Paused'; }
    else if (S.phase === 'scanning') totalEta = 'Scanning\u2026';
    else if (snap.etaSec != null) {
      totalEta = `${fmtDuration(snap.etaSec)} Remaining`;
      fileEta = `${fmtDuration(snap.fileEtaSec || 0)} Remaining`;
    } else if (S.phase === 'running') totalEta = 'Calculating\u2026';
    $('total-eta-text').textContent = totalEta;
    $('file-eta-text').textContent = fileEta;
  }

  function statusLine() {
    const snap = S.snap;
    const verify = S.settings ? S.settings.verify : 'size';
    switch (S.phase) {
      case 'scanning': return ['Scanning\u2026', 'ok'];
      case 'running':
        return snap && snap.current && snap.current.phase === 'verifying'
          ? ['Verifying copy\u2026', 'ok']
          : [S.settings && S.settings.turbo ? 'Copying (turbo)' : 'Copying (eco)', 'ok'];
      case 'paused': return ['Paused', 'warn'];
      case 'completed':
        if (S.done && S.done.failed > 0) return [`Completed with ${plural(S.done.failed, 'error')}`, 'warn'];
        return [verify === 'none' ? 'Transfer complete' : 'Transfer verified & complete', 'ok'];
      case 'cancelled': return ['Transfer cancelled', 'bad'];
      case 'failed': return [S.done && S.done.fatal ? S.done.fatal.message : 'Transfer failed', 'bad'];
      default: return ['Ready', ''];
    }
  }

  function renderTelemetry() {
    const snap = S.snap;
    const [unitLabel] = UNITS[S.unit];
    $('unit-btn').textContent = unitLabel;
    $('speed-unit').textContent = unitLabel;
    $('speed-value').textContent = fmtSpeed(snap && S.phase === 'running' ? snap.speedBps : 0);
    $('peak-speed').textContent = fmtMBs(snap ? snap.peakBps : 0);
    $('avg-speed').textContent = fmtMBs(snap ? snap.avgBps : 0);
    const [text, tone] = statusLine();
    $('status-text').textContent = text;
    $('status-dot').className = `sdot ${tone}`;
    renderSparkline();
  }

  function renderSparkline() {
    const W = 300;
    const H = 60;
    const data = Array(Math.max(0, HISTORY - S.hist.length)).fill(0).concat(S.hist.slice(-HISTORY));
    const max = Math.max(1, ...data) * 1.15;
    const pts = data.map((v, i) => {
      const x = (i / (data.length - 1)) * W;
      const y = H - 6 - Math.min(1, v / max) * (H - 18);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const line = `M ${pts.join(' L ')}`;
    $('sparkline-line').setAttribute('d', line);
    $('sparkline-area').setAttribute('d', `${line} L ${W},${H} L 0,${H} Z`);
  }

  function setBtn(btn, cls, label) {
    btn.className = `btn ${cls}`;
    btn.querySelector('span').textContent = label;
  }

  function renderButtons() {
    const primary = $('primary-btn');
    const skip = $('skip-btn');
    const third = $('third-btn');
    const ready = canStart();
    switch (S.phase) {
      case 'running':
        setBtn(primary, 'btn-amber', 'Pause'); primary.disabled = false;
        skip.disabled = false;
        setBtn(third, 'btn-rose', 'Cancel'); third.disabled = false;
        break;
      case 'paused':
        setBtn(primary, 'btn-amber', 'Resume'); primary.disabled = false;
        skip.disabled = false;
        setBtn(third, 'btn-rose', 'Cancel'); third.disabled = false;
        break;
      case 'scanning':
        setBtn(primary, 'btn-amber', 'Pause'); primary.disabled = true;
        skip.disabled = true;
        setBtn(third, 'btn-rose', 'Cancel'); third.disabled = false;
        break;
      case 'completed':
      case 'cancelled':
      case 'failed':
        setBtn(primary, 'btn-amber', 'Pause'); primary.disabled = true;
        skip.disabled = true;
        setBtn(third, 'btn-cyan', 'Restart'); third.disabled = !ready;
        break;
      default:
        setBtn(primary, 'btn-go', 'Start'); primary.disabled = !ready;
        skip.disabled = true;
        setBtn(third, 'btn-ghost', 'Clear'); third.disabled = S.sources.length === 0 && !S.dest;
    }
    const icon = $('primary-icon');
    icon.classList.toggle('hidden', S.phase === 'idle');
  }

  function renderSettings() {
    const s = S.settings;
    if (!s) return;
    const busy = isBusy();
    const turbo = $('turbo-btn');
    turbo.setAttribute('aria-pressed', String(s.turbo));
    $('turbo-label').textContent = s.turbo ? 'Turbo: ON (16 MB buffer)' : 'Eco (1 MB buffer)';
    const verifyText = { none: 'No verification', size: 'File size check', sha256: 'SHA-256 verified' };
    $('verify-pill').textContent = verifyText[s.verify];
    for (const key of ['collision', 'verify', 'whenDone', 'speedLimit']) {
      const el = $(`set-${key}`);
      if (el.value !== String(s[key])) el.value = String(s[key]);
      el.disabled = busy && (key === 'collision' || key === 'verify');
    }
    const [label, theme] = [$('theme-label'), document.documentElement.dataset.theme];
    label.textContent = theme === 'dark' ? 'Light' : 'Dark';
    $('pin-btn').setAttribute('aria-pressed', String(S.pinned));
  }

  // ----------------------------------------------------------------- queue

  function renderQueue() {
    S.queueDirty = false;
    const { items, status } = S.queue;
    const n = items.length;
    const list = $('queue-list');
    if (n === 0) {
      const empty = document.createElement('div');
      empty.className = 'queue-empty';
      empty.textContent = S.sources.length ? 'The queue appears when the copy starts.' : 'Nothing queued yet. Add files or folders.';
      list.replaceChildren(empty);
      $('queue-title').textContent = 'Transfer queue';
      $('queue-meta').textContent = '';
      return;
    }
    const active = S.snap && S.snap.current ? S.snap.current.index : 0;
    const start = Math.max(0, Math.min(active - 4, n - QUEUE_ROWS));
    const end = Math.min(n, start + QUEUE_ROWS);
    $('queue-title').textContent = `Transfer queue (${plural(n, 'item')})`;
    $('queue-meta').textContent = n > QUEUE_ROWS ? `showing ${start + 1}\u2013${end}` : '';

    const rows = [];
    for (let i = start; i < end; i++) {
      const [name, size, kind] = items[i];
      const st = status[i];
      const verifying = st === ST.ACTIVE && S.snap && S.snap.current && S.snap.current.phase === 'verifying';
      const [cls, label] =
        st === ST.DONE ? ['done', '\u2713 Copied']
        : st === ST.ACTIVE ? ['active', verifying ? 'Verifying' : 'Active']
        : st === ST.SKIPPED ? ['skipped', 'Skipped']
        : st === ST.FAILED ? ['failed', '\u2715 Failed']
        : ['', 'Queued'];

      const row = document.createElement('div');
      row.className = `q-row ${st === ST.ACTIVE ? 'active' : st === ST.DONE ? 'done' : ''}`;
      const left = document.createElement('div');
      left.className = 'q-name';
      const idx = document.createElement('span');
      idx.className = 'q-idx';
      idx.textContent = `${i + 1}.`;
      const nm = document.createElement('span');
      nm.className = 'trunc';
      nm.textContent = kind === 'dir' ? `${name}${'\\'} (empty folder)` : name; // textContent: file names are never parsed as HTML
      nm.title = name;
      left.append(idx, nm);
      const side = document.createElement('div');
      side.className = 'q-side';
      const sz = document.createElement('span');
      sz.className = 'q-size';
      sz.textContent = kind === 'dir' ? '' : fmtBytes(size);
      const badge = document.createElement('span');
      badge.className = `badge ${cls}`;
      badge.textContent = label;
      side.append(sz, badge);
      row.append(left, side);
      rows.push(row);
    }
    list.replaceChildren(...rows);
  }

  function renderErrors() {
    const box = $('error-box');
    const r = S.done;
    const errs = r ? r.errors : [];
    if (!errs.length) { box.classList.add('hidden'); box.replaceChildren(); return; }
    const lines = errs.slice(0, 5).map((e) => {
      const d = document.createElement('div');
      d.textContent = `${e.path} \u2014 ${e.message}`;
      d.title = `${e.code}: ${e.path}`;
      return d;
    });
    if (errs.length > 5) {
      const more = document.createElement('div');
      more.textContent = `+ ${errs.length - 5} more (see the log file)`;
      lines.push(more);
    }
    box.replaceChildren(...lines);
    box.classList.remove('hidden');
  }

  // --------------------------------------------------------------- actions

  function resetJobView() {
    S.phase = 'idle';
    S.snap = null;
    S.done = null;
    S.hist = [];
    S.queue = { items: [], status: new Uint8Array(0) };
    S.queueDirty = true;
    renderErrors();
  }

  function addSources(paths) {
    if (!paths || !paths.length) return;
    if (isBusy()) { toast('Wait for the current copy to finish first.'); return; }
    if (isFinished()) resetJobView();
    const seen = new Set(S.sources.map((p) => p.toLowerCase()));
    for (const p of paths) {
      if (typeof p === 'string' && p && !seen.has(p.toLowerCase())) { S.sources.push(p); seen.add(p.toLowerCase()); }
    }
    S.queueDirty = true;
    schedule();
  }

  async function startJob() {
    if (!canStart()) return;
    let r;
    try {
      r = await sc.start({ sources: S.sources, dest: S.dest });
    } catch (e) {
      toast('Could not start the copy.');
      return;
    }
    if (!r || !r.ok) { toast((r && r.error) || 'Could not start the copy.'); return; }
    S.done = null;
    S.snap = null;
    S.hist = [];
    S.queue = { items: [], status: new Uint8Array(0) };
    S.phase = 'scanning';
    S.queueDirty = true;
    renderErrors();
    schedule();
  }

  async function onPrimary() {
    if (S.phase === 'running') await sc.control('pause');
    else if (S.phase === 'paused') await sc.control('resume');
    else if (S.phase === 'idle') await startJob();
  }

  async function onThird() {
    if (isBusy()) await sc.control('cancel');
    else if (isFinished()) await startJob();
    else { S.sources = []; S.dest = ''; S.queueDirty = true; schedule(); }
  }

  async function chooseSources(kind) {
    const paths = await sc.pickSources(kind);
    addSources(paths);
  }

  async function chooseDest() {
    const p = await sc.pickDest();
    if (!p) return;
    if (isFinished()) resetJobView();
    S.dest = p;
    schedule();
  }

  async function changeSetting(partial) {
    try {
      S.settings = await sc.updateSettings(partial);
    } catch {
      toast('Could not save that setting.');
    }
    applyTheme();
    schedule();
  }

  // ----------------------------------------------------------------- theme

  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  function resolvedTheme() {
    const t = S.settings ? S.settings.theme : 'system';
    return t === 'system' ? (mq.matches ? 'dark' : 'light') : t;
  }
  function applyTheme() {
    document.documentElement.dataset.theme = resolvedTheme();
  }

  // ------------------------------------------------------------ main events

  function onSnapshot(snap) {
    S.snap = snap;
    S.phase = snap.state;
    const now = performance.now();
    if (now - S.histAt >= 200 || snap.state !== 'running') {
      S.hist.push(snap.state === 'running' ? snap.speedBps : 0);
      if (S.hist.length > HISTORY) S.hist.shift();
      S.histAt = now;
    }
    if (snap.changes && snap.changes.length) {
      const st = S.queue.status;
      for (const [i, v] of snap.changes) if (i < st.length) st[i] = v;
      S.queueDirty = true;
    } else if (S.drawer && S.phase === 'running') {
      S.queueDirty = true; // keeps the "Verifying" badge fresh
    }
    schedule();
  }

  function setQueue(q, snap) {
    S.queue = { items: q.items, status: new Uint8Array(q.items.length) };
    // After a UI reload only the current position is known: mark earlier items as done.
    if (snap && snap.current) {
      for (let i = 0; i < snap.current.index; i++) S.queue.status[i] = ST.DONE;
      S.queue.status[snap.current.index] = ST.ACTIVE;
    }
    S.queueDirty = true;
  }

  function applyJobRequest(req) {
    if (!req) return;
    if (req.sources && req.sources.length) addSources(req.sources);
    if (req.dest) { if (isFinished()) resetJobView(); S.dest = req.dest; }
    schedule();
    if (req.autoStart && canStart()) startJob();
  }

  function onDone(result) {
    S.done = result;
    S.phase = result.state;
    renderErrors();
    let msg;
    if (result.state === 'cancelled') msg = 'Copy cancelled.';
    else if (result.state === 'failed') msg = result.fatal ? result.fatal.message : 'Copy failed.';
    else {
      msg = `Copied ${plural(result.copied, 'file')} (${fmtBytes(result.bytes)}) in ${fmtDuration(result.durationMs / 1000)}`;
      if (result.skipped) msg += `, ${result.skipped} skipped`;
      if (result.failed) msg += `, ${result.failed} failed`;
    }
    toast(msg);
    announce(msg);
    schedule();
  }

  // ------------------------------------------------------------------ init

  function bindUi() {
    $('add-files').addEventListener('click', () => chooseSources('files'));
    $('add-folder').addEventListener('click', () => chooseSources('folder'));
    $('pick-dest').addEventListener('click', chooseDest);
    $('open-dest').addEventListener('click', () => sc.openDest());
    $('clear-src').addEventListener('click', () => {
      if (isFinished()) resetJobView();
      S.sources = [];
      schedule();
    });
    $('primary-btn').addEventListener('click', onPrimary);
    $('skip-btn').addEventListener('click', () => sc.control('skip'));
    $('third-btn').addEventListener('click', onThird);
    $('unit-btn').addEventListener('click', () => { S.unit = (S.unit + 1) % UNITS.length; schedule(); });
    $('turbo-btn').addEventListener('click', () => changeSetting({ turbo: !(S.settings && S.settings.turbo) }));
    $('theme-toggle').addEventListener('click', () => changeSetting({ theme: resolvedTheme() === 'dark' ? 'light' : 'dark' }));
    $('pin-btn').addEventListener('click', async () => { S.pinned = await sc.win.togglePin(); schedule(); });
    $('min-btn').addEventListener('click', () => sc.win.minimize());
    $('close-btn').addEventListener('click', () => sc.win.close());
    $('unfold-btn').addEventListener('click', () => {
      S.drawer = !S.drawer;
      $('unfold-drawer').classList.toggle('hidden', !S.drawer);
      $('unfold-chevron').classList.toggle('open', S.drawer);
      $('unfold-label').textContent = S.drawer ? 'Fold' : 'Unfold';
      $('unfold-btn').setAttribute('aria-expanded', String(S.drawer));
      S.queueDirty = true;
      schedule();
    });
    for (const key of ['collision', 'verify', 'whenDone', 'speedLimit']) {
      $(`set-${key}`).addEventListener('change', (e) => {
        const v = key === 'speedLimit' ? Number(e.target.value) : e.target.value;
        changeSetting({ [key]: v });
      });
    }
    mq.addEventListener('change', () => { applyTheme(); schedule(); });

    // Drag & drop
    let depth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); depth++; $('drop').classList.remove('hidden'); } });
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) $('drop').classList.add('hidden'); });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      $('drop').classList.add('hidden');
      const paths = Array.from(e.dataTransfer.files || []).map((f) => sc.pathForFile(f)).filter(Boolean);
      addSources(paths);
    });

    window.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'o' || isBusy()) return;
      e.preventDefault();
      chooseSources(e.shiftKey ? 'folder' : 'files');
    });

    // Keep the native window exactly as tall as the content (the drawer grows it).
    let fitQueued = false;
    new ResizeObserver(() => {
      if (fitQueued) return;
      fitQueued = true;
      requestAnimationFrame(() => { fitQueued = false; sc.win.fit($('app').offsetHeight); });
    }).observe($('app'));
  }

  async function init() {
    bindUi();
    sc.on.progress(onSnapshot);
    sc.on.state((st) => { S.phase = st; schedule(); });
    sc.on.queue((q) => setQueue(q, null));
    sc.on.meta((m) => { S.sources = m.sources; S.dest = m.dest; schedule(); });
    sc.on.done(onDone);
    sc.on.add(applyJobRequest);
    sc.on.toast(toast);

    const info = await sc.info();
    S.settings = info.settings;
    S.pinned = info.pinned;
    document.documentElement.dataset.material = info.acrylic ? 'acrylic' : 'solid';
    applyTheme();

    const job = info.job;
    if (job && job.meta) {
      // The UI was reloaded while a job existed: restore it.
      S.sources = job.meta.sources;
      S.dest = job.meta.dest;
      if (job.queue) setQueue(job.queue, job.snap);
      if (job.snap) { S.snap = job.snap; S.phase = job.snap.state; }
      if (job.done) { S.done = job.done; S.phase = job.done.state; renderErrors(); }
    } else {
      if (S.settings.lastDest) S.dest = S.settings.lastDest;
      applyJobRequest(info.initialJob);
    }
    schedule();
  }

  init().catch((e) => { console.error(e); toast('The app failed to start. Check the log file.'); });
})();
