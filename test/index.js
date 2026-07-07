/*
 * WVST — WebView Strip Test harness.
 * Companion to WEBVIEW_STRIP_PLAN.md (§4 contract, §5 usage).
 *
 * REQUIRED  : Nav applet needs it → row must PASS.
 * FORBIDDEN : strip target → row must show STRIPPED (absent OR inert).
 * INFO      : recorded, no verdict.
 *
 * Serve over HTTP (never file://) — cookie/storage/worker probes are unreliable on file://.
 * Calibrate on stock desktop Chrome first (plan §5.2 Mode A): all REQUIRED must pass there,
 * FORBIDDEN mostly PRESENT. A REQUIRED failure on stock Chrome = harness bug, fix here first.
 *
 * Outputs: on-screen table • document.title ("WVST OK 24R/21F" / "WVST R-1 F-3")
 *          • console line "WEBVIEW_STRIP_TEST_RESULT={json}" (scrape via adb logcat)
 *          • window.Android.onTestComplete(json) if such a bridge exists (guarded).
 */
'use strict';

var HARNESS_VERSION = '1.0.0';
var PROBE_TIMEOUT_MS = 3000;

/* ---------------------------------------------------------------- utils */

function withTimeout(promise, ms, label) {
  return new Promise(function (resolve) {
    var done = false;
    var t = setTimeout(function () {
      if (!done) { done = true; resolve({ ok: false, detail: label + ' timed out after ' + ms + 'ms' }); }
    }, ms);
    Promise.resolve(promise).then(function (r) {
      if (!done) { done = true; clearTimeout(t); resolve(r); }
    }, function (e) {
      if (!done) { done = true; clearTimeout(t); resolve({ ok: false, detail: 'threw: ' + (e && e.message || e) }); }
    });
  });
}

function loadImage(src, expectW) {
  return new Promise(function (resolve) {
    var img = new Image();
    img.onload = function () {
      var ok = !expectW || img.naturalWidth === expectW;
      resolve({ ok: ok, detail: ok ? 'decoded ' + img.naturalWidth + 'x' + img.naturalHeight
                                    : 'decoded but wrong size ' + img.naturalWidth + 'x' + img.naturalHeight });
    };
    img.onerror = function () { resolve({ ok: false, detail: 'decode failed' }); };
    img.src = src;
  });
}

/* Encode a tiny canvas to `mime`, verify the browser really produced that mime
 * (toDataURL silently falls back to PNG when the encoder is missing), then decode
 * it back through <img>. Tests the codec end to end with zero embedded binary
 * assets that could themselves be corrupt. */
function canvasCodecRoundtrip(mime) {
  try {
    var c = document.createElement('canvas');
    c.width = 4; c.height = 4;
    var ctx = c.getContext('2d');
    if (!ctx) return Promise.resolve({ ok: false, detail: 'no 2d context' });
    ctx.fillStyle = '#ff0000'; ctx.fillRect(0, 0, 4, 4);
    var url = c.toDataURL(mime, 0.9);
    if (url.indexOf('data:' + mime) !== 0) {
      return Promise.resolve({ ok: false, detail: 'encoder fell back to ' + url.slice(5, url.indexOf(';')) + ' — ' + mime + ' unsupported' });
    }
    return loadImage(url, 4);
  } catch (e) {
    return Promise.resolve({ ok: false, detail: 'threw: ' + e.message });
  }
}

/* ------------------------------------------------------------ probe list */

var VIDEO_CODECS = [
  'video/mp4; codecs="avc1.42E01E"',
  'video/webm; codecs="vp8"',
  'video/webm; codecs="vp9"',
  'video/mp4; codecs="av01.0.05M.08"',
  'application/vnd.apple.mpegurl'
];
var AUDIO_CODECS = [
  'audio/mpeg',
  'audio/mp4; codecs="mp4a.40.2"',
  'audio/webm; codecs="opus"',
  'audio/ogg; codecs="vorbis"'
];

var probes = [];
function P(cat, id, why, fn) { probes.push({ cat: cat, id: id, why: why, fn: fn }); }

/* ============================== REQUIRED ============================== */

