/*
 * Photo booth v2. One photo or four, a QR for the result, crowns afterwards.
 *
 * Deliberately small. The techniques that matter on an iPad come from the
 * first booth (web/booth.js), where each was found the hard way:
 *
 *  - `turn` counts guests. Anything asynchronous (camera open, encode,
 *    compose) remembers the turn it started in and does nothing if the booth
 *    has moved on, so late work cannot put a stale screen up.
 *  - A frame is drawn to a canvas WITH alpha. A camera picture is opaque, so
 *    an all-transparent canvas means "the camera had no frame": retry, and
 *    never publish it.
 *  - Canvases are released by hand (width = 0) between guests. iPad Safari
 *    caps total canvas memory and is slow to collect.
 *  - No canvas `filter` anywhere: Safari does not have it.
 */
(function () {
  'use strict';

  var BUILD = 2;
  var PIN = '1515';
  var CONFIG_KEY = 'booth2.config.v1';
  var STRIP_SHOTS = 4;
  var SINGLE_SIDE = 1600;          // long side of a single photo, px
  var STRIP_SIDE = 1100;           // long side of each strip frame, px
  var CAMERA_TIMEOUT_MS = 30000;
  var WORK_TIMEOUT_MS = 25000;     // compose + encode
  var CAMERA_REST_MS = 180000;     // camera is let go this long after the last guest
  var DOUBLE_TAP_MS = 400;
  var MAX_PROPS = 8;

  function $(id) { return document.getElementById(id); }
  var el = {};
  ['welcome', 'camera', 'result', 'editor', 'working', 'workingText', 'pin', 'settings', 'toast',
   'overline', 'title', 'dateLine', 'build', 'gear', 'choosePhoto', 'chooseStrip',
   'camBack', 'count', 'lensHint', 'shotCount', 'stage', 'frame', 'video', 'flash',
   'camNotice', 'camNoticeTitle', 'camNoticeText', 'camRetry', 'camCaption', 'shutter',
   'resultImg', 'qr', 'shareStatus', 'crownBtn', 'retakeBtn', 'doneBtn',
   'edDone', 'edStage', 'edFrame', 'edProps', 'palette', 'edFrames', 'edAll', 'edClear',
   'pinDots', 'pinPad', 'pinCancel', 'settingsForm', 'setName', 'setDate', 'setWorker', 'setKey',
   'setInfo', 'setCancel'].forEach(function (id) { el[id] = $(id); });

  var query = new URLSearchParams(location.search);
  function numberParam(name, fallback, lo, hi) {
    var v = parseFloat(query.get(name));
    return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
  }
  var COUNTDOWN = numberParam('cd', 3, 1, 10);
  var IDLE_MS = numberParam('idle', 45, 2, 600) * 1000;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  // ----------------------------------------------------------------- config

  var config = { name: '', date: '', worker: '', key: '' };

  function tidy(value, max) {
    return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  }
  function loadConfig() {
    try {
      var stored = JSON.parse(localStorage.getItem(CONFIG_KEY) || '{}') || {};
      config.name = tidy(stored.name, 60);
      config.date = tidy(stored.date, 30);
      config.worker = tidy(stored.worker, 200);
      config.key = tidy(stored.key, 200);
    } catch (e) { /* storage refused: defaults */ }
    // The link wins: the name is never in the published code, only here.
    var touched = false;
    if (query.has('name')) { config.name = tidy(query.get('name'), 60); touched = true; }
    if (query.has('date')) { config.date = tidy(query.get('date'), 30); touched = true; }
    if (touched) saveConfig();
  }
  function saveConfig() {
    try { localStorage.setItem(CONFIG_KEY, JSON.stringify(config)); } catch (e) { /* kept for this visit only */ }
  }
  function validWorker(url) {
    return /^https:\/\/[^\s/]+/i.test(url) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(url);
  }
  function displayName() { return config.name || 'Photo Booth'; }

  function applyConfig() {
    el.title.textContent = displayName();
    el.overline.classList.toggle('hidden', !config.name);
    el.dateLine.textContent = config.date;
    el.build.textContent = 'Build ' + BUILD;
    if (window.BoothShare) {
      window.BoothShare.init({
        uploadBase: validWorker(config.worker) ? config.worker : '',
        uploadKey: config.key
      }).catch(function () {});
    }
  }

  // ------------------------------------------------------------------ state

  var state = { screen: 'welcome', mode: 'single', shots: [], result: null, busy: false };
  var turn = 0;

  var SCREENS = ['welcome', 'camera', 'result', 'editor'];
  function show(name) {
    state.screen = name;
    SCREENS.forEach(function (id) { el[id].classList.toggle('hidden', id !== name); });
    noteActivity();
  }

  var toastTimer = null;
  function toast(message) {
    el.toast.textContent = message;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.classList.add('hidden'); }, 3800);
  }

  function working(on, text) {
    if (text) el.workingText.textContent = text;
    el.working.classList.toggle('hidden', !on);
  }

  /* The booth can never sit on "working". Whatever is in progress gets a
     deadline; past it, the guest is told and the booth starts over. */
  var watchdog = null;
  function armWatchdog(ms) {
    var mine = turn;
    clearTimeout(watchdog);
    watchdog = setTimeout(function () {
      if (mine !== turn) return;
      goWelcome('Something went wrong. Please try again.');
    }, ms);
  }
  function disarmWatchdog() { clearTimeout(watchdog); watchdog = null; }

  // ----------------------------------------------------------------- canvas

  function freeCanvas(canvas) {
    if (canvas && canvas.width) { canvas.width = 0; canvas.height = 0; }
  }
  function freeShot(shot) {
    if (!shot) return;
    if (shot.canvas && shot.canvas.parentNode) shot.canvas.parentNode.removeChild(shot.canvas);
    freeCanvas(shot.canvas);
    shot.faces = null;
  }
  function dropShots() {
    state.shots.forEach(freeShot);
    state.shots = [];
  }
  function dropResult() {
    if (state.result && state.result.url) {
      el.resultImg.removeAttribute('src');
      try { URL.revokeObjectURL(state.result.url); } catch (e) {}
    }
    state.result = null;
  }

  // ----------------------------------------------------------------- camera

  var stream = null;
  var cameraReady = false;
  var cameraError = null;

  function withTimeout(promise, ms, name) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        var error = new Error(name); error.name = name; reject(error);
      }, ms);
      promise.then(function (v) { clearTimeout(timer); resolve(v); },
                   function (e) { clearTimeout(timer); reject(e); });
    });
  }

  /** getUserMedia with a deadline. A camera that arrives late is let go. */
  function openCamera(constraints) {
    var pending = navigator.mediaDevices.getUserMedia(constraints);
    return withTimeout(pending, CAMERA_TIMEOUT_MS, 'CameraTimeout').catch(function (error) {
      if (error && error.name === 'CameraTimeout') {
        pending.then(function (late) {
          late.getTracks().forEach(function (track) { track.stop(); });
        }, function () {});
      }
      throw error;
    });
  }

  function cameraLive() {
    if (!stream) return false;
    var track = stream.getVideoTracks()[0];
    return !!track && track.readyState === 'live' && !track.muted;
  }

  function dropCamera() {
    cameraReady = false;
    if (stream) {
      try { stream.getTracks().forEach(function (track) { track.stop(); }); } catch (e) {}
    }
    stream = null;
    try { el.video.srcObject = null; } catch (e) {}
  }

  /// One request for the camera at a time.
  var opening = null;
  function startCamera() {
    if (cameraReady && stream) return Promise.resolve(true);
    if (opening) return opening;
    opening = openTheCamera();
    opening.then(function () { opening = null; }, function () { opening = null; });
    return opening;
  }

  async function openTheCamera() {
    cameraError = null;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      cameraError = { title: 'Camera unavailable',
        text: 'This browser will not give the page a camera. On an iPad, open the booth in Safari over https.' };
      return false;
    }
    try {
      stream = await openCamera({
        audio: false,
        video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1440 } }
      });
      el.video.srcObject = stream;
      try { await withTimeout(el.video.play(), 8000, 'PlayTimeout'); }
      catch (playError) { if (!playError || playError.name !== 'PlayTimeout') throw playError; }
      // Dimensions arrive a moment after play() on Safari.
      for (var waited = 0; waited < 4000 && !el.video.videoWidth; waited += 100) await sleep(100);
      cameraReady = true;

      var opened = stream;
      var track = stream.getVideoTracks()[0];
      if (track) {
        track.addEventListener('ended', function () {
          if (stream !== opened) return;
          cameraReady = false;
          if (state.screen === 'camera' && !state.busy) prepareCamera();
        });
      }
      return true;
    } catch (error) {
      dropCamera();
      var name = error && error.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        cameraError = { title: 'Camera access is off',
          text: 'Allow the camera for this site (Settings, Safari, Camera), then try again.' };
      } else if (name === 'CameraTimeout') {
        cameraError = { title: 'The camera did not answer',
          text: 'If a permission question is on screen, choose Allow, then try again.' };
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        cameraError = { title: 'No camera found', text: 'This device did not offer a camera.' };
      } else {
        cameraError = { title: 'The camera could not be started',
          text: 'Close other apps that use the camera, then try again.' };
      }
      return false;
    }
  }

  /**
   * A working camera before a photo is taken with it. The system can take the
   * camera away at any time (another app, the iPad being locked and woken).
   */
  var reopening = null;
  function ensureCamera() {
    if (cameraReady && cameraLive()) return Promise.resolve(true);
    if (reopening) return reopening;
    reopening = (async function () {
      // A muted track is usually an interruption about to end; asking afresh
      // can raise the permission prompt again with nobody there to answer.
      if (cameraReady && stream) {
        for (var waited = 0; waited < 3000; waited += 200) {
          await sleep(200);
          if (cameraLive()) return true;
        }
      }
      dropCamera();
      return startCamera();
    })();
    reopening.then(function () { reopening = null; }, function () { reopening = null; });
    return reopening;
  }

  var restTimer = null;
  function restCameraLater() {
    clearTimeout(restTimer);
    restTimer = setTimeout(function () {
      if (state.screen === 'welcome') dropCamera();
    }, CAMERA_REST_MS);
  }

  /** The photo is the camera's 4:3 centre: upright if the camera is. */
  function photoRatio() {
    var vw = el.video.videoWidth, vh = el.video.videoHeight;
    return (vw && vh && vh > vw) ? 3 / 4 : 4 / 3;
  }
  function cropRect() {
    var vw = el.video.videoWidth || 1280;
    var vh = el.video.videoHeight || 960;
    var target = photoRatio();
    var sw, sh;
    if (vw / vh > target) { sh = vh; sw = vh * target; } else { sw = vw; sh = vw / target; }
    return { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw: sw, sh: sh };
  }

  /** Largest box of `ratio` that fits `container`; the box is sized to it. */
  function fitBox(container, box, ratio) {
    var r = container.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    var w = Math.floor(Math.min(r.width, r.height * ratio));
    var h = Math.floor(w / ratio);
    box.style.width = w + 'px';
    box.style.height = h + 'px';
    return { w: w, h: h };
  }

  /* The preview box is exactly the photo's shape, and the video covers it, so
     the guest never sees more than the photo will hold. */
  function syncPreview() {
    if (state.screen !== 'camera') return;
    fitBox(el.stage, el.frame, photoRatio());
  }

  function renderFrame(longSide) {
    var ratio = photoRatio();
    var w = Math.round(ratio >= 1 ? longSide : longSide * ratio);
    var h = Math.round(ratio >= 1 ? longSide / ratio : longSide);
    var canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    // Deliberately NOT { alpha: false }: see frameIsEmpty().
    var ctx = canvas.getContext('2d');
    var crop = cropRect();
    ctx.save();
    ctx.translate(w, 0);
    ctx.scale(-1, 1);              // mirrored, to match what the guest just saw
    ctx.drawImage(el.video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
    ctx.restore();
    return canvas;
  }

  /** An untouched canvas is transparent; a photograph never is. */
  function frameIsEmpty(canvas) {
    try {
      var probe = document.createElement('canvas');
      probe.width = 8; probe.height = 8;
      var ctx = probe.getContext('2d');
      ctx.drawImage(canvas, 0, 0, 8, 8);
      var data = ctx.getImageData(0, 0, 8, 8).data;
      for (var i = 3; i < data.length; i += 4) if (data[i] !== 0) return false;
      return true;
    } catch (e) {
      return false;                // cannot tell: assume the photo is fine
    }
  }

  /** One shot, and never an empty one: retry, reopen the camera once, then fail. */
  async function captureShot(longSide) {
    for (var attempt = 1; attempt <= 6; attempt++) {
      var canvas = renderFrame(longSide);
      var track = stream && stream.getVideoTracks()[0];
      var ended = !track || track.readyState === 'ended';
      if (!ended && el.video.videoWidth && !frameIsEmpty(canvas)) return { canvas: canvas, props: [], faces: null };
      freeCanvas(canvas);
      if (attempt === 4) {
        dropCamera();
        await startCamera();
        await sleep(400);
      } else {
        if (el.video.paused) { try { el.video.play().catch(function () {}); } catch (e) {} }
        await sleep(220);
      }
    }
    throw new Error('the camera gave no picture');
  }

  // ---------------------------------------------------------------- session

  function setCaption() {
    el.camCaption.textContent = state.mode === 'strip' ? 'Photo strip' : 'Photo';
    el.shotCount.textContent = '';
  }

  function showNotice(info) {
    el.camNoticeTitle.textContent = info.title;
    el.camNoticeText.textContent = info.text;
    el.camNotice.classList.remove('hidden');
    el.frame.classList.add('hidden');
  }
  function hideNotice() {
    el.camNotice.classList.add('hidden');
    el.frame.classList.remove('hidden');
  }

  async function prepareCamera() {
    var mine = turn;
    el.shutter.disabled = true;
    hideNotice();
    el.camCaption.textContent = 'Starting the camera\u2026';
    var ok = false;
    try { ok = await ensureCamera(); } catch (e) { ok = false; }
    if (mine !== turn || state.screen !== 'camera') return;
    if (!ok) {
      el.camCaption.textContent = '';
      showNotice(cameraError || { title: 'The camera could not be started', text: 'Please try again.' });
      return;
    }
    setCaption();
    syncPreview();
    el.shutter.disabled = false;
  }

  function begin(mode) {
    ++turn;
    state.mode = mode === 'strip' ? 'strip' : 'single';
    state.busy = false;
    disarmWatchdog();
    working(false);
    dropShots();
    dropResult();
    clearTimeout(restTimer);
    el.count.classList.add('hidden');
    el.lensHint.classList.remove('hidden');
    show('camera');
    prepareCamera();
  }

  async function countdown(seconds, mine) {
    el.lensHint.classList.add('hidden');
    el.count.classList.remove('hidden');
    for (var n = seconds; n >= 1; n--) {
      if (mine !== turn) return;
      el.count.textContent = String(n);
      el.count.classList.remove('tick');
      void el.count.offsetWidth;   // restart the animation
      el.count.classList.add('tick');
      noteActivity();
      await sleep(1000);
    }
    el.count.textContent = '';
  }

  function flash() {
    el.flash.classList.remove('go');
    void el.flash.offsetWidth;
    el.flash.classList.add('go');
  }

  async function shoot() {
    if (state.busy || state.screen !== 'camera' || el.shutter.disabled) return;
    var mine = turn;
    state.busy = true;
    el.shutter.disabled = true;
    var total = state.mode === 'strip' ? STRIP_SHOTS : 1;
    armWatchdog(total * (COUNTDOWN * 1000 + 9000) + CAMERA_TIMEOUT_MS);
    try {
      for (var i = 0; i < total; i++) {
        if (total > 1) el.shotCount.textContent = (i + 1) + ' / ' + total;
        await countdown(COUNTDOWN, mine);
        if (mine !== turn) return;
        if (!(await ensureCamera())) throw new Error('no camera');
        if (mine !== turn) return;
        var shot = await captureShot(total > 1 ? STRIP_SIDE : SINGLE_SIDE);
        if (mine !== turn) { freeShot(shot); return; }
        state.shots.push(shot);
        flash();
        if (i < total - 1) await sleep(650);
      }
      if (mine !== turn) return;
      await publish(null);
    } catch (error) {
      if (mine === turn) goWelcome('The photo could not be taken. Please try again.');
    } finally {
      if (mine === turn) {
        state.busy = false;
        el.count.classList.add('hidden');
        el.lensHint.classList.remove('hidden');
      }
    }
  }

  function goWelcome(message) {
    ++turn;
    state.busy = false;
    disarmWatchdog();
    working(false);
    closeSheets();
    closeEditor(true);
    dropShots();
    dropResult();
    show('welcome');
    restCameraLater();
    if (message) toast(message);
  }

  // --------------------------------------------------------------- keepsake

  var SERIF = 'Didot, "Bodoni 72", "Playfair Display", Baskerville, Georgia, "Times New Roman", serif';
  var SANS = '-apple-system, "Helvetica Neue", "Segoe UI", Roboto, Arial, sans-serif';

  /** Draw `source` to cover the cell, centre-cropped. */
  function drawCover(ctx, source, x, y, w, h) {
    var sr = source.width / source.height, dr = w / h;
    var sw = source.width, sh = source.height;
    if (sr > dr) sw = sh * dr; else sh = sw / dr;
    ctx.drawImage(source, (source.width - sw) / 2, (source.height - sh) / 2, sw, sh, x, y, w, h);
  }

  function propSize(prop, frameHeight) {
    var h = prop.h * frameHeight * 0.85;
    return { w: h * (prop.aspect || 1), h: h };
  }

  function drawProps(ctx, x, y, w, h, props) {
    if (!props || !props.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    props.forEach(function (prop) {
      var art = ART[prop.src];
      if (!art || !art.img) return;
      var size = propSize(prop, h);
      ctx.save();
      ctx.translate(x + prop.x * w, y + prop.y * h);
      ctx.rotate(prop.r * Math.PI / 180);
      ctx.drawImage(art.img, -size.w / 2, -size.h / 2, size.w, size.h);
      ctx.restore();
    });
    ctx.restore();
  }

  function drawShot(ctx, shot, x, y, w, h) {
    drawCover(ctx, shot.canvas, x, y, w, h);
    drawProps(ctx, x, y, w, h, shot.props);
  }

  /** Letter-spaced, centred text; canvas letterSpacing is not everywhere. */
  function spacedText(ctx, text, cx, y, spacing) {
    var chars = Array.from(text);
    var widths = chars.map(function (c) { return ctx.measureText(c).width; });
    var total = widths.reduce(function (a, b) { return a + b; }, 0) + spacing * (chars.length - 1);
    var x = cx - total / 2;
    ctx.textAlign = 'left';
    chars.forEach(function (c, i) { ctx.fillText(c, x, y); x += widths[i] + spacing; });
  }

  function fitFont(ctx, text, family, size, maxWidth) {
    for (;;) {
      ctx.font = size + 'px ' + family;
      if (size <= 12 || ctx.measureText(text).width <= maxWidth) return size;
      size = Math.floor(size * 0.94);
    }
  }

  /** The finished keepsake: an ivory mount, the photo(s), name and date beneath. */
  function compose() {
    var shots = state.shots;
    var first = shots[0].canvas;
    var strip = shots.length > 1;
    var pw, ph, gap, pad, cols, rows;
    if (strip) {
      cols = 2; rows = Math.ceil(shots.length / 2);
      pw = 800; ph = Math.round(pw * first.height / first.width);
      gap = 20; pad = 56;
    } else {
      cols = 1; rows = 1;
      pw = first.width; ph = first.height;
      gap = 0; pad = Math.round(Math.max(pw, ph) * 0.035);
    }
    var innerW = cols * pw + (cols - 1) * gap;
    var innerH = rows * ph + (rows - 1) * gap;
    var footer = Math.round(innerW * (config.date ? 0.15 : 0.12));
    var canvas = document.createElement('canvas');
    canvas.width = innerW + pad * 2;
    canvas.height = pad + innerH + footer;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f6f3ec';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    shots.forEach(function (shot, i) {
      var x = pad + (i % cols) * (pw + gap);
      var y = pad + Math.floor(i / cols) * (ph + gap);
      drawShot(ctx, shot, x, y, pw, ph);
    });

    var cx = canvas.width / 2;
    var top = pad + innerH;
    var name = displayName();
    ctx.fillStyle = '#1b1a17';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'center';
    var size = fitFont(ctx, name, SERIF, Math.round(footer * 0.36), innerW * 0.9);
    if (config.date) {
      ctx.fillText(name, cx, top + footer * 0.5);
      ctx.fillStyle = '#8a7446';
      var small = Math.max(14, Math.round(footer * 0.13));
      ctx.font = '500 ' + small + 'px ' + SANS;
      spacedText(ctx, config.date, cx, top + footer * 0.5 + small * 2.1, small * 0.34);
    } else {
      ctx.fillText(name, cx, top + footer * 0.5 + size * 0.34);
    }
    return canvas;
  }

  function toBlob(canvas) {
    return new Promise(function (resolve) {
      try { canvas.toBlob(resolve, 'image/jpeg', 0.9); } catch (e) { resolve(null); }
    });
  }

  var publishing = 0;

  /**
   * Compose, encode, store, show. With `reuseCode` the keepsake replaces the
   * one already behind that code, so a QR the guest has scanned still leads
   * to the version with the crown on.
   */
  async function publish(reuseCode) {
    var mine = turn;
    var latest = ++publishing;
    working(true, reuseCode ? 'Updating your photo\u2026' : 'Preparing your photo\u2026');
    armWatchdog(WORK_TIMEOUT_MS);
    try {
      await sleep(30);             // let the overlay paint before the heavy work
      if (mine !== turn) return;
      var canvas = compose();
      var blob = await toBlob(canvas);
      freeCanvas(canvas);
      if (mine !== turn || latest !== publishing) return;
      if (!blob || !blob.size) throw new Error('the browser could not encode the photo');

      var code = reuseCode || window.BoothShare.newCode();
      var old = state.result && state.result.url;
      state.result = { code: code, url: URL.createObjectURL(blob) };
      el.resultImg.src = state.result.url;
      if (old) { try { URL.revokeObjectURL(old); } catch (e) {} }

      window.BoothShare.save(code, blob, {
        mime: 'image/jpeg', mode: state.mode, filename: 'photo-' + code + '.jpg'
      }).then(updateShare, function () {});

      disarmWatchdog();
      working(false);
      show('result');
      renderShare();
    } catch (error) {
      if (mine !== turn) return;
      disarmWatchdog();
      working(false);
      if (reuseCode && state.result) { show('result'); toast('The crown could not be added. Your photo is unchanged.'); }
      else goWelcome('Something went wrong. Please try again.');
    }
  }

  // ------------------------------------------------------------------ share

  function qrSvg(text) {
    if (!window.qrcode) return '';
    var qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    var count = qr.getModuleCount();
    var quiet = 3;
    var total = count + quiet * 2;
    var d = '';
    for (var row = 0; row < count; row++) {
      for (var col = 0; col < count; col++) {
        if (qr.isDark(row, col)) d += 'M' + (col + quiet) + ' ' + (row + quiet) + 'h1v1h-1z';
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total +
           '" shape-rendering="crispEdges" role="img" aria-label="QR code for this photo">' +
           '<rect width="' + total + '" height="' + total + '" fill="#fff"/>' +
           '<path fill="#000" d="' + d + '"/></svg>';
  }

  function setStatus(kind, words) {
    el.shareStatus.className = 'status ' + kind;
    el.shareStatus.textContent = words;
  }

  function renderShare() {
    var code = state.result && state.result.code;
    var link = code && window.BoothShare.configured() ? window.BoothShare.linkFor(code) : '';
    if (link) {
      el.qr.innerHTML = qrSvg(link);
      el.qr.classList.remove('off');
      el.qr.setAttribute('data-link', link);
    } else {
      el.qr.innerHTML = '';
      el.qr.classList.add('off');
      el.qr.removeAttribute('data-link');
    }
    setStatus('sending', link ? 'Uploading\u2026' : 'Saved on this device. Sharing is not set up.');
    if (!link) el.shareStatus.className = 'status';
    updateShare();
  }

  /* What the line under the QR says is what is true of THIS photo. */
  function updateShare() {
    var code = state.result && state.result.code;
    if (!code || state.screen !== 'result' || !window.BoothShare.configured()) return;
    window.BoothShare.find(code).then(function (record) {
      if (!state.result || state.result.code !== code) return;
      if (record && record.uploaded) {
        setStatus('ready', 'Ready to scan');
      } else if (record && /^HTTP 4/.test(record.lastError || '') && record.lastError !== 'HTTP 429') {
        // Refused outright: a wrong key or address. Waiting will not help.
        setStatus('stuck', 'Could not be sent. Please tell the host.');
      } else if ((record && record.attempts > 0) || navigator.onLine === false) {
        setStatus('waiting', 'No internet right now. Scan anyway: it will arrive by itself.');
      } else {
        setStatus('sending', 'Uploading\u2026');
      }
    }, function () {});
  }

  // ----------------------------------------------------------------- crowns

  var ART = {};                    // src -> { img, aspect, label, anchor }
  var artList = [];

  function loadArt() {
    return fetch('props/manifest.json?v=' + BUILD).then(function (r) { return r.json(); }).then(function (items) {
      return Promise.all(items.map(function (item) {
        return new Promise(function (resolve) {
          var img = new Image();
          var src = 'props/' + item.src + '?v=' + BUILD;
          img.onload = function () {
            var entry = { src: src, img: img, aspect: img.naturalWidth / img.naturalHeight || 1,
                          label: item.label, anchor: item.anchor || null };
            ART[src] = entry;
            resolve(entry);
          };
          img.onerror = function () { resolve(null); };
          img.src = src;
        });
      }));
    }).then(function (entries) {
      artList = entries.filter(Boolean);
      buildPalette();
    }).catch(function () { artList = []; });
  }

  function buildPalette() {
    el.palette.innerHTML = '';
    artList.forEach(function (entry) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'crown';
      button.setAttribute('aria-label', entry.label);
      var img = document.createElement('img');
      img.src = entry.src; img.alt = ''; img.draggable = false;
      button.appendChild(img);
      button.addEventListener('click', function () { addProp(entry); });
      el.palette.appendChild(button);
    });
  }

  var editIndex = 0;
  var editDirty = false;
  var propSerial = 0;

  function editShot() { return state.shots[editIndex] || null; }

  /** Faces are found once per frame, on the mirrored photo the guest gets. */
  function facesFor(shot) {
    if (!shot || !window.BoothFaces) return Promise.resolve([]);
    if (shot.faces) return Promise.resolve(shot.faces);
    if (shot.facesPending) return shot.facesPending;
    shot.facesPending = window.BoothFaces.detect(shot.canvas).then(function (found) {
      shot.faces = found || []; shot.facesPending = null; return shot.faces;
    }).catch(function () {
      shot.faces = []; shot.facesPending = null; return shot.faces;
    });
    return shot.facesPending;
  }

  function fitPropToFace(prop, shot, faceIndex) {
    if (!prop.anchor || !shot || !shot.faces || !shot.faces.length || !window.BoothFaces) return false;
    var face = shot.faces[Math.min(faceIndex || 0, shot.faces.length - 1)];
    var placed = window.BoothFaces.place(face, prop.anchor, prop.aspect || 1,
                                         { w: shot.canvas.width, h: shot.canvas.height });
    if (!placed) return false;
    prop.x = clamp(placed.x, 0, 1);
    prop.y = clamp(placed.y, 0, 1);
    prop.h = clamp(placed.h, 0.06, 0.8);
    prop.r = placed.r;
    prop.face = shot.faces.indexOf(face);
    return true;
  }

  /** Spread crowns across the faces present: two heads get two crowns. */
  function nextFaceIndex(shot) {
    if (!shot || !shot.faces || shot.faces.length < 2) return 0;
    return shot.props.length % shot.faces.length;
  }

  function addProp(entry) {
    var shot = editShot();
    if (!shot) return;
    if (shot.props.length >= MAX_PROPS) { toast('That is plenty of crowns.'); return; }
    var offset = (shot.props.length % 4) * 0.07;
    var prop = { id: 'p' + (++propSerial), src: entry.src, aspect: entry.aspect, anchor: entry.anchor,
                 x: 0.5 + offset - 0.1, y: 0.2 + offset * 0.4, h: 0.2, r: 0, face: -1 };
    var index = shot.props.length;
    fitPropToFace(prop, shot, nextFaceIndex(shot));
    shot.props.push(prop);
    editDirty = true;
    renderProps();
    renderThumbs();
    // Placed before detection finished: it follows as soon as the faces are
    // known, unless the guest has already moved it somewhere themselves.
    if (!shot.faces) {
      var x = prop.x, y = prop.y;
      facesFor(shot).then(function (faces) {
        if (!faces.length || shot.props.indexOf(prop) === -1) return;
        if (prop.x !== x || prop.y !== y) return;
        if (!fitPropToFace(prop, shot, index % faces.length)) return;
        if (editShot() === shot && state.screen === 'editor') { renderProps(); renderThumbs(); }
      });
    }
  }

  function removeProp(shot, id) {
    var keep = shot.props.filter(function (p) { return p.id !== id; });
    shot.props.length = 0;
    keep.forEach(function (p) { shot.props.push(p); });
    editDirty = true;
    renderProps();
    renderThumbs();
  }

  function placeNode(node, prop, r) {
    var size = propSize(prop, r.height);
    node.style.width = size.w + 'px';
    node.style.height = size.h + 'px';
    node.style.transform = 'translate(' + (prop.x * r.width - size.w / 2) + 'px,' +
      (prop.y * r.height - size.h / 2) + 'px) rotate(' + prop.r + 'deg)';
  }

  function renderProps() {
    var shot = editShot();
    el.edProps.innerHTML = '';
    if (!shot) return;
    var r = el.edFrame.getBoundingClientRect();
    shot.props.forEach(function (prop) {
      var node = document.createElement('div');
      node.className = 'prop';
      var img = document.createElement('img');
      img.src = prop.src; img.alt = ''; img.draggable = false;
      node.appendChild(img);
      placeNode(node, prop, r);
      attachGestures(node, prop, shot);
      el.edProps.appendChild(node);
    });
  }

  /** Drag with one finger, pinch or twist with two, double-tap to remove. */
  function attachGestures(node, prop, shot) {
    var pointers = new Map();
    var start = null;
    var press = null;

    function list() { return Array.from(pointers.values()); }
    function centreOf(l) {
      var sx = 0, sy = 0;
      l.forEach(function (p) { sx += p.x; sy += p.y; });
      return { x: sx / l.length, y: sy / l.length };
    }
    function spreadOf(l) { return l.length < 2 ? 0 : Math.hypot(l[0].x - l[1].x, l[0].y - l[1].y); }
    function angleOf(l) { return l.length < 2 ? 0 : Math.atan2(l[1].y - l[0].y, l[1].x - l[0].x) * 180 / Math.PI; }
    function snapshot() {
      var l = list();
      return { prop: { x: prop.x, y: prop.y, h: prop.h, r: prop.r },
               centre: centreOf(l), spread: spreadOf(l), angle: angleOf(l), count: l.length };
    }

    node.addEventListener('pointerdown', function (event) {
      event.preventDefault();
      event.stopPropagation();
      // The first finger of a new touch arrives with nothing else on the
      // glass. Anything still on record is a finger whose lift was never
      // reported; left there it turns every later drag into a pinch.
      if (event.isPrimary) pointers.clear();
      try { node.setPointerCapture(event.pointerId); } catch (e) { /* pointer already gone */ }
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      noteActivity();
      if (pointers.size === 1) press = { at: Date.now(), x: event.clientX, y: event.clientY, tap: true };
      else if (press) press.tap = false;
      start = snapshot();
    });

    node.addEventListener('pointermove', function (event) {
      if (!pointers.has(event.pointerId) || !start) return;
      event.preventDefault();
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12) press.tap = false;

      var l = list();
      var r = el.edFrame.getBoundingClientRect();
      var centre = centreOf(l);
      // The centre stays on the photo, so there is always something to hold.
      prop.x = clamp(start.prop.x + (centre.x - start.centre.x) / r.width, 0, 1);
      prop.y = clamp(start.prop.y + (centre.y - start.centre.y) / r.height, 0, 1);
      if (l.length >= 2 && start.count >= 2 && start.spread > 0) {
        prop.h = clamp(start.prop.h * (spreadOf(l) / start.spread), Math.min(start.prop.h, 0.1), 0.8);
        prop.r = start.prop.r + (angleOf(l) - start.angle);
      }
      editDirty = true;
      placeNode(node, prop, r);
      noteActivity();
    });

    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (type) {
      node.addEventListener(type, function (event) {
        if (!pointers.has(event.pointerId)) return;
        pointers.delete(event.pointerId);
        start = pointers.size ? snapshot() : null;
        if (pointers.size) return;
        renderThumbs();

        // Double-tap removes, and only a double TAP: one finger, down and up
        // quickly, without moving. Judged on the lift, timestamp on the prop.
        var now = Date.now();
        var tapped = type === 'pointerup' && press && press.tap && now - press.at < 350;
        press = null;
        if (!tapped) { prop.lastTap = 0; return; }
        if (now - (prop.lastTap || 0) < DOUBLE_TAP_MS) { prop.lastTap = 0; removeProp(shot, prop.id); return; }
        prop.lastTap = now;
      });
    });
  }

  function renderThumbs() {
    if (state.shots.length < 2) return;
    var buttons = el.edFrames.children;
    state.shots.forEach(function (shot, i) {
      var button = buttons[i];
      if (!button) return;
      button.classList.toggle('on', i === editIndex);
      var canvas = button.firstChild;
      var ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawShot(ctx, shot, 0, 0, canvas.width, canvas.height);
    });
  }

  function buildThumbs() {
    Array.from(el.edFrames.querySelectorAll('canvas')).forEach(freeCanvas);
    el.edFrames.innerHTML = '';
    var many = state.shots.length > 1;
    el.edFrames.classList.toggle('hidden', !many);
    el.edAll.classList.toggle('hidden', !many);
    if (!many) return;
    state.shots.forEach(function (shot, i) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'ed-thumb';
      button.setAttribute('aria-label', 'Photo ' + (i + 1));
      var canvas = document.createElement('canvas');
      canvas.width = 128; canvas.height = Math.round(128 * shot.canvas.height / shot.canvas.width);
      button.appendChild(canvas);
      button.addEventListener('click', function () { showEditFrame(i); });
      el.edFrames.appendChild(button);
    });
  }

  function layoutEditor() {
    var shot = editShot();
    if (!shot || state.screen !== 'editor') return;
    fitBox(el.edStage, el.edFrame, shot.canvas.width / shot.canvas.height);
    renderProps();
  }

  function showEditFrame(index) {
    editIndex = index;
    var shot = editShot();
    if (!shot) return;
    Array.from(el.edFrame.querySelectorAll('canvas')).forEach(function (c) { el.edFrame.removeChild(c); });
    // The shot's own canvas is shown, not a copy: nothing extra to hold.
    el.edFrame.insertBefore(shot.canvas, el.edProps);
    layoutEditor();
    renderThumbs();
    facesFor(shot);
  }

  function openEditor() {
    if (!state.shots.length || state.busy) return;
    editDirty = false;
    show('editor');
    buildThumbs();
    showEditFrame(0);
  }

  function closeEditor(discard) {
    Array.from(el.edFrame.querySelectorAll('canvas')).forEach(function (c) { el.edFrame.removeChild(c); });
    el.edProps.innerHTML = '';
    Array.from(el.edFrames.querySelectorAll('canvas')).forEach(freeCanvas);
    el.edFrames.innerHTML = '';
    if (discard) return;
    if (editDirty && state.result) publish(state.result.code);
    else show('result');
    editDirty = false;
  }

  function cloneProps(props) {
    return props.map(function (p) {
      return { id: 'p' + (++propSerial), src: p.src, aspect: p.aspect, anchor: p.anchor,
               x: p.x, y: p.y, h: p.h, r: p.r, face: p.face };
    });
  }
  function faceCentre(face, shot) { return (face.box.x + face.box.w / 2) / shot.canvas.width; }

  /**
   * "Put on every photo": this frame's crowns go on the others. People move
   * between frames, so each crown is re-fitted to whoever is standing nearest
   * to where its wearer was.
   */
  async function putOnAll() {
    var source = editShot();
    var mine = turn;
    if (!source || state.shots.length < 2 || !source.props.length) { toast('Add a crown first.'); return; }
    el.edAll.classList.add('busy');
    try {
      await facesFor(source);
      for (var i = 0; i < state.shots.length; i++) {
        var target = state.shots[i];
        if (target === source) continue;
        var faces = await facesFor(target);
        if (mine !== turn) return;
        target.props = cloneProps(source.props);
        target.props.forEach(function (prop) {
          var from = source.faces && source.faces[prop.face];
          if (!from || !faces.length) return;
          var wanted = faceCentre(from, source), best = 0, bestGap = Infinity;
          faces.forEach(function (face, index) {
            var gap = Math.abs(faceCentre(face, target) - wanted);
            if (gap < bestGap) { bestGap = gap; best = index; }
          });
          fitPropToFace(prop, target, best);
        });
      }
      editDirty = true;
      renderThumbs();
    } finally {
      el.edAll.classList.remove('busy');
    }
  }

  function clearProps() {
    var shot = editShot();
    if (!shot || !shot.props.length) return;
    shot.props.length = 0;
    editDirty = true;
    renderProps();
    renderThumbs();
  }

  // --------------------------------------------------------------- settings

  var pinEntry = '';
  function closeSheets() {
    el.pin.classList.add('hidden');
    el.settings.classList.add('hidden');
    el.setKey.value = '';
    pinEntry = '';
  }
  function drawPin() {
    Array.from(el.pinDots.children).forEach(function (dot, i) { dot.classList.toggle('on', i < pinEntry.length); });
  }
  function buildPinPad() {
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'].forEach(function (key) {
      var button = document.createElement('button');
      button.type = 'button';
      if (key === '') { button.className = 'blank'; button.disabled = true; }
      else if (key === 'del') {
        button.setAttribute('aria-label', 'Delete');
        button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h11v12H9l-5-6z"/><path d="M12.500 9.500l4 5M16.500 9.500l-4 5"/></svg>';
      } else button.textContent = key;
      button.addEventListener('click', function () { pressPin(key); });
      el.pinPad.appendChild(button);
    });
  }
  function pressPin(key) {
    if (key === 'del') pinEntry = pinEntry.slice(0, -1);
    else if (pinEntry.length < PIN.length) pinEntry += key;
    drawPin();
    if (pinEntry.length < PIN.length) return;
    if (pinEntry === PIN) { pinEntry = ''; el.pin.classList.add('hidden'); openSettings(); return; }
    el.pinDots.classList.remove('wrong');
    void el.pinDots.offsetWidth;
    el.pinDots.classList.add('wrong');
    setTimeout(function () { pinEntry = ''; drawPin(); }, 350);
  }
  function openPin() {
    pinEntry = '';
    drawPin();
    el.pinDots.classList.remove('wrong');
    el.pin.classList.remove('hidden');
  }
  function openSettings() {
    el.setName.value = config.name;
    el.setDate.value = config.date;
    el.setWorker.value = config.worker;
    el.setKey.value = config.key;
    el.setInfo.classList.remove('bad');
    el.setInfo.textContent = '';
    var share = window.BoothShare && window.BoothShare.status();
    if (share) {
      el.setInfo.textContent = share.configured
        ? share.stored + ' stored on this device, ' + share.pending + ' waiting to upload.'
        : 'Fill in the Worker URL and Booth key to show a QR code.';
    }
    el.settings.classList.remove('hidden');
  }
  function saveSettings(event) {
    event.preventDefault();
    var worker = tidy(el.setWorker.value, 200).replace(/\/+$/, '');
    if (worker && !validWorker(worker)) {
      el.setInfo.textContent = 'The Worker URL must start with https://';
      el.setInfo.classList.add('bad');
      return;
    }
    config.name = tidy(el.setName.value, 60);
    config.date = tidy(el.setDate.value, 30);
    config.worker = worker;
    config.key = tidy(el.setKey.value, 200);
    saveConfig();
    applyConfig();
    if (window.BoothShare && window.BoothShare.configured()) window.BoothShare.retryAll();
    closeSheets();
    toast('Settings saved.');
  }

  // ------------------------------------------------------------------- idle

  var idleTimer = null;
  function noteActivity() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(onIdle, IDLE_MS);
  }
  function onIdle() {
    // Mid-countdown or mid-encode is not idle; the watchdog covers those.
    if (state.busy || !el.working.classList.contains('hidden')) { noteActivity(); return; }
    var sheetOpen = !el.pin.classList.contains('hidden') || !el.settings.classList.contains('hidden');
    if (state.screen !== 'welcome' || sheetOpen) goWelcome();
    else noteActivity();
  }

  // ------------------------------------------------------------------- boot

  var wakeLock = null;
  function keepAwake() {
    if (!navigator.wakeLock || wakeLock || document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(function (lock) {
      wakeLock = lock;
      lock.addEventListener('release', function () { wakeLock = null; });
    }, function () {});
  }

  function bind() {
    el.choosePhoto.addEventListener('click', function () { begin('single'); });
    el.chooseStrip.addEventListener('click', function () { begin('strip'); });
    el.gear.addEventListener('click', openPin);
    el.camBack.addEventListener('click', function () { goWelcome(); });
    el.camRetry.addEventListener('click', function () { cameraReady = false; prepareCamera(); });
    el.shutter.addEventListener('click', shoot);
    el.crownBtn.addEventListener('click', openEditor);
    el.retakeBtn.addEventListener('click', function () { begin(state.mode); });
    el.doneBtn.addEventListener('click', function () { goWelcome(); });
    el.edDone.addEventListener('click', function () { closeEditor(false); });
    el.edAll.addEventListener('click', function () { putOnAll().catch(function () {}); });
    el.edClear.addEventListener('click', clearProps);
    el.pinCancel.addEventListener('click', closeSheets);
    el.setCancel.addEventListener('click', closeSheets);
    el.settingsForm.addEventListener('submit', saveSettings);

    ['pointerdown', 'keydown', 'touchstart'].forEach(function (type) {
      document.addEventListener(type, function () { noteActivity(); keepAwake(); }, { passive: true, capture: true });
    });
    // Belt and braces against pinch-zoom of the whole page in Safari.
    ['gesturestart', 'gesturechange'].forEach(function (type) {
      document.addEventListener(type, function (event) { event.preventDefault(); });
    });
    document.addEventListener('contextmenu', function (event) {
      if (!(event.target && event.target.tagName === 'INPUT')) event.preventDefault();
    });

    function relayout() { syncPreview(); layoutEditor(); }
    window.addEventListener('resize', relayout);
    window.addEventListener('orientationchange', function () { setTimeout(relayout, 250); });
    el.video.addEventListener('resize', relayout);
    el.video.addEventListener('loadedmetadata', relayout);

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      keepAwake();
      if (state.screen === 'camera' && !state.busy) prepareCamera();
      if (window.BoothShare && window.BoothShare.configured()) window.BoothShare.retryAll();
    });
    window.addEventListener('online', updateShare);
    window.addEventListener('offline', updateShare);
    if (window.BoothShare) window.BoothShare.onChange(updateShare);
    setInterval(updateShare, 2000);
  }

  function registerWorker() {
    if (!('serviceWorker' in navigator) || !/^https?:$/.test(location.protocol)) return;
    if (query.has('nosw')) return;
    navigator.serviceWorker.register('sw.js?v=' + BUILD, { scope: './' }).catch(function () {});
  }

  loadConfig();
  buildPinPad();
  bind();
  applyConfig();
  show('welcome');
  loadArt();
  registerWorker();
  // The first face detection is slow (runtime start, shader compile). Paid
  // for here, while the welcome screen is idle, not while a guest waits.
  setTimeout(function () {
    if (window.BoothFaces) window.BoothFaces.warm().catch(function () {});
  }, 2500);

  window.__booth = { state: state, build: BUILD };
})();
