'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, session, Menu, Notification } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { execFile } = require('node:child_process');
const { CopyEngine } = require('./copy-engine');
const { SettingsStore } = require('./settings');
const { createLogger } = require('./logger');

const APP_ID = 'com.supercopierultra.app';
const APP_NAME = 'Supercopier Ultra';
const WIDTH = 700;
const MIN_HEIGHT = 300;
const MAX_HEIGHT = 900;
const MB = 1024 * 1024;
const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const RENDERER_URL = pathToFileURL(RENDERER_DIR).href;
const IS_WIN11 = process.platform === 'win32' && Number(os.release().split('.')[2]) >= 22000;

app.setAppUserModelId(APP_ID);
const log = createLogger(path.join(app.getPath('userData'), 'logs'));
process.on('uncaughtException', (e) => log.error(e));
process.on('unhandledRejection', (e) => log.error(e));

let win = null;
let store = null;
let engine = null;
let enginePromise = null;
let job = { meta: null, queue: null, snap: null, done: null };
let pendingJob = null; // paths passed on the command line
let closing = false;

// ---------------------------------------------------------------- helpers

/**
 * Command line:  supercopier-ultra [--to <folder>] [--start] <file-or-folder>...
 */
function parseArgs(argv, cwd = process.cwd()) {
  const args = argv.slice(process.defaultApp ? 2 : 1);
  const sources = [];
  let dest = null;
  let autoStart = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--to' && args[i + 1]) dest = path.resolve(cwd, args[++i]);
    else if (a === '--start') autoStart = true;
    else if (!a.startsWith('--') && !a.startsWith('-')) sources.push(path.resolve(cwd, a));
  }
  return { sources: sources.filter((p) => fs.existsSync(p)), dest, autoStart };
}

function send(channel, payload) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

function validPaths(list) {
  return (
    Array.isArray(list) &&
    list.length > 0 &&
    list.length <= 20000 &&
    list.every((p) => typeof p === 'string' && p.length < 4096 && path.isAbsolute(p))
  );
}