P('required', 'js_core', 'index.js uses atob/DOMParser; Maps JS needs modern JS runtime', function () {
  var fails = [];
  if (btoa(String.fromCharCode(72, 105)) !== 'SGk=' || atob('SGk=') !== 'Hi') fails.push('atob/btoa');
  var doc = new DOMParser().parseFromString('<a><b/></a>', 'text/xml');
  if (!doc || doc.getElementsByTagName('b').length !== 1) fails.push('DOMParser');
  if (typeof TextEncoder === 'undefined' || new TextEncoder().encode('x')[0] !== 120) fails.push('TextEncoder');
  if (!(typeof performance !== 'undefined' && performance.now() >= 0)) fails.push('performance.now');
  if (typeof devicePixelRatio !== 'number') fails.push('devicePixelRatio');
  if (typeof Promise === 'undefined' || typeof JSON === 'undefined') fails.push('Promise/JSON');
  return { ok: fails.length === 0, detail: fails.length ? 'broken: ' + fails.join(', ') : 'atob/btoa, DOMParser, TextEncoder, performance, dPR=' + devicePixelRatio };
});

P('required', 'raf', 'index.js drives animation with requestAnimationFrame', function () {
  return new Promise(function (resolve) {
    if (typeof requestAnimationFrame !== 'function') { resolve({ ok: false, detail: 'rAF missing' }); return; }
    var id = requestAnimationFrame(function (ts) { resolve({ ok: true, detail: 'frame ts=' + Math.round(ts) }); });
    // Browsers withhold frames from hidden tabs — don't fail the engine for that.
    setTimeout(function () {
      cancelAnimationFrame(id);
      if (document.hidden) resolve({ ok: true, detail: 'API present; frame withheld (page hidden) — rerun visible for the full check' });
      else resolve({ ok: false, detail: 'no frame delivered in 2.5s while visible' });
    }, 2500);
  });
});

P('required', 'canvas2d', 'Maps JS raster paths and marker compositing', function () {
  var c = document.createElement('canvas');
  c.width = 2; c.height = 2;
  var ctx = c.getContext('2d');
  if (!ctx) return { ok: false, detail: 'no 2d context' };
  ctx.fillStyle = '#ff0000'; ctx.fillRect(0, 0, 2, 2);
  var px = ctx.getImageData(0, 0, 1, 1).data;
  var ok = px[0] === 255 && px[1] === 0 && px[2] === 0;
  return { ok: ok, detail: ok ? 'draw+readback OK' : 'readback got [' + px[0] + ',' + px[1] + ',' + px[2] + ']' };
});

function webglProbe(kind) {
  var c = document.createElement('canvas');
  c.width = 2; c.height = 2;
  var gl = kind === 'webgl2' ? c.getContext('webgl2')
                             : (c.getContext('webgl') || c.getContext('experimental-webgl'));
  if (!gl) return { gl: null };
  gl.clearColor(1, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  var px = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  var dbg = gl.getExtension('WEBGL_debug_renderer_info');
  var renderer = '';
  try { renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); } catch (e) {}
  return { gl: gl, rendered: px[0] === 255 && px[1] === 0, renderer: String(renderer) };
}
var gpuRendererString = '';

P('required', 'webgl1_hardware', 'Vector basemap renders via WebGL; MUST be a real GPU (SwiftShader is stripped)', function () {
  var r = webglProbe('webgl1');
  if (!r.gl) return { ok: false, detail: 'no WebGL1 context' };
  gpuRendererString = r.renderer || gpuRendererString;
  if (!r.rendered) return { ok: false, detail: 'context up but clear+readPixels failed' };
  if (/swiftshader|llvmpipe|software/i.test(r.renderer)) {
    return { ok: false, detail: 'SOFTWARE renderer in use: "' + r.renderer + '" — SwiftShader present or GPU blocked (plan §8 batch D / §9.2)' };
  }
  return { ok: true, detail: 'renders on "' + (r.renderer || 'unnamed GPU') + '"' };
});

P('required', 'webgl2', 'Maps JS vector pipeline uses WebGL2 where available', function () {
  var r = webglProbe('webgl2');
  if (!r.gl) return { ok: false, detail: 'no WebGL2 context' };
  return { ok: r.rendered, detail: r.rendered ? 'renders' : 'context up but readback failed' };
});

