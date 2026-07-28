# webview-strip — Stripped Chromium WebView for the Nav Applet

Custom-built, feature-stripped Chromium `system_webview_apk` to replace the stock
206 MB prebuilt on the vehicle dashboard — less RAM, less CPU, ~140 MB smaller OTA.
The Nav applet is the **only** supported consumer: it renders Google Maps via the
Maps **JavaScript** API inside a WebView (fixed by the Google agreement — the
regular Maps SDK is not an option), so the engine must remain a real Chromium.

**Status: PLANNING COMPLETE — no implementation started.**
Scope decision: all other WebView consumers (samwise speed test,
Road Rash WebView build, legacy jagermeister maps) are **dropped**, not supported.

## What's in this folder

| Path | What it is |
|---|---|
| [`WEBVIEW_STRIP_PLAN.md`](WEBVIEW_STRIP_PLAN.md) | **Start here.** Full engineering runbook: decision record (D1–D10), the frozen keep/strip browser contract (§4), phase-by-phase commands with exit gates (§6–§11), risks, staffing/sequencing, quarterly-rebase procedure, final `args.gn` + patch-stack appendices. |
| [`BUILD.md`](BUILD.md) | How to actually produce the APK: host requirements, depot_tools/`fetch android` setup, milestone checkout, `gn gen` + `autoninja`, APK verification (`aapt`, `supersize`), device install and re-signing, AOSP prebuilt swap, iteration loop, troubleshooting. |
| [`test/index.html`](test/index.html) + [`test/index.js`](test/index.js) | **WVST** — the browser-contract verification harness. 19 REQUIRED probes (must work for the map) + 20 FORBIDDEN probes (must be stripped/inert) + INFO rows. Run it against every build; the goal is the green "STRIPPED & NAV-READY" banner. |

Directories created during execution (don't exist yet): `gn-history/` (one `args.gn`
per strip batch), `patches/` (git format-patch series), `measurements/` (baseline +
per-experiment RAM/CPU numbers), `build-webview.sh` (scripted gn gen + autoninja).

## Quick start — run the harness

Serve over HTTP. **Never open via `file://`** — cookie/storage/worker probes give
false failures there.

**Desktop baseline (calibration):**
```bash
cd test
python3 -m http.server 8000
# open http://localhost:8000/ in Chrome
```
Expected on any stock browser: all REQUIRED **PASS**, most FORBIDDEN **PRESENT**
(red). That is correct — it proves the probes work and shows what stripping will
remove. Verified on stock Chromium 148: 19/19 REQUIRED pass, 20/20
FORBIDDEN detected. A REQUIRED failure on stock desktop Chrome means a harness
bug — fix the harness before trusting it against device builds.

**Against a WebView build on the vehicle/bench:**
```bash
# one-time: build+install the WebView Shell browser from the same Chromium checkout
autoninja -C out/StrippedWebView system_webview_shell_apk
adb install -r out/StrippedWebView/apks/SystemWebViewShell.apk

cd test && python3 -m http.server 8000 &
adb reverse tcp:8000 tcp:8000
adb shell am start -n org.chromium.webview_shell/.WebViewBrowserActivity \
    -a android.intent.action.VIEW -d "http://localhost:8000/index.html"
adb logcat -d | grep -o 'WEBVIEW_STRIP_TEST_RESULT=.*'   # machine-readable verdict
```

**Reading the verdict** (also in `document.title`, e.g. `WVST R-0 F-3`):
- ✅ `STRIPPED & NAV-READY` — ship-shape: contract fully met.
- ⚠️ `NAV-READY, STRIP INCOMPLETE` — map-safe, N forbidden features still present.
- ❌ `NOT NAV-READY` — a required feature is broken; **revert the last strip batch**.

Harness-green is necessary, not sufficient: it checks the platform contract, not
Google's servers. The real map booting (bridge callbacks, tiles) is the product
check — see plan §11.

## Key facts

- Stock prebuilt: `external/chromium-webview/prebuilt/arm64/webview.apk` in the AOSP
  (QSSI.13) tree = Chromium **112.0.5615.101**, 206 MB. Plan rebases to current stable, not 112.
- Integration is a drop-in APK swap: `Android.bp` (`android_app_import`,
  `default_dev_cert: true` → AOSP re-signs) and `config_webview_packages.xml`
  (package `com.android.webview`) need **no changes**.
- Hard prerequisite: Linux x86_64 builder (16+ cores, 64 GB RAM, 250 GB SSD).
  Macs cannot build Android Chromium.
- Standing cost after shipping: a quarterly Chromium rebase — plan §14.
- Never trigger CI; land via PR per the internal builder-repo policy.
