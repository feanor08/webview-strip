# Stripped Chromium WebView — Engineering Plan & Runbook

**Status:** PLANNING COMPLETE — implementation not started (explicit directive).
**Scope decision (project owner):** the stripped WebView serves the **Nav applet only**. All other WebView consumers (samwise speed test, Road Rash WebView build, legacy jagermeister maps) are **DROPPED** — no keep-list widening for them.
**Companion artifact:** [`test/index.html`](test/index.html) + [`test/index.js`](test/index.js) — the browser-contract verification harness. Usage in §5.

---

## 0. How to use this document

- §1–§4 are the **why**: motivation, current state, the decision record, and the frozen browser contract. Read once, cite forever.
- §5 is the **verification harness** — the pass/fail oracle used at every phase gate.
- §6–§11 are the **phase runbooks** (Phase 0–5): step-by-step, with commands, file paths, and exit criteria. Execute in order; each phase gate must be green before the next phase starts.
- §12–§14: risks, staffing/sequencing, and the standing quarterly-rebase procedure.
- Appendices: the full final `args.gn`, the source-patch list, and a command quick-reference.

Conventions:
- `HOST$` = Linux build machine. `MAC$` = this Mac workspace. `ADB$` = shell on the vehicle/bench unit.
- "Milestone" = the Chromium major version you build (e.g. M138). Where a GN arg or feature name may have changed between milestones, the step says **VERIFY-AT-MILESTONE** — check it against the checked-out source before relying on it. GN fails loudly on unknown args, so drift is caught at `gn gen` time.

---

## 1. Why this project exists

### 1.1 The problem
The vehicle dashboard (bengal, QCM2290-class, arm64 + arm32, `dalvik.vm.heapgrowthlimit=128m` — a low-RAM device class) ships the **stock upstream Chromium WebView prebuilt**:

| | |
|---|---|
| Location | `external/chromium-webview/prebuilt/arm64/webview.apk` in the AOSP (QSSI.13) tree |
| Version | Chromium **112.0.5615.101** (April 2023) |
| Size | **206 MB** APK (contains both 32-bit and 64-bit libs + 90+ locale packs) |
| Also present | `prebuilt/arm/webview.apk` = 101.0.4951.61, 50 MB (32-bit only, even older) |

That APK is a general-purpose browser engine: media playback for every codec, WebRTC, WebSocket, service workers, WebAudio, speech, WebXR glue, SwiftShader software-GL fallback, 90+ UI locales, full ICU. The Nav applet — the only WebView consumer we keep — uses a tiny fraction of it. Every unused subsystem costs storage (OTA size), and several cost RAM/CPU at runtime (extra threads, feature registries, larger binary → more code pages resident).

