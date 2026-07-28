# Building the WebView APK

How to go from a bare Linux machine to a `webview.apk` sitting in the AOSP tree.

This is the mechanical companion to [`WEBVIEW_STRIP_PLAN.md`](WEBVIEW_STRIP_PLAN.md):
the plan says *what* to strip and *why*; this document says *how to produce the
binary*. Read §1–§4 of the plan first if you haven't — the strip decisions are
recorded there, not here.

Conventions: `HOST$` = the Linux build machine, `ADB$` = a shell on the device.
Steps marked **VERIFY-AT-MILESTONE** depend on the Chromium version you check out
— confirm them against the actual source tree rather than trusting this doc.

---

## 1. What this produces

One file: **`SystemWebView.apk`**, package `com.android.webview`. That single APK
is the entire deliverable — it replaces `external/chromium-webview/prebuilt/<arch>/webview.apk`
in the AOSP tree and nothing else changes (no `Android.bp` edit, no framework
config edit; see §9).

A second, optional target is worth building alongside it: **`SystemWebViewShell.apk`**,
a minimal browser app that renders with whatever system WebView is installed. It
is how you run the verification harness in [`test/`](test/) against your build.
It is a test tool and never ships.

The Chromium source checkout (tens of GB) stays on the build machine permanently.
It is not an input to the AOSP build and does not belong in this repository.

---

## 2. Host requirements

Building Android Chromium is only supported on **Linux x86_64**. macOS cannot
produce Android WebView binaries — this is a hard constraint, not a preference.

| Resource | Minimum | Comfortable |
|---|---|---|
| CPU | 16 cores | 32–64 cores |
| RAM | 32 GB | 64 GB (linking is the memory-hungry step) |
| Disk | 150 GB free SSD | 250 GB+ (checkout + multiple `out/` dirs) |
| OS | Debian/Ubuntu-family (what `install-build-deps` supports) | current Ubuntu LTS |
| Network | unrestricted access to `chromium.googlesource.com` and Google Storage | |

On a non-Debian distro, run the build inside a Debian/Ubuntu container and bind-mount
the checkout — fighting `install-build-deps` on an unsupported distro is not worth
the time.

---

## 3. One-time setup

### 3.1 depot_tools
```bash
HOST$ git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git ~/depot_tools
HOST$ echo 'export PATH="$HOME/depot_tools:$PATH"' >> ~/.bashrc && source ~/.bashrc
```

### 3.2 Fetch the source
```bash
HOST$ mkdir ~/chromium && cd ~/chromium
HOST$ fetch --nohooks android      # writes .gclient with target_os = ['android']
```
`fetch android` (not `fetch chromium`) is what sets the Android target OS. Getting
this wrong means no Android build targets exist later.

### 3.3 Enable PGO profiles (needed for `is_official_build`)
Edit `~/chromium/.gclient` and add to the solution's `custom_vars`:
```python
"custom_vars": { "checkout_pgo_profiles": True },
```
**VERIFY-AT-MILESTONE:** if Android WebView PGO profiles aren't published for your
milestone, drop `is_official_build=true` from the args in §5 and use
`is_debug=false` + `symbol_level=0` instead. Smaller size win, everything else works.

### 3.4 Pick and check out a milestone
Choose the current stable Android milestone from
<https://chromiumdash.appspot.com/releases?platform=Android>, then:
```bash
HOST$ cd ~/chromium/src
HOST$ git fetch --tags
HOST$ git checkout tags/<MAJOR>.0.<BUILD>.<PATCH>     # e.g. tags/141.0.7390.54
HOST$ gclient sync -D --with_branch_heads --with_tags
```
Always build a **tagged release**, never `main`. Record the exact tag — §11.

### 3.5 System dependencies and hooks
```bash
HOST$ build/install-build-deps.sh --android    # newer trees: build/install-build-deps.py --android
HOST$ gclient runhooks
```

---

## 4. Confirm the targets exist