P('required', 'xhr', 'nav index.js uses XMLHttpRequest directly', function () {
  return new Promise(function (resolve) {
    var x = new XMLHttpRequest();
    x.open('GET', 'index.js?wvst=' + Date.now());
    x.onload = function () { resolve({ ok: x.status === 200, detail: 'same-origin GET status ' + x.status }); };
    x.onerror = function () { resolve({ ok: false, detail: 'network error (serve over http, not file://)' }); };
    x.send();
  });
});

P('required', 'fetch', 'Maps JS uses fetch internally', function () {
  if (typeof fetch !== 'function') return { ok: false, detail: 'fetch missing' };
  return fetch('index.js?wvstf=' + Date.now(), { cache: 'no-store' })
    .then(function (r) { return { ok: r.ok, detail: 'same-origin fetch status ' + r.status }; });
});

P('required', 'cookies', 'nav index.js reads/writes document.cookie; Google endpoints set cookies', function () {
  var v = 'wvst' + Date.now();
  document.cookie = 'wvst=' + v + '; path=/';
  var ok = document.cookie.indexOf('wvst=' + v) !== -1;
  document.cookie = 'wvst=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
  return { ok: ok, detail: ok ? 'roundtrip OK' : 'write not readable (file:// or cookies disabled?)' };
});

P('required', 'localstorage', 'domStorageEnabled=true in MapWebView.kt; Maps JS uses it', function () {
  localStorage.setItem('wvst', 'v1');
  var ok = localStorage.getItem('wvst') === 'v1';
  localStorage.removeItem('wvst');
  return { ok: ok, detail: ok ? 'roundtrip OK' : 'roundtrip failed' };
});

P('required', 'sessionstorage', 'same storage bucket as localStorage', function () {
  sessionStorage.setItem('wvst', 'v1');
  var ok = sessionStorage.getItem('wvst') === 'v1';
  sessionStorage.removeItem('wvst');
  return { ok: ok, detail: ok ? 'roundtrip OK' : 'roundtrip failed' };
});

P('required', 'indexeddb', 'kept per plan D-table (Google libs use it opportunistically)', function () {
  return new Promise(function (resolve) {
    if (!('indexedDB' in window)) { resolve({ ok: false, detail: 'indexedDB missing' }); return; }
    var req = indexedDB.open('wvst-db', 1);
    req.onsuccess = function () { req.result.close(); indexedDB.deleteDatabase('wvst-db'); resolve({ ok: true, detail: 'open/close OK' }); };
    req.onerror = function () { resolve({ ok: false, detail: 'open failed: ' + (req.error && req.error.name) }); };
  });
});

P('required', 'intl_en', 'Maps JS uses Intl; English data must survive the ICU trim (plan D7)', function () {
  var n = new Intl.NumberFormat('en-IN').format(1234567.89);
  var m = new Intl.DateTimeFormat('en', { month: 'long' }).format(new Date(2026, 6, 1));
  var ok = n.indexOf(',') !== -1 && m === 'July';
  return { ok: ok, detail: 'en-IN 1234567.89 → "' + n + '", month → "' + m + '"' };
});

P('required', 'img_png', 'map tiles / marker assets', function () { return canvasCodecRoundtrip('image/png'); });
P('required', 'img_jpeg', 'satellite/raster tiles are JPEG', function () { return canvasCodecRoundtrip('image/jpeg'); });
P('required', 'img_webp', 'Google serves map tiles as WebP', function () { return canvasCodecRoundtrip('image/webp'); });

P('required', 'img_svg', 'the nav applet\'s bundled marker assets are SVG', function () {
  var svg = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#f00"/></svg>');
  return loadImage(svg, 4);
});

P('required', 'workers', 'Maps JS vector pipeline may spawn dedicated workers', function () {
  return new Promise(function (resolve) {
    if (typeof Worker === 'undefined') { resolve({ ok: false, detail: 'Worker missing' }); return; }
    var blob = new Blob(['onmessage=function(e){postMessage(e.data+1)}'], { type: 'text/javascript' });
    var url = URL.createObjectURL(blob);
    var w = new Worker(url);
    w.onmessage = function (e) { w.terminate(); URL.revokeObjectURL(url); resolve({ ok: e.data === 42, detail: 'echo ' + e.data }); };
    w.onerror = function (e) { w.terminate(); URL.revokeObjectURL(url); resolve({ ok: false, detail: 'worker error: ' + (e.message || 'unknown') }); };
    w.postMessage(41);
  });
});