### 1.2 Why we can't just remove the browser
The Nav applet renders its map with the **Google Maps JavaScript API inside a WebView** (the applet's bundled `index.html` loads `maps.googleapis.com/maps/api/js`). This is contractual: the agreement with Google covers this JS-API-in-WebView usage; the regular Android Maps SDK path is not available to us (no GMS on device). So the engine must remain a real Chromium — Maps JS officially supports only mainstream browsers.

**Rejected alternative:** swapping to a lighter embedded engine (WPE WebKit etc.). Maps JS doesn't support it, the 22-callback JS bridge would need a rewrite, and it risks the agreement's usage pattern. Not pursued.

### 1.3 Why building our own is viable
- AOSP no longer builds WebView from source; the sanctioned path is: build `system_webview_apk` from Chromium source and drop it in as a prebuilt. Google documents it: <https://chromium.googlesource.com/chromium/src/+/HEAD/android_webview/docs/aosp-system-integration.md>
- Our AOSP integration surface is tiny and already in place:
  - `external/chromium-webview/Android.bp` — `android_app_import { name: "webview", default_dev_cert: true, ... }`. **The AOSP build re-signs the APK with the build's default cert**, so we do not manage a separate WebView signing key. We only swap the APK files.
  - `frameworks/base/core/res/res/xml/config_webview_packages.xml` — provider keyed on package name `com.android.webview` only. Keep that package name ⇒ **zero framework changes**.
- The cost is becoming our own WebView vendor: a quarterly rebase obligation (§14).

---

## 2. Current state — facts with paths

### 2.1 Nav applet
Compose-only app, fixed 600×480 canvas. **The browser only renders the map.** Native Kotlin owns: snap-to-road engine, TBT UI, nav state machine, search/favorites/recents overlays, charging grid UI, road-quality alerts, ETA scheduling, telemetry via Guinness, SSE collectors from Envoy.

WebView specifics (all verified in source):
- `MapWebView.kt` — WebView creation. Settings ON: `javaScriptEnabled`, `domStorageEnabled`, `setGeolocationEnabled(true)`, `allowFileAccess`, file-URL access, `cacheMode=LOAD_DEFAULT`, `mixedContentMode=COMPATIBILITY`. `LAYER_TYPE_HARDWARE` is **mandatory** (comment in file: software layer blanks the WebGL basemap).
- `MapWebViewConfig.kt` — bootstrap URL `https://appassets.androidplatform.net/assets/webview/index.html` via `WebViewAssetLoader`.
- the bundled `index.html` — loads Maps JS `v=weekly`, `libraries=geometry,places`.
- the bundled `index.js` (140 KB) — Maps JS usage: `Map` (WebGL vector basemap), `Marker`, `Polyline`, `OverlayView`, `TrafficLayer`, Directions (`TravelMode`/`DirectionsStatus`/`TrafficModel`), `DistanceMatrix*`, `Geocoder*`, `places`, `geometry`. Web platform usage: XHR, `document.cookie`, `DOMParser`, `atob`, `requestAnimationFrame` (+vendor-prefixed), `devicePixelRatio`, `navigator.geolocation`, `document.createElement`. **No** `<video>/<audio>`, **no** WebSocket, **no** service worker, **no** WebAudio, **no** workers in our code (Maps JS may use workers internally — kept, see §4).
- `WEBVIEW_INTEGRATION.md` — 22-callback `Android` JS bridge contract; interception of `mapConfigs` + `styleTables`; optional `.gstatic.com`→internal-CDN rewrite.

### 2.2 Other WebView consumers (all DROPPED per decision)
- samwise's speed-test `WebViewFragment` — would need WebSocket. **Breaks; accepted.**
- the Road Rash WebView-wrapped game build — would need WebAudio/gamepad. **Unsupported; future is the native port.**
- legacy jagermeister — HMI maps superseded by the applet stack. **Unsupported.**

### 2.3 Device & build system
- `device/qcom/bengal/BoardConfig.mk` (vendor tree): `TARGET_ARCH := arm64`, `TARGET_2ND_ARCH := arm`.
- Build flow: `lunch qssi_32go-userdebug` (system) + `lunch bengal_32go-userdebug` (vendor), merged super image — see the vendor build scripts (`build.sh` / `build_32go.sh`).
- GPU: Adreno (bengal) — real hardware GL, which is why SwiftShader is pure dead weight.

---

## 3. Decision record

| # | Decision | Choice | Why |
|---|---|---|---|
| D1 | Scope of the stripped browser | **Nav applet only** (user decision: "drop") | Efficiency is the goal; other consumers are legacy/side projects |
| D2 | Engine | Chromium `system_webview_apk`, custom-built | Maps JS support + agreement; sanctioned AOSP path |
| D3 | Chromium version | **Rebase to current stable** (not 112) | 112 is 3 years of unpatched CVEs; Maps JS's supported-browser window moves forward; building 112 today has equal effort with worse payoff |
| D4 | Maps JS channel | Pin `v=quarterly` (or explicit `v=3.x`) in nav `index.html`, replacing `v=weekly` | A frozen engine + auto-updating Maps JS is the #1 breakage vector. Changelog shows Maps versions are already tracked deliberately ("Updated GMaps to 3.54") |
| D5 | V8 JIT | **Keep** | Maps JS is CPU-bound; jitless trades RAM for much worse CPU — wrong trade on a nav device |
| D6 | WASM | **Keep** (do not set `v8_enable_webassembly=false`) | Saves only a few MB, but Google can start shipping WASM in Maps JS any quarter; not worth the fragility |
| D7 | Intl/ICU | Keep Intl; **trim ICU data to en (+hi reserve)** | Maps JS uses `Intl`; full ICU is ~10 MB and mostly other languages |
| D8 | Renderer sandbox | Keep sandboxed renderer service; kill spare-renderer; in-process only if measurements demand | Matches preference against centralizing privilege; kiosk renders one Google origin but sandbox is cheap to keep |
| D9 | Signing | Rely on `android_app_import default_dev_cert` re-signing | Zero new key management; cert follows platform build keys |
| D10 | Service workers / WebRTC | Runtime-disable (not compile-strip) | Not cleanly compileable-out of android_webview; runtime disable achieves the RAM/attack-surface goal (§8 batch E) |

---

## 4. The browser contract (frozen keep/strip list)

This is the **contract** the harness (§5) enforces. Any change requires re-opening D1.

### 4.1 KEEP — required by the Nav applet

| Feature | Why (specific evidence) |
|---|---|
| Blink DOM/CSS core, layout | Maps JS UI, markers-as-DOM, `OverlayView` |
| Canvas 2D | Maps JS raster paths, marker compositing |
| **WebGL 1 + 2 on real GPU (ANGLE/Adreno)** | Vector basemap; `MapWebView.kt` hardware-layer comment; **must not be SwiftShader** |
| V8 + JIT + startup snapshot | 140 KB of our JS + megabytes of Maps JS |
| Intl (`Intl.NumberFormat`, `Intl.DateTimeFormat`) with en data | Maps JS internal formatting (D7) |
| HTTPS/H2 network stack, XHR **and** fetch | index.js uses XHR; Maps JS uses both |
| Cookies | `document.cookie` used in index.js; Google endpoints set cookies |
| HTTP disk cache | `cacheMode=LOAD_DEFAULT` relied on for flaky-network tile reuse |
| DOM storage (localStorage/sessionStorage) | `domStorageEnabled=true`; Maps JS uses it |
| IndexedDB | Not used by our code, but Google libraries use it opportunistically and it's core Blink storage — stripping is high-risk/low-reward |
| Image decoders: PNG, JPEG, **WebP**; SVG rendering | Tiles are WebP/PNG/JPEG; the applet's bundled marker assets are SVG |
| Web Workers (dedicated) | Maps JS vector pipeline may spawn workers; core Blink, effectively free |
| `addJavascriptInterface` / `evaluateJavascript` bridge | 22-callback `Android` bridge |
| `shouldInterceptRequest` + WebViewAssetLoader | `appassets.androidplatform.net` origin; `mapConfigs`/`styleTables` interception; gstatic rewrite option |
| Geolocation glue | `setGeolocationEnabled(true)`, `navigator.geolocation` in index.js |
| `requestAnimationFrame`, `DOMParser`, `atob/btoa`, History API | Direct index.js usage; History used by Maps JS |
| DevTools remote-debug protocol | Free (gated behind app-debuggable flag); you rely on console/error hooks today |

### 4.2 STRIP — compile-time (GN args / patches)

| Feature | Mechanism | Why safe |
|---|---|---|
| Media playback: ffmpeg, libvpx, AV1 (dav1d/libaom), proprietary codecs, HLS | `media_use_ffmpeg=false`, `media_use_libvpx=false`, `enable_av1_decoder=false`, `enable_dav1d_decoder=false`, `enable_libaom=false`, `proprietary_codecs=false` | Zero `<video>/<audio>` in the nav web layer |
| SwiftShader (software GL/Vulkan fallback) | `enable_swiftshader=false` (+ force real GPU, §9) | Adreno GPU present; fallback = ~15–20 MB dead weight; software GL would be unusably slow anyway |
| PDF, printing, paint-preview | `enable_pdf=false`, `enable_printing=false`, `enable_paint_preview=false` | Never used by a map kiosk |
| Cast / remoting / media remoting | `enable_cast_receiver=false`, `enable_media_remoting=false` | n/a |
| WebXR/VR/AR glue | `enable_vr=false`, `enable_arcore=false`, `enable_cardboard=false` | n/a |
| WebSocket | `enable_websockets=false` (net-layer arg, VERIFY-AT-MILESTONE) | Maps JS uses HTTPS only; the one consumer that needed WS (speed test) is dropped |
| mDNS | `enable_mdns=false` | n/a |
| Crash/metrics reporting to Google | `enable_reporting=false` (VERIFY-AT-MILESTONE: some stubs may be required) | Fleet telemetry is handled in-house |
| 90+ UI locale packs | Patch `build/config/locales.gni` → en-US (+hi reserve) | HMI is English; each locale is a `.pak` in RAM-mappable assets |
| ICU data | ICU data filter → en + hi | D7 |
| Symbols, size opts | `is_official_build=true`, `symbol_level=0`, `blink_symbol_level=0`, `v8_symbol_level=0` | Standard release hygiene; official build enables PGO/LTO-class optimizations |

### 4.3 STRIP — runtime (hardcoded in `AwMainDelegate`, §9)

| Feature | Mechanism | Why runtime not compile-time |
|---|---|---|
| WebRTC (`RTCPeerConnection`, `getUserMedia`) | `--disable-blink-features=` list / feature flags (exact names VERIFY-AT-MILESTONE in `runtime_enabled_features.json5`) | Not cleanly compileable-out of android_webview |
| Service workers | Patch `AwContentBrowserClient::AllowServiceWorker` → deny (plus disable BackgroundFetch/BackgroundSync/Push features) | Core content-layer machinery; denial at the browser-client seam is the supported hook |
| WebAudio | Blink runtime feature disable | Same |
| Speech synthesis/recognition | Feature disable | Same |
| Gamepad, generic sensors, WebMIDI, Battery, WebShare, PiP, WakeLock, FileSystemAccess | Feature disables (most are already absent in WebView; harness confirms) | Belt-and-braces |
| Spare renderer, unneeded field-trial features | `--disable-features=SpareRendererForSitePerProcess,...` | RAM |

### 4.4 Explicitly NOT stripped (and why)

- **Accessibility core** — deep in Blink, removal is high-risk/low-reward. Left alone.
- **WASM** — D6.
- **HTTP cache, cookies, IndexedDB** — see keep table.
- **QUIC/H3** — leave default; Google endpoints negotiate it and it can *reduce* radio time. Revisit only if measurements say otherwise.

---

## 5. The verification harness (`test/index.html` + `test/index.js`)

### 5.1 What it is
A self-contained, dependency-free web page that probes the running engine and renders a verdict against the §4 contract:

- **REQUIRED probes** (§4.1): each must work. Includes functional checks, not just presence — e.g. WebGL actually renders and reads back a pixel; canvas 2D readback; localStorage/cookie round-trips; PNG/JPEG/WebP/SVG decode from embedded data URIs; a worker echo; Intl formatting output checked for correctness.
- **FORBIDDEN probes** (§4.2/4.3): each must be absent **or inert**. "Inert" matters: some objects can't be removed from Blink (e.g. `<video>` element always exists) — the meaningful check is that `canPlayType()` returns empty for every codec and `MediaSource` supports no types. The probes encode the *right* check per feature.
- **INFO probes**: engine version, GPU renderer string (flags SwiftShader in red if detected), core/memory counts, ICU-trim indicator (formats a date in French — if you get "juillet", locale data survived the trim), WASM presence (kept by D6), and other should-be-absent-but-low-stakes APIs.

Outputs, in order of automation-friendliness:
1. **On-screen**: verdict banner (`STRIPPED & NAV-READY` / `NAV-READY, STRIP INCOMPLETE` / `NOT NAV-READY`) + per-probe table. Sized for the 600×480 cluster.
2. **`document.title`**: compact verdict (e.g. `WVST OK 24R/21F` or `WVST R-1 F-3`) — visible in WebView Shell's title bar and `adb shell dumpsys activity top`.
3. **logcat/console**: one line `WEBVIEW_STRIP_TEST_RESULT={json}` — machine-scrapeable.
4. **JS bridge**: if a `window.Android.onTestComplete(json)` interface exists it is called (guarded, no-op otherwise).

### 5.2 How to use it — three modes

> **Always serve over HTTP, never `file://`.** Cookies/localStorage/worker probes are unreliable on `file://` and will produce false FAILs. A one-liner server is included below.

**Mode A — desktop baseline (do this first, on this Mac):**
```bash
cd test        # the folder beside this document
python3 -m http.server 8000
# open http://localhost:8000/ in desktop Chrome
```
Expected on stock Chrome: **all REQUIRED green, most FORBIDDEN red ("PRESENT")**. That is correct — it calibrates the harness (proves the probes can detect the features) and shows the delta you're about to remove. If any REQUIRED probe fails on stock desktop Chrome, the harness itself has a bug (e.g. a corrupt embedded test image) — fix the harness before trusting it against your builds.

**Mode B — on-device against a WebView build (the Phase 1–3 workhorse):**
Build the WebView **Shell** browser alongside the WebView itself (same source, ~no extra cost):
```bash
HOST$ autoninja -C out/StrippedWebView system_webview_shell_apk
HOST$ adb install -r out/StrippedWebView/apks/SystemWebViewShell.apk
```
Then from any machine adb-connected to the unit (e.g. `adb connect <vehicle-ip>:5555`):
```bash
cd test && python3 -m http.server 8000 &
adb reverse tcp:8000 tcp:8000
adb shell am start -n org.chromium.webview_shell/.WebViewBrowserActivity \
    -a android.intent.action.VIEW -d "http://localhost:8000/index.html"
# scrape the machine-readable result:
adb logcat -d | grep -o 'WEBVIEW_STRIP_TEST_RESULT=.*'
```
The shell renders with whatever `com.android.webview` is installed — exactly what the nav applet will get. Confirm the provider if in doubt:
`adb shell cmd webviewupdate dump-state | head -20`.

**Mode C — inside the Nav applet itself (final integration check, Phase 5):**
Temporarily point the bootstrap at the harness — either drop `index.html`/`index.js` into the applet's bundled webview assets under a different name (e.g. `strip_test.html`) and change `MapWebViewConfig.ASSET_HOST_BASE_URL` to it for a local build, or (zero-rebuild option on userdebug images) use `adb shell am start` deep-linking if the applet exposes one. Mode C validates the harness under the **real** WebView settings object (`MapWebView.kt`'s exact flags) and the real `WebViewAssetLoader` origin. The harness's bridge callback is guarded so the nav `Android` interface (which lacks `onTestComplete`) causes no errors. Revert before committing — this file never ships in the applet.

