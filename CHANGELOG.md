# Changelog

All notable changes are documented here. Format based on [Keep a Changelog](https://keepachangelog.com/).

## [1.0.0] - Unreleased

### Added
- Real copy engine: chunked streaming, double-buffered "Turbo" mode, pause / resume / skip / cancel.
- Safe writes: every file goes to a hidden `.scpart` temp file and is renamed into place only when complete.
- Collision rules: overwrite if newer, always overwrite, rename automatically, skip existing.
- Verification: none, file size, or SHA-256 of what was written to disk.
- Automatic retry of transient I/O errors; clean stop on "disk full" / read-only destination.
- Speed limiter, live throughput graph, ETA, peak and average speed.
- Windows 11 acrylic window, light/dark theme, taskbar progress, always-on-top pin.
- Drag and drop, command-line launch (`--to <folder> [--start] <paths...>`), single-instance handling.
- Persistent, validated settings; rotating log file.
- Sandboxed renderer, strict Content-Security-Policy, validated IPC.
