# Supercopier Ultra

A fast, safe file copier for Windows 11 with a glass (acrylic) interface. Copy files and folders with
pause / resume / skip / cancel, optional verification, a speed limiter and a live throughput graph.

[![CI](https://github.com/YOUR-USERNAME/supercopier-ultra/actions/workflows/ci.yml/badge.svg)](https://github.com/YOUR-USERNAME/supercopier-ultra/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<!-- Add a screenshot: docs/screenshot.png -->

## Features

- **Safe by design.** Files are written to a hidden temp file and renamed into place only when complete.
  A cancel, crash or error never leaves a half-written file under the real name, and never destroys
  an existing file.
- **Pause, resume, skip, cancel** at any moment, including while verifying.
- **Verification:** none, file size, or SHA-256 of the data as written to disk.
- **Collision rules:** overwrite if newer, always overwrite, rename automatically, skip existing.
- **Turbo / Eco:** 16 MB double-buffered I/O (reads the next block while writing the current one) or
  1 MB single-buffered I/O. Switchable mid-copy.
- **Speed limit** from 10 to 500 MB/s.
- **Resilient:** transient errors (file locked, device busy) are retried; "disk full" and read-only
  destinations stop the job cleanly; any other error fails only that file and is listed at the end.
- **Windows 11 integration:** acrylic window, taskbar progress (paused/normal), flash + notification
  when finished in the background, always-on-top pin, light/dark theme.
- **Drag and drop**, plus command line:
  `Supercopier Ultra.exe --to "D:\Backup" --start "C:\Photos" "C:\Docs\report.pdf"`
- **When done:** keep open, close, open the destination, or shut down (never triggered after errors).
- Works fully **offline**: no CDN, no network access at all.

## Install

Download the installer or the portable `.exe` from the
[Releases](https://github.com/YOUR-USERNAME/supercopier-ultra/releases) page.

> The builds are not code-signed, so Windows SmartScreen may warn on first run
> ("More info" -> "Run anyway"). See [Code signing](#code-signing).

## Build from source

Requires Node.js 20 or newer.

```bash
npm install
npm start          # run the app
npm test           # engine + settings tests
npm run dist       # build the Windows installer + portable exe into dist/
```

Publish a release: `git tag v1.0.0 && git push --tags`. The *Release* workflow builds and attaches the
installers automatically.

## How the copy engine works

`src/main/copy-engine.js` is plain Node.js (no Electron, no dependencies) and is covered by tests.

1. **Scan:** expands folders, skips symbolic links (never followed), records unreadable items.
2. **Preflight:** creates the destination, refuses a destination inside the source folder, checks free space.
3. **Copy each file** to `.<name>.<random>.scpart` in the destination folder, preserving the
   modified time, then verify, then atomically rename into place.
4. **Report:** a final result (copied / skipped / failed, bytes, duration, average speed, error list).

`run()` never rejects, so a failure can never become an unhandled exception in the app.

SHA-256 verification hashes the data as it is read from the source and compares it with a second
read of the finished file on the destination. It proves the write was correct; it does not re-read
the source.

## Known limitations

- Only files and folders are copied: no NTFS permissions (ACLs), alternate data streams or symbolic
  links. Modified time and the read-only flag are preserved.
- Windows paths longer than 260 characters need long-path support enabled in Windows.
- Temp files left behind by a hard power loss (`*.scpart`) are not cleaned up automatically.
- No Explorer context-menu integration yet (the command line interface is there to build on).
- Throughput numbers are measured from real I/O. They are not hardware-specific "NVMe/DMA" claims.

## Code signing

To remove the SmartScreen warning, sign the build with a code-signing certificate. Add the certificate
as repository secrets and see the
[electron-builder signing docs](https://www.electron.build/code-signing-win).

## Files

| Where | What |
|-------|------|
| Settings | `%APPDATA%\Supercopier Ultra\settings.json` |
| Log | `%APPDATA%\Supercopier Ultra\logs\supercopier-ultra.log` |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
