/*
 * Quinceañera photo booth — web build.
 *
 * Mirrors the native iPad app: same modes, same look names, same strip layout,
 * so a guest cannot tell which one they are standing in front of. Runs offline
 * once cached; the only hard requirement is HTTPS (or localhost), because
 * getUserMedia will not hand over a camera otherwise.
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------- config

  var DEFAULTS = {
    celebrantName: 'Mis Quince',
    eventDate: '',
    hashtag: '',
    theme: 'light',
    // Empty means "use the theme's colour"; a URL param or admin edit overrides.
    accent: '',
    secondary: '',
    adminPIN: '1515',
    /// Link to the shared album for the whole night. Shown as a QR code on
    /// the review screen so guests can grab everything afterwards.
    albumUrl: '',
    enableStrip: true,
    enableSingle: true,
    enableBoomerang: true,
    countdownSeconds: 3,
    stripShotCount: 4,
    idleResetSeconds: 45,
    /// Off unless a printer is actually there: a Print button that opens an
    /// empty AirPrint dialog is worse than no button. `print=1` or the settings
    /// turn it back on.
    enablePrint: false,
    enableShare: true,
    /// The language the booth opens in: 'es' or 'en'. Guests can switch on the
    /// welcome screen; it goes back to this when they finish.
    lang: 'en',
    /// Show tonight's photos on the attract screen between guests.
    slideshow: true,
    /// Video guestbook: a short spoken message for the celebrant.
    enableVideo: true,
    videoSeconds: 15,
    /// Let guests sign their keepsake with a finger before saving it.
    enableSign: true,
    /// Monogram burned into every keepsake. A data URL, set from the admin
    /// panel so it is same-origin and never taints the canvas.
    monogram: '',
    /// Origin of the handoff Worker, e.g. https://quince-booth-share.you.workers.dev
    /// Empty falls back to the album QR, which is what this build did before.
    uploadUrl: '',
    /// Shared secret the Worker checks on upload. A web page cannot keep a
    /// secret, so this is a speed bump, not a lock -- see mdm/README.md.
    uploadKey: ''
  };

  var STORAGE_KEY = 'booth.config.v1';
  /// Bumped when a saved setting needs a one-time correction on load.
  var CONFIG_SCHEMA = 3;

  // ---------------------------------------------------------------- trail

  /// What this copy of the booth is. Shown in the settings so "is this iPad
  /// on the fixed version?" has an answer. Bump it with CACHE in sw.js.
  var BUILD = 25;

  /**
   * A short diary of what the booth was doing, kept in localStorage so it
   * survives the page going away.
   *
   * It exists for one question that cannot be answered from anywhere else:
   * "it took my photo and then I was back at the start". Nothing in this file
   * goes from the shutter to the welcome screen, so that is either a tap, the
   * idle reset, or the browser throwing the page away and loading it again --
   * and only the last of those leaves no trace. The diary does: a page that
   * closes normally writes a last line, and one that is killed cannot.
   *
   * Read it in the settings, under Diagnostics.
   */
  var TRAIL_KEY = 'booth.trail.v1';
  var TRAIL_MAX = 70;
  var trailLog = [];
  /// Empty when the last visit ended normally; otherwise what it was doing.
  var lastEndedBadly = '';
  try { trailLog = JSON.parse(localStorage.getItem(TRAIL_KEY) || '[]') || []; } catch (e) { trailLog = []; }
  if (!Array.isArray(trailLog)) trailLog = [];
  (function () {
    var last = trailLog.length ? String(trailLog[trailLog.length - 1]) : '';
    if (last && !/(page closed|in background)$/.test(last)) lastEndedBadly = last;
  })();

  function trail(what) {
    trailLog.push(new Date().toTimeString().slice(0, 8) + ' ' + what);
    if (trailLog.length > TRAIL_MAX) trailLog.splice(0, trailLog.length - TRAIL_MAX);
    try { localStorage.setItem(TRAIL_KEY, JSON.stringify(trailLog)); } catch (e) { /* private browsing */ }
  }
  function describeError(err) {
    if (!err) return 'unknown';
    return String((err.name ? err.name + ': ' : '') + (err.message || err)).slice(0, 160);
  }

  trail('--- opened, build ' + BUILD + (lastEndedBadly ? ' (last visit did not close normally)' : ''));
  window.addEventListener('error', function (event) {
    trail('ERROR ' + String(event.message || 'script error').slice(0, 160) +
          (event.lineno ? ' @' + event.lineno : ''));
  });
  window.addEventListener('unhandledrejection', function (event) {
    trail('ERROR (promise) ' + describeError(event.reason));
  });
  window.addEventListener('pagehide', function () { trail('page closed'); });
  document.addEventListener('visibilitychange', function () {
    trail(document.visibilityState === 'visible' ? 'back in front' : 'in background');
  });

  // Defaults < URL query (how an MDM Web Clip is configured) < on-device edits.
  var URL_KEYS = {
    name: 'celebrantName', date: 'eventDate', tag: 'hashtag',
    accent: 'accent', secondary: 'secondary', pin: 'adminPIN', theme: 'theme',
    album: 'albumUrl', upload: 'uploadUrl', ukey: 'uploadKey',
    countdown: 'countdownSeconds', shots: 'stripShotCount', idle: 'idleResetSeconds',
    lang: 'lang'
  };

  function loadConfig() {
    var config = Object.assign({}, DEFAULTS);

    var params = new URLSearchParams(location.search);
    Object.keys(URL_KEYS).forEach(function (key) {
      if (!params.has(key)) return;
      var field = URL_KEYS[key];
      var raw = params.get(key);
      config[field] = typeof DEFAULTS[field] === 'number' ? Number(raw) || DEFAULTS[field] : raw;
    });
    ['strip', 'single', 'boomerang', 'print', 'share', 'slideshow',
     'video', 'sign'].forEach(function (key) {
      if (!params.has(key)) return;
      var field = key === 'sign' ? 'enableSign'
        : 'enable' + key.charAt(0).toUpperCase() + key.slice(1);
      config[field] = params.get(key) !== '0' && params.get(key) !== 'false';
    });

    try {
      var saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved) {
        // One-time corrections for settings saved by an earlier build. Saving
        // ANY setting stores all of them, so a device carries values nobody
        // on it ever chose.
        //  - before schema 2: printing became opt-in.
        //  - before schema 3: the booth opens in English. The stored 'es' is
        //    the old default, not a decision; drop it so the link or the new
        //    default applies. A language picked in the settings from here on
        //    is saved with the marker and kept.
        var schema = Number(saved.schema) || 1;
        if (schema < 3) delete saved.lang;
        Object.assign(config, saved);
        if (schema < 2) config.enablePrint = DEFAULTS.enablePrint;
      }
    } catch (e) { /* private browsing or cleared storage: defaults are fine */ }
    config.schema = CONFIG_SCHEMA;

    return sanitize(config);
  }

  function sanitize(config) {
    config.countdownSeconds = clamp(Math.round(config.countdownSeconds), 1, 10);
    config.stripShotCount = clamp(Math.round(config.stripShotCount), 2, 6);
    config.idleResetSeconds = clamp(Math.round(config.idleResetSeconds), 15, 600);
    config.videoSeconds = clamp(Math.round(config.videoSeconds), 5, 60);
    if (!config.enableStrip && !config.enableSingle &&
        !config.enableBoomerang && !config.enableVideo) {
      config.enableStrip = true;
    }
    if (config.theme !== 'dark') config.theme = 'light';
    if (config.lang !== 'es') config.lang = 'en';
    return config;
  }

  function saveConfig() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch (e) {}
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  var config = loadConfig();

  // ---------------------------------------------------------------- language

  /**
   * Every guest-facing string exists in Spanish and English, and the booth
   * shows ONE of them at a time. It used to show both, one under the other,
   * which made every label half the size it could be and unreadable from
   * arm's length. A guest picks on the welcome screen; `guestLang` holds that
   * choice for their session only and is dropped when they finish.
   */
  var guestLang = null;
  function activeLang() { return guestLang || config.lang; }

  /** The chosen language's text, in the shape older callers expect. */
  function L(es, en) {
    return { main: activeLang() === 'en' ? (en || es) : es, sub: '' };
  }

  function t(es, en) { return L(es, en).main; }

  /** Text nodes rather than innerHTML, so a label can never smuggle in markup. */
  function setBiText(node, es, en) { node.textContent = t(es, en); }

  /** Static markup declares its pair as data-es / data-en; this fills it in. */
  function applyLanguage() {
    var lang = activeLang();
    document.documentElement.lang = lang;
    Array.prototype.forEach.call(document.querySelectorAll('[data-es]'), function (node) {
      node.textContent = t(node.getAttribute('data-es'), node.getAttribute('data-en'));
    });
    Array.prototype.forEach.call(document.querySelectorAll('#langToggle button'), function (button) {
      button.classList.toggle('on', button.getAttribute('data-lang') === lang);
    });
  }

  /** Light blue and white, with gold as the accent metal. */
  var THEME_DEFAULTS = {
    light: { accent: '#2f86bf', secondary: '#d3a238' },
    dark: { accent: '#3e9fd6', secondary: '#e8bd52' }
  };

  function themeDefaults() { return THEME_DEFAULTS[config.theme] || THEME_DEFAULTS.light; }
  function accentColor() { return (config.accent || '').trim() || themeDefaults().accent; }
  function secondaryColor() { return (config.secondary || '').trim() || themeDefaults().secondary; }

  // ---------------------------------------------------------------- colour

  var WHITE = [255, 255, 255];
  var NEAR_BLACK = [10, 30, 42];

  function parseHex(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return [47, 134, 191];
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  /** Blend toward a target colour: t=0 keeps it, t=1 becomes the target. */
  function mix(hex, target, t) {
    var c = parseHex(hex);
    return 'rgb(' + c.map(function (v, i) {
      return Math.round(v + (target[i] - v) * t);
    }).join(',') + ')';
  }

  // ---------------------------------------------------------------- catalogs

  // Every look is a plain CSS filter string, used verbatim for both the live
  // preview and the canvas render. That is what keeps the two identical.
  // `title` is Spanish and `sub` is English; the booth shows one of them.
  var FILTERS = [
    { id: 'none', title: 'Original', sub: 'No filter', emoji: '🌈', css: 'none' },
    { id: 'noir', title: 'B y N', sub: 'B&W', emoji: '⚫️', css: 'grayscale(1) contrast(1.12)' },
    { id: 'vintage', title: 'Vintage', sub: 'Sepia', emoji: '🟤', css: 'sepia(.8) saturate(1.15) contrast(1.05) brightness(1.02)' },
    { id: 'glow', title: 'Brillo', sub: 'Glow', emoji: '✨', css: 'brightness(1.12) saturate(1.12) contrast(.92) blur(.4px)' },
    { id: 'rosa', title: 'Rosa', sub: 'Rose', emoji: '🌸', css: 'saturate(1.3) hue-rotate(-12deg) brightness(1.05)' },
    { id: 'vivid', title: 'Vívido', sub: 'Vivid', emoji: '🔆', css: 'saturate(1.5) contrast(1.15)' },
    { id: 'frio', title: 'Frío', sub: 'Cool', emoji: '❄️', css: 'hue-rotate(18deg) saturate(1.2) brightness(1.04)' }
  ];

  /**
   * Prop palette. Each category holds items that are either an emoji glyph or a
   * piece of artwork (a PNG with an alpha channel, served from the booth).
   * Artwork listed in props/manifest.json is merged in at boot, so adding a new
   * prop is a file plus a line of JSON - no code change.
   */
  var PROP_CATEGORIES = [
    { id: 'corona', title: 'Corona', sub: 'Crowns',
      items: ['👑', '👸', '💎', '🎀', '🌹'] },
    { id: 'cara', title: 'Cara', sub: 'Faces',
      items: ['🕶️', '🤓', '🥸', '💋', '😎', '🤠', '🎭', '🦄'] },
    { id: 'fiesta', title: 'Fiesta', sub: 'Party',
      items: ['🎉', '🎊', '🪅', '🎈', '🥳', '💃', '🕺', '🎸'] },
    { id: 'amor', title: 'Amor', sub: 'Love',
      items: ['💖', '✨', '⭐️', '💫', '🌟', '🦋', '🌸', '🍰'] }
  ];


  var MODES = {
    strip: { emoji: '🎞️', title: 'Tira de fotos', sub: 'Photo strip',
             shoot: 'Tomar fotos', shootSub: 'Take photos' },
    single: { emoji: '📸', title: 'Una foto', sub: 'One photo',
              hint: 'Un solo disparo', hintEn: 'A single shot',
              shoot: 'Tomar foto', shootSub: 'Take photo' },
    boomerang: { emoji: '🔁', title: 'Boomerang', sub: 'Boomerang',
                 hint: 'Un GIF en movimiento', hintEn: 'A moving GIF',
                 shoot: 'Grabar', shootSub: 'Record' },
    video: { emoji: '🎥', title: 'Mensaje', sub: 'Video message',
             hint: 'Un mensaje en video', hintEn: 'A short video message',
             shoot: 'Grabar', shootSub: 'Record' }
  };

  /** The line under a mode's name. A strip's depends on how many it takes. */
  function modeHint(id) {
    if (id === 'strip') {
      return t(config.stripShotCount + ' fotos seguidas', config.stripShotCount + ' photos in a row');
    }
    return t(MODES[id].hint, MODES[id].hintEn);
  }

  var BOOMERANG = { frames: 14, interval: 1000 / 12, delay: 0.07, width: 480 };

  /** Double-tap window for removing a prop. */
  var DOUBLE_TAP_MS = 400;

  /** How long the operator holds the corner to reach the settings. */
  var HOLD_MS = 3000;

  // ---------------------------------------------------------------- state

  var state = {
    phase: 'attract',
    mode: 'strip',
    filter: FILTERS[0],
    props: [],
    shots: [],
    shotIndex: 0,
    result: null,
    propCategory: PROP_CATEGORIES[0].id,
    cancelled: false,
    /// Index of the single strip frame being reshot, or -1.
    redoIndex: -1,
    /// The composed keepsake, kept so a signature can be added without
    /// recomposing from the original frames.
    composed: null,
    /// Signature strokes in normalised coordinates.
    strokes: []
  };

  /**
   * Whose turn it is. Bumped whenever the turn changes hands: a new guest,
   * Retake, Done, the idle reset, the watchdog.
   *
   * Several things here finish late -- a photo still being encoded, a strip
   * being rebuilt after a crown was added, the camera still opening. Each
   * remembers the turn it was started for and drops its result if the turn
   * has moved on. Without that, a guest who tapped Done a moment after
   * signing was sent to the welcome screen and then yanked back to their own
   * result; tapping Retake after adding a crown published an EMPTY strip.
   */
  var turn = 0;

  var el = {};
  ['attract', 'capture', 'review', 'video', 'stage', 'frameWrap', 'frame', 'shots', 'overlay',
   'rail', 'exitBtn', 'modeChip', 'shootBtn', 'shootLabel', 'filterBtn', 'filterTray', 'filterRow',
   'modeCards', 'langToggle', 'settingsBtn',
   'resultImg', 'actionPane', 'toast', 'hotcorner', 'attractName',
   'attractDate', 'attractTag', 'sparkles', 'pinModal', 'pinInput', 'pinError',
   'signModeBand', 'signModeFull', 'signHint', 'signScroll', 'signUp', 'signDown', 'signPos',
   'pinCancel', 'pinOk', 'adminModal', 'adminBody', 'adminDone', 'adminReset',
   'printArea', 'printImg', 'cameraNotice', 'cameraNoticeTitle', 'cameraNoticeDetail',
   'gallery', 'galleryRow', 'warnings', 'redoRow', 'redoThumbs',
   'resultVideo', 'signModal', 'signStage', 'signImg', 'signCanvas', 'signColors',
   'signUndo', 'signClear', 'signCancel', 'signDone',
   'decorModal', 'decorWrap', 'decorFrames', 'decorStage', 'decorImg', 'decorProps',
   'decorCats', 'decorRow', 'decorCancel', 'decorAll', 'decorClear',
   'decorDone'].forEach(function (id) { el[id] = document.getElementById(id); });

  // ---------------------------------------------------------------- helpers

  function enabledModes() {
    var list = [];
    if (config.enableStrip) list.push('strip');
    if (config.enableSingle) list.push('single');
    if (config.enableBoomerang) list.push('boomerang');
    if (config.enableVideo && supportsVideoRecording() && videoModeAvailable) list.push('video');
    return list.length ? list : ['strip'];
  }

  /// MediaRecorder reached Safari in 14.3; hide the mode rather than offer a
  /// button that cannot work.
  function supportsVideoRecording() {
    return typeof MediaRecorder !== 'undefined' && !!videoMimeType();
  }

  /// Safari records MP4, Chromium WebM. Pick whatever this browser admits to.
  function videoMimeType() {
    var candidates = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm'
    ];
    for (var i = 0; i < candidates.length; i++) {
      try {
        if (MediaRecorder.isTypeSupported(candidates[i])) return candidates[i];
      } catch (e) { /* older engines throw instead of returning false */ }
    }
    return '';
  }

  function totalShots() { return state.mode === 'strip' ? config.stripShotCount : 1; }

  function hashtagText() {
    var tag = (config.hashtag || '').trim();
    if (!tag) return '';
    return tag.charAt(0) === '#' ? tag : '#' + tag;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  var toastTimer;
  function toast(message) {
    el.toast.textContent = message;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.classList.remove('show'); }, 2600);
  }

  // ---------------------------------------------------------------- sound

  var audio;
  function tone(freq, duration, type, gain) {
    try {
      if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
      var osc = audio.createOscillator();
      var amp = audio.createGain();
      osc.type = type || 'sine';
      osc.frequency.value = freq;
      amp.gain.setValueAtTime(gain || 0.12, audio.currentTime);
      amp.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + duration);
      osc.connect(amp).connect(audio.destination);
      osc.start();
      osc.stop(audio.currentTime + duration);
    } catch (e) { /* muted device or no WebAudio: the booth still works */ }
  }

  // There is no audible countdown: the booth sits in a room with a DJ, and
  // a synthetic voice counting over the music was more irritating than
  // helpful. The digit on screen and the shutter click are the cues.
  function shutter() { tone(1600, 0.06, 'square', 0.12); setTimeout(function () { tone(900, 0.09, 'square', 0.1); }, 60); }
  function buzz() { if (navigator.vibrate) { try { navigator.vibrate(18); } catch (e) {} } }

  // ---------------------------------------------------------------- QR

  /// Only http(s) links become a QR: a typo should show nothing rather than a
  /// code that sends a phone somewhere strange.
  function albumLink() {
    var url = (config.albumUrl || '').trim();
    return /^https?:\/\/\S+$/i.test(url) ? url : '';
  }

  /// Crisp vector QR, built from the module matrix so it stays sharp at any
  /// size and needs no canvas.
  function qrSvg(text) {
    if (!window.qrcode) return '';
    var qr = window.qrcode(0, 'H');
    qr.addData(text);
    qr.make();

    var count = qr.getModuleCount();
    var quiet = 4;
    var total = count + quiet * 2;
    var rects = '';
    for (var row = 0; row < count; row++) {
      for (var col = 0; col < count; col++) {
        if (qr.isDark(row, col)) {
          rects += '<rect x="' + (col + quiet) + '" y="' + (row + quiet) + '" width="1" height="1"/>';
        }
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total +
           '" shape-rendering="crispEdges" role="img" aria-label="Código QR">' +
           '<rect width="' + total + '" height="' + total + '" fill="#ffffff"/>' +
           '<g fill="#000000">' + rects + '</g></svg>';
  }

  // ---------------------------------------------------------------- gallery

  /// Blob URLs stay alive while they are on screen, so the list is bounded.
  var GALLERY_MAX = 24;
  var GALLERY_SHOWN = 5;
  var gallery = [];
  var galleryOffset = 0;
  var galleryTimer = null;

  function rememberKeepsake(url) {
    gallery.unshift(url);
    while (gallery.length > GALLERY_MAX) URL.revokeObjectURL(gallery.pop());
  }

  /// Video messages are large, and this build has no disk to put them on, so
  /// only the last few are kept alive for the host to collect.
  var VIDEO_KEEP = 6;
  var retainedVideos = [];

  function retainVideo(url) {
    retainedVideos.push(url);
    while (retainedVideos.length > VIDEO_KEEP) URL.revokeObjectURL(retainedVideos.shift());
  }

  function renderGallery() {
    if (!config.slideshow || !gallery.length) {
      el.gallery.classList.add('hidden');
      el.galleryRow.innerHTML = '';
      return;
    }
    el.gallery.classList.remove('hidden');
    el.galleryRow.innerHTML = '';
    var shown = Math.min(GALLERY_SHOWN, gallery.length);
    for (var i = 0; i < shown; i++) {
      var img = document.createElement('img');
      img.src = gallery[(galleryOffset + i) % gallery.length];
      img.alt = '';
      img.style.animationDelay = (i * 0.07) + 's';
      el.galleryRow.appendChild(img);
    }
  }

  function startGalleryRotation() {
    clearInterval(galleryTimer);
    renderGallery();
    if (!config.slideshow) return;
    galleryTimer = setInterval(function () {
      if (state.phase !== 'attract' || gallery.length <= GALLERY_SHOWN) return;
      galleryOffset = (galleryOffset + 1) % gallery.length;
      renderGallery();
    }, 5000);
  }

  function stopGalleryRotation() {
    clearInterval(galleryTimer);
    galleryTimer = null;
  }

  // ---------------------------------------------------------------- health

  /// Operator-facing warnings. The booth failing quietly halfway through the
  /// night is the failure mode that actually costs you the party.
  var warnings = {};

  function setWarning(key, text) {
    if (text) warnings[key] = text; else delete warnings[key];
    var keys = Object.keys(warnings);
    el.warnings.classList.toggle('hidden', keys.length === 0);
    el.warnings.innerHTML = '';
    keys.forEach(function (k) {
      var chip = document.createElement('div');
      chip.className = 'warn';
      chip.textContent = warnings[k];
      el.warnings.appendChild(chip);
    });
  }

  function watchHealth() {
    function checkNetwork() {
      // Offline does not stop the booth, but it does silently kill sharing.
      setWarning('net', navigator.onLine ? null : t('Sin Wi-Fi', 'Offline'));
    }
    window.addEventListener('online', checkNetwork);
    window.addEventListener('offline', checkNetwork);
    checkNetwork();

    // Photos waiting to upload are safe on the tablet, but the operator
    // should know before the queue is the whole night.
    if (window.BoothShare) {
      window.BoothShare.onChange(function (share) {
        setWarning('upload', share.pending
          ? t(share.pending + ' sin subir', share.pending + ' waiting to upload')
          : null);
        // The browser is refusing to keep photos (a private tab, or a full
        // disk). They still upload, but a reload would lose any that have not.
        setWarning('store', share.persistent === false
          ? t('No se guardan en la tablet', 'Not being kept on this device')
          : null);
        updateShareStatus();
      });
    }

    // Battery status is unavailable in Safari; the native app covers iPad.
    if (navigator.getBattery) {
      navigator.getBattery().then(function (battery) {
        function check() {
          var percent = Math.round(battery.level * 100);
          setWarning('battery',
            (!battery.charging && percent <= 20) ? '🔋 ' + percent + '% · ' + t('Conéctala', 'Plug in') : null);
        }
        battery.addEventListener('levelchange', check);
        battery.addEventListener('chargingchange', check);
        check();
      }).catch(function () {});
    }

    function checkStorage() {
      if (!navigator.storage || !navigator.storage.estimate) return;
      navigator.storage.estimate().then(function (estimate) {
        if (!estimate || !estimate.quota) return;
        var freeMB = (estimate.quota - (estimate.usage || 0)) / 1048576;
        setWarning('storage', freeMB < 120 ? t('Poco espacio', 'Low storage') : null);
      }).catch(function () {});
    }
    checkStorage();
    setInterval(checkStorage, 60000);
  }

  // ---------------------------------------------------------------- theming

  function applyTheme() {
    loadMonogram();
    var root = document.documentElement;
    root.setAttribute('data-theme', config.theme);

    // Only pin the custom properties when the operator actually chose a
    // colour; otherwise the stylesheet's own theme tokens win.
    [['--accent', config.accent], ['--secondary', config.secondary]].forEach(function (pair) {
      var value = (pair[1] || '').trim();
      if (value) root.style.setProperty(pair[0], value);
      else root.style.removeProperty(pair[0]);
    });
    el.attractName.textContent = config.celebrantName || 'Mis Quince';
    el.attractDate.textContent = (config.eventDate || '').toUpperCase();
    // A name much longer than "Mis Quince" is shrunk rather than left to
    // wrap down the screen and push the cards off the bottom of a phone.
    var letters = String(config.celebrantName || '').length;
    root.style.setProperty('--name-scale', letters > 16 ? Math.max(0.42, 16 / letters).toFixed(3) : '1');
    root.style.setProperty('--date-scale', String(config.eventDate || '').length > 24 ? '0.35' : '1');
    el.attractTag.textContent = hashtagText();
    document.title = (config.celebrantName || 'Cabina de Fotos') + ' · Photo Booth';
  }

  function buildSparkles() {
    var html = '';
    for (var i = 0; i < 22; i++) {
      var x = Math.random() * 96 + 2;
      var y = Math.random() * 92 + 2;
      var size = Math.random() * 18 + 10;
      var delay = (Math.random() * 2.4).toFixed(2);
      html += '<i style="left:' + x.toFixed(1) + '%;top:' + y.toFixed(1) + '%;font-size:' +
        size.toFixed(0) + 'px;animation-delay:' + delay + 's">' + (i % 3 ? '✦' : '✧') + '</i>';
    }
    el.sparkles.innerHTML = html;
  }

  // ---------------------------------------------------------------- camera

  var stream = null;
  var cameraReady = false;
  /// False once we know the microphone is unavailable, which hides the video
  /// mode rather than offering a message that would record silence.
  var videoModeAvailable = true;

  /**
   * A booth that silently refuses to start is the worst possible failure, so
   * every way this can go wrong gets its own explanation on screen.
   */
  function showCameraNotice(title, detail) {
    el.cameraNoticeTitle.textContent = title;
    el.cameraNoticeDetail.textContent = detail;
    el.cameraNotice.classList.remove('hidden');
  }

  function hideCameraNotice() { el.cameraNotice.classList.add('hidden'); }

  /// How long the camera gets to answer. On an iPad the first tap of the day
  /// raises a permission prompt; if nobody answers it the request never
  /// settles, and the booth used to wait on "starting the camera" for ever.
  var CAMERA_TIMEOUT_MS = 30000;

  function withTimeout(promise, ms, name) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        var error = new Error(name);
        error.name = name;
        reject(error);
      }, ms);
      promise.then(function (value) { clearTimeout(timer); resolve(value); },
                   function (error) { clearTimeout(timer); reject(error); });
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

  /** Is the camera delivering pictures right now? Open is not the same thing. */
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
  }

  /**
   * Make sure there is a working camera before a photo is taken with it.
   *
   * The system can take the camera away at any time: another app, a call, the
   * iPad being locked and woken. The preview then freezes or goes black, and
   * the booth used to go on taking -- and publishing -- black photos.
   */
  var reopening = null;
  function ensureCamera() {
    if (cameraReady && cameraLive()) return Promise.resolve(true);
    if (reopening) return reopening;
    reopening = (async function () {
      // A track that is only muted is usually an interruption about to end
      // (coming back from another app, the iPad waking). Give it a few
      // seconds: asking for the camera afresh can raise the permission
      // prompt again, with nobody there to answer it.
      if (cameraReady && stream) {
        for (var waited = 0; waited < 3000; waited += 200) {
          await sleep(200);
          if (cameraLive()) return true;
        }
      }
      trail('camera not delivering pictures: reopening it');
      dropCamera();
      return startCamera();
    })();
    reopening.then(function () { reopening = null; }, function () { reopening = null; });
    return reopening;
  }

  var SECURE_ORIGIN = window.isSecureContext ||
    location.hostname === 'localhost' || location.hostname === '127.0.0.1';

  /// One request for the camera at a time. Two at once -- a reopen still in
  /// flight when a guest taps a card -- and the loser tore down the winner.
  var opening = null;
  function startCamera() {
    if (cameraReady) return Promise.resolve(true);
    if (opening) return opening;
    opening = openTheCamera();
    opening.then(function () { opening = null; }, function () { opening = null; });
    return opening;
  }

  async function openTheCamera() {
    if (cameraReady) return true;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (!SECURE_ORIGIN) {
        showCameraNotice(
          t('Se necesita HTTPS', 'This page needs HTTPS'),
          'Browsers only hand over the camera on a secure origin. Open the booth over https://, or run it from localhost while testing.');
      } else {
        showCameraNotice(
          t('Cámara no disponible', 'Camera unavailable'),
          'This browser will not give the page a camera. On an iPad, open the booth in Safari or from its Home Screen icon.');
      }
      return false;
    }

    var constraints = { video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 } } };
    var wantAudio = config.enableVideo && supportsVideoRecording();

    try {
      try {
        stream = await openCamera(Object.assign({}, constraints, { audio: wantAudio }));
      } catch (audioError) {
        // A booth that takes photos beats no booth: if the microphone is
        // refused or missing, carry on without the video guestbook.
        if (!wantAudio || (audioError && audioError.name === 'CameraTimeout')) throw audioError;
        stream = await openCamera(Object.assign({}, constraints, { audio: false }));
      }

      videoModeAvailable = stream.getAudioTracks().length > 0;
      el.video.srcObject = stream;
      try {
        await withTimeout(el.video.play(), 8000, 'PlayTimeout');
      } catch (playError) {
        // A play() that never settles is not worth losing the camera over:
        // the frames arrive regardless. A real refusal still counts.
        if (!playError || playError.name !== 'PlayTimeout') throw playError;
      }
      cameraReady = true;
      hideCameraNotice();
      setWarning('camera', null);

      // The system can take the camera back. Say so, and if a guest is
      // standing at the camera screen, get it back without being asked.
      var opened = stream;
      var track = stream.getVideoTracks()[0];
      if (track) {
        track.addEventListener('ended', function () {
          if (stream !== opened) return;
          cameraReady = false;
          trail('camera stopped by the system');
          setWarning('camera', t('Cámara detenida', 'Camera stopped'));
          if (state.phase === 'ready') ensureCamera();
        });
      }
      return true;
    } catch (err) {
      var name = err && err.name;
      trail('camera would not start: ' + describeError(err));
      dropCamera();
      if (name === 'CameraTimeout') {
        showCameraNotice(
          t('La cámara no responde', 'The camera is not answering'),
          'If the iPad is asking for permission to use the camera, tap Allow and then tap a card again. Otherwise close the booth and open it again.');
      } else if (name === 'NotAllowedError' || name === 'SecurityError') {
        showCameraNotice(
          t('Permite la cámara', 'Camera access is off'),
          'Allow camera access for this page and tap again. In Safari: aA in the address bar → Website Settings → Camera → Allow. If the booth is embedded in another page, open it in its own tab instead.');
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        showCameraNotice(
          t('No se encontró una cámara', 'No camera found'),
          'This device has no camera the booth can use.');
      } else if (name === 'NotReadableError') {
        showCameraNotice(
          t('La cámara está ocupada', 'Camera is busy'),
          'Another app is using the camera. Close it and tap again.');
      } else {
        showCameraNotice(
          t('No se pudo abrir la cámara', 'Could not start the camera'),
          (err && err.message) || 'Unknown error.');
      }
      return false;
    }
  }

  // Keeps the iPad awake between guests. The browser releases the lock on its
  // own when the page hides, so re-request on the way back — but only when we
  // are not already holding a live one.
  var wakeLock = null;
  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    if (wakeLock && !wakeLock.released) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
    } catch (e) {
      wakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    requestWakeLock();
    // Coming back from another app is exactly when the camera has been lost.
    if (state.phase === 'ready' && cameraReady) ensureCamera();
  });

  // ---------------------------------------------------------------- rendering

  /**
   * Can a canvas apply a CSS filter as it draws? Safari cannot, and the saved
   * photo has to be filtered pixel by pixel there instead.
   *
   * This is tested by DOING it. The check used to assign `ctx.filter` and
   * read it back -- but in a browser with no such property the assignment
   * simply creates one, and it reads back perfectly. So the booth believed
   * Safari could do it, never took the fallback, and on an iPad a guest who
   * chose black-and-white saw it in the preview and got a colour photo.
   */
  var supportsCanvasFilter = (function () {
    try {
      var canvas = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      var ctx = canvas.getContext('2d');
      ctx.filter = 'invert(1)';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 2, 2);
      // White drawn through invert() is black -- if the filter was applied.
      return ctx.getImageData(0, 0, 1, 1).data[0] < 128;
    } catch (e) { return false; }
  })();
  trail('canvas filters: ' + (supportsCanvasFilter ? 'built in' : 'done by hand'));

  /**
   * Make `box` the largest rectangle of the given shape that fits `container`.
   * Used for the camera preview and for the photo in the props editor: both
   * must be exactly the photo's shape, or what is on screen is not what is
   * taken. Done here rather than in CSS because the pure-CSS ways of saying
   * "contain, at this ratio" either need container queries or break when the
   * limiting side changes.
   */
  function fitBox(container, box, ratio) {
    var r = container.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    var w = Math.floor(Math.min(r.width, r.height * ratio));
    var h = Math.round(w / ratio);
    box.style.width = w + 'px';
    box.style.height = h + 'px';
    return { w: w, h: h };
  }

  /**
   * Size the preview, then scale the video inside it so the 4:3 centre crop
   * that becomes the photo fills the box exactly. Whatever else the sensor
   * sees is clipped, so the preview never shows more than the photo will hold.
   */
  function syncCropRegion() {
    if (!el.frame || !el.frameWrap) return;
    var size = fitBox(el.frameWrap, el.frame, 4 / 3);
    var vw = el.video.videoWidth, vh = el.video.videoHeight;
    if (!size || !vw || !vh) return;
    var scale = size.w / cropRect().sw;
    // The video is positioned by hand, so object-fit has nothing to do.
    el.video.style.width = Math.round(vw * scale) + 'px';
    el.video.style.height = Math.round(vh * scale) + 'px';
  }

  function cropRect() {
    var vw = el.video.videoWidth || 1280;
    var vh = el.video.videoHeight || 960;
    var target = 4 / 3;
    var sw, sh;
    if (vw / vh > target) { sh = vh; sw = vh * target; } else { sw = vw; sh = vw / target; }
    return { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw: sw, sh: sh };
  }

  /**
   * Hand a canvas's memory back now, rather than whenever the browser gets
   * round to it.
   *
   * Safari on an iPad caps the total memory all canvases may hold and is slow
   * to reclaim the ones nobody points at any more. A booth makes about ten
   * large canvases for every guest and runs all night; left to the garbage
   * collector, that is how it starts handing out blank photos at eleven
   * o'clock. Shrinking a canvas to nothing releases its pixels at once.
   */
  function freeCanvas(canvas) {
    if (canvas && canvas.width) { canvas.width = 0; canvas.height = 0; }
  }

  function freeShot(shot) {
    if (!shot) return;
    if (shot.baked && shot.baked !== shot.canvas) freeCanvas(shot.baked);
    freeCanvas(shot.canvas);
    shot.baked = null;
    shot.thumb = null;
    shot.previewUrl = null;
  }

  /** Empty the current set of shots and give their memory back. */
  function dropShots() {
    state.shots.forEach(freeShot);
    state.shots = [];
  }

  function dropComposed() {
    freeCanvas(state.composed);
    state.composed = null;
  }

  /**
   * One finished frame: mirrored and filtered, but *without* props. Props stay
   * data on the shot so each frame of a strip can carry its own, and so a guest
   * can still move them after the shutter has fired.
   */
  function renderFrame(width) {
    var w = Math.round(width);
    var h = Math.round(w * 3 / 4);
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    // Deliberately NOT { alpha: false }. A camera frame is opaque, so a pixel
    // that is still transparent afterwards means nothing was drawn -- which
    // is how frameIsEmpty() tells "the camera had no picture" from "a dark one".
    var ctx = canvas.getContext('2d');
    var crop = cropRect();

    ctx.save();
    if (supportsCanvasFilter) ctx.filter = state.filter.css;
    ctx.translate(w, 0);
    ctx.scale(-1, 1); // mirror, so the photo matches what the guest just saw
    ctx.drawImage(el.video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
    ctx.restore();

    if (!supportsCanvasFilter) applyFilterFallback(ctx, w, h, state.filter.css);
    return canvas;
  }

  /**
   * Did the camera actually put a picture in this frame?
   *
   * Now and then it has nothing to hand over at the instant it is asked: the
   * stream has just been reopened, or the system is between frames. Drawing
   * from it then draws nothing, without an error, and the booth used to carry
   * on and publish the result -- a white rectangle in Safari, a black one in
   * Chrome. An untouched canvas is transparent, a photograph never is.
   */
  function frameIsEmpty(canvas) {
    try {
      var probe = document.createElement('canvas');
      probe.width = 8; probe.height = 6;
      var ctx = probe.getContext('2d');
      ctx.drawImage(canvas, 0, 0, 8, 6);
      var data = ctx.getImageData(0, 0, 8, 6).data;
      for (var i = 3; i < data.length; i += 4) if (data[i] !== 0) return false;
      return true;
    } catch (e) {
      return false;                 // cannot tell: assume the photo is fine
    }
  }

  function cameraState() {
    var track = stream && stream.getVideoTracks()[0];
    return el.video.videoWidth + 'x' + el.video.videoHeight + ', readyState ' + el.video.readyState +
           (el.video.paused ? ', paused' : '') + ', track ' + (track ? track.readyState + (track.muted ? '/muted' : '') : 'none');
  }

  /**
   * One shot from the camera, and never an empty one. Tries again for about a
   * second, reopens the camera once, and only then gives up -- with an error
   * the caller turns into "something went wrong", not a blank keepsake.
   */
  async function captureShot(width) {
    for (var attempt = 1; attempt <= 6; attempt++) {
      var shot = newShot(width);
      // A camera that has ended keeps showing its last frame, which is not
      // transparent: count that as no picture too.
      var track = stream && stream.getVideoTracks()[0];
      var ended = !track || track.readyState === 'ended';
      if (!ended && !frameIsEmpty(shot.canvas)) return shot;
      freeShot(shot);
      trail('the camera gave an empty picture (try ' + attempt + '): ' + cameraState());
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

  /**
   * A captured frame: the bare photo plus its own props. The props the guest
   * had on screen when the shutter fired are copied in, so the shot looks like
   * the preview, but from here on each frame owns them.
   */
  function newShot(width) {
    return { canvas: renderFrame(width), props: cloneProps(state.props), baked: null };
  }

  function cloneProps(props) {
    return props.map(function (prop) {
      return { id: nextPropId(), glyph: prop.glyph, src: prop.src, aspect: prop.aspect,
               anchor: prop.anchor, face: prop.face, x: prop.x, y: prop.y, h: prop.h, r: prop.r };
    });
  }

  /** The shot with its props drawn in, ready to compose or thumbnail. */
  function frameImage(shot) {
    if (shot.baked) return shot.baked;
    if (!shot.props.length) { shot.baked = shot.canvas; return shot.baked; }

    var w = shot.canvas.width, h = shot.canvas.height;
    var canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext('2d', { alpha: false });
    ctx.drawImage(shot.canvas, 0, 0);
    drawProps(ctx, w, h, shot.props);
    shot.baked = canvas;
    return canvas;
  }

  /** Call after editing a shot's props so the next compose redraws it. */
  function invalidateShot(shot) {
    if (!shot) return;
    if (shot.baked && shot.baked !== shot.canvas) freeCanvas(shot.baked);
    shot.baked = null;
    shot.thumb = null;
  }

  /**
   * The thumbnail of a shot, for the strip-progress row and the redo row.
   * Encoded once, from a 240px canvas: the first version re-encoded every
   * shot at full 1440px on every shutter, which is where most of the stall
   * between frames of a strip came from.
   */
  function shotThumb(shot) {
    if (shot.thumb) return shot.thumb;
    var canvas = document.createElement('canvas');
    canvas.width = 240; canvas.height = 180;
    canvas.getContext('2d', { alpha: false }).drawImage(frameImage(shot), 0, 0, 240, 180);
    shot.thumb = canvas.toDataURL('image/jpeg', 0.75);
    freeCanvas(canvas);
    return shot.thumb;
  }

  /**
   * How large a prop renders. `h` is the prop's height as a fraction of the
   * frame; artwork keeps its own aspect ratio, emoji are square.
   */
  function propSize(prop, frameHeight) {
    var h = Math.max(prop.h * frameHeight * 0.85, 8);
    return { w: h * (prop.aspect || 1), h: h };
  }

  function propFontSize(prop, frameHeight) { return propSize(prop, frameHeight).h; }

  function drawProps(ctx, w, h, props) {
    (props || []).forEach(function (prop) {
      var size = propSize(prop, h);
      ctx.save();
      ctx.translate(prop.x * w, prop.y * h);
      ctx.rotate(prop.r * Math.PI / 180);
      if (prop.src) {
        var art = propArt(prop.src);
        // Artwork that has not finished loading is skipped rather than drawn
        // as a broken box; the guest can only place one once it has loaded.
        if (art) ctx.drawImage(art, -size.w / 2, -size.h / 2, size.w, size.h);
      } else {
        ctx.font = size.h + 'px "Apple Color Emoji", "Segoe UI Emoji", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(prop.glyph, 0, 0);
      }
      ctx.restore();
    });
  }

  /**
   * Per-pixel stand-in for the CSS filters above, for browsers without canvas
   * `filter`. Covers every function we actually use except blur, which is
   * decorative and simply skipped.
   */
  function applyFilterFallback(ctx, w, h, css) {
    if (!css || css === 'none') return;
    var ops = [];
    var re = /(grayscale|sepia|saturate|contrast|brightness|hue-rotate)\(([-0-9.]+)(deg|%)?\)/g;
    var match;
    while ((match = re.exec(css)) !== null) {
      var value = parseFloat(match[2]);
      if (match[3] === '%') value /= 100;
      ops.push({ name: match[1], value: value });
    }
    if (!ops.length) return;

    var image = ctx.getImageData(0, 0, w, h);
    var d = image.data;

    for (var i = 0; i < d.length; i += 4) {
      var r = d[i], g = d[i + 1], b = d[i + 2];
      for (var k = 0; k < ops.length; k++) {
        var op = ops[k], amount = op.value, lum;
        switch (op.name) {
          case 'grayscale':
            lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            r += (lum - r) * amount; g += (lum - g) * amount; b += (lum - b) * amount;
            break;
          case 'sepia':
            var sr = 0.393 * r + 0.769 * g + 0.189 * b;
            var sg = 0.349 * r + 0.686 * g + 0.168 * b;
            var sb = 0.272 * r + 0.534 * g + 0.131 * b;
            r += (sr - r) * amount; g += (sg - g) * amount; b += (sb - b) * amount;
            break;
          case 'saturate':
            lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            r = lum + (r - lum) * amount; g = lum + (g - lum) * amount; b = lum + (b - lum) * amount;
            break;
          case 'contrast':
            r = (r - 128) * amount + 128; g = (g - 128) * amount + 128; b = (b - 128) * amount + 128;
            break;
          case 'brightness':
            r *= amount; g *= amount; b *= amount;
            break;
          case 'hue-rotate':
            var a = amount * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
            var nr = (0.213 + cos * 0.787 - sin * 0.213) * r + (0.715 - cos * 0.715 - sin * 0.715) * g + (0.072 - cos * 0.072 + sin * 0.928) * b;
            var ng = (0.213 - cos * 0.213 + sin * 0.143) * r + (0.715 + cos * 0.285 + sin * 0.140) * g + (0.072 - cos * 0.072 - sin * 0.283) * b;
            var nb = (0.213 - cos * 0.213 - sin * 0.787) * r + (0.715 - cos * 0.715 + sin * 0.715) * g + (0.072 + cos * 0.928 + sin * 0.072) * b;
            r = nr; g = ng; b = nb;
            break;
        }
      }
      d[i] = r < 0 ? 0 : (r > 255 ? 255 : r);
      d[i + 1] = g < 0 ? 0 : (g > 255 ? 255 : g);
      d[i + 2] = b < 0 ? 0 : (b > 255 ? 255 : b);
    }
    ctx.putImageData(image, 0, 0);
  }

  // ---------------------------------------------------------------- composition

  function roundRectPath(ctx, x, y, w, h, r) {
    if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); return; }
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function seededRandom(seed) {
    var s = seed >>> 0;
    return function () {
      s ^= s << 13; s >>>= 0;
      s ^= s >> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  function drawBackground(ctx, w, h) {
    var accent = accentColor();
    var gold = secondaryColor();

    var gradient = ctx.createLinearGradient(0, 0, w * 0.3, h);
    gradient.addColorStop(0, mix(accent, WHITE, 0.56));
    gradient.addColorStop(0.4, mix(accent, WHITE, 0.86));
    gradient.addColorStop(0.66, '#ffffff');
    gradient.addColorStop(1, mix(accent, WHITE, 0.64));
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);

    // Deterministic flourishes: reprinting a strip looks like the first one.
    var rand = seededRandom(0x515cea5e);
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = gold;
    var count = Math.max(Math.floor(h / 120), 6);
    for (var i = 0; i < count; i++) {
      var size = 14 + rand() * 20;
      ctx.font = size + 'px system-ui, sans-serif';
      ctx.fillText('✦', rand() * w, rand() * h);
    }
    ctx.restore();

    ctx.strokeStyle = gold;
    ctx.lineWidth = 3;
    roundRectPath(ctx, 20, 20, w - 40, h - 40, 22);
    ctx.stroke();
  }

  function fittedText(ctx, text, cx, cy, maxW, maxH, family, weight, color, shadowColor) {
    if (!text) return;
    var size = maxH;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    for (var guard = 0; guard < 80; guard++) {
      ctx.font = weight + ' ' + Math.round(size) + 'px ' + family;
      var width = ctx.measureText(text).width;
      if (width <= maxW || size <= 9) break;
      size *= 0.94;
    }
    ctx.save();
    ctx.shadowColor = shadowColor || 'rgba(0,0,0,.35)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 2;
    ctx.fillText(text, cx, cy);
    ctx.restore();
  }

  function drawPhotoCell(ctx, canvas, x, y, w, h) {
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.28)';
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 6;
    ctx.fillStyle = '#fff';
    roundRectPath(ctx, x, y, w, h, 18);
    ctx.fill();
    ctx.restore();

    ctx.save();
    roundRectPath(ctx, x + 6, y + 6, w - 12, h - 12, 14);
    ctx.clip();
    ctx.drawImage(canvas, x + 6, y + 6, w - 12, h - 12);
    ctx.restore();
  }

  /// Decoded lazily and cached: the same monogram is drawn on every keepsake.
  var monogramImage = null;
  var monogramSource = '';

  function loadMonogram() {
    var source = (config.monogram || '').trim();
    if (!source) { monogramImage = null; monogramSource = ''; return; }
    if (source === monogramSource && monogramImage) return;

    var img = new Image();
    img.onload = function () { monogramImage = img; monogramSource = source; };
    img.onerror = function () { monogramImage = null; monogramSource = ''; };
    img.src = source;
  }

  /// Draws the monogram centred in `rect`, preserving its aspect ratio.
  function drawMonogram(ctx, x, y, width, height) {
    if (!monogramImage || !monogramImage.width || !monogramImage.height) return false;
    var scale = Math.min(width / monogramImage.width, height / monogramImage.height);
    var w = monogramImage.width * scale;
    var h = monogramImage.height * scale;
    ctx.drawImage(monogramImage, x + (width - w) / 2, y + (height - h) / 2, w, h);
    return true;
  }

  var SCRIPT_FAMILY = '"Snell Roundhand", "Zapfino", cursive';
  var ROUND_FAMILY = 'ui-rounded, -apple-system, system-ui, sans-serif';

  function drawHeaderFooter(ctx, x, width, headerTop, headerHeight, footerTop, footerHeight) {
    var name = config.celebrantName || 'Mis Quince';
    var date = (config.eventDate || '').trim();

    // A monogram takes the top of the header like a crest, and the name and
    // date share what is left.
    var top = headerTop;
    var remaining = headerHeight;
    if (monogramImage) {
      var crest = headerHeight * 0.38;
      if (drawMonogram(ctx, x + width / 2 - crest / 2, top, crest, crest)) {
        top += crest + headerHeight * 0.04;
        remaining = headerHeight - crest - headerHeight * 0.04;
      }
    }

    headerTop = top;
    headerHeight = remaining;
    var nameHeight = date ? headerHeight * 0.62 : headerHeight;

    // Deep ink on a pale ground; a soft white halo keeps it off the gradient.
    var ink = mix(accentColor(), NEAR_BLACK, 0.62);
    var inkSoft = mix(accentColor(), NEAR_BLACK, 0.44);
    var bronze = mix(secondaryColor(), NEAR_BLACK, 0.42);
    var halo = 'rgba(255,255,255,.75)';

    fittedText(ctx, name, x + width / 2, headerTop + nameHeight / 2,
               width, nameHeight * 0.9, SCRIPT_FAMILY, '700', ink, halo);

    if (date) {
      fittedText(ctx, date.toUpperCase(), x + width / 2,
                 headerTop + nameHeight + (headerHeight - nameHeight) / 2,
                 width, (headerHeight - nameHeight) * 0.6, ROUND_FAMILY, '700', inkSoft, halo);
    }

    var footer = hashtagText() || '✦ MIS QUINCE ✦';
    fittedText(ctx, footer, x + width / 2, footerTop + footerHeight / 2,
               width, footerHeight * 0.6, ROUND_FAMILY, '800', bronze, halo);
  }

  function composeStrip(frames, signBand) {
    var W = 1200, pad = 60, gap = 26, header = 240, footer = 150;
    var band = signBand || 0;
    var cellW = W - pad * 2;
    var cellH = Math.round(cellW * 3 / 4);
    var H = header + frames.length * cellH + (frames.length - 1) * gap + footer + band;

    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d', { alpha: false });

    drawBackground(ctx, W, H);
    var y = header;
    frames.forEach(function (shot) {
      drawPhotoCell(ctx, frameImage(shot), pad, y, cellW, cellH);
      y += cellH + gap;
    });
    drawHeaderFooter(ctx, pad, cellW, 26, header - 44, H - band - footer + 14, footer - 34);
    if (band) drawSignatureBand(ctx, pad, H - band, cellW, band);
    return canvas;
  }

  function composeSingle(frame, signBand) {
    var W = 1800, pad = 70, header = 190, footer = 150;
    var band = signBand || 0;
    var photoW = W - pad * 2;
    var photoH = Math.round(photoW * 3 / 4);
    var H = header + photoH + footer + band;

    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d', { alpha: false });

    drawBackground(ctx, W, H);
    drawPhotoCell(ctx, frameImage(frame), pad, header, photoW, photoH);
    drawHeaderFooter(ctx, pad, photoW, 24, header - 44, H - band - footer + 14, footer - 34);
    if (band) drawSignatureBand(ctx, pad, H - band, photoW, band);
    return canvas;
  }

  /**
   * The guest's handwriting, inside the keepsake's own border rather than
   * bolted underneath it. Strokes are normalised to the band they were
   * written in, so a message spanning an iPad lands here at the same
   * proportions instead of being crushed into the keepsake's narrow column.
   */
  function drawSignatureBand(ctx, x, y, w, h) {
    var inset = Math.round(h * 0.1);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h - inset);
    ctx.clip();
    ctx.translate(x, y);
    drawStrokes(ctx, state.signature.strokes, w, h - inset);
    ctx.restore();
  }

  /** A slim themed band so a boomerang still says whose party it was. */
  function decorateBoomerangFrame(ctx, w, h) {
    var bandHeight = Math.round(h * 0.16);
    var gradient = ctx.createLinearGradient(0, h - bandHeight, 0, h);
    gradient.addColorStop(0, 'rgba(0,0,0,0)');
    gradient.addColorStop(1, 'rgba(0,0,0,.62)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, h - bandHeight, w, bandHeight);

    var label = (config.celebrantName || 'Mis Quince');
    var tag = hashtagText();
    if (tag) label += '  ·  ' + tag;
    fittedText(ctx, label, w / 2, h - bandHeight * 0.45, w - 24, bandHeight * 0.46,
               ROUND_FAMILY, '700', '#fff', 'rgba(0,0,0,.6)');
  }

  // ---------------------------------------------------------------- props UI

  var propImages = {};
  var propArtLoaded = false;

  function propArt(src) {
    var img = propImages[src];
    return img && img.complete && img.naturalWidth ? img : null;
  }

  /**
   * Artwork props are PNGs (or any image the browser decodes) listed in
   * props/manifest.json:
   *
   *   [{ "src": "crown-gold.png", "label": "Corona", "sub": "Crown",
   *      "category": "corona" }]
   *
   * They must be served from the booth itself. A cross-origin image taints the
   * canvas, and `toBlob` then refuses to hand back the keepsake - the guest
   * would lose the photo, not just the prop. Anything that fails to load is
   * dropped from the palette rather than offered as a broken tile.
   */
  async function loadPropArt() {
    if (propArtLoaded) return;
    propArtLoaded = true;
    var manifest;
    try {
      var response = await fetch('props/manifest.json', { cache: 'no-cache' });
      if (!response.ok) return;
      manifest = await response.json();
    } catch (err) { return; }
    if (!Array.isArray(manifest)) return;

    var loaded = await Promise.all(manifest.map(function (entry) {
      if (!entry || typeof entry.src !== 'string') return null;
      var src = 'props/' + entry.src.replace(/^\/+/, '');
      return new Promise(function (resolve) {
        var img = new Image();
        img.onload = function () {
          propImages[src] = img;
          resolve({ src: src, aspect: img.naturalWidth / img.naturalHeight,
                    label: entry.label || '', sub: entry.sub || '',
                    anchor: entry.anchor || null,
                    category: entry.category || 'corona' });
        };
        img.onerror = function () { resolve(null); };
        img.src = src;
      });
    }));

    var art = {};
    loaded.forEach(function (item) {
      if (!item) return;
      (art[item.category] = art[item.category] || []).push(item);
    });
    Object.keys(art).forEach(function (id) {
      var category = PROP_CATEGORIES.filter(function (c) { return c.id === id; })[0];
      if (!category) {
        category = { id: id, title: art[id][0].label || id, sub: art[id][0].sub || '', items: [] };
        PROP_CATEGORIES.push(category);
      }
      // Artwork leads the row, in manifest order: it is what we would rather
      // the guest reached for.
      category.items = art[id].concat(category.items);
    });
    if (!el.decorModal.classList.contains('hidden')) buildDecorPalette();
  }

  var propSerial = 0;
  function nextPropId() { return 'p' + (++propSerial) + '-' + Date.now().toString(36); }

  /**
   * A layer of draggable props over some rectangle. The camera preview and the
   * post-capture decorator both use one; they differ only in the element they
   * sit over, the prop list they edit, and when editing is allowed.
   *
   *   host()    the element whose box the normalised coordinates map onto
   *   layer()   the absolutely-positioned container the nodes go in
   *   props()   the array being edited
   *   enabled() whether gestures are live right now
   *   onChange() called after a prop is added, removed or moved
   */
  function propLayer(opts) {
    function rect() { return opts.host().getBoundingClientRect(); }

    function place(node, prop, box) {
      node.style.width = box.w + 'px';
      node.style.height = box.h + 'px';
      node.style.fontSize = box.h + 'px';
      node.style.transform = 'translate(' + (prop.x * box.rw - box.w / 2) + 'px,' +
        (prop.y * box.rh - box.h / 2) + 'px) rotate(' + prop.r + 'deg)';
    }

    function boxFor(prop, r) {
      var size = propSize(prop, r.height);
      return { w: size.w, h: size.h, rw: r.width, rh: r.height };
    }

    function render() {
      var container = opts.layer();
      container.innerHTML = '';
      var r = rect();
      opts.props().forEach(function (prop) {
        var node = document.createElement('div');
        node.className = 'prop';
        if (prop.src) {
          var img = document.createElement('img');
          img.src = prop.src;
          img.alt = '';
          img.draggable = false;
          node.appendChild(img);
        } else {
          node.textContent = prop.glyph;
          node.style.display = 'grid';
          node.style.placeItems = 'center';
        }
        place(node, prop, boxFor(prop, r));
        attach(node, prop);
        container.appendChild(node);
      });
    }

    /** Drag with one finger, pinch/twist with two, double-tap to remove. */
    function attach(node, prop) {
      var pointers = new Map();
      var start = null;
      /// The touch in progress, to tell a tap from a drag when it ends.
      var press = null;

      node.addEventListener('pointerdown', function (event) {
        if (!opts.enabled()) return;
        event.preventDefault();
        event.stopPropagation();
        // The first finger of a new touch arrives with nothing else on the
        // glass. Anything still on record is a finger whose lift was never
        // reported; left there it turns every later drag into a pinch
        // against a ghost, and the prop balloons or shrinks at random.
        if (event.isPrimary) pointers.clear();
        try { node.setPointerCapture(event.pointerId); } catch (e) { /* pointer already gone */ }
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        noteActivity();

        if (pointers.size === 1) press = { at: Date.now(), x: event.clientX, y: event.clientY, tap: true };
        else if (press) press.tap = false;             // a second finger: a pinch, not a tap
        start = snapshot();
      });

      node.addEventListener('pointermove', function (event) {
        if (!pointers.has(event.pointerId) || !start) return;
        event.preventDefault();
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12) press.tap = false;
        apply();
      });

      ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (type) {
        node.addEventListener(type, function (event) {
          if (!pointers.has(event.pointerId)) return;
          pointers.delete(event.pointerId);
          start = pointers.size ? snapshot() : null;
          // No re-render here: `apply()` already wrote the new transform, and
          // rebuilding would throw away the element mid-gesture.
          if (pointers.size) return;
          changed();

          /* Double-tap removes -- and only a double TAP. This used to count
             any two touches within 400 ms, so grabbing a crown, nudging it,
             and grabbing it again to nudge it some more deleted it. A tap is
             a single finger, down and up quickly, without moving.
             The timestamp lives on the prop, not in this closure: the element
             is rebuilt whenever the list re-renders, which would otherwise
             reset the window on every tap. */
          var now = Date.now();
          var tapped = type === 'pointerup' && press && press.tap && now - press.at < 350;
          press = null;
          if (!tapped) { prop.lastTap = 0; return; }
          if (now - (prop.lastTap || 0) < DOUBLE_TAP_MS) {
            prop.lastTap = 0;
            remove(prop.id);
            return;
          }
          prop.lastTap = now;
        });
      });

      function snapshot() {
        var list = Array.from(pointers.values());
        return {
          prop: { x: prop.x, y: prop.y, h: prop.h, r: prop.r },
          centre: centreOf(list),
          spread: spreadOf(list),
          angle: angleOf(list),
          count: list.length
        };
      }

      function centreOf(list) {
        var sx = 0, sy = 0;
        list.forEach(function (p) { sx += p.x; sy += p.y; });
        return { x: sx / list.length, y: sy / list.length };
      }
      function spreadOf(list) {
        if (list.length < 2) return 0;
        return Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y);
      }
      function angleOf(list) {
        if (list.length < 2) return 0;
        return Math.atan2(list[1].y - list[0].y, list[1].x - list[0].x) * 180 / Math.PI;
      }

      function apply() {
        var list = Array.from(pointers.values());
        if (!list.length) return;
        var r = rect();
        var centre = centreOf(list);

        // The centre stays on the photo, so at least half of the prop is
        // always there to take hold of. It was allowed a little way off the
        // edge, and a small prop dragged into a corner went entirely out of
        // sight and out of reach.
        prop.x = clamp(start.prop.x + (centre.x - start.centre.x) / r.width, 0, 1);
        prop.y = clamp(start.prop.y + (centre.y - start.centre.y) / r.height, 0, 1);

        if (list.length >= 2 && start.count >= 2 && start.spread > 0) {
          // Not smaller than two fingertips can get hold of again -- a crown
          // pinched down to a speck could never be pinched back up -- unless
          // it was already smaller, as one fitted to a face in a group can be.
          prop.h = clamp(start.prop.h * (spreadOf(list) / start.spread), Math.min(start.prop.h, 0.12), 0.8);
          prop.r = start.prop.r + (angleOf(list) - start.angle);
        }

        place(node, prop, boxFor(prop, r));
      }
    }

    function changed() { if (opts.onChange) opts.onChange(); noteActivity(); }

    function add(item) {
      var props = opts.props();
      if (props.length >= 8) { toast(t('¡Ya hay muchos!', 'That’s plenty of props')); return; }
      var offset = (props.length % 4) * 0.07;
      var prop = { id: nextPropId(), x: 0.4 + offset, y: 0.36 + offset * 0.4, h: 0.26, r: 0 };
      if (typeof item === 'string') prop.glyph = item;
      else { prop.src = item.src; prop.aspect = item.aspect || 1; prop.anchor = item.anchor || null; }
      // Anchored artwork lands on a face when the layer knows about one.
      if (opts.fit) opts.fit(prop);
      props.push(prop);
      render();
      changed();
      if (opts.afterAdd) opts.afterAdd(prop);
    }

    function remove(id) {
      var props = opts.props();
      // Edit the array in place: the decorator hands us a shot's own prop list
      // and reassigning would only rebind our local copy.
      var keep = props.filter(function (p) { return p.id !== id; });
      props.length = 0;
      keep.forEach(function (p) { props.push(p); });
      render();
      changed();
    }

    function clear() {
      var props = opts.props();
      props.length = 0;
      render();
      changed();
    }

    return {
      render: render, add: add, remove: remove, clear: clear,
      count: function () { return opts.props().length; }
    };
  }

  // ---------------------------------------------------------------- UI build

  function setPillLabel(button, es, en) { setBiText(button, es, en); }

  /** Everything whose words or contents depend on settings or language. */
  function buildControls() {
    buildModeCards();
    buildFilters();
    updateModeChip();
    if (state.result && state.phase === 'review') buildActions();
    if (!el.decorModal.classList.contains('hidden')) buildDecorPalette();
  }

  /** Welcome screen: one big card per thing the booth can make. */
  function buildModeCards() {
    el.modeCards.innerHTML = '';
    enabledModes().forEach(function (id) {
      var mode = MODES[id];
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'mode-card';
      card.setAttribute('data-mode', id);
      var icon = document.createElement('span');
      icon.className = 'ico';
      icon.textContent = mode.emoji;
      var name = document.createElement('b');
      name.textContent = t(mode.title, mode.sub);
      var hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = modeHint(id);
      card.appendChild(icon);
      card.appendChild(name);
      card.appendChild(hint);
      card.addEventListener('click', function () { beginSession(id); });
      el.modeCards.appendChild(card);
    });
  }

  function buildFilters() {
    el.filterRow.innerHTML = '';
    FILTERS.forEach(function (filter) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'swatch' + (state.filter.id === filter.id ? ' on' : '');
      button.setAttribute('data-filter', filter.id);
      var chip = document.createElement('span');
      chip.className = 'chip';
      chip.style.filter = filter.css;
      var name = document.createElement('span');
      name.textContent = t(filter.title, filter.sub);
      button.appendChild(chip);
      button.appendChild(name);
      button.addEventListener('click', function () {
        state.filter = filter;
        el.video.style.filter = filter.css;
        // Mark in place rather than rebuild: rebuilding would throw the row's
        // scroll position back to the start under the guest's finger.
        Array.prototype.forEach.call(el.filterRow.children, function (other) {
          other.classList.toggle('on', other === button);
        });
        noteActivity();
      });
      el.filterRow.appendChild(button);
    });
  }

  /** What is being made, and how far along a strip is. */
  function updateModeChip() {
    var mode = MODES[state.mode];
    el.modeChip.innerHTML = '';
    var icon = document.createElement('span');
    icon.className = 'ico';
    icon.textContent = mode.emoji;
    var name = document.createElement('span');
    name.textContent = t(mode.title, mode.sub);
    var detail = document.createElement('small');
    var total = totalShots();
    if (state.mode === 'strip' && (state.phase === 'shooting' || state.shots.length)) {
      var n = Math.min(state.shotIndex + 1, total);
      detail.textContent = t('Foto ' + n + ' de ' + total, 'Photo ' + n + ' of ' + total);
    } else {
      detail.textContent = modeHint(state.mode);
    }
    el.modeChip.appendChild(icon);
    el.modeChip.appendChild(name);
    el.modeChip.appendChild(detail);

    setBiText(el.shootLabel, mode.shoot, mode.shootSub);
    el.shootBtn.setAttribute('aria-label', t(mode.shoot, mode.shootSub));
    el.shootBtn.classList.toggle('rec', state.mode === 'video' || state.mode === 'boomerang');
  }

  /**
   * The category pills and the prop tiles of the props editor.
   */
  function buildPalette(catsEl, rowEl, layer, rebuild) {
    catsEl.innerHTML = '';
    PROP_CATEGORIES.forEach(function (category) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'pill' + (state.propCategory === category.id ? ' on' : '');
      setPillLabel(button, category.title, category.sub);
      button.addEventListener('click', function () {
        state.propCategory = category.id;
        rebuild();
      });
      catsEl.appendChild(button);
    });

    rowEl.innerHTML = '';
    var active = PROP_CATEGORIES.filter(function (c) { return c.id === state.propCategory; })[0] || PROP_CATEGORIES[0];
    active.items.forEach(function (item) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'prop-btn' + (typeof item === 'string' ? '' : ' art');
      if (typeof item === 'string') {
        button.textContent = item;
        button.setAttribute('aria-label', 'Prop');
      } else {
        var img = document.createElement('img');
        img.src = item.src;
        img.alt = item.label || '';
        img.draggable = false;
        button.appendChild(img);
        button.setAttribute('aria-label', item.label || 'Prop');
      }
      button.addEventListener('click', function () { layer.add(item); });
      rowEl.appendChild(button);
    });
  }

  /**
   * Nothing is allowed to leave the booth sitting on "working..." for ever.
   * While the camera is opening or a photo is being taken there is no Back
   * button and no idle reset, so anything that hangs there -- a recorder that
   * never reports it stopped, a permission prompt nobody answers -- used to
   * be the end of the booth until someone reloaded it. This is the way out.
   */
  var watchdog = null;
  function armWatchdog(phase) {
    clearTimeout(watchdog);
    watchdog = null;
    if (phase !== 'starting' && phase !== 'shooting') return;
    var seconds = phase === 'starting'
      ? (2 * CAMERA_TIMEOUT_MS + 8000) / 1000 + 12
      : totalShots() * (config.countdownSeconds + 3) + config.videoSeconds + 30;
    watchdog = setTimeout(function () {
      if (state.phase !== phase) return;
      trail('WATCHDOG: stuck on "' + phase + '" for ' + Math.round(seconds) + ' s, starting over');
      state.cancelled = true;
      goAttract();
      toast(t('Algo salió mal. Intenta otra vez.', 'Something went wrong. Please try again.'));
    }, seconds * 1000);
  }

  function setPhase(phase) {
    if (state.phase !== phase || phase !== 'attract') trail('screen: ' + phase);
    state.phase = phase;
    armWatchdog(phase);
    var onCamera = phase !== 'attract' && phase !== 'review';
    el.attract.classList.toggle('hidden', phase !== 'attract');
    el.review.classList.toggle('hidden', phase !== 'review');
    el.capture.classList.toggle('hidden', !onCamera);

    // Anything but 'ready' is the camera starting, counting or working: the
    // controls step back and only the picture is left.
    var busy = phase !== 'ready';
    el.shootBtn.disabled = busy;
    el.capture.classList.toggle('shooting', busy);
    if (busy) setFilterTray(false);

    // The camera screen only has a size once it is visible.
    if (onCamera) requestAnimationFrame(syncCropRegion);
    // Some browsers pause a video while it is hidden and leave it paused.
    if (onCamera && cameraReady && el.video.paused) {
      try { el.video.play().catch(function () {}); } catch (e) { /* nothing to resume */ }
    }

    if (phase === 'attract') {
      el.overlay.innerHTML = '';
      el.overlay.className = '';
      el.shots.innerHTML = '';
      startGalleryRotation();
    } else {
      stopGalleryRotation();
    }
    updateModeChip();
    scheduleIdleReset();
  }

  function setFilterTray(open) {
    el.filterTray.classList.toggle('open', open);
    el.filterBtn.classList.toggle('on', open);
  }

  function showOverlay(html, className) {
    el.overlay.className = className || '';
    el.overlay.innerHTML = html;
  }

  function updateShotStrip() {
    el.shots.innerHTML = '';
    if (state.mode === 'strip') {
      state.shots.forEach(function (shot) {
        var img = document.createElement('img');
        img.src = shotThumb(shot);
        img.alt = '';
        el.shots.appendChild(img);
      });
    }
    updateModeChip();
  }

  // ---------------------------------------------------------------- capture

  var starting = false;

  async function beginSession(mode) {
    if (starting || state.phase !== 'attract') return;
    starting = true;
    var mine = ++turn;
    try {
      if (MODES[mode] && enabledModes().indexOf(mode) !== -1) state.mode = mode;
      else state.mode = enabledModes()[0];
      state.props = [];
      dropShots();
      state.result = null;
      state.shotIndex = 0;
      state.filter = FILTERS[0];
      el.video.style.filter = 'none';
      updateShotStrip();
      buildFilters();

      // Switch screens BEFORE waiting on the camera. Opening it takes a second
      // or more the first time, and a tap that does nothing for that long reads
      // as a dead booth; once it is open the stream stays, so this is instant.
      if (!cameraReady) {
        setPhase('starting');
        showOverlay(overlayCard('Encendiendo la cámara…', 'Starting the camera…'), 'dim');
      }
      var opened = await startCamera();
      // The turn moved on while the camera was opening (the watchdog, or a
      // reset): whatever screen is up now is the right one. Leave it alone.
      if (mine !== turn) return;
      if (!opened) { showOverlay(''); setPhase('attract'); return; }

      // The microphone is only known once the camera has been asked for. If it
      // was refused there is no video message to record: say so, and take the
      // card away so the next guest is not offered it.
      if (state.mode === 'video' && !videoModeAvailable) {
        showOverlay('');
        setPhase('attract');
        buildModeCards();
        toast(t('Sin micrófono: no se puede grabar mensaje', 'No microphone, so no video message'));
        return;
      }

      requestWakeLock();
      showOverlay('');
      setPhase('ready');
    } finally {
      starting = false;
    }
  }

  async function runCountdown(seconds) {
    for (var value = seconds; value >= 1; value--) {
      if (state.cancelled) return false;
      var n = state.shotIndex + 1, total = totalShots();
      var caption = state.mode === 'strip'
        ? t('Foto ' + n + ' de ' + total, 'Photo ' + n + ' of ' + total)
        : t(MODES[state.mode].title, MODES[state.mode].sub);
      updateModeChip();
      showOverlay('<div class="overlay-stack"><div class="count">' + value +
                  '</div><div class="count-caption">' + caption + '</div></div>', 'counting');
      buzz();
      await sleep(1000);
    }
    return !state.cancelled;
  }

  async function startCapture() {
    if (state.phase !== 'ready') return;
    var mine = turn;
    state.cancelled = false;
    dropShots();
    state.redoIndex = -1;
    updateShotStrip();
    setPhase('shooting');

    // Never photograph a camera that has stopped delivering pictures.
    if (!(await ensureCamera())) {
      if (mine !== turn) return;
      trail('no camera for this photo: back to the start');
      goAttract();
      return;
    }
    if (mine !== turn) return;

    try {
      if (state.mode === 'video') {
        if (!(await runCountdown(3))) return mine === turn ? abortCapture() : undefined;
        await recordMessage();
      } else if (state.mode === 'boomerang') {
        if (!(await runCountdown(config.countdownSeconds))) return mine === turn ? abortCapture() : undefined;
        shutter();
        await recordBoomerang();
      } else {
        var count = totalShots();
        for (var i = 0; i < count; i++) {
          state.shotIndex = i;
          var seconds = i === 0 ? config.countdownSeconds : Math.max(2, config.countdownSeconds - 1);
          if (!(await runCountdown(seconds))) return mine === turn ? abortCapture() : undefined;
          if (mine !== turn) return;

          showOverlay('', 'flash');
          shutter();
          var taken = await captureShot(1440);
          if (mine !== turn) { freeShot(taken); return; }
          state.shots.push(taken);
          trail('photo ' + (i + 1) + ' of ' + count + ' taken');
          await sleep(250);
          if (mine !== turn) return;
          if (state.cancelled) return abortCapture();
          updateShotStrip();
        }
        await composeStills();
      }
    } catch (err) {
      trail('ERROR while taking: ' + describeError(err));
      if (mine !== turn) return;
      toast(t('Algo salió mal', 'Something went wrong'));
      setPhase('ready');
      showOverlay('');
    }
  }

  /** Give up on this take and hand the camera screen back, if we still own it. */
  function abortCapture() {
    showOverlay('');
    if (state.phase === 'shooting') setPhase('ready');
  }

  function processingOverlay() {
    showOverlay(overlayCard('Preparando tu recuerdo…', 'Building your keepsake…'), 'dim');
  }

  function overlayCard(es, en) {
    return '<div class="overlay-stack"><div class="big">' + t(es, en) + '</div></div>';
  }

  /**
   * Build the keepsake from the shots and publish it.
   *
   * `keep` is set when the frames themselves did not change shape - decorating
   * an already-published keepsake - so any signature stays and the guest link
   * keeps its code. A fresh capture or a redone frame starts clean.
   */
  async function composeStills(keep) {
    var mine = turn;
    if (!state.shots.length) return;
    trail('building the keepsake');
    processingOverlay();
    await sleep(30); // let the overlay paint before the main thread blocks
    // The guest may have tapped Done or Retake in the meantime, which empties
    // the shots. Building from nothing produced a blank strip and published it.
    if (mine !== turn || !state.shots.length) return;
    if (!keep) state.signature = { mode: 'band', strokes: [] };
    var canvas = state.mode === 'strip' ? composeStrip(state.shots) : composeSingle(state.shots[0]);
    var previous = state.composed;
    state.composed = canvas;
    if (previous !== canvas) freeCanvas(previous);
    await publishCanvas(canvas, keep ? (state.result && state.result.code) : undefined);
  }

  async function recordBoomerang() {
    var mine = turn;
    // Fourteen frames of nothing make a blank GIF: check the camera first.
    freeShot(await captureShot(160));
    if (mine !== turn) return;
    var captured = [];
    var width = BOOMERANG.width;
    var height = Math.round(width * 3 / 4);

    for (var i = 0; i < BOOMERANG.frames; i++) {
      if (state.cancelled) return abortCapture();
      var progress = i / BOOMERANG.frames;
      var circumference = 2 * Math.PI * 64;
      showOverlay(
        '<div class="overlay-stack">' +
        '<svg class="ring" viewBox="0 0 140 140">' +
        '<circle class="track" cx="70" cy="70" r="64"></circle>' +
        '<circle class="value" cx="70" cy="70" r="64" stroke-dasharray="' + circumference +
        '" stroke-dashoffset="' + (circumference * (1 - progress)) + '"></circle></svg>' +
        '<div class="big">' + t('¡Muévete!', 'Keep moving!') + '</div></div>', 'recording');

      var frame = renderFrame(width);
      var ctx = frame.getContext('2d');
      // A boomerang is a single moving take, so there is nothing to decorate
      // afterwards: whatever props are on screen burn in as they are.
      drawProps(ctx, width, height, state.props);
      decorateBoomerangFrame(ctx, width, height);
      captured.push(ctx.getImageData(0, 0, width, height));
      freeCanvas(frame);
      await sleep(BOOMERANG.interval);
    }

    processingOverlay();
    await sleep(30);

    // Forward then back, minus the repeated end frames, so the loop bounces.
    var sequence = captured.concat(captured.slice(1, -1).reverse());
    var bytes = window.BoothGIF.encode(sequence.map(function (imageData) {
      return { data: imageData.data, width: width, height: height };
    }), BOOMERANG.delay);

    if (mine !== turn) return;
    dropComposed();
    state.signature = { mode: 'band', strokes: [] };
    finishWith(new Blob([bytes], { type: 'image/gif' }), 'image/gif', 'gif');
  }

  /// Renders the composed keepsake (plus any signature) to a file.
  /// Counts encodes. Two can be in flight in the same turn -- sign, then add
  /// a crown before the first has finished -- and only the newest may land.
  var publishing = 0;

  async function publishCanvas(canvas, reuseCode) {
    var mine = turn;
    var latest = ++publishing;
    var output = canvas;
    var signed = state.signature.strokes.length;
    if (signed && state.signature.mode === 'full') {
      output = document.createElement('canvas');
      output.width = canvas.width;
      output.height = canvas.height;
      var ctx = output.getContext('2d');
      ctx.drawImage(canvas, 0, 0);
      drawStrokes(ctx, state.signature.strokes, canvas.width, canvas.height);
    } else if (signed && state.shots.length) {
      // Rebuilt rather than appended to, so the border wraps the signature
      // instead of closing above it.
      output = state.mode === 'strip'
        ? composeStrip(state.shots, SIGN_BAND_HEIGHT)
        : composeSingle(state.shots[0], SIGN_BAND_HEIGHT);
    }
    var blob = await new Promise(function (resolve) {
      output.toBlob(resolve, 'image/jpeg', 0.92);
    });
    // toBlob copied the pixels when it was called, so a canvas made only for
    // this encode can go straight back.
    if (output !== canvas) freeCanvas(output);
    if (mine !== turn || latest !== publishing) return;
    if (!blob) throw new Error('the browser could not encode the photo');
    finishWith(blob, 'image/jpeg', 'jpg', '', reuseCode);
  }

  /// Strokes are stored normalised, so the same gesture scales from a phone
  /// preview to a 1200px print without redrawing anything.
  function drawStrokes(ctx, strokes, width, height) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    strokes.forEach(function (stroke) {
      if (stroke.points.length < 1) return;
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = Math.max(stroke.width * width, 1);
      ctx.beginPath();
      stroke.points.forEach(function (point, index) {
        var x = point.x * width;
        var y = point.y * height;
        if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      if (stroke.points.length === 1) {
        // A tap is a dot, not nothing.
        ctx.lineTo(stroke.points[0].x * width + 0.01, stroke.points[0].y * height);
      }
      ctx.stroke();
    });
    ctx.restore();
  }

  /// A short spoken message for the celebrant. Records the camera stream
  /// directly rather than a filtered canvas: a guestbook message is about the
  /// person talking, and the raw stream is far less to go wrong mid-party.
  async function recordMessage() {
    var mine = turn;
    var mime = videoMimeType();
    if (!mime || !stream) {
      toast(t('No se puede grabar aquí', 'Recording unavailable'));
      return abortCapture();
    }

    // Poster frame first, so the attract slideshow has something to show.
    var poster = renderFrame(640);
    drawProps(poster.getContext('2d'), poster.width, poster.height, state.props);

    var chunks = [];
    var recorder;
    try {
      recorder = new MediaRecorder(stream, { mimeType: mime });
    } catch (err) {
      toast(t('No se puede grabar aquí', 'Recording unavailable'));
      return abortCapture();
    }

    recorder.ondataavailable = function (event) {
      if (event.data && event.data.size) chunks.push(event.data);
    };
    var stopped = new Promise(function (resolve) { recorder.onstop = resolve; });

    var finishEarly = false;
    recorder.onerror = function () { trail('ERROR recorder failed'); finishEarly = true; };
    var tapToFinish = function () { finishEarly = true; };
    el.frame.addEventListener('click', tapToFinish);

    recorder.start();

    var total = config.videoSeconds * 1000;
    var startedAt = Date.now();
    var circumference = 2 * Math.PI * 64;

    while (!finishEarly && !state.cancelled && Date.now() - startedAt < total) {
      var elapsed = Date.now() - startedAt;
      var remaining = Math.max(0, Math.ceil((total - elapsed) / 1000));
      showOverlay(
        '<div class="overlay-stack">' +
        '<svg class="ring" viewBox="0 0 140 140">' +
        '<circle class="track" cx="70" cy="70" r="64"></circle>' +
        '<circle class="value" cx="70" cy="70" r="64" stroke-dasharray="' + circumference +
        '" stroke-dashoffset="' + (circumference * (elapsed / total)) + '"></circle></svg>' +
        '<div class="big">🔴 ' + remaining + 's</div>' +
        '<div class="hint">' + t('Toca la foto para terminar', 'Tap the picture to finish') + '</div></div>', 'recording');
      await sleep(120);
    }

    el.frame.removeEventListener('click', tapToFinish);

    try { recorder.stop(); } catch (e) { /* already stopped */ }
    // Normally instant. A recorder that never says it stopped must not be
    // able to hold the booth: take whatever it has delivered and move on.
    await Promise.race([stopped, sleep(4000)]);

    if (mine !== turn) return;
    if (state.cancelled) return abortCapture();

    processingOverlay();
    await sleep(30);
    if (mine !== turn) return;

    var container = mime.split(';')[0];
    var blob = new Blob(chunks, { type: container });
    if (!blob.size) {
      toast(t('La grabación salió vacía', 'Nothing was recorded'));
      return abortCapture();
    }

    dropComposed();
    state.signature = { mode: 'band', strokes: [] };
    var posterUrl = poster.toDataURL('image/jpeg', 0.7);
    freeCanvas(poster);
    finishWith(blob, container, container.indexOf('mp4') >= 0 ? 'mp4' : 'webm', posterUrl);
  }

  function finishWith(blob, mime, extension, posterUrl, reuseCode) {
    if (state.result && state.result.url) URL.revokeObjectURL(state.result.url);
    var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    // The code is picked here, before anything is uploaded, so the QR can go
    // up immediately and the upload never blocks the guest.
    var code = reuseCode || (window.BoothShare && window.BoothShare.newCode()) || '';
    trail('keepsake ready: ' + extension + ', ' + (blob ? Math.round(blob.size / 1024) + ' KB' : 'EMPTY'));
    state.result = {
      blob: blob,
      mime: mime,
      mode: state.mode,
      code: code,
      isVideo: mime.indexOf('video/') === 0,
      url: URL.createObjectURL(blob),
      posterUrl: posterUrl || '',
      filename: 'photobooth-' + stamp + '.' + extension
    };
    keepKeepsake();

    el.resultImg.classList.toggle('hidden', state.result.isVideo);
    el.resultVideo.classList.toggle('hidden', !state.result.isVideo);
    if (state.result.isVideo) {
      el.resultVideo.src = state.result.url;
    } else {
      el.resultImg.src = state.result.url;
      el.printImg.src = state.result.url;
    }

    buildActions();
    buildRedoRow();
    showOverlay('');
    setPhase('review');
  }

  /**
   * Hands the finished keepsake to the store, which persists it and starts
   * the upload. Fire and forget: the guest is already looking at their photo,
   * and a failure here shows up as an operator warning rather than as
   * anything the guest has to care about.
   */
  function keepKeepsake() {
    if (!window.BoothShare || !state.result || !state.result.code) return;
    window.BoothShare.save(state.result.code, state.result.blob, {
      mime: state.result.mime,
      mode: state.result.mode,
      filename: state.result.filename
    });
  }

  // ---------------------------------------------------------------- signing

  var INKS = ['#0E3549', '#D3A238', '#FFFFFF', '#C2185B'];
  /// `pen` maps each touch that is writing to its stroke. It is emptied whenever
  /// the sheet opens or closes, so a stroke cut short -- by the idle reset,
  /// say -- can never leave the next guest unable to write.
  var signState = { mode: 'band', strokes: [], ink: INKS[0], drawing: null, pen: {} };

  /**
   * The signature band appended under the photos. A guest signing the whole
   * strip gets a 1:3 column to write in, which on a landscape iPad is about
   * an inch and a half wide -- unusable with a finger. Writing into a wide
   * band instead gives them the full screen, and the strokes land here.
   */
  var SIGN_BAND_HEIGHT = 320;

  function cloneStroke(stroke) {
    return { color: stroke.color, width: stroke.width, points: stroke.points.slice() };
  }

  function openSignSheet() {
    if (!state.composed) return;
    signState.mode = state.signature.mode || 'band';
    signState.strokes = state.signature.strokes.map(cloneStroke);
    signState.ink = INKS[0];
    signState.drawing = null;
    signState.pen = {};

    // Backdrop is the UNSIGNED keepsake; existing ink is redrawn on the
    // overlay, so reopening the sheet never double-draws a stroke.
    el.signImg.src = state.composed.toDataURL('image/jpeg', 0.82);
    buildInkSwatches();
    el.signModal.classList.remove('hidden');
    applySignMode();

    if (el.signImg.complete) syncSignCanvas();
    else el.signImg.onload = syncSignCanvas;
    noteActivity();
  }

  /**
   * Switching mode throws the strokes away, because they are normalised to
   * whichever surface they were drawn on and mean nothing on the other one.
   * Only ask when there is something to lose.
   */
  function setSignMode(mode) {
    if (signState.mode === mode) return;
    if (signState.strokes.length &&
        !window.confirm(t('Cambiar borra lo que escribiste. ¿Seguir?',
                          'Switching clears what you wrote. Continue?').replace(' · ', '\n\n'))) return;
    signState.mode = mode;
    signState.strokes = [];
    signState.drawing = null;
    signState.pen = {};
    applySignMode();
    noteActivity();
  }

  function applySignMode() {
    var band = signState.mode === 'band';
    el.signStage.classList.toggle('band', band);
    el.signStage.classList.toggle('full', !band);
    el.signModeBand.classList.toggle('on', band);
    el.signModeFull.classList.toggle('on', !band);
    el.signScroll.classList.toggle('hidden', band);
    buildInkSwatches();
    updateSignHint();
    // The stage changes shape, so the backing store has to follow it.
    requestAnimationFrame(syncSignCanvas);
  }

  function updateSignHint() {
    el.signHint.classList.toggle('gone', signState.strokes.length > 0);
  }

  /** Full mode scrolls by button: a two-finger gesture would fight the pen. */
  function scrollSign(direction) {
    var step = el.signStage.clientHeight * 0.7;
    el.signStage.scrollTop += direction * step;
    updateSignPos();
  }

  function updateSignPos() {
    if (signState.mode === 'band') return;
    var stage = el.signStage;
    var span = Math.max(1, stage.scrollHeight - stage.clientHeight);
    var pct = Math.round((stage.scrollTop / span) * 100);
    el.signPos.textContent = pct + '%';
    el.signUp.disabled = stage.scrollTop <= 1;
    el.signDown.disabled = stage.scrollTop >= span - 1;
  }

  function closeSignSheet() {
    var wasOpen = !el.signModal.classList.contains('hidden');
    el.signModal.classList.add('hidden');
    signState.drawing = null;
    signState.pen = {};
    if (wasOpen) {
      // The backdrop is a full-size copy of the keepsake and the pen layer
      // is as big as the screen at double density. Neither is needed closed.
      el.signImg.onload = null;
      el.signImg.removeAttribute('src');
      freeCanvas(el.signCanvas);
    }
    noteActivity();
  }

  function buildInkSwatches() {
    el.signColors.innerHTML = '';
    // The line a guest signs on is pale, on the pad and on the keepsake, so
    // white ink there writes nothing anyone can see. It is only offered for
    // writing over the photo.
    var inks = signState.mode === 'band'
      ? INKS.filter(function (color) { return color !== '#FFFFFF'; })
      : INKS;
    if (inks.indexOf(signState.ink) === -1) signState.ink = inks[0];
    inks.forEach(function (color) {
      var button = document.createElement('button');
      button.className = 'ink' + (color === signState.ink ? ' on' : '');
      button.style.background = color;
      button.setAttribute('aria-label', 'Color ' + color);
      button.addEventListener('click', function () {
        signState.ink = color;
        buildInkSwatches();
      });
      el.signColors.appendChild(button);
    });
  }

  function syncSignCanvas() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w, h;

    if (signState.mode === 'band') {
      // "Over the photo" pins the canvas to the keepsake's height. Left in
      // place, the pad kept that height: writing looked right on screen and
      // was saved squashed into the top of the band, until a reload.
      el.signCanvas.style.height = '';
      var stage = el.signStage.getBoundingClientRect();
      w = stage.width; h = stage.height;
    } else {
      // Track the keepsake itself, which is taller than the stage and
      // scrolls inside it.
      var img = el.signImg.getBoundingClientRect();
      w = img.width; h = img.height;
      el.signCanvas.style.height = h + 'px';
    }
    if (!w || !h) return;

    el.signCanvas.width = Math.round(w * dpr);
    el.signCanvas.height = Math.round(h * dpr);
    redrawSign();
    updateSignPos();
  }

  function redrawSign() {
    var ctx = el.signCanvas.getContext('2d');
    ctx.clearRect(0, 0, el.signCanvas.width, el.signCanvas.height);
    drawStrokes(ctx, signState.strokes, el.signCanvas.width, el.signCanvas.height);
  }

  function signPoint(event) {
    var rect = el.signCanvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / rect.width,
      y: (event.clientY - rect.top) / rect.height
    };
  }

  function bindSigning() {
    /*
     * Writing with a hand on the glass. `signState.pen` maps each touch that
     * is drawing to its stroke.
     *
     * A resting palm is a touch too. Once a stroke is clearly under way, any
     * new touch is ignored: it used to add its points to the same stroke, and
     * the line zig-zagged between palm and finger. While it is still unclear
     * which touch is the pen -- the palm often lands first, or a moment after
     * the fingertip -- both are allowed to draw, and whichever turns out to
     * have gone nowhere is thrown away when it lifts.
     */
    var PEN_MOVED = 12;       // px a touch must travel to count as writing
    function travelled(stroke) {
      var box = el.signCanvas.getBoundingClientRect(), far = 0;
      stroke.points.forEach(function (pt) {
        far = Math.max(far, Math.hypot((pt.x - stroke.points[0].x) * box.width,
                                       (pt.y - stroke.points[0].y) * box.height));
      });
      return far;
    }

    el.signCanvas.addEventListener('pointerdown', function (event) {
      event.preventDefault();
      var others = Object.keys(signState.pen);
      var writing = others.some(function (id) { return travelled(signState.pen[id]) > PEN_MOVED; });
      if (writing) return;
      try { el.signCanvas.setPointerCapture(event.pointerId); } catch (e) { /* pointer already gone */ }
      var stroke = { color: signState.ink, width: 0.007, points: [signPoint(event)] };
      if (others.length) {
        stroke.shared = true;
        others.forEach(function (id) { signState.pen[id].shared = true; });
      }
      signState.pen[event.pointerId] = stroke;
      signState.drawing = stroke;
      signState.strokes.push(stroke);
      updateSignHint();
      redrawSign();
    });

    el.signCanvas.addEventListener('pointermove', function (event) {
      var stroke = signState.pen[event.pointerId];
      if (!stroke) return;
      event.preventDefault();
      stroke.points.push(signPoint(event));
      redrawSign();
    });

    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (type) {
      el.signCanvas.addEventListener(type, function (event) {
        var stroke = signState.pen[event.pointerId];
        if (!stroke) return;
        delete signState.pen[event.pointerId];
        if (signState.drawing === stroke) signState.drawing = null;
        // Shared the glass with another touch and never went anywhere: a palm.
        if (stroke.shared && travelled(stroke) <= PEN_MOVED) {
          var at = signState.strokes.indexOf(stroke);
          if (at !== -1) signState.strokes.splice(at, 1);
          redrawSign();
          updateSignHint();
        }
      });
    });

    el.signModeBand.addEventListener('click', function () { setSignMode('band'); });
    el.signModeFull.addEventListener('click', function () { setSignMode('full'); });
    el.signUp.addEventListener('click', function () { scrollSign(-1); });
    el.signDown.addEventListener('click', function () { scrollSign(1); });
    el.signStage.addEventListener('scroll', updateSignPos);

    el.signUndo.addEventListener('click', function () {
      signState.strokes.pop();
      redrawSign();
      updateSignHint();
    });
    el.signClear.addEventListener('click', function () {
      signState.strokes = [];
      redrawSign();
      updateSignHint();
    });
    el.signCancel.addEventListener('click', closeSignSheet);
    el.signDone.addEventListener('click', async function () {
      state.signature = { mode: signState.mode, strokes: signState.strokes.map(cloneStroke) };
      closeSignSheet();
      // Reuse the code so a guest who already scanned the QR gets the
      // signed version rather than the one from before they signed.
      if (!state.composed) return;
      try {
        await publishCanvas(state.composed, state.result && state.result.code);
      } catch (err) {
        trail('ERROR while adding the signature: ' + describeError(err));
        toast(t('No se pudo guardar la firma', 'The signature could not be saved'));
      }
    });

    window.addEventListener('resize', function () {
      if (!el.signModal.classList.contains('hidden')) syncSignCanvas();
    });
  }

  // ------------------------------------------------------- the props editor

  /**
   * Props go on AFTER the photo is taken, one frame at a time, on a picture
   * large enough to aim at.
   *
   * They used to be placed over the live camera as well. That looked like the
   * fun part and was the worst part: a crown sat frozen in the middle of the
   * screen while the people under it moved, guests had to line themselves up
   * with it, and whatever they managed was stamped identically onto all four
   * frames of a strip. Here the photo holds still, and a crown tapped in the
   * tray lands on a head by itself.
   */
  var decorIndex = 0;
  /// What each frame's props were when the editor opened, for Cancel.
  var decorBackup = null;

  function decorShot() { return state.shots[decorIndex] || null; }

  var decorProps = propLayer({
    // The image, not its wrapper: the normalised coordinates are the photo's.
    host: function () { return el.decorImg; },
    layer: function () { return el.decorProps; },
    props: function () { var shot = decorShot(); return shot ? shot.props : []; },
    enabled: function () { return !el.decorModal.classList.contains('hidden'); },
    // A crown dropped on a frame whose faces are already known goes straight
    // onto a head, rather than into the middle for the guest to drag up.
    fit: function (prop) { fitPropToFace(prop, decorShot(), nextFaceIndex(decorShot())); },
    // ...and one dropped before detection has finished follows as soon as it
    // has, unless the guest has already moved it somewhere themselves.
    afterAdd: function (prop) {
      var shot = decorShot();
      if (!prop.anchor || !shot || shot.faces) return;
      var x = prop.x, y = prop.y;
      facesFor(shot).then(function (faces) {
        if (!faces.length || shot.props.indexOf(prop) === -1) return;
        if (prop.x !== x || prop.y !== y) return;
        var anchored = shot.props.filter(function (p) { return p.anchor; });
        if (!fitPropToFace(prop, shot, anchored.indexOf(prop) % faces.length)) return;
        invalidateShot(shot);
        if (decorShot() === shot) decorProps.render();
        renderDecorFrames();
      });
    },
    onChange: function () {
      invalidateShot(decorShot());
      updateDecorButtons();
      renderDecorFrames();
    }
  });

  // ---------------------------------------------------------- face anchoring

  /**
   * Faces are found once per frame and kept on the shot. Detection runs on the
   * capture canvas, which is already mirrored and cropped, so the coordinates
   * belong to the photo the guest actually receives - not the raw video.
   */
  async function facesFor(shot) {
    if (!shot || !window.BoothFaces) return [];
    if (shot.faces) return shot.faces;
    if (shot.facesPending) return shot.facesPending;
    shot.facesPending = window.BoothFaces.detect(shot.canvas).then(function (found) {
      shot.faces = found;
      shot.facesPending = null;
      return found;
    }).catch(function () {
      shot.faces = [];
      shot.facesPending = null;
      return [];
    });
    return shot.facesPending;
  }

  /** Spread props across the faces present, so four heads get four crowns. */
  function nextFaceIndex(shot) {
    if (!shot || !shot.faces || shot.faces.length < 2) return 0;
    var anchored = shot.props.filter(function (p) { return p.anchor; }).length;
    return anchored % shot.faces.length;
  }

  function fitPropToFace(prop, shot, faceIndex) {
    if (!prop || !prop.anchor || !shot || !shot.faces || !shot.faces.length) return false;
    if (!window.BoothFaces) return false;
    var face = shot.faces[Math.min(faceIndex || 0, shot.faces.length - 1)];
    var placed = window.BoothFaces.place(face, prop.anchor, prop.aspect || 1,
                                         { w: shot.canvas.width, h: shot.canvas.height });
    if (!placed) return false;
    prop.x = placed.x;
    prop.y = placed.y;
    prop.h = clamp(placed.h, 0.08, 0.8);
    prop.r = placed.r;
    // Remembered so "put on every photo" can find the same person again.
    prop.face = shot.faces.indexOf(face);
    return true;
  }

  /** Horizontal centre of a detected face, as a fraction of the photo. */
  function faceCentre(face, shot) {
    return (face.box.x + face.box.w / 2) / shot.canvas.width;
  }

  /**
   * "Put on every photo": copy this frame's props to the others. People move
   * between frames, so anything fitted to a face is re-fitted on each frame to
   * whoever is standing nearest to where that person was.
   */
  async function decorateAllFrames() {
    var source = decorShot();
    if (!source || state.shots.length < 2 || !source.props.length) return;
    el.decorAll.classList.add('busy');
    try {
      await facesFor(source);
      for (var i = 0; i < state.shots.length; i++) {
        var target = state.shots[i];
        if (target === source) continue;
        var faces = await facesFor(target);
        target.props = cloneProps(source.props);
        target.props.forEach(function (prop) {
          if (!prop.anchor || !faces.length) return;
          var from = source.faces && source.faces[prop.face];
          if (!from) return;
          var wanted = faceCentre(from, source), best = 0, bestGap = Infinity;
          faces.forEach(function (face, index) {
            var gap = Math.abs(faceCentre(face, target) - wanted);
            if (gap < bestGap) { bestGap = gap; best = index; }
          });
          fitPropToFace(prop, target, best);
        });
        invalidateShot(target);
      }
    } finally {
      el.decorAll.classList.remove('busy');
    }
    renderDecorFrames();
    toast(t('¡Listo! En todas las fotos', 'Done! On every photo'));
    noteActivity();
  }

  function canDecorate() {
    return state.shots.length > 0 && (state.mode === 'strip' || state.mode === 'single');
  }

  function openDecorSheet() {
    if (!canDecorate()) return;
    decorIndex = 0;
    decorBackup = state.shots.map(function (shot) { return cloneProps(shot.props); });
    el.decorModal.classList.remove('hidden');
    showDecorFrame();
    noteActivity();
  }

  function closeDecorSheet() {
    var wasOpen = !el.decorModal.classList.contains('hidden');
    el.decorModal.classList.add('hidden');
    el.decorProps.innerHTML = '';
    decorBackup = null;
    if (wasOpen) el.decorImg.removeAttribute('src');
  }

  /** Size the photo to the space it has, then lay the props over it. */
  function layoutDecor() {
    if (el.decorModal.classList.contains('hidden')) return;
    fitBox(el.decorWrap, el.decorStage, 4 / 3);
    decorProps.render();
  }

  function showDecorFrame() {
    var shot = decorShot();
    if (!shot) return closeDecorSheet();

    // Warm the detector for this frame in the background: by the time the
    // guest has picked a crown, the face is usually already known.
    facesFor(shot);

    // The picture is the bare photo; the props on top are live nodes, so
    // reopening never shows a prop twice.
    if (!shot.previewUrl) shot.previewUrl = shot.canvas.toDataURL('image/jpeg', 0.82);
    el.decorImg.src = shot.previewUrl;

    renderDecorFrames();
    buildDecorPalette();
    updateDecorButtons();
    // The stage has a fixed shape, so the props can go on before the picture
    // itself has decoded.
    requestAnimationFrame(layoutDecor);
  }

  function buildDecorPalette() {
    buildPalette(el.decorCats, el.decorRow, decorProps, buildDecorPalette);
  }

  function updateDecorButtons() {
    var shot = decorShot();
    var has = !!(shot && shot.props.length);
    el.decorClear.classList.toggle('hidden', !has);
    el.decorAll.classList.toggle('hidden', !has || state.shots.length < 2);
  }

  /** Thumbnails of every frame, so the guest can see and pick what to decorate. */
  function renderDecorFrames() {
    el.decorFrames.innerHTML = '';
    if (state.shots.length < 2) return;
    state.shots.forEach(function (shot, index) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'decor-frame' + (index === decorIndex ? ' on' : '');
      button.setAttribute('aria-label', t('Foto ', 'Photo ') + (index + 1));
      var img = document.createElement('img');
      img.src = shotThumb(shot);
      img.alt = '';
      button.appendChild(img);
      var badge = document.createElement('div');
      badge.className = 'badge';
      badge.textContent = index + 1;
      button.appendChild(badge);
      button.addEventListener('click', function () {
        if (index === decorIndex) return;
        decorIndex = index;
        showDecorFrame();
        noteActivity();
      });
      el.decorFrames.appendChild(button);
    });
  }

  function wireDecorSheet() {
    el.decorAll.addEventListener('click', decorateAllFrames);
    el.decorClear.addEventListener('click', function () {
      decorProps.clear();
      noteActivity();
    });
    el.decorCancel.addEventListener('click', function () {
      // Put every frame back the way it was when the editor opened.
      if (decorBackup) {
        state.shots.forEach(function (shot, index) {
          if (!decorBackup[index]) return;
          shot.props = decorBackup[index];
          invalidateShot(shot);
        });
      }
      closeDecorSheet();
      noteActivity();
    });
    el.decorDone.addEventListener('click', async function () {
      closeDecorSheet();
      // Keep the signature and the guest link: only the pixels inside the
      // frames changed, so anyone who already scanned gets the decorated one.
      try {
        await composeStills(true);
      } catch (err) {
        trail('ERROR while adding props: ' + describeError(err));
        toast(t('No se pudieron guardar los adornos', 'The props could not be saved'));
      }
    });
    window.addEventListener('resize', layoutDecor);
  }

  // ---------------------------------------------------------------- review

  /// A single blink should not cost the guest all four shots.
  function buildRedoRow() {
    var canRedo = state.result && state.result.mode === 'strip' && state.shots.length > 1;
    el.redoRow.classList.toggle('hidden', !canRedo);
    el.redoThumbs.innerHTML = '';
    if (!canRedo) return;

    state.shots.forEach(function (shot, index) {
      var button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-label', 'Repetir foto ' + (index + 1));

      var img = document.createElement('img');
      img.src = shotThumb(shot);
      img.alt = '';
      button.appendChild(img);

      var badge = document.createElement('div');
      badge.className = 'badge';
      badge.textContent = index + 1;
      button.appendChild(badge);

      button.addEventListener('click', function () { redoShot(index); });
      el.redoThumbs.appendChild(button);
    });
  }

  async function redoShot(index) {
    if (state.phase !== 'review' || !state.shots[index]) return;
    // A new turn of its own: a crown or signature still being built into the
    // keepsake must not put the result screen back up mid-countdown.
    var mine = ++turn;

    state.cancelled = false;
    state.redoIndex = index;
    state.shotIndex = index;
    setPhase('shooting');

    if (!(await ensureCamera())) {
      if (mine !== turn) return;
      state.redoIndex = -1;
      showOverlay('');
      setPhase('review');
      toast(t('La cámara no está lista', 'The camera is not ready'));
      return;
    }
    if (mine !== turn) return;

    try {
      if (!(await runCountdown(Math.max(2, config.countdownSeconds - 1)))) {
        if (mine !== turn) return;
        state.redoIndex = -1;
        showOverlay('');
        setPhase('review');
        return;
      }
      if (mine !== turn) return;

      showOverlay('', 'flash');
      shutter();
      var retaken = await captureShot(1440);
      if (mine !== turn) { freeShot(retaken); return; }
      var replaced = state.shots[index];
      state.shots[index] = retaken;
      freeShot(replaced);
      await sleep(250);
      if (mine !== turn) return;
      state.redoIndex = -1;

      await composeStills();
    } catch (err) {
      trail('ERROR while retaking: ' + describeError(err));
      if (mine !== turn) return;
      state.redoIndex = -1;
      toast(t('Algo salió mal', 'Something went wrong'));
      showOverlay('');
      setPhase('review');
    }
  }

  function qrCard(url, title, subtitle, live) {
    var svg = qrSvg(url);
    if (!svg) return false;
    var card = document.createElement('div');
    card.className = 'qr-card';
    card.setAttribute('data-link', url);
    var qr = document.createElement('div');
    qr.className = 'qr';
    qr.innerHTML = svg;                       // built here from a fixed grid
    var words = document.createElement('div');
    var heading = document.createElement('div');
    heading.className = 'qr-title';
    heading.textContent = title;
    var sub = document.createElement('div');
    sub.className = 'qr-sub';
    sub.textContent = subtitle;
    words.appendChild(heading);
    words.appendChild(sub);
    if (live) {
      // Whether a scan will work right now. The QR goes up before the upload
      // has finished, so without this a guest on a bad connection scans, gets
      // a waiting page, and has no idea whether to keep waiting.
      var status = document.createElement('div');
      status.className = 'qr-status';
      status.id = 'shareStatus';
      words.appendChild(status);
    }
    card.appendChild(qr);
    card.appendChild(words);
    el.actionPane.appendChild(card);
    return true;
  }

  /** Keep the line under the QR honest about where this photo's upload is. */
  function updateShareStatus() {
    var node = document.getElementById('shareStatus');
    var code = state.result && state.result.code;
    if (!node || !code || !window.BoothShare) return;
    window.BoothShare.find(code).then(function (record) {
      if (!node.isConnected || !state.result || state.result.code !== code) return;
      var kind, words;
      if (record && record.uploaded) {
        kind = 'ready';
        words = t('✓ Lista para escanear', '✓ Ready to scan');
      } else if (record && /^HTTP 4/.test(record.lastError || '')) {
        // The Worker refused it: a wrong key or address. Waiting will not help.
        kind = 'stuck';
        words = t('No se pudo enviar. Avisa al anfitrión.', 'It could not be sent. Tell the host.');
      } else if ((record && record.attempts > 0) || navigator.onLine === false) {
        kind = 'waiting';
        words = t('Sin internet ahora. Escanea igual: llegará sola.',
                  'No internet right now. Scan anyway: it will arrive by itself.');
      } else {
        kind = 'sending';
        words = t('Subiendo…', 'Uploading…');
      }
      node.className = 'qr-status ' + kind;
      node.textContent = words;
    });
  }

  function tile(icon, label, handler, extra) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'tile' + (extra ? ' ' + extra : '');
    var glyph = document.createElement('span');
    glyph.className = 'ico';
    glyph.textContent = icon;
    var name = document.createElement('span');
    name.textContent = label;
    button.appendChild(glyph);
    button.appendChild(name);
    button.addEventListener('click', handler);
    return button;
  }

  function miniButton(label, handler) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'mini';
    button.textContent = label;
    button.addEventListener('click', handler);
    return button;
  }

  function actionRow(className) {
    var row = document.createElement('div');
    row.className = className;
    return row;
  }

  /**
   * The result screen's column, top to bottom: how the photo leaves the booth,
   * the two bits of fun, then retake or done. Anything that only makes sense
   * to whoever runs the booth is small or absent.
   */
  function buildActions() {
    var pane = el.actionPane;
    var result = state.result;
    pane.innerHTML = '';
    if (!result) return;

    var file = new File([result.blob], result.filename, { type: result.mime });
    var canShareFile = config.enableShare && navigator.canShare && navigator.canShare({ files: [file] });
    function share() {
      navigator.share({ files: [file], text: shareText() }).catch(function () { /* dismissed */ });
      noteActivity();
    }
    function download() {
      var link = document.createElement('a');
      link.href = result.url;
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      noteActivity();
    }

    // 1. Taking it home. A QR for this very photo when the handoff Worker is
    //    set up, else the shared album. With neither, the share sheet is the
    //    only way to a guest's phone, so it gets the big button instead.
    //    "Set up" means a Worker address AND its key. An address alone would
    //    put up a QR for a photo that is never going to be uploaded.
    var mine = result.code && window.BoothShare && window.BoothShare.configured()
      ? window.BoothShare.linkFor(result.code) : '';
    var hasQr = false;
    if (mine) {
      hasQr = qrCard(mine, t('Escanea y llévatela', 'Scan to take it home'),
                     t('Tu foto se abre en tu teléfono', 'Your photo opens on your phone'), true);
      if (hasQr) updateShareStatus();
    } else if (albumLink()) {
      hasQr = qrCard(albumLink(), t('Escanea para ver las fotos', 'Scan for tonight\u2019s photos'),
                     t('Todas las fotos de la fiesta', 'Every photo from the party'));
    }
    if (!hasQr) {
      if (canShareFile) {
        pane.appendChild(tile('📤', t('Enviar a mi teléfono', 'Send to my phone'), share, 'wide'));
      } else {
        pane.appendChild(tile('⬇️', t('Guardar', 'Save'), download, 'wide'));
      }
    }

    // 2. The fun.
    var fun = actionRow('tile-row');
    if (canDecorate()) fun.appendChild(tile('👑', t('Coronas y más', 'Crowns & more'), openDecorSheet));
    if (config.enableSign && state.composed) fun.appendChild(tile('✍️', t('Firmar', 'Sign it'), openSignSheet));
    if (fun.children.length) pane.appendChild(fun);

    // 3. The extras, small.
    var extras = actionRow('mini-row');
    if (hasQr && canShareFile) extras.appendChild(miniButton('📤 ' + t('Compartir', 'Share'), share));
    if (config.enablePrint && !result.isVideo) {
      extras.appendChild(miniButton('🖨️ ' + t('Imprimir', 'Print'), function () {
        noteActivity();
        window.print();
      }));
    }
    if (extras.children.length) pane.appendChild(extras);

    if (result.isVideo && !mine) {
      var note = document.createElement('p');
      note.className = 'result-note';
      note.textContent = t('Envíalo antes de terminar: el video no se queda en la tablet.',
                           'Send it before you finish: the video is not kept on the tablet.');
      pane.appendChild(note);
    }

    var spacer = document.createElement('div');
    spacer.className = 'spacer';
    pane.appendChild(spacer);

    // 4. Again, or done.
    var end = actionRow('tile-row');
    end.appendChild(tile('🔄', t('Repetir', 'Retake'), function () {
      trail('tapped Retake');
      turn++;
      dropShots();
      dropComposed();
      state.shotIndex = 0;
      state.redoIndex = -1;
      closeDecorSheet();
      closeSignSheet();
      updateShotStrip();
      showOverlay('');
      setPhase('ready');
      // The camera may have been lost while they admired the last one.
      ensureCamera();
    }, 'ghost'));
    end.appendChild(tile('✅', t('¡Listo!', 'Done!'), function () {
      trail('tapped Done');
      goAttract();
    }, 'primary'));
    pane.appendChild(end);
  }

  function shareText() {
    var name = config.celebrantName || 'la quinceañera';
    var tag = hashtagText();
    return '¡Gracias por celebrar con nosotros! From the photo booth at ' + name + (tag ? ' ' + tag : '');
  }

  /**
   * If the page has ended up zoomed in anyway, put it back between guests.
   * Rewriting the viewport tag makes the browser lay the page out afresh at
   * its natural scale. Recorded, so the diary shows whether it ever happens.
   */
  function resetZoom() {
    var view = window.visualViewport;
    if (!view || !(view.scale > 1.02)) return;
    trail('the page was zoomed in (' + view.scale.toFixed(2) + 'x): resetting it');
    var meta = document.querySelector('meta[name="viewport"]');
    if (!meta) return;
    var content = meta.getAttribute('content');
    meta.setAttribute('content', content + ', minimum-scale=1');
    setTimeout(function () { meta.setAttribute('content', content); }, 400);
  }

  function goAttract() {
    turn++;
    resetZoom();
    // Hand the finished keepsake to the slideshow rather than revoking it;
    // intermediate versions were already revoked by finishWith().
    if (state.result && state.result.url) {
      if (state.result.isVideo) {
        retainVideo(state.result.url);
        if (state.result.posterUrl) rememberKeepsake(state.result.posterUrl);
      } else {
        rememberKeepsake(state.result.url);
      }
      state.result = null;
    }
    dropComposed();
    state.signature = { mode: 'band', strokes: [] };
    state.cancelled = true;
    state.redoIndex = -1;
    state.props = [];
    dropShots();
    state.shotIndex = 0;
    state.filter = FILTERS[0];
    el.video.style.filter = 'none';
    // An editor left open by a guest who walked away must not sit on top of
    // the welcome screen for the next one.
    closeDecorSheet();
    closeSignSheet();
    // The next guest gets the booth's own language again.
    if (guestLang) { guestLang = null; applyLanguage(); }
    updateShotStrip();
    buildControls();
    setPhase('attract');
  }

  // ---------------------------------------------------------------- idle

  var idleTimer;
  function scheduleIdleReset() {
    clearTimeout(idleTimer);
    if (state.phase === 'attract' || state.phase === 'shooting') return;
    idleTimer = setTimeout(function () {
      if (state.phase === 'ready' || state.phase === 'review') {
        trail('nobody touched it for ' + config.idleResetSeconds + ' s: back to the start');
        goAttract();
      }
    }, config.idleResetSeconds * 1000);
  }

  function noteActivity() {
    if (state.phase === 'ready' || state.phase === 'review') scheduleIdleReset();
  }

  // ---------------------------------------------------------------- admin

  // Operator-facing, so English: whoever runs the booth is reading this in a
  // dim room with a queue forming, and no guest ever sees this panel.
  var ADMIN_FIELDS = [
    { group: 'Event', key: 'celebrantName', label: 'Quinceañera', type: 'text' },
    { key: 'eventDate', label: 'Date', type: 'text' },
    { key: 'hashtag', label: 'Hashtag', type: 'text' },
    { group: 'Colors', key: 'theme', label: 'Theme', type: 'choice',
      options: [['light', 'Light'], ['dark', 'Dark']] },
    { key: 'accent', label: 'Main color', type: 'text', placeholder: 'auto' },
    { key: 'secondary', label: 'Secondary color', type: 'text', placeholder: 'auto' },
    { group: 'Modes', key: 'enableStrip', label: 'Photo strip', type: 'bool' },
    { key: 'enableSingle', label: 'Single photo', type: 'bool' },
    { key: 'enableBoomerang', label: 'Boomerang GIF', type: 'bool' },
    { group: 'Capture', key: 'countdownSeconds', label: 'Countdown (s)', type: 'number', min: 1, max: 10 },
    { key: 'stripShotCount', label: 'Shots per strip', type: 'number', min: 2, max: 6 },
    { key: 'idleResetSeconds', label: 'Auto-reset (s)', type: 'number', min: 15, max: 600 },
    { group: 'Booth', key: 'lang', label: 'Opens in', type: 'choice',
      options: [['es', 'Español'], ['en', 'English']] },
    { key: 'enableVideo', label: 'Video message', type: 'bool' },
    { key: 'videoSeconds', label: 'Message length (s)', type: 'number', min: 5, max: 60 },
    { key: 'enableSign', label: 'Let guests sign the photo', type: 'bool' },
    { group: 'Monogram', key: 'monogram', label: 'Image', type: 'file' },
    { key: 'slideshow', label: "Show tonight's photos", type: 'bool' },
    { group: 'Sharing', key: 'enableShare', label: 'Share button', type: 'bool' },
    { key: 'enablePrint', label: 'Print (AirPrint)', type: 'bool' },
    { group: 'Album', key: 'albumUrl', label: 'Album link', type: 'text', placeholder: 'https://…' },
    { group: 'Photo handoff', key: 'uploadUrl', label: 'Worker URL', type: 'text',
      placeholder: 'https://….workers.dev' },
    { key: 'uploadKey', label: 'Booth key', type: 'text' },
    { group: 'Security', key: 'adminPIN', label: 'PIN', type: 'text' }
  ];

  function buildAdmin() {
    el.adminBody.innerHTML = '';
    ADMIN_FIELDS.forEach(function (field) {
      if (field.group) {
        var group = document.createElement('div');
        group.className = 'group';
        group.innerHTML = '<h3>' + field.group + '</h3>';
        el.adminBody.appendChild(group);
      }
      var label = document.createElement('label');
      var span = document.createElement('span');
      span.textContent = field.label;
      label.appendChild(span);

      var control;
      if (field.type === 'file') {
        control = document.createElement('input');
        control.type = 'file';
        control.accept = 'image/png,image/jpeg,image/svg+xml';
        control.id = 'admin-' + field.key;
        control.addEventListener('change', function () {
          var picked = control.files && control.files[0];
          if (!picked) return;
          // Stored as a data URL in localStorage: same-origin, so it never
          // taints the canvas, and it survives without a hosting step.
          if (picked.size > 250 * 1024) {
            toast(t('Imagen muy grande', 'Keep it under 250 KB'));
            control.value = '';
            return;
          }
          var reader = new FileReader();
          reader.onload = function () {
            config[field.key] = String(reader.result);
            saveConfig();
            applyTheme();
            buildAdmin();
            toast('Monogram updated');
          };
          reader.readAsDataURL(picked);
        });
        label.appendChild(control);
        el.adminBody.appendChild(label);

        if ((config[field.key] || '').trim()) {
          var preview = document.createElement('label');
          var thumb = document.createElement('img');
          thumb.src = config[field.key];
          thumb.alt = '';
          thumb.style.height = '44px';
          thumb.style.background = 'rgba(0,0,0,.06)';
          thumb.style.borderRadius = '8px';
          preview.appendChild(thumb);

          var clear = document.createElement('button');
          clear.className = 'btn';
          clear.style.padding = '8px 14px';
          clear.textContent = 'Quitar';
          clear.addEventListener('click', function () {
            config[field.key] = '';
            saveConfig();
            applyTheme();
            buildAdmin();
          });
          preview.appendChild(clear);
          el.adminBody.appendChild(preview);
        }
        return;
      }

      if (field.type === 'choice') {
        control = document.createElement('select');
        field.options.forEach(function (option) {
          var node = document.createElement('option');
          node.value = option[0];
          node.textContent = option[1];
          control.appendChild(node);
        });
        control.value = config[field.key];
      } else {
        control = document.createElement('input');
        if (field.type === 'bool') {
          control.type = 'checkbox';
          control.checked = !!config[field.key];
        } else {
          control.type = field.type === 'number' ? 'number' : 'text';
          if (field.min !== undefined) { control.min = field.min; control.max = field.max; }
          if (field.placeholder) control.placeholder = field.placeholder;
          control.value = config[field.key];
        }
      }
      control.id = 'admin-' + field.key;
      span.setAttribute('for', control.id);

      control.addEventListener('change', function () {
        config[field.key] = field.type === 'bool' ? control.checked
          : (field.type === 'number' ? Number(control.value) : control.value);
        config = sanitize(config);
        saveConfig();
        applyTheme();
        buildControls();
      });
      label.appendChild(control);
      el.adminBody.appendChild(label);
    });

    var note = document.createElement('p');
    note.className = 'note';
    note.textContent = 'Leave the colors blank to use the theme\u2019s own. Reset clears this '
      + 'device\u2019s settings and returns to the values from the link (the URL parameters your MDM sends).';
    el.adminBody.appendChild(note);
    buildDiagnostics();
  }

  /** What the booth has been doing, for whoever is trying to work out why. */
  function buildDiagnostics() {
    var group = document.createElement('div');
    group.className = 'group';
    group.innerHTML = '<h3>Diagnostics</h3>';
    el.adminBody.appendChild(group);

    var lines = [
      'Build ' + BUILD + ' · screen ' + window.innerWidth + '×' + window.innerHeight +
        (window.navigator.standalone ? ' · Home Screen app' : ''),
      navigator.userAgent,
      lastEndedBadly
        ? 'LAST VISIT DID NOT CLOSE NORMALLY. It stopped at: ' + lastEndedBadly
        : 'Last visit closed normally.',
      ''
    ].concat(trailLog.slice(-40));

    var box = document.createElement('pre');
    box.id = 'adminTrail';
    box.className = 'trail';
    box.textContent = lines.join('\n');
    el.adminBody.appendChild(box);

    var copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn';
    copy.id = 'adminTrailCopy';
    copy.textContent = 'Copy diagnostics';
    copy.addEventListener('click', function () {
      var done = function () { toast('Copied'); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(box.textContent).then(done, function () { selectAll(); });
      } else {
        selectAll();
      }
      function selectAll() {
        var range = document.createRange();
        range.selectNodeContents(box);
        var selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        toast('Selected: copy it from the menu');
      }
    });
    el.adminBody.appendChild(copy);
  }

  function bindAdmin() {
    var holdTimer = null, holdPointer = null;
    /**
     * Press and hold the top-left corner to reach the settings, from any
     * screen. What it took to make this dependable on a tablet:
     *
     *  - It listens on the document, not on an element sitting in the corner.
     *    An invisible element there swallowed every ordinary tap on whatever
     *    was underneath it, the corner of the photo included. The #hotcorner
     *    element is now only the progress dot, and takes no input.
     *  - Drifting does not cancel it. A finger resting for three seconds rolls
     *    and slides; only lifting it ends the hold.
     *  - It shows itself filling up, because three seconds of nothing is
     *    indistinguishable from pressing the wrong place.
     */
    var CORNER = 96;
    function endHold() {
      clearTimeout(holdTimer);
      holdTimer = null;
      holdPointer = null;
      el.hotcorner.classList.remove('holding');
    }

    document.addEventListener('pointerdown', function (event) {
      if (holdTimer || event.clientX > CORNER || event.clientY > CORNER) return;
      // Not while a settings sheet is already up.
      if (!el.pinModal.classList.contains('hidden') || !el.adminModal.classList.contains('hidden')) return;
      holdPointer = event.pointerId;
      el.hotcorner.classList.add('holding');
      holdTimer = setTimeout(function () { endHold(); openPinGate(); }, HOLD_MS);
    }, true);
    ['pointerup', 'pointercancel'].forEach(function (type) {
      document.addEventListener(type, function (event) {
        if (event.pointerId === holdPointer) endHold();
      }, true);
    });
    // The plain way in: a small gear on the welcome screen. A control nobody
    // can find is not a control, and the PIN is what keeps guests out.
    el.settingsBtn.addEventListener('click', openPinGate);

    function openPinGate() {
      el.pinInput.value = '';
      el.pinError.style.display = 'none';
      el.pinModal.classList.remove('hidden');
      // The keyboard should be up: the operator is here to type a PIN.
      setTimeout(function () { try { el.pinInput.focus(); } catch (e) {} }, 60);
    }

    el.pinCancel.addEventListener('click', function () { el.pinModal.classList.add('hidden'); });
    el.pinOk.addEventListener('click', function () {
      if (el.pinInput.value === String(config.adminPIN)) {
        el.pinModal.classList.add('hidden');
        buildAdmin();
        el.adminModal.classList.remove('hidden');
      } else {
        el.pinError.style.display = 'block';
        el.pinInput.value = '';
      }
    });
    el.pinInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') el.pinOk.click();
    });

    el.adminDone.addEventListener('click', function () {
      el.adminModal.classList.add('hidden');
      applyTheme();
      applyLanguage();
      initShare();
      buildControls();
    });
    el.adminReset.addEventListener('click', function () {
      try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
      config = loadConfig();
      applyTheme();
      applyLanguage();
      initShare();
      buildAdmin();
      buildControls();
      toast('Settings reset');
    });
  }

  // ---------------------------------------------------------------- boot

  function bind() {
    el.shootBtn.addEventListener('click', startCapture);
    el.exitBtn.addEventListener('click', function () { trail('tapped Back'); goAttract(); });
    el.filterBtn.addEventListener('click', function () {
      setFilterTray(!el.filterTray.classList.contains('open'));
      noteActivity();
    });
    // Tapping the picture puts the filters away again.
    el.frame.addEventListener('click', function () {
      if (state.phase === 'ready') setFilterTray(false);
    });

    // A guest's language choice lasts for their turn. If they pick one and
    // walk off without starting, it lapses on the same clock as everything else.
    var langTimer;
    el.langToggle.addEventListener('click', function (event) {
      var button = event.target.closest ? event.target.closest('button[data-lang]') : null;
      if (!button) return;
      var lang = button.getAttribute('data-lang');
      guestLang = lang === config.lang ? null : lang;
      applyLanguage();
      buildControls();
      clearTimeout(langTimer);
      if (guestLang) {
        langTimer = setTimeout(function () {
          if (state.phase !== 'attract' || !guestLang) return;
          guestLang = null;
          applyLanguage();
          buildControls();
        }, config.idleResetSeconds * 1000);
      }
    });

    document.addEventListener('pointerdown', noteActivity, true);
    el.video.addEventListener('loadedmetadata', syncCropRegion);
    el.video.addEventListener('resize', syncCropRegion);
    window.addEventListener('resize', syncCropRegion);
    window.addEventListener('orientationchange', function () {
      setTimeout(syncCropRegion, 320);
    });

    // A booth screen should never show a context menu or a text cursor.
    document.addEventListener('contextmenu', function (event) {
      if (event.target !== el.resultImg) event.preventDefault();
    });
    document.addEventListener('gesturestart', function (event) { event.preventDefault(); });
  }

  /**
   * Get the face finder ready while nobody is waiting (see BoothFaces.warm).
   * If the last visit ended, not closed, in the middle of doing exactly this,
   * the page very likely died of it: leave the finder off this time, so the
   * booth comes up and takes photos, and crowns are placed by hand.
   */
  function warmFaces() {
    if (!window.BoothFaces || !window.BoothFaces.warm) return;
    if (/face finder: warming up/.test(lastEndedBadly)) {
      trail('face finder: left off, the last visit ended while warming it up');
      window.BoothFaces.disable();
      return;
    }
    var attempt = function () {
      // Only between guests: it holds the screen for a moment.
      if (state.phase !== 'attract') { setTimeout(attempt, 5000); return; }
      trail('face finder: warming up');
      var began = Date.now();
      window.BoothFaces.warm().then(function (ready) {
        trail('face finder: ' + (ready ? 'ready after ' + (Date.now() - began) + ' ms' : 'not available on this device'));
      });
    };
    setTimeout(attempt, 2500);
  }

  /**
   * Tonight's photos, back on the welcome screen after a reload.
   *
   * The row used to be filled only from memory, so reloading the page -- or
   * the browser doing it -- emptied it, and it looked as though every photo
   * taken so far had gone. They had not: they are in the device's store.
   * Only recent ones come back, so last week's test shots stay out of the party.
   */
  var GALLERY_HOURS = 18;
  function restoreGallery() {
    if (!window.BoothShare || !window.BoothShare.list) return;
    window.BoothShare.list().then(function (records) {
      if (!records || !records.length || gallery.length) return;
      var since = Date.now() - GALLERY_HOURS * 3600 * 1000;
      records
        .filter(function (r) { return r && r.blob && /^image\//.test(r.mime || '') && r.createdAt >= since; })
        .sort(function (a, b) { return a.createdAt - b.createdAt; })
        .slice(-GALLERY_MAX)
        .forEach(function (r) {
          try { rememberKeepsake(URL.createObjectURL(r.blob)); } catch (e) { /* not a usable blob */ }
        });
      if (gallery.length) trail('brought back ' + gallery.length + ' photo(s) for the welcome screen');
      if (state.phase === 'attract') startGalleryRotation();
    }).catch(function () {});
  }

  /** Point the handoff at whatever the settings currently say. */
  function initShare() {
    if (!window.BoothShare) return;
    window.BoothShare.init({
      uploadBase: (config.uploadUrl || '').trim(),
      uploadKey: (config.uploadKey || '').trim()
    });
  }
  initShare();

  applyTheme();
  applyLanguage();
  buildSparkles();
  buildControls();
  bind();
  bindAdmin();
  bindSigning();
  wireDecorSheet();
  watchHealth();
  loadPropArt();
  setPhase('attract');
  restoreGallery();
  warmFaces();
  // Which build this is, small, in the corner of the welcome screen: the
  // quickest way to tell a current booth from a stale copy of an old one.
  (function () {
    var tag = document.getElementById('buildTag');
    if (tag) tag.textContent = 'v' + BUILD;
  })();

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
})();