P('required', 'history_api', 'Maps JS touches the History API', function () {
  var href = location.href;
  history.pushState({ wvst: 1 }, '', location.pathname + '?wvst=1');
  var moved = /wvst=1/.test(location.href);
  history.replaceState(null, '', href);
  return { ok: moved, detail: moved ? 'pushState/replaceState OK' : 'pushState had no effect' };
});

P('required', 'geolocation_api', 'setGeolocationEnabled(true) in MapWebView.kt; navigator.geolocation used in index.js', function () {
  if (!('geolocation' in navigator)) return { ok: false, detail: 'navigator.geolocation missing' };
  // Presence is the contract; a position needs app-side permission plumbing — attempt is informational.
  return new Promise(function (resolve) {
    var settled = false;
    function done(detail) { if (!settled) { settled = true; resolve({ ok: true, detail: detail }); } }
    try {
      navigator.geolocation.getCurrentPosition(
        function () { done('API present; got a position'); },
        function (err) { done('API present; request denied/unavailable (code ' + err.code + ') — fine outside the applet'); },
        { timeout: 1200, maximumAge: 600000 });
    } catch (e) { done('API present; call threw (' + e.message + ')'); }
    setTimeout(function () { done('API present; no callback in 1.5s — fine outside the applet'); }, 1500);
  });
});

/* ============================== FORBIDDEN ============================== */
/* fn returns ok=true when the feature is STRIPPED (absent or inert). */

P('forbidden', 'websocket', 'Maps JS is HTTPS-only; the only WS consumer (speed test) was dropped', function () {
  if (typeof WebSocket === 'undefined') return { ok: true, detail: 'global absent' };
  try {
    var ws = new WebSocket('ws://127.0.0.1:9');
    try { ws.close(); } catch (e) {}
    return { ok: false, detail: 'PRESENT — constructor works (enable_websockets=false not applied)' };
  } catch (e) {
    return { ok: true, detail: 'global exists but constructor throws (' + e.name + ') — inert' };
  }
});

P('forbidden', 'video_codecs', 'no <video> anywhere in the nav web layer (plan batch C)', function () {
  var v = document.createElement('video');
  if (typeof v.canPlayType !== 'function') return { ok: true, detail: 'no canPlayType — media element inert' };
  var alive = VIDEO_CODECS.filter(function (t) { return v.canPlayType(t) !== ''; });
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(' | ') : 'all video codecs report unplayable' };
});

P('forbidden', 'audio_codecs', 'no <audio> in the nav web layer (plan batch C)', function () {
  var a = document.createElement('audio');
  if (typeof a.canPlayType !== 'function') return { ok: true, detail: 'no canPlayType — media element inert' };
  var alive = AUDIO_CODECS.filter(function (t) { return a.canPlayType(t) !== ''; });
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(' | ') : 'all compressed audio reports unplayable' };
});

P('forbidden', 'media_source', 'MSE is streaming-video machinery', function () {
  if (typeof MediaSource === 'undefined') return { ok: true, detail: 'MediaSource absent' };
  var types = ['video/mp4; codecs="avc1.42E01E"', 'video/webm; codecs="vp9"', 'audio/mp4; codecs="mp4a.40.2"'];
  var alive = types.filter(function (t) { try { return MediaSource.isTypeSupported(t); } catch (e) { return false; } });
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(' | ') : 'object exists but supports no types — inert' };
});

P('forbidden', 'webrtc', 'no camera/mic/P2P on a scooter dashboard (plan §9.2 runtime disable)', function () {
  var names = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel'].filter(function (n) { return typeof window[n] !== 'undefined'; });
  return { ok: names.length === 0, detail: names.length ? 'PRESENT: ' + names.join(', ') : 'absent' };
});

P('forbidden', 'getusermedia', 'no capture devices to expose', function () {
  var md = navigator.mediaDevices;
  if (!md) return { ok: true, detail: 'navigator.mediaDevices absent' };
  var has = typeof md.getUserMedia === 'function';
  return { ok: !has, detail: has ? 'PRESENT: mediaDevices.getUserMedia callable' : 'mediaDevices exists but getUserMedia absent' };
});