### 5.3 Phase-gate expectations

| Phase gate | Expected harness result |
|---|---|
| Phase 1 (vanilla self-built WebView) | All REQUIRED pass; FORBIDDEN mostly PRESENT (same as stock — you haven't stripped yet) |
| Phase 2, after each batch (§8) | All REQUIRED stay green; the batch's FORBIDDEN rows flip to STRIPPED; **any REQUIRED regression ⇒ revert the batch** |
| Phase 3 (runtime flags) | Remaining FORBIDDEN rows (WebRTC/SW/WebAudio/etc.) flip to STRIPPED |
| Phase 4/5 (shipping image) | `STRIPPED & NAV-READY` banner in Modes B **and** C, **plus** the real map loads (harness green is necessary, not sufficient — see §5.4) |

### 5.4 What the harness cannot tell you
It probes the platform, not Google's servers. It does **not** validate: Maps JS actually booting (needs the real API key + network), tile throughput, the 22 bridge callbacks, or RAM/CPU deltas. Those are covered by the nav regression matrix (§11) and the measurement harness (§9.1). Treat the harness as the *contract* check, the real map as the *product* check.

---

## 6. Phase 0 — Audit, freeze, and prerequisites

**Why:** lock the contract and remove ambiguity before anyone touches Chromium.

1. **Image audit** — confirm what actually ships in the current image (repos ≠ image):
   ```bash
   ADB$ pm list packages | sort           # look for samwise, jagermeister, roadrash packages
   ADB$ cmd webviewupdate dump-state      # confirm current provider + version 112.0.5615.101
   ```
   For each shipped dropped-consumer: file a ticket to remove/disable its WebView entry point so it fails loudly (a greyed-out menu item beats a white screen). Owners: samwise team (speed test), Road Rash project (side project — native port is the path), jagermeister (confirm not shipped on applet-stack vehicles).
2. **Maps JS pin (D4)** — in the nav applet's bundled `index.html`, change `v=weekly` → `v=quarterly` (or the current explicit `v=3.5x`). Ship this **independently and before** the engine work — it de-risks everything and is a one-line change. Also remove the API key from the committed HTML if key-rotation hygiene is due (noted in passing; separate concern).
3. **Agreement check** — one legal/partnership glance: same JS API, same key, same origin (`appassets.androidplatform.net`), modified *engine*. Confirm no clause about unmodified browsers.
4. **Builder provisioning** — hard prerequisite. Linux x86_64, ≥16 cores (64 comfortable), 64 GB RAM, 250 GB free SSD, unfiltered network to `chromium.googlesource.com`. Macs cannot build Android Chromium. First sync is ~50 GB; the first build takes hours, incrementals minutes.
5. **Baseline measurements** (so "efficient" has numbers) — on a current shipping image, during ROAMING and TBT with the map up:
   ```bash
   ADB$ dumpsys meminfo <nav-applet-package>
   ADB$ dumpsys meminfo | grep -A2 sandboxed_process   # renderer cost
   ADB$ top -n 3 -o %CPU | head -15
   ```
   Record in `measurements/baseline.md` beside this document (create when Phase 0 executes).

**Exit gate:** contract signed-off (§4 unchanged or amended + re-approved), builder reachable, baseline numbers recorded, Maps JS pinned.

---

## 7. Phase 1 — Vanilla reproduction build

**Why vanilla first:** isolates "can we build/sign/integrate/boot at all" from "did a strip break the map". Never debug both at once.

### 7.1 Get the source (HOST)
```bash
git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git ~/depot_tools
export PATH="$HOME/depot_tools:$PATH"
mkdir ~/chromium && cd ~/chromium
fetch --nohooks android                      # sets target_os=android in .gclient
# Pin the milestone: pick current stable from https://chromiumdash.appspot.com/releases?platform=Android
cd src && git fetch --tags && git checkout tags/1XX.0.XXXX.XX
gclient sync -D --with_branch_heads --with_tags
build/install-build-deps.sh --android
gclient runhooks
```
For `is_official_build` optimization data, add to `.gclient` custom vars: `"checkout_pgo_profiles": True`, then re-sync (VERIFY-AT-MILESTONE: whether Android WebView PGO profiles are public at your milestone; if not, drop `is_official_build` to `is_debug=false` + `symbol_level=0` — smaller win, still fine).

### 7.2 Vanilla build
```bash
gn gen out/Vanilla64 --args='
  target_os="android"
  target_cpu="arm64"
  is_debug=false
  symbol_level=1
  system_webview_package_name="com.android.webview"
'
autoninja -C out/Vanilla64 system_webview_apk system_webview_shell_apk
# products: out/Vanilla64/apks/SystemWebView.apk, SystemWebViewShell.apk
```
Note: the stock 206 MB prebuilt is a 32+64 multiarch APK. For the vanilla bring-up a 64-only APK is fine (every applet is currently 64-bit). The 32-bit question is a Phase 3 experiment (§9.3).

### 7.3 Integrate into AOSP (MAC workspace, or directly on the builder)
```bash
# back up stock, then swap
cd <aosp-tree>/external/chromium-webview/prebuilt
cp arm64/webview.apk arm64/webview.apk.stock-112
cp <SystemWebView.apk> arm64/webview.apk
```
`Android.bp` needs **no change** (`android_app_import` + `default_dev_cert: true` re-signs at build time). `config_webview_packages.xml` needs **no change** (same package name). Rebuild QSSI per the normal `build.sh` flow — **do not trigger CI**; local/bench builds only, PRs per the trident-tester flow when it's time to land.

**Fast-iteration alternative (before a full image build):** on a userdebug bench unit, `adb root; adb remount`, push the APK over `/product/app/webview/webview.apk` (path per image layout — verify with `pm path com.android.webview`), reboot. If signature verification rejects the push-installed APK, fall back to full image builds — expect some of this friction.

### 7.4 Validate
1. Harness Mode B: all REQUIRED green (FORBIDDEN largely PRESENT — expected).
2. Real map: nav applet cold start → basemap tiles render, `onMapLoaded`/`onFullInit` fire (logcat), search → route → TBT walkthrough.
3. Record `cmd webviewupdate dump-state` showing your version string.

**Exit gate:** self-built vanilla WebView drives the real map on a bench vehicle.

---

## 8. Phase 2 — Compile-time stripping (batched)

**Why batched:** one giant args change gives you an unbisectable failure. Each batch = `gn gen` + build + harness Mode B + real-map smoke. **Rule: any REQUIRED regression ⇒ revert the batch, split it, re-land halves.** Keep one `args.gn` per batch in `gn-history/` beside this document (create during execution) so every state is reproducible.

- **Batch A — size hygiene** (no behavior change): `is_official_build=true`, `symbol_level=0`, `blink_symbol_level=0`, `v8_symbol_level=0`. Expected: large binary shrink, no harness delta.
- **Batch B — dead subsystems**: `enable_pdf=false`, `enable_printing=false`, `enable_paint_preview=false`, `enable_cast_receiver=false`, `enable_media_remoting=false`, `enable_vr=false`, `enable_arcore=false`, `enable_cardboard=false`, `enable_reporting=false`, `enable_mdns=false`. Low risk; some flags may not exist / be default-off at your milestone — GN will error, drop those lines.
- **Batch C — media**: `proprietary_codecs=false`, `media_use_libvpx=false`, `enable_av1_decoder=false`, `enable_dav1d_decoder=false`, `enable_libaom=false`, then the big one `media_use_ffmpeg=false`. **This is the most likely link-breaker** (VERIFY-AT-MILESTONE): if `media_use_ffmpeg=false` fails to link for the webview target, keep ffmpeg with all codec families disabled — 80 % of the win, none of the fight. Harness check: all `canPlayType` rows flip to STRIPPED.
- **Batch D — graphics fallback**: `enable_swiftshader=false`. Pair with runtime `--ignore-gpu-blocklist` (§9.2) so a blocklist entry for the Adreno driver can't strand you with *no* GL at all. Harness check: WebGL still green AND renderer string ≠ SwiftShader (the harness fails this row loudly).
- **Batch E — network**: `enable_websockets=false` (VERIFY-AT-MILESTONE: net-layer GN arg). Harness: WebSocket row flips to STRIPPED. This is the flag that would have killed the speed test — safe by D1.
- **Batch F — locales + ICU (patch work)**:
  - Locales: patch `build/config/locales.gni`, reduce the platform locale list to `["en-US"]` (+ `"hi"` if the HMI ever localizes — decide once, here). Result: `stored-locales/` shrinks from 90+ `.pak` files to 1–2.
  - ICU: build a filtered `icudtl.dat` via ICU's data filter (`third_party/icu` docs, `filters/` JSON — mechanism VERIFY-AT-MILESTONE). Keep: en, hi, root, likely-subtags, timezone data. Harness INFO row "ICU locale trim" should now show French date formatting falling back to root/English.
  - If ICU filtering turns into a rabbit hole, timebox it: ship locale-pak trim only, park ICU (≈10 MB left on the table; note in the tracking doc, move on).

**Exit gate:** harness = all REQUIRED green, Batch B–F FORBIDDEN rows STRIPPED; real map fully functional; APK size recorded (expect ~55–75 MB for 64-bit official build at this point).

---

## 9. Phase 3 — Runtime tuning & measurement

**Why:** most of the *RAM* win is runtime behavior, not binary size.

### 9.1 Measurement harness first
Re-runnable script (commit as `measure.sh` beside this document when built) capturing, for cold-start → ROAMING → TBT (10 min):
- `dumpsys meminfo <nav-applet-package>` + the `sandboxed_process` renderer (PSS, private dirty),
- `top` CPU samples, and one 60 s perfetto trace (`sched`, `gfx`, `memory` categories).
Every experiment below reports against `measurements/baseline.md`. **No flag ships without a number** (house rule: direct evidence, not inference).

### 9.2 Hardcoded command line — patch `android_webview/lib/aw_main_delegate.cc` (`BasicStartupComplete`)
Append switches so no per-app or `/data/local/tmp` config is needed (that file only works on debuggable builds anyway):
```
--disable-features=SpareRendererForSitePerProcess   (+ additions found via field-trial audit)
--disable-blink-features=<WebRTC/WebAudio/Speech/Gamepad/Sensors feature names>
--ignore-gpu-blocklist                              (required by Batch D)
--js-flags=<V8 heap ceiling, set from measured TBT heap high-water +30%>
```
Exact Blink feature names: read `third_party/blink/renderer/platform/runtime_enabled_features.json5` at your milestone and list them in the patch header (VERIFY-AT-MILESTONE). Service workers: patch `AwContentBrowserClient::AllowServiceWorker` to deny (§4.3, D10). Harness Mode B after: WebRTC/SW/WebAudio/speech/gamepad/sensor rows flip to STRIPPED.

### 9.3 Bitness experiment (biggest single RAM lever — measure, then decide)
32-bit renderer heaps run ~25–30 % smaller. Options, measured in this order:
1. Status quo 64-bit (control).
2. Nav applet built with `abiFilters { include("armeabi-v7a") }` + a 32+64 multiarch WebView APK (like stock's layout) → the applet's WebView goes 32-bit end to end.
Decision input: PSS delta vs. any 32-bit GL driver quirks on Adreno (watch for them in the soak). If the win is <20 MB, skip — multiarch complexity isn't free.

### 9.4 Process model
Keep the sandboxed renderer service (D8). Confirm spare-renderer is dead (`ps -A | grep sandboxed` should show exactly one while nav runs). In-process renderer is documented as a **rejected-by-default** option: revisit only if the device is still memory-starved after 9.2/9.3, with a security sign-off.

### 9.5 Stretch (only if CPU numbers demand): compositor frame cap
Map at 30 fps halves compositor CPU on a scooter cluster. Needs a small `cc/` scheduler patch — park unless `top` shows the render thread dominating during TBT.

**Exit gate:** flag set frozen; measured RAM delta vs. baseline published (target: −60…120 MB during active nav across app+renderer; treat as target-to-verify, not a promise); harness fully green except deliberate INFO rows.

---

## 10. Phase 4 — Productionizing

1. Final `args.gn` (Appendix A) into `gn-history/final/`; tag the Chromium checkout (`stripped-webview-M1XX-r1`) in a mirror/fork so the build is reproducible.
2. Build both shipping flavors (per §9.3 decision), replace `prebuilt/arm64/webview.apk` (and `arm/` if multiarch path chosen). Keep `webview.apk.stock-112` backups until one full release cycle passes.
3. Keep a scripted build recipe beside this document (`build-webview.sh`: gn gen + autoninja + output copy), since AOSP will not rebuild this for you.
4. Full QSSI + merge build; OTA delta check (expect the image to **shrink** by ~130–150 MB).
5. Land via PR to the agreed branches per the internal builder-repo policy (read the latest release branch; PR to the designated owners). **No CI trigger from automation** — human triggers per build policy.
6. CTS note: modified WebView will fail some `cts-webkit` cases (by design — features removed). Record the waiver rationale now; the device isn't GMS-certified (no GMS is *why* Maps JS is used), so this is documentation, not a blocker.

**Exit gate:** clean image build containing the stripped WebView, flashed on a bench unit, harness Mode B green, map smoke-test green.

---

## 11. Phase 5 — Regression, soak, canary

### 11.1 Nav regression matrix (full pass, on-vehicle)
- All 22 bridge callbacks observed (instrument via logcat markers): `onMapLoaded, onDroppedPin, onPinLocationChanged, onNavStatusLogsToCloud, onDestinationSet, saveState, updateDistanceFromSnap, onTurnByTurnInstructions, addFavouriteLocations, hideRouteCard, showRecenter, hideRecenter, onSearchComplete, onDistancesCalculated, onReroute, onMobileLocationLoad, onLatLngCalculated, onNavigationInfoChanged, onMarkerClicked, onPolylineClicked, getChargingPoints, onFullInit` (+ `snapObj`).
- Theme switch dark↔light (cloud map style path), `mapConfigs`/`styleTables` interception, gstatic-rewrite path toggled on, airplane-mode/flaky-network cache behavior, `forceReloadMapOnError` recovery path, destination-reached flow, traffic layer on/off.
- Dropped consumers behave as decided (feature removed/greyed, not white-screened).
- Harness Mode C green inside the real applet.
- 48–72 h soak on a bench test vehicle: watch for renderer OOM kills (`logcat -b crash`), GL driver errors, memory creep in `measure.sh` samples every 6 h.

### 11.2 Standing canary (survives the project)
Weekly bench job: load the real map (pinned Maps JS channel) on the stripped build + run the harness; alert on any REQUIRED regression or map-boot failure. **Why:** Google updates Maps JS server-side even on the quarterly channel; this is the tripwire that catches it before the fleet does.

---

## 12. Risks & mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Maps JS drops support for our frozen engine version | Certain, eventually | Map breaks fleet-wide | D3 (start current), D4 (pin channel), §14 quarterly rebase, §11.2 canary |
| `media_use_ffmpeg=false` link failure | Medium | Batch C stalls | Documented fallback: keep ffmpeg, zero codecs |
| Adreno driver lands on GPU blocklist → no SwiftShader fallback → blank map | Low | Severe | `--ignore-gpu-blocklist` hardcoded (§9.2); harness WebGL row is the tripwire |
| ICU filtering rabbit hole | Medium | Schedule slip | Timebox, park option (§8 F) |
| A "harmless" strip breaks a Maps JS internal (e.g. it starts requiring WASM/WebCodecs) | Low–Medium | Map degrades post-ship | D6 keeps WASM; canary; quarterly rebase re-runs harness against latest Maps JS |
| Push-install signature friction during iteration | Medium | Slow loop | §7.3 fallback to image builds is budgeted |
| Security posture of frozen engine between rebases | Medium | CVE exposure | Attack surface massively reduced (one Google origin + local assets); recommend adding a strict `shouldOverrideUrlLoading` allowlist in the nav applet (separate small ticket); quarterly rebase is the real patch cadence |
| Dropped consumers resurface as requirements | Known unknown | Scope reopen | D1 recorded here + in AGENT_HANDOFF; any widening reopens §4 explicitly |

---

## 13. Staffing & sequencing

Phases execute strictly in order — each exit gate green before the next phase starts — with one parallelization opportunity: with two engineers, Phase 2 (strip batches) and Phase 3 (runtime tuning) can run concurrently on separate bench units once Phase 1's vanilla build is proven.

Hard dependencies:
- Phase 0 is gated on builder hardware and dropped-consumer owner sign-offs.
- Phase 1 (vanilla bring-up) gates everything downstream.
- Phases 2 **and** 3 both gate Phase 4.

Ongoing: the **quarterly rebase** (§14) is a standing engineering commitment, not a one-time cost. If that standing cost is rejected, the fallback "lite" project is: repack the stock prebuilt (locale strip only) + §9.2 runtime flags — a meaningful fraction of the win for a small fraction of the effort and near-zero maintenance.

## 14. Quarterly rebase runbook (steady state)

1. New stable milestone from chromiumdash → `git checkout tags/…`, `gclient sync`.
2. Re-apply the patch stack (Appendix B — keep as `git format-patch` series in `webview-strip/patches/`). Expect small conflicts in `aw_main_delegate.cc` and `locales.gni`.
3. `gn gen` with the final args — GN errors identify renamed/removed args; resolve against milestone release notes, update Appendix A.
4. Build, harness Mode B, real-map smoke, 24 h soak, ship through the normal release train.
5. Re-verify Blink feature names in the `--disable-blink-features` list against the new `runtime_enabled_features.json5`.

---

## Appendix A — Target final `args.gn` (64-bit flavor)

```gn
# Stripped WebView — target end-state. Batches land incrementally (§8).
# Any arg GN rejects at a given milestone: remove it and record in gn-history.
target_os = "android"
target_cpu = "arm64"
is_debug = false
is_official_build = true            # needs checkout_pgo_profiles=True in .gclient
symbol_level = 0
blink_symbol_level = 0
v8_symbol_level = 0
system_webview_package_name = "com.android.webview"

# Batch B — dead subsystems
enable_pdf = false
enable_printing = false
enable_paint_preview = false
enable_cast_receiver = false
enable_media_remoting = false
enable_vr = false
enable_arcore = false
enable_cardboard = false
enable_reporting = false
enable_mdns = false

# Batch C — media
proprietary_codecs = false
media_use_libvpx = false
enable_av1_decoder = false
enable_dav1d_decoder = false
enable_libaom = false
media_use_ffmpeg = false            # fallback: delete this line, keep codec lines above

# Batch D — graphics fallback
enable_swiftshader = false          # pairs with runtime --ignore-gpu-blocklist

# Batch E — network
enable_websockets = false

# Deliberately ABSENT (see D5–D7):
#   v8_enable_webassembly  — WASM stays
#   anything touching JIT  — JIT stays
#   v8_enable_i18n_support — Intl stays (ICU trimmed via data filter instead)
```

## Appendix B — Source patch stack (maintained as format-patch series)

| # | File | Change | Phase |
|---|---|---|---|
| 1 | `build/config/locales.gni` | locale list → en-US (+hi reserve) | 2F |
| 2 | `third_party/icu` data filter config | en+hi+root ICU data | 2F |
| 3 | `android_webview/lib/aw_main_delegate.cc` | hardcoded switch list (§9.2) | 3 |
| 4 | `android_webview/browser/aw_content_browser_client.{h,cc}` | `AllowServiceWorker` → deny | 3 |
| 5 | (stretch) `cc/scheduler` | 30 fps frame cap | 3, only if measured |

## Appendix C — Quick reference

```bash
# What WebView is the device running?
adb shell cmd webviewupdate dump-state | head -20
# Where is the APK installed?
adb shell pm path com.android.webview
# Run the harness against the device (from the test folder beside this document):
python3 -m http.server 8000 &  &&  adb reverse tcp:8000 tcp:8000
adb shell am start -n org.chromium.webview_shell/.WebViewBrowserActivity \
    -a android.intent.action.VIEW -d "http://localhost:8000/index.html"
adb logcat -d | grep -o 'WEBVIEW_STRIP_TEST_RESULT=.*'
# Nav memory snapshot:
adb shell dumpsys meminfo <nav-applet-package>
# Stock prebuilt location in the AOSP tree (backups live beside it):
external/chromium-webview/prebuilt/<arch>/webview.apk
```