/** Registers an IPC handler that only answers our own renderer. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    const url = event.senderFrame && event.senderFrame.url;
    if (!url || !url.startsWith(RENDERER_URL)) {
      log.warn(`Blocked IPC "${channel}" from ${url}`);
      throw new Error('Untrusted sender');
    }
    try {
      return await fn(...args);
    } catch (e) {
      log.error(e);
      throw e;
    }
  });
}

// ----------------------------------------------------------------- window

function createWindow() {
  const s = store.get();
  nativeTheme.themeSource = s.theme;
  const dark = nativeTheme.shouldUseDarkColors;
  const iconFile = path.join(__dirname, '..', '..', 'build', 'icon.png');

  win = new BrowserWindow({
    width: WIDTH,
    height: 480,
    useContentSize: true,
    show: false,
    frame: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    title: APP_NAME,
    icon: fs.existsSync(iconFile) ? iconFile : undefined,
    alwaysOnTop: s.alwaysOnTop,
    backgroundColor: IS_WIN11 ? '#00000000' : dark ? '#161a22' : '#f1f5f9',
    ...(IS_WIN11 ? { backgroundMaterial: 'acrylic' } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });

  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e, url) => {
    if (!url.startsWith(RENDERER_URL)) e.preventDefault();
  });
  wc.on('render-process-gone', (_e, details) => {
    log.error(`Renderer process gone: ${details.reason}`);
    if (win && !win.isDestroyed()) wc.reload(); // the copy keeps running in the main process
  });
  wc.on('unresponsive', () => log.warn('Renderer is unresponsive'));
  if (!app.isPackaged) {
    wc.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') wc.toggleDevTools();
    });
  }

  win.once('ready-to-show', () => win.show());
  win.on('close', onWindowClose);
  win.on('closed', () => (win = null));
  win.loadFile(path.join(RENDERER_DIR, 'index.html'));
}

function onWindowClose(e) {
  if (closing || !engine || !engine.isActive()) return;
  e.preventDefault();
  dialog
    .showMessageBox(win, {
      type: 'question',
      title: 'Copy in progress',
      message: 'A copy is still running.',
      detail:
        'If you close now the copy is cancelled. Files that were already copied stay in the destination; the file being written is removed.',
      buttons: ['Keep copying', 'Cancel copy and close'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    .then(async ({ response }) => {
      if (response !== 1) return;
      closing = true;
      if (engine) engine.cancel();
      if (enginePromise) await enginePromise.catch(() => {});
      if (win && !win.isDestroyed()) win.close();
    })
    .catch((err) => log.error(err));
}

function setTaskbar(snap) {
  if (!win || win.isDestroyed()) return;
  switch (snap.state) {
    case 'scanning':
      win.setProgressBar(0, { mode: 'indeterminate' });
      break;
    case 'running':
      win.setProgressBar(snap.percent / 100, { mode: 'normal' });
      break;
    case 'paused':
      win.setProgressBar(snap.percent / 100, { mode: 'paused' });
      break;
    default:
      win.setProgressBar(-1);
  }
}

// -------------------------------------------------------------------- job

function startJob(payload) {
  if (engine && engine.isActive()) return { ok: false, error: 'A copy is already running.' };
  const { sources, dest } = payload || {};
  if (!validPaths(sources)) return { ok: false, error: 'Choose at least one file or folder to copy.' };
  if (typeof dest !== 'string' || !path.isAbsolute(dest) || dest.length > 4095) {
    return { ok: false, error: 'Choose a destination folder.' };
  }

  const s = store.get();
  let e;
  try {
    e = new CopyEngine({
      sources,
      dest,
      collision: s.collision,
      verify: s.verify,
      turbo: s.turbo,
      speedLimitBps: s.speedLimit * MB,
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }

  engine = e;
  job = { meta: { sources, dest }, queue: null, snap: null, done: null };
  store.update({ lastDest: dest });
  log.info(`Job started: ${sources.length} source(s) -> ${dest} [${s.collision}/${s.verify}/turbo=${s.turbo}]`);

  e.on('queue', (q) => {
    job.queue = q;
    send('job:queue', q);
  });
  e.on('progress', (snap) => {
    job.snap = snap;
    send('job:progress', snap);
    setTaskbar(snap);
  });
  e.on('state', (st) => send('job:state', st));
  e.on('warning', (w) => log.warn(w));
  send('job:meta', job.meta);

  enginePromise = e
    .run()
    .then(onJobDone)
    .catch((err) => log.error(err));
  return { ok: true };
}

function onJobDone(result) {
  job.done = result;
  log.info(
    `Job ${result.state}: ${result.copied} copied, ${result.skipped} skipped, ${result.failed} failed` +
      (result.fatal ? `, fatal: ${result.fatal.message}` : ''),
  );
  for (const err of result.errors.slice(0, 50)) log.warn(`${err.code} ${err.path}: ${err.message}`);
  send('job:done', result);
  if (!win || win.isDestroyed()) return;
  win.setProgressBar(-1);

  const clean = result.state === 'completed' && result.failed === 0;
  if (!win.isFocused() && result.state !== 'cancelled') {
    win.flashFrame(true);
    if (Notification.isSupported()) {
      new Notification({
        title: clean ? 'Copy complete' : 'Copy finished with problems',
        body: result.fatal
          ? result.fatal.message
          : `${result.copied} copied, ${result.skipped} skipped, ${result.failed} failed`,
      }).show();
    }
  }
  if (!clean) return; // never auto-close or shut down after a problem

  const action = store.get().whenDone;
  const dest = job.meta && job.meta.dest;
  if (action === 'close') setTimeout(() => app.quit(), 1500);
  else if (action === 'open' && dest) shell.openPath(dest);
  else if (action === 'shutdown') scheduleShutdown();
}

function scheduleShutdown() {
  if (process.platform !== 'win32') return;
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'shutdown.exe');
  execFile(exe, ['/s', '/t', '60', '/c', `${APP_NAME}: copy finished. Shutting down in 60 seconds.`], (err) => {
    if (err) log.error(err);
  });
  dialog
    .showMessageBox(win, {
      type: 'warning',
      title: 'Shutting down',
      message: 'Windows will shut down in 60 seconds.',
      buttons: ['Cancel shutdown', 'OK'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    .then(({ response }) => {
      if (response === 0) execFile(exe, ['/a'], () => {});
    })
    .catch((err) => log.error(err));
}

// -------------------------------------------------------------------- IPC

function registerIpc() {
  handle('app:info', () => {
    const initialJob = pendingJob;
    pendingJob = null;
    return {
      version: app.getVersion(),
      platform: process.platform,
      acrylic: IS_WIN11,
      pinned: win ? win.isAlwaysOnTop() : false,
      settings: store.get(),
      initialJob,
      job,
    };
  });

  handle('dialog:sources', async (kind) => {
    const properties = kind === 'folder' ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'];
    const r = await dialog.showOpenDialog(win, { title: 'Choose what to copy', properties });
    return r.canceled ? [] : r.filePaths;
  });

  handle('dialog:dest', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose the destination folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: store.get().lastDest || undefined,
    });
    return r.canceled ? null : r.filePaths[0];
  });

  handle('job:start', (payload) => startJob(payload));

  handle('job:control', (action) => {
    if (!engine) return false;
    switch (action) {
      case 'pause':
        return engine.pause();
      case 'resume':
        return engine.resume();
      case 'skip':
        return engine.skipCurrent();
      case 'cancel':
        return engine.cancel();
      default:
        return false;
    }
  });

  handle('settings:update', (partial) => {
    const s = store.update(partial);
    nativeTheme.themeSource = s.theme;
    if (win) win.setAlwaysOnTop(s.alwaysOnTop);
    if (engine && engine.isActive()) {
      engine.setTurbo(s.turbo);
      engine.setSpeedLimit(s.speedLimit * MB);
    }
    return s;
  });

  handle('win:action', (action) => {
    if (!win) return null;
    if (action === 'minimize') win.minimize();
    else if (action === 'close') win.close();
    else if (action === 'togglePin') {
      const next = !win.isAlwaysOnTop();
      win.setAlwaysOnTop(next);
      store.update({ alwaysOnTop: next });
      return next;
    }
    return null;
  });

  handle('win:fit', (height) => {
    if (!win || typeof height !== 'number' || !Number.isFinite(height)) return;
    const h = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(height)));
    const [, curH] = win.getContentSize();
    if (curH === h) return;
    const resizable = win.isResizable();
    win.setResizable(true); // some platforms ignore programmatic resizes on fixed windows
    win.setContentSize(WIDTH, h);
    win.setResizable(resizable);
  });

  handle('shell:openDest', async () => {
    const dest = job.meta && job.meta.dest;
    if (dest && fs.existsSync(dest)) await shell.openPath(dest);
  });
}

// -------------------------------------------------------------- lifecycle

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv, cwd) => {
    const next = parseArgs(argv, cwd);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    if (engine && engine.isActive()) {
      send('toast', 'A copy is already running. Wait for it to finish first.');
    } else if (next.sources.length || next.dest) {
      send('job:add', next);
    }
  });

  app.whenReady().then(() => {
    store = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'));
    pendingJob = parseArgs(process.argv);
    if (!pendingJob.sources.length && !pendingJob.dest) pendingJob = null;
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    Menu.setApplicationMenu(null);
    registerIpc();
    createWindow();
    log.info(`${APP_NAME} ${app.getVersion()} started (Electron ${process.versions.electron}, Win11 acrylic: ${IS_WIN11})`);
  });

  app.on('window-all-closed', () => app.quit());
}