P('forbidden', 'webaudio', 'map plays no sound; TBT audio is native (plan §9.2)', function () {
  var names = ['AudioContext', 'webkitAudioContext', 'OfflineAudioContext'].filter(function (n) { return typeof window[n] !== 'undefined'; });
  return { ok: names.length === 0, detail: names.length ? 'PRESENT: ' + names.join(', ') : 'absent' };
});

P('forbidden', 'service_worker', 'nothing registers a SW; blocked via AwContentBrowserClient patch (plan D10)', function () {
  if (!('serviceWorker' in navigator)) return { ok: true, detail: 'navigator.serviceWorker absent' };
  if (!navigator.serviceWorker || typeof navigator.serviceWorker.register !== 'function') {
    return { ok: true, detail: 'container present but register() absent' };
  }
  // Register a nonexistent script: a LIVE SW stack rejects with a fetch/404-flavored error;
  // a BLOCKED stack (our patch) rejects with a security/disabled-flavored error.
  return withTimeout(
    navigator.serviceWorker.register('wvst-nonexistent-sw.js').then(function (reg) {
      try { reg.unregister(); } catch (e) {}
      return { ok: false, detail: 'PRESENT — registration unexpectedly succeeded' };
    }, function (err) {
      var msg = String(err && (err.name + ': ' + err.message) || err);
      var looksBlocked = /security|disabled|denied|not allowed|insecure/i.test(msg);
      return { ok: looksBlocked,
               detail: (looksBlocked ? 'blocked by browser: ' : 'PRESENT — SW machinery alive (rejected only because the script 404s): ') + msg };
    }), PROBE_TIMEOUT_MS, 'SW registration');
});

P('forbidden', 'notifications_push', 'kiosk device — native UI owns alerts', function () {
  var alive = [];
  if (typeof Notification !== 'undefined') alive.push('Notification');
  if ('PushManager' in window) alive.push('PushManager');
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(', ') : 'absent' };
});

P('forbidden', 'speech', 'no speech synthesis/recognition need', function () {
  var alive = [];
  if ('speechSynthesis' in window) alive.push('speechSynthesis');
  if (typeof window.SpeechRecognition !== 'undefined' || typeof window.webkitSpeechRecognition !== 'undefined') alive.push('SpeechRecognition');
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(', ') : 'absent' };
});

P('forbidden', 'device_apis', 'WebUSB/Bluetooth/Serial/HID have no place in the map view', function () {
  var alive = ['usb', 'bluetooth', 'serial', 'hid'].filter(function (n) { return navigator[n] !== undefined; });
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: navigator.' + alive.join(', navigator.') : 'absent' };
});

P('forbidden', 'payments', 'no PaymentRequest on a dashboard', function () {
  var has = typeof PaymentRequest !== 'undefined';
  return { ok: !has, detail: has ? 'PRESENT: PaymentRequest' : 'absent' };
});

P('forbidden', 'webxr', 'no XR hardware', function () {
  var has = 'xr' in navigator && navigator.xr !== undefined;
  return { ok: !has, detail: has ? 'PRESENT: navigator.xr' : 'absent' };
});

P('forbidden', 'gamepad', 'gamepad support was only for the (dropped) Road Rash WebView build', function () {
  var has = typeof navigator.getGamepads === 'function';
  return { ok: !has, detail: has ? 'PRESENT: navigator.getGamepads' : 'absent' };
});

P('forbidden', 'generic_sensors', 'vehicle sensors flow through the native bridge, not the web platform', function () {
  var alive = ['Accelerometer', 'Gyroscope', 'AbsoluteOrientationSensor', 'AmbientLightSensor']
    .filter(function (n) { return typeof window[n] !== 'undefined'; });
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(', ') : 'absent' };
});

P('forbidden', 'webcodecs', 'low-level codec access is media machinery', function () {
  var alive = ['VideoDecoder', 'VideoEncoder', 'AudioDecoder'].filter(function (n) { return typeof window[n] !== 'undefined'; });
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(', ') : 'absent' };
});