Before configuring, see what WebView targets your milestone actually offers:
```bash
HOST$ gn gen out/Probe --args='target_os="android" target_cpu="arm64"'
HOST$ gn ls out/Probe | grep -i webview_apk
```
Expect `//android_webview:system_webview_apk` plus variants. **VERIFY-AT-MILESTONE:**
recent trees also expose `system_webview_64_32_apk` (a single APK carrying both
64-bit and 32-bit libraries — this is what the 206 MB stock prebuilt is) and
`trichrome_webview_*` variants. Trichrome splits the browser into shared modules
and is **not** what you want for a standalone AOSP prebuilt; stick to
`system_webview_apk` or `system_webview_64_32_apk`.

---

## 5. Configure the build

### 5.1 Vanilla (build this first — plan §7)
The point of the vanilla build is to prove the toolchain, signing, and device
integration work *before* any stripping is layered on. Do not skip it.

```bash
HOST$ gn gen out/Vanilla64 --args='
  target_os = "android"
  target_cpu = "arm64"
  is_debug = false
  symbol_level = 1
  system_webview_package_name = "com.android.webview"
'
```

### 5.2 Stripped
Use the full argument set from **Appendix A of the plan**. Land it in batches
(plan §8) rather than all at once — one giant args change produces an
unbisectable failure. Each batch gets its own output directory or a recorded
`args.gn` copy so any state can be reproduced:

```bash
HOST$ gn gen out/Stripped64 --args='<paste the batch args>'
HOST$ cp out/Stripped64/args.gn gn-history/batch-<X>-args.gn
```

Useful while iterating:
```bash
HOST$ gn args out/Stripped64 --list           # every arg, current + default value
HOST$ gn args out/Stripped64 --list=<arg>     # does this arg exist here?
```
GN **fails loudly on unknown arguments**. That is the intended safety net: if an
arg was renamed or removed in your milestone, `gn gen` errors instead of silently
ignoring it. Delete the offending line, note it in `gn-history/`, and move on.

---

## 6. Build

```bash
HOST$ autoninja -C out/Stripped64 system_webview_apk
HOST$ autoninja -C out/Stripped64 system_webview_shell_apk    # harness host, optional
```
`autoninja` picks the job count for you. If linking gets OOM-killed, cap it:
`autoninja -j 8 -C out/Stripped64 system_webview_apk`.

The first build takes hours. Incremental builds after a GN arg change are far
shorter — most arg changes do not trigger a full rebuild.

**Outputs:**
```
out/Stripped64/apks/SystemWebView.apk        ← the deliverable
out/Stripped64/apks/SystemWebViewShell.apk   ← test browser
```

---

## 7. Verify the APK before it goes anywhere

```bash
HOST$ aapt dump badging out/Stripped64/apks/SystemWebView.apk | head -3
```
Confirm: `package: name='com.android.webview'` and the `versionName` matches the
tag you checked out. A different package name means the framework will not
recognise it as a WebView provider (§9).

Size and contents — this is where you see the strip working:
```bash
HOST$ ls -lh out/Stripped64/apks/SystemWebView.apk
HOST$ unzip -l out/Stripped64/apks/SystemWebView.apk | grep -c 'stored-locales/'   # locale paks
HOST$ unzip -l out/Stripped64/apks/SystemWebView.apk | grep -E 'lib/|\.bin|\.pak' | head
```
After the locale batch this count should drop from 90-plus to one or two. For a
proper attribution of *where* the bytes went, use Chromium's size tooling:
```bash
HOST$ tools/binary_size/supersize archive stripped.size --f out/Stripped64/apks/SystemWebView.apk
HOST$ tools/binary_size/supersize diff vanilla.size stripped.size
```
That diff is the artifact worth pasting into the tracking doc — it proves which
strip produced which saving, rather than asserting it.

---

## 8. Install on a device for testing

Two different jobs, two different methods.

### 8.1 Running the harness (no system replacement needed)
The shell browser installs like any normal app and renders with whatever system
WebView is present:
```bash
HOST$ adb install -r out/Stripped64/apks/SystemWebViewShell.apk
```
Then follow plan §5.2 Mode B to point it at the harness in [`test/`](test/).

### 8.2 Replacing the system WebView on a userdebug unit
The stock APK is re-signed by the AOSP build with the platform development
certificate; your locally built APK is signed with Chromium's key. Re-sign it to
match before pushing, or the package manager may reject it:

