# Tauri loopback probe

This probe checks WebView2 network controls. It builds a hidden
test window with a native WebView2 filter and synthetic test inputs. The console driver
releases individual deferrals. It has no production consent dialog and must not be shipped.
Use only the staged synthetic site.

Run from the project root on Windows x64 with an unused `.probe/tauri/` directory.

```powershell
node tests/probe.mjs check tauri
node tests/probe.mjs stage tauri
Copy-Item -LiteralPath tauri/probe/Cargo.toml,tauri/probe/Cargo.lock,tauri/probe/build.rs,tauri/probe/tauri.conf.json,tauri/probe/src -Destination .probe/tauri -Recurse
New-Item -Path .probe/tauri/icons -ItemType Directory
node tauri/probe/icon.mjs .probe/tauri/icons/icon.ico
node tauri/probe/run.mjs extend
Push-Location .probe/tauri
cargo build --offline --locked --release
Pop-Location
node tauri/probe/run.mjs
```

The build uses the installed Cargo cache and WebView2 runtime. Run a
named case with `node tauri/probe/run.mjs socket`. The runner
owns its observer and child processes. It writes case events as JSON lines and exits
nonzero when a case violates the gate. A successful build does not imply a passing probe.

The baseline leaves browser security enabled and uses an in-private profile, a direct
loopback connection and suppressed browser background networking. All variants use the
same Tauri and WebView2 engine, fixture and native filter. The restricted variant adds
experimental browser flags. The CSP variant adds `connect-src 'self' http: https:`
through Tauri's embedded-resource response hook. It applies to bundled responses only.
Negative observations are scoped to the probe listeners and observation windows.
The listeners cannot observe DNS traffic.


## Two-way WebSocket check

After the probe above stops and releases port 45381, run from the workspace root.

```powershell
Copy-Item -LiteralPath tauri/probe/echo.html -Destination .probe/tauri/site/
Push-Location .probe/tauri
try { cargo build --offline --locked --release; if ($LASTEXITCODE -ne 0) {throw 'build failed'} } finally { Pop-Location }
bun run tauri/probe/echo.mjs
```

This diagnostic asserts reproduction of the bypass. A successful run means the
bundled policy blocked the control, then the baseline and restricted fixtures
exchanged fixed test messages without a host hold. It never grants a request.
