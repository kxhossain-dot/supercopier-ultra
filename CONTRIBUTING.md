# Contributing

Thanks for helping! Quick start:

```bash
git clone https://github.com/YOUR-USERNAME/supercopier-ultra
cd supercopier-ultra
npm install
npm test        # engine + settings tests (no Electron needed)
npm start       # run the app
```

## Project layout
| Path | Purpose |
|------|---------|
| `src/main/copy-engine.js` | The copy engine. Pure Node.js, no Electron, heavily tested. |
| `src/main/main.js` | Window, IPC, job lifecycle, taskbar, shutdown actions. |
| `src/main/settings.js` | Validated, atomically saved settings. |
| `src/preload/preload.js` | The only bridge between UI and main process. |
| `src/renderer/` | The UI (plain HTML/CSS/JS, no build step, no CDN). |
| `test/` | `node:test` suites. |

## Rules of thumb
- **Never** write to a destination file directly. Use the temp-file + rename path in the engine.
- Engine changes need a test. Prefer deterministic tests (use `speedLimitBps` instead of sleeping and hoping).
- Don't add network access or loosen the CSP. Don't use `innerHTML` with file names.
- Keep the renderer dependency-free.
- Run `npm test` and `npm run check` before opening a PR.
