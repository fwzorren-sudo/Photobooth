/*
 * Keepsake storage and handoff for the web booth.
 *
 * Two jobs, in this order of importance:
 *
 *  1. Do not lose a photo. Until now the web build kept keepsakes only as
 *     in-memory blob URLs, so closing the tab threw the night away. Every
 *     keepsake now goes to IndexedDB first and stays there until it is
 *     confirmed uploaded.
 *
 *  2. Hand the guest their photo. The booth picks the short code itself, so
 *     the QR can be on screen before the upload has finished -- the upload is
 *     never on the critical path. If it fails, the photo is still on the
 *     tablet and the queue retries.
 *
 * Everything degrades rather than throws. No IndexedDB (private window, a
 * browser that refuses it) means no persistence, but the booth still works.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'booth';
  var DB_VERSION = 1;
  var STORE = 'keepsakes';

  /* No 0/O/1/I/L: a code may end up read aloud or typed when a scan fails. */
  var ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  var CODE_LENGTH = 10;

  /* Retry backoff in ms. After the last one the item waits for a manual
     retry, a fresh save, or the network coming back. */
  var BACKOFF = [2000, 6000, 15000, 45000, 120000];

  var config = { uploadBase: '', uploadKey: '' };
  var db = null;
  var dbFailed = false;
  var inFlight = {};
  var timers = {};
  var listeners = [];

  // ------------------------------------------------------------------ util

  /* Counts come from the store, so refresh them before telling anyone --
     otherwise every listener sees the state from one change ago. */
  function announce() {
    return refreshCounts().then(function () {
      var snapshot = status();
      listeners.forEach(function (fn) {
        try { fn(snapshot); } catch (e) { /* a bad listener must not stop the rest */ }
      });
    });
  }

  function newCode() {
    var out = '';
    var bytes = new Uint8Array(CODE_LENGTH);
    if (global.crypto && global.crypto.getRandomValues) {
      global.crypto.getRandomValues(bytes);
    } else {
      for (var j = 0; j < CODE_LENGTH; j++) bytes[j] = Math.floor(Math.random() * 256);
    }
    // Rejection-free and close enough to uniform: 256 % 31 skews the first
    // few letters by under 4%, which no attacker can use against 2^49 codes.
    for (var i = 0; i < CODE_LENGTH; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
    return out;
  }

  function linkFor(code) {
    if (!config.uploadBase) return '';
    return config.uploadBase.replace(/\/+$/, '') + '/p/' + code;
  }

  function configured() {
    return !!(config.uploadBase && config.uploadKey);
  }

  // -------------------------------------------------------------- indexeddb

  function open() {
    if (db) return Promise.resolve(db);
    if (dbFailed || !global.indexedDB) return Promise.resolve(null);

    return new Promise(function (resolve) {
      var request;
      try { request = global.indexedDB.open(DB_NAME, DB_VERSION); }
      catch (e) { dbFailed = true; resolve(null); return; }

      request.onupgradeneeded = function () {
        var upgrade = request.result;
        if (!upgrade.objectStoreNames.contains(STORE)) {
          var store = upgrade.createObjectStore(STORE, { keyPath: 'code' });
          store.createIndex('uploaded', 'uploaded', { unique: false });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      };
      request.onsuccess = function () { db = request.result; resolve(db); };
      request.onerror = function () { dbFailed = true; resolve(null); };
      request.onblocked = function () { dbFailed = true; resolve(null); };
    });
  }

  function tx(mode, fn) {
    return open().then(function (handle) {
      if (!handle) return null;
      return new Promise(function (resolve, reject) {
        var transaction;
        try { transaction = handle.transaction(STORE, mode); }
        catch (e) {
          // The connection is gone (an iPad can drop it while the page is in
          // the background). Forget it, so the next call opens a new one
          // instead of failing on this one for the rest of the night.
          db = null;
          resolve(null);
          return;
        }
        var request = fn(transaction.objectStore(STORE));
        transaction.onabort = function () { reject(transaction.error || new Error('aborted')); };
        transaction.oncomplete = function () { resolve(request ? request.result : null); };
        transaction.onerror = function () { reject(transaction.error || new Error('failed')); };
      });
    }).catch(function (err) {
      // A full disk shows up here. Make room and let the caller retry once.
      if (err && err.name === 'QuotaExceededError') return purgeUploaded().then(function () { return null; });
      return null;
    });
  }

  /* Records the database would not take live here instead.
     That is two cases. No database at all -- a browser that refuses, storage
     switched off -- and a database that opens but then refuses the write,
     which is what Safari does with photos in a private tab and what any
     browser does when the disk is full. Nothing here survives a reload, but
     the booth must still upload the photo, and must still be able to say
     that it did. Without this the photo was dropped without a word: never
     uploaded, and the line under the QR stuck on "uploading" for ever. */
  var memory = {};
  var MEMORY_MAX = 40;

  function remember(record) {
    memory[record.code] = record;
    var codes = Object.keys(memory);
    if (codes.length <= MEMORY_MAX) return;
    // Let go of the oldest, preferring ones that have already been sent.
    codes.sort(function (a, b) {
      return (memory[b].uploaded - memory[a].uploaded) || (memory[a].createdAt - memory[b].createdAt);
    });
    delete memory[codes[0]];
  }

  function put(record) {
    return open().then(function (handle) {
      if (!handle) { remember(record); return null; }
      return tx('readwrite', function (store) { return store.put(record); }).then(function (key) {
        // tx() answers null when the write did not happen.
        if (key === null || key === undefined) remember(record);
        else delete memory[record.code];
        return key;
      });
    });
  }
  function get(code) {
    if (memory[code]) return Promise.resolve(memory[code]);
    return open().then(function (handle) {
      if (!handle) return null;
      return tx('readonly', function (store) { return store.get(code); });
    });
  }
  function all() {
    var held = Object.keys(memory).map(function (code) { return memory[code]; });
    return open().then(function (handle) {
      if (!handle) return held;
      return tx('readonly', function (store) { return store.getAll(); }).then(function (stored) {
        if (!stored) return held;
        return stored.filter(function (r) { return !memory[r.code]; }).concat(held);
      });
    });
  }

  /* Oldest-first removal of what is already safely uploaded. */
  function purgeUploaded() {
    return all().then(function (records) {
      if (!records || !records.length) return 0;
      var done = records.filter(function (r) { return r.uploaded; })
                        .sort(function (a, b) { return a.createdAt - b.createdAt; });
      if (!done.length) return 0;
      var drop = done.slice(0, Math.max(1, Math.ceil(done.length / 2)));
      return Promise.all(drop.map(function (r) {
        return tx('readwrite', function (store) { return store.delete(r.code); });
      })).then(function () { return drop.length; });
    });
  }

  // ----------------------------------------------------------------- upload

  /* How many uploads run at once. After an hour without Wi-Fi there can be
     sixty keepsakes waiting; sending them all the moment the network returns
     is how they all time out together on a hall's connection. Two at a time
     drains the queue steadily and leaves room for the guest at the booth. */
  var MAX_ACTIVE = 2;

  /* A connection that stalls must not hold its slot, or its photo, for ever. */
  var UPLOAD_TIMEOUT_MS = 90000;

  /* A message of several megabytes on a hall's uplink needs longer than a
     photo does. A flat limit cut it off and started it again from nothing,
     every time. Roughly one extra second per 25 KB. */
  function uploadTimeout(record) {
    var size = record && record.blob && record.blob.size ? record.blob.size : 0;
    return UPLOAD_TIMEOUT_MS + Math.round(size / 25);
  }

  /* Unsent photos are looked at again this often. The "online" event cannot
     be relied on: a tablet that stays joined to a hotspot whose internet has
     dropped never gets one, and photos that had used up their retries sat
     there until someone reloaded the page. */
  var SWEEP_MS = 120000;

  var fresh = null;      // the record save() was just given, until its upload starts
  var queue = [];        // codes waiting for a slot, next first
  var active = 0;
  var again = {};        // saved again while it was being sent: send once more

  function linkForUpload(code) {
    return config.uploadBase.replace(/\/+$/, '') + '/u/' + code;
  }

  /* `first` puts it at the head: the guest standing at the booth is waiting
     for this one, and should not queue behind a backlog. */
  function enqueue(code, first) {
    if (inFlight[code]) { again[code] = true; return; }
    var at = queue.indexOf(code);
    if (at !== -1) {
      if (!first) return;
      queue.splice(at, 1);
    }
    if (first) queue.unshift(code); else queue.push(code);
    pump();
  }

  function pump() {
    if (!configured()) { queue.length = 0; return; }
    while (active < MAX_ACTIVE && queue.length) start(queue.shift());
  }

  function start(code) {
    if (inFlight[code]) { again[code] = true; return; }
    active++;
    inFlight[code] = true;
    clearTimeout(timers[code]);
    announce();
    // The photo just taken is sent from the copy still in hand, not read
    // back from the database first: one less thing between the guest at the
    // booth and their QR working.
    var held = fresh && fresh.code === code ? fresh : null;
    if (held) fresh = null;
    (held ? Promise.resolve(held) : get(code)).then(function (record) {
      if (!record || record.uploaded || !configured()) return null;
      return upload(record);
    }).catch(function () { return null; }).then(function () {
      active--;
      delete inFlight[code];
      if (again[code]) { delete again[code]; queue.unshift(code); }
      announce();
      pump();
    });
  }

  function upload(record) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, uploadTimeout(record)) : null;
    var sent = record.rev;

    /* What happened is written to the record only if it is still the version
       that was sent. A photo signed or decorated while its first version was
       on the wire has a newer record by now; marking THAT uploaded would
       leave the guest's link pointing at the old picture. */
    function settle(change) {
      return get(record.code).then(function (current) {
        if (!current) return;
        if (current.rev !== sent) { again[record.code] = true; return; }
        change(current);
        return put(current).then(function () { if (!current.uploaded) schedule(current); });
      });
    }

    return fetch(linkForUpload(record.code), {
      method: 'PUT',
      headers: { 'Content-Type': record.mime, 'X-Booth-Key': config.uploadKey },
      body: record.blob,
      signal: controller ? controller.signal : undefined
    }).then(function (response) {
      clearTimeout(timer);
      if (response.ok) {
        return settle(function (current) {
          current.uploaded = true;
          current.lastError = '';
          // Held in memory only: once sent there is no reason to keep the bytes.
          if (memory[current.code]) current.blob = null;
        });
      }
      // 4xx other than 429 means retrying changes nothing.
      var permanent = response.status >= 400 && response.status < 500 && response.status !== 429;
      return settle(function (current) {
        current.lastError = 'HTTP ' + response.status;
        current.attempts = permanent ? BACKOFF.length : (current.attempts || 0) + 1;
      });
    }).catch(function (err) {
      clearTimeout(timer);
      return settle(function (current) {
        current.lastError = (err && err.name) || 'network';
        current.attempts = (current.attempts || 0) + 1;
      });
    });
  }

  function schedule(record) {
    var attempt = record.attempts || 0;
    if (attempt >= BACKOFF.length) return;          // waits for retryAll or online
    clearTimeout(timers[record.code]);
    timers[record.code] = setTimeout(function () { enqueue(record.code); }, BACKOFF[attempt]);
  }

  // -------------------------------------------------------------- public

  var revision = 0;

  /**
   * Stores a keepsake and starts its upload. Safe to call again with the same
   * code -- a signature added after the fact replaces what is stored and
   * overwrites the same object, so the QR the guest already scanned still
   * resolves to the version they kept.
   */
  function save(code, blob, meta) {
    var record = {
      code: code,
      blob: blob,
      mime: (meta && meta.mime) || 'image/jpeg',
      mode: (meta && meta.mode) || '',
      filename: (meta && meta.filename) || '',
      createdAt: Date.now(),
      rev: Date.now() + '-' + (++revision),
      uploaded: false,
      attempts: 0,
      lastError: ''
    };
    clearTimeout(timers[code]);
    fresh = record;
    return put(record).then(function () {
      announce();
      enqueue(code, true);
      return true;
    });
  }

  /* Newest first: the people most likely to be standing there with a phone.
     Nothing is written back here. It used to reset each record's attempt
     count, and a record read a moment ago could overwrite one a guest had
     just signed. `sweep` leaves out what the Worker refused outright (a
     wrong key): sending those again changes nothing until the settings do. */
  function requeueUnsent(sweep) {
    return all().then(function (records) {
      if (!records) return 0;
      var waiting = records.filter(function (r) {
        if (r.uploaded) return false;
        return !(sweep && /^HTTP 4/.test(r.lastError || '') && r.lastError !== 'HTTP 429');
      }).sort(function (a, b) { return b.createdAt - a.createdAt; });
      waiting.forEach(function (r) {
        clearTimeout(timers[r.code]);
        enqueue(r.code);
      });
      return waiting.length;
    });
  }

  /** Re-queues everything still unsent, ignoring backoff. */
  function retryAll() {
    if (!configured()) return Promise.resolve(0);
    return requeueUnsent();
  }

  /** Picks up where a reload or a crash left off. */
  function resume() {
    if (!configured()) return Promise.resolve(0);
    return requeueUnsent();
  }

  var counts = { stored: 0, pending: 0, uploaded: 0 };

  function refreshCounts() {
    return all().then(function (records) {
      if (!records) { counts = { stored: 0, pending: 0, uploaded: 0 }; return counts; }
      // With no Worker configured there is nowhere to upload to, so an
      // unsent keepsake is not "pending" -- it is simply stored, and saying
      // otherwise leaves a warning on screen that the operator cannot clear.
      counts = {
        stored: records.length,
        pending: configured()
          ? records.filter(function (r) { return !r.uploaded; }).length : 0,
        uploaded: records.filter(function (r) { return r.uploaded; }).length
      };
      return counts;
    });
  }

  function status() {
    return {
      configured: configured(),
      persistent: !!db && !dbFailed && !Object.keys(memory).length,
      inFlight: Object.keys(inFlight).length,
      stored: counts.stored,
      pending: counts.pending,
      uploaded: counts.uploaded
    };
  }

  function onChange(fn) { listeners.push(fn); }

  function init(options) {
    config.uploadBase = (options && options.uploadBase) || '';
    config.uploadKey = (options && options.uploadKey) || '';
    return open()
      .then(announce)
      .then(resume);
  }

  if (global.addEventListener) {
    global.addEventListener('online', function () { retryAll(); });
  }
  if (global.setInterval) {
    global.setInterval(function () {
      if (configured() && !queue.length && !active) requeueUnsent(true);
    }, SWEEP_MS);
  }

  global.BoothShare = {
    init: init,
    newCode: newCode,
    linkFor: linkFor,
    configured: configured,
    save: save,
    retryAll: retryAll,
    status: status,
    onChange: onChange,
    list: all,
    /** One keepsake's record, or null: whether it is uploaded, and why not. */
    find: function (code) { return get(code).then(function (record) { return record || null; }); },
    _purgeUploaded: purgeUploaded
  };
})(typeof window !== 'undefined' ? window : this);
