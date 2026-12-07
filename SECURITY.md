# Security policy

## Reporting a vulnerability
Please do **not** open a public issue. Use GitHub's
["Report a vulnerability"](../../security/advisories/new) button on the Security tab.
You will get a reply within a few days.

## Design notes
- The UI runs sandboxed with `contextIsolation` and no Node.js access.
- The renderer talks to the main process only through the small API in `src/preload/preload.js`.
- Every IPC call is validated and rejected unless it comes from the app's own window.
- A strict Content-Security-Policy blocks all network access and inline scripts.
- Symbolic links are never followed while copying.