P('forbidden', 'webtransport', 'HTTP is the only transport the map needs', function () {
  var has = typeof WebTransport !== 'undefined';
  return { ok: !has, detail: has ? 'PRESENT: WebTransport' : 'absent' };
});

P('forbidden', 'midi_battery_share', 'assorted device APIs with no consumer', function () {
  var alive = [];
  if (navigator.requestMIDIAccess) alive.push('WebMIDI');
  if (navigator.getBattery) alive.push('Battery');
  if (navigator.share) alive.push('WebShare');
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(', ') : 'absent' };
});

P('forbidden', 'filesystem_access', 'no file pickers on a kiosk', function () {
  var alive = [];
  if (typeof window.showOpenFilePicker !== 'undefined') alive.push('showOpenFilePicker');
  if (typeof window.chooseFileSystemEntries !== 'undefined') alive.push('chooseFileSystemEntries');
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(', ') : 'absent' };
});

P('forbidden', 'picture_in_picture', 'video machinery', function () {
  var alive = [];
  if (document.pictureInPictureEnabled) alive.push('pictureInPictureEnabled');
  if (typeof window.documentPictureInPicture !== 'undefined') alive.push('documentPictureInPicture');
  return { ok: alive.length === 0, detail: alive.length ? 'PRESENT: ' + alive.join(', ') : 'absent' };
});

/* ================================ INFO ================================ */

P('info', 'engine', 'identify the build under test', function () {
  var m = navigator.userAgent.match(/Chrom(?:e|ium)\/([\d.]+)/);
  return { ok: true, detail: (m ? 'Chromium ' + m[1] : 'version not in UA') + ' — ' + navigator.userAgent };
});

P('info', 'gpu_strings', 'renderer string (SwiftShader here = fail in webgl1_hardware row)', function () {
  return { ok: true, detail: gpuRendererString || 'no WEBGL_debug_renderer_info' };
});

P('info', 'host_resources', 'cores / deviceMemory as exposed to the web platform', function () {
  return { ok: true, detail: 'hardwareConcurrency=' + navigator.hardwareConcurrency +
                             ', deviceMemory=' + (navigator.deviceMemory || 'n/a') };
});

P('info', 'wasm', 'KEPT by decision D6 (Maps JS may adopt WASM) — expect present', function () {
  var has = typeof WebAssembly !== 'undefined';
  return { ok: true, detail: has ? 'present (as intended)' : 'ABSENT — violates D6, was v8_enable_webassembly=false set?' };
});

P('info', 'icu_locale_trim', 'French month name survives only if ICU was NOT trimmed (plan batch F)', function () {
  var m = new Intl.DateTimeFormat('fr', { month: 'long' }).format(new Date(2026, 6, 1));
  var trimmed = m.toLowerCase() !== 'juillet';
  return { ok: true, detail: 'fr July → "' + m + '" — locale data ' + (trimmed ? 'TRIMMED' : 'still present (batch F pending)') };
});

P('info', 'misc_surface', 'low-stakes should-be-absent APIs, recorded not judged', function () {
  var present = [];
  if (typeof OffscreenCanvas !== 'undefined') present.push('OffscreenCanvas');
  if (navigator.clipboard) present.push('async clipboard');
  if ('caches' in window) present.push('CacheStorage');
  if (typeof SharedWorker !== 'undefined') present.push('SharedWorker');
  if (navigator.wakeLock) present.push('WakeLock');
  var a = document.createElement('audio');
  if (a.canPlayType && a.canPlayType('audio/wav') !== '') present.push('wav playback');
  return { ok: true, detail: present.length ? 'present: ' + present.join(', ') : 'none present' };
});

/* ------------------------------------------------------------- runner */

function addRow(sectionId, id) {
  var tr = document.createElement('tr');
  tr.innerHTML = '<td class="name">' + id + '</td><td class="stat pend">…</td><td class="detail"></td>';
  document.getElementById(sectionId).appendChild(tr);
  return {
    set: function (cls, statText, detail, why) {
      tr.children[1].className = 'stat ' + cls;
      tr.children[1].textContent = statText;
      tr.children[2].textContent = detail;
      tr.children[0].title = why;
    }
  };
}

