# Electron transport probe

This harness runs synthetic fixtures offscreen. It has no permission dialog or
production entry point. Use the Windows x64 Electron 44.5.1 runtime
(Chromium 152.0.7977.130). The required archive has SHA-256
`9B382492DCFEE91F8F9E92C91F7972550A1B95D2299CAC72279DAB33A600D7DB`.

Run from the workspace root. Start with no `.probe/electron` and set
`$mdeskZip` to the path of the verified runtime zip. The archive must
place `electron.exe` directly under `.probe/electron/runtime`. Run the
probes serially because they use the same observer ports.

```powershell
node tests/probe.mjs stage electron
Expand-Archive -LiteralPath $mdeskZip -DestinationPath .probe/electron/runtime
node electron/probe.cjs deny image css font script frame preconnect prefetch dns fetch duplicate xhr form link redirect popup beacon worker shared service socket
node electron/probe.cjs once image css font script frame prefetch fetch duplicate xhr form link redirect popup beacon worker shared service socket
node electron/probe.cjs deny transport
node electron/probe.cjs mitigate transport
node electron/probe.cjs allowlist transport
node electron/probe.cjs turn rtc
node electron/probe.cjs turn-mitigate rtc
node electron/probe.cjs deny rtc
node electron/probe.cjs allowlist fetch rtc
node electron/probe.cjs allowlist-once fetch
node electron/probe.cjs font-two font
node electron/probe.cjs once font
```

Each invocation starts and stops the shared observer. The host emits
`held` as soon as `onBeforeRequest` receives a remote request. Deny mode
cancels each request after 500 ms. Once mode releases the first held request
in each case. The second duplicate stays held for 350 ms longer. The separate
observer emits TCP, HTTP and UDP events. Use timestamps to distinguish contact
before and after a decision.

The mitigation mode adds app-level switches for DNS prefetch, preconnect and
QUIC, sets the DNS prefetch header on bundled responses, and sets WebRTC to
`disable_non_proxied_udp`. TURN mode substitutes a loopback TURN/TCP server
address for the fixture's loopback STUN address. Allowlist mode uses the
`Connection-Allowlist: (response-origin)` response header. [Chrome connection allowlist documentation](https://developer.chrome.com/blog/connection-allowlist-announcement)

## Interpreting the observer

Check that each ordinary request stays pending until a decision. A denial
should produce no HTTP request. Allowing one of two identical requests
must leave the other pending. Redirects and subresources need their own
decisions unless a matching grant applies. Fonts can generate more than
one request.

Count TCP connections, HTTP requests and UDP datagrams separately. The
observer cannot measure DNS lookups. WebTransport and WebRTC can send
data without a request callback. The packaged app therefore asks for
file approval before loading unreviewed pages.

## File approval under AGENTS.md

Run the same Windows x64 runtime with the observer and fixture staged.

```powershell
node electron/probe.cjs file-deny
node electron/probe.cjs file-allow
node electron/probe.cjs file-reload
node electron/probe.cjs file-back
node electron/probe.cjs file-object
node electron/probe.cjs service-nav
node electron/probe.cjs service-nav-external
node electron/probe.cjs service-nav-closed
node electron/probe.cjs popup-meta
```

Check that denying the initial load prevents delivery and listener traffic.
Approve a load and verify that a reload, a nested document and a return
navigation each need a new file decision. Distinguish retransmissions from
an approved page from traffic caused by a new page.

Use the session request type to identify documents. Keep service worker
registration disabled in the packaged app because a service worker can
generate a document without a file decision. Ordinary popup links use
the same window. Block popup submissions with a body.

## Packaged host checks

`bun run build` packages the verified runtime, the bundled app and
`Permission.exe` in `release/MDeskApp-electron-windows-x64.exe`. Only the
reviewed offline guide gets a manifest. The host verifies the exact bytes
and serves that verified snapshot.

See the [packaged consent tests](../tests/probes.md) for checks with the
native permission dialog.