```bash
HOST$ zipalign -p -f 4 out/Stripped64/apks/SystemWebView.apk aligned.apk
HOST$ apksigner sign \
        --key  <aosp-tree>/build/target/product/security/testkey.pk8 \
        --cert <aosp-tree>/build/target/product/security/testkey.x509.pem \
        --out  webview-resigned.apk  aligned.apk
```
Use whichever key the tree's `PRODUCT_DEFAULT_DEV_CERTIFICATE` points at — `testkey`
is the default when that variable is unset.

```bash
ADB$  pm path com.android.webview          # find the exact install path first
HOST$ adb root && adb remount
HOST$ adb push webview-resigned.apk <path-from-pm-path>
HOST$ adb reboot
ADB$  cmd webviewupdate dump-state         # confirm your version is the active provider
```
If the device still refuses it, stop fighting the push route and go through a full
image build (§9) — that path always works and the plan budgets for this friction.

---

## 9. Integrate into the AOSP tree

```bash
HOST$ cd <aosp-tree>/external/chromium-webview/prebuilt
HOST$ cp arm64/webview.apk arm64/webview.apk.stock          # keep the backup
HOST$ cp <path-to>/SystemWebView.apk arm64/webview.apk
```

Deliberately **no other edits**:
- `external/chromium-webview/Android.bp` — the `android_app_import` module already
  declares `default_dev_cert: true`, so the AOSP build re-signs the APK itself.
  Use the *unsigned-by-you* Chromium output here; the §8.2 re-signing is only for
  direct device pushes.
- `frameworks/base/core/res/res/xml/config_webview_packages.xml` — keyed on the
  package name `com.android.webview`, which you preserved. Confirm the entry
  carries no signature constraint; if it does, the APK must be signed to match.

Then build the system image through the normal vendor flow and flash. Do not
trigger CI from automation — human triggers only, per the build policy.

---

## 10. The iteration loop

Once set up, each strip experiment is:

```bash
HOST$ gn gen out/Stripped64 --args='<args + next batch>'
HOST$ autoninja -C out/Stripped64 system_webview_apk system_webview_shell_apk
HOST$ adb install -r out/Stripped64/apks/SystemWebViewShell.apk
        # push/flash the WebView itself per §8.2 or §9
        # run the harness (plan §5.2 Mode B) → then the real map
HOST$ cp out/Stripped64/args.gn gn-history/batch-<X>-args.gn
```

**The rule that keeps this tractable:** if any REQUIRED harness probe regresses,
revert that batch, split it in half, and re-land the halves separately. Never
carry a broken batch forward "to fix later".

---

## 11. Reproducibility

The build is only as valuable as your ability to rebuild it. For every shipped
binary, record:

1. **The exact Chromium tag** checked out (§3.4) — tag it in a mirror or fork as
   `stripped-webview-M<NN>-r<N>` so it survives upstream branch pruning.
2. **The exact `args.gn`**, committed under `gn-history/`.
3. **The patch stack** (plan Appendix B) as a `git format-patch` series under
   `patches/` — the source edits GN args cannot express.
4. **The `supersize` archive** (§7) as the size baseline for the next rebase.

Without all four, the next quarterly rebase (plan §14) starts from archaeology
instead of from a known-good configuration.

---

## 12. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `Unknown build argument` from `gn gen` | Arg renamed or removed in this milestone. Check with `gn args <dir> --list=<arg>`, delete the line, record it. Working as intended. |
| No `system_webview_apk` target | `fetch chromium` was used instead of `fetch android`, or `target_os="android"` is missing from the args. |
| `install-build-deps` refuses to run | Unsupported distro — build inside a Debian/Ubuntu container. |
| Link step OOM-killed | Cap parallelism: `autoninja -j 8`. Linking is the memory peak, not compiling. |
| `is_official_build` fails on missing profiles | `checkout_pgo_profiles` not set (§3.3), or profiles unavailable for the milestone — fall back to `is_debug=false`. |
| Pushed APK rejected on device | Signature mismatch — re-sign per §8.2, or go through a full image build. |
| Map blank, harness WebGL row reports a software renderer | SwiftShader stripped while the GPU is blocklisted. Ensure `--ignore-gpu-blocklist` is in the hardcoded switch list (plan §9.2). |
| Harness REQUIRED probe fails right after a batch | That batch stripped something the map needs. Revert, split, re-land — §10. |
