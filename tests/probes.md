# Local network checks

## Packaged consent tests

Use a private Windows desktop and the synthetic site only. Run the
following checks with Python 3.14 on Windows x64. The test server uses
loopback TCP ports 45431, 45432 and 45434 and UDP port 45434. Keep
port 45433 closed for the unavailable-server case.

1. Start with an unused `.probe/verify/build/` folder. Copy `package.json`,
   `build.mjs`, `bunfig.toml`, `THIRD-PARTY-NOTICES.txt` and `Consent.cs`
   into it. Preserve the paths of the following files and directories.

   - `tauri/` with `Cargo.toml`, `Cargo.lock`, `build.rs`, `tauri.conf.json`, `capabilities/`, `icons/` and `src/`
   - `electron/` with `main.cjs`, `policy.cjs`, `package.mjs` and `Portable.cs`
   - `tests/probe.mjs` and `tests/cases.js`
2. In that copy, run `node tests/probe.mjs stage tauri`. Copy the resulting
   `.probe/tauri/site/` to `src/` in the copy. Overlay the files from the
   project's `tests/acceptance/site/` onto that `src/`. Run `bun run build`
   in the copy.
3. Return to the project root and run the checks in order. The desktop
   harness isolates the test windows and the observer records local traffic.

```powershell
python tests/desktop.py tests/acceptance/matrix.py stress tauri
python tests/desktop.py tests/acceptance/matrix.py stress electron
```

## Engine probes

See the [Tauri](../tauri/probe/README.md) and [Electron](../electron/PROBE.md)
guides for runtime-specific fixtures and controls.

These tests observe local connections independently of the browser. From the root run
`node tests/probe.mjs stage tauri` or `node tests/probe.mjs stage electron` once.
This creates only `.probe/<engine>/site`. Copy the corresponding host sources beside
that site, keeping worker caches, profiles and output inside that engine directory.
Use `node tests/probe.mjs observe <engine>`
until the host exits, then close stdin with EOF. If sending "stop", also close the pipe.
The observer prints JSON events with wall-clock milliseconds. No URLs or payloads.

* Transport check (`node tests/probe.mjs check <engine>`) starts with no events.
  Opening and closing a bare TCP socket must produce one connection only. HTTP GET must
  add one connection and one request. A UDP packet must produce one datagram.
* Engine checks use the staged index.html?case=NAME (see cases.js), or NAME.html
  for initial parser loads. A and B are 127.0.0.1 ports 45381/45382 for Tauri,
  45391/45392 for Electron. UDP listens on A and B too. localhost is a host variant.
  HTTPS goes to a plain HTTP listener to observe contact only. Never bypass TLS.
  DNS lookup traffic cannot be inferred from these sockets. Use loopback names only.
* At startup, while held and after denial expect zero destination events. Allow once
  should send one intended request, with the second duplicate still held. A redirect,
  imported asset and script follow-on must each stop for a fresh decision at B.
  Separate browser refusals from host denials. Count TCP even without HTTP.
* Session checks use fetch, duplicate, query, post, type,
  alias, https, port and a fresh process. Remember request permits repeats only
  for the same URL, method and type. Remember source permits uploads too, only at A.
  No grant survives exit. No real input or non-loopback test destinations.