function run() {
  var report = {
    harness: HARNESS_VERSION,
    when: new Date().toISOString(),
    url: location.href,
    userAgent: navigator.userAgent,
    probes: [],
    summary: {}
  };
  var rows = {};
  probes.forEach(function (p) {
    var section = p.cat === 'required' ? 'required' : p.cat === 'forbidden' ? 'forbidden' : 'informational';
    rows[p.id] = addRow(section, p.id);
  });

  var chain = Promise.resolve();
  probes.forEach(function (p) {
    chain = chain.then(function () {
      var exec;
      try { exec = p.fn(); } catch (e) { exec = { ok: p.cat === 'forbidden', detail: '(probe threw: ' + e.message + ')' }; }
      return withTimeout(exec, PROBE_TIMEOUT_MS, p.id).then(function (r) {
        report.probes.push({ id: p.id, category: p.cat, ok: !!r.ok, detail: r.detail, why: p.why });
        if (p.cat === 'required') rows[p.id].set(r.ok ? 'pass' : 'fail', r.ok ? 'PASS' : 'FAIL', r.detail, p.why);
        else if (p.cat === 'forbidden') rows[p.id].set(r.ok ? 'pass' : 'fail', r.ok ? 'STRIPPED' : 'PRESENT', r.detail, p.why);
        else rows[p.id].set('info', 'INFO', r.detail, p.why);
      });
    });
  });

  chain.then(function () {
    var req = report.probes.filter(function (p) { return p.category === 'required'; });
    var forb = report.probes.filter(function (p) { return p.category === 'forbidden'; });
    var reqFail = req.filter(function (p) { return !p.ok; }).length;
    var forbPresent = forb.filter(function (p) { return !p.ok; }).length;
    report.summary = {
      required_total: req.length, required_failed: reqFail,
      forbidden_total: forb.length, forbidden_present: forbPresent
    };
    var banner = document.getElementById('banner');
    if (reqFail === 0 && forbPresent === 0) {
      report.summary.verdict = 'STRIPPED_AND_NAV_READY';
      banner.className = 'ok';
      banner.textContent = '✅ STRIPPED & NAV-READY — ' + req.length + ' required OK, ' + forb.length + ' forbidden stripped';
      document.title = 'WVST OK ' + req.length + 'R/' + forb.length + 'F';
    } else if (reqFail === 0) {
      report.summary.verdict = 'NAV_READY_STRIP_INCOMPLETE';
      banner.className = 'warn';
      banner.textContent = '⚠️ NAV-READY, STRIP INCOMPLETE — ' + forbPresent + ' forbidden feature(s) still present';
      document.title = 'WVST R-0 F-' + forbPresent;
    } else {
      report.summary.verdict = 'NOT_NAV_READY';
      banner.className = 'bad';
      banner.textContent = '❌ NOT NAV-READY — ' + reqFail + ' required feature(s) broken' +
        (forbPresent ? ', ' + forbPresent + ' forbidden present' : '');
      document.title = 'WVST R-' + reqFail + ' F-' + forbPresent;
    }

    var json = JSON.stringify(report);
    document.getElementById('raw').textContent = JSON.stringify(report, null, 1);
    // Machine-readable line: adb logcat -d | grep -o 'WEBVIEW_STRIP_TEST_RESULT=.*'
    console.log('WEBVIEW_STRIP_TEST_RESULT=' + json);
    try {
      if (window.Android && typeof window.Android.onTestComplete === 'function') {
        window.Android.onTestComplete(json);
      }
    } catch (e) { /* nav applet bridge lacks this method — fine */ }
    window.__WVST_REPORT = report; // for preview_eval / devtools scraping
  });
}

document.getElementById('env').innerHTML =
  '<b>UA:</b> ' + navigator.userAgent.replace(/</g, '&lt;') +
  ' &nbsp;<b>viewport:</b> ' + innerWidth + '×' + innerHeight +
  ' &nbsp;<b>dPR:</b> ' + devicePixelRatio;

document.getElementById('rerun').onclick = function () { location.reload(); };
document.getElementById('copy').onclick = function () {
  var text = document.getElementById('raw').textContent;
  function fallback() {
    var ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }
  // async clipboard may itself be stripped — that's the point of this build
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(fallback);
  } else fallback();
};

run();
