/* NAFEA TV - web/native shim.
 * Provides the same window.nafea API that the Electron preload exposes, so the
 * existing app.js runs unchanged inside an iOS (WKWebView) or Android (WebView)
 * shell, and in a plain browser for development.
 *
 * Native shells inject window.NAFEA_NATIVE = { platform: 'ios' | 'android' }
 * and a message handler named "nafea" that answers:
 *   { id, method, args }  ->  window.__nafeaReply(id, { ok, value } | { ok:false, error })
 * Supported methods: get, configLoad, configSave, configClear, info, diagGet, diagClear.
 * Playback stays in the web layer: an HTML5 <video> inside the player panel,
 * which plays HLS natively on iOS and through hls.js elsewhere.
 */
(function () {
  if (window.nafea) return; // Electron preload already provided the bridge

  var native = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nafea;
  var android = window.NAFEA_ANDROID || null;
  var hasNative = !!(native || android);
  var seq = 0;
  var pending = {};
  var diag = [];
  var exitCb = null;
  var hls = null;
  var videoEl = null;
  var cfgKey = 'nafea-config';
  var version = (window.NAFEA_NATIVE && window.NAFEA_NATIVE.version) || '1.4.0';

  function nowIso() { return new Date().toISOString(); }

  function diagLine(text) {
    diag.push(nowIso() + ' ' + String(text));
    if (diag.length > 3000) diag.shift();
  }

  function maskUrl(u) {
    try {
      var m = String(u).match(/^(https?:\/\/[^/]+)(\/[^?]*)?/i);
      return m ? m[1] + (m[2] || '') + '/***' : String(u).slice(0, 60);
    } catch (e) { return '***'; }
  }

  window.__nafeaReply = function (id, payload) {
    var p = pending[id];
    if (!p) return;
    delete pending[id];
    if (!payload) { p.resolve(null); return; }
    if (payload.ok === false) { p.reject(new Error(payload.error || 'native call failed')); return; }
    p.resolve(Object.prototype.hasOwnProperty.call(payload, 'value') ? payload.value : payload);
  };

  function callNative(method, args) {
    if (!hasNative) return Promise.reject(new Error('no native bridge'));
    return new Promise(function (resolve, reject) {
      var id = 'r' + (++seq);
      pending[id] = { resolve: resolve, reject: reject };
      var msg = { id: id, method: method, args: args || [] };
      if (native) native.postMessage(msg);
      else android.post(JSON.stringify(msg));
      setTimeout(function () {
        if (pending[id]) { delete pending[id]; reject(new Error('native call timed out: ' + method)); }
      }, 30000);
    });
  }

  function readConfig() {
    try { return JSON.parse(localStorage.getItem(cfgKey) || '{}'); } catch (e) { return {}; }
  }

  function clearVideo() {
    if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    if (videoEl) {
      try { videoEl.pause(); } catch (e) {}
      videoEl.removeAttribute('src');
      try { videoEl.load(); } catch (e) {}
    }
  }

  function panelVideo() {
    if (!videoEl) videoEl = document.getElementById('video');
    return videoEl;
  }

  function fail(reason) {
    diagLine('playback failed: ' + reason);
    if (exitCb) exitCb({ code: 1, error: reason, raw: reason });
  }

  window.nafea = {
    get: function (url) {
      diagLine('GET ' + maskUrl(url));
      var upgraded = false;
      if (!hasNative && location.protocol === 'https:' && /^http:\/\//i.test(url)) {
        // A page served over https cannot fetch a plain-http panel: the browser
        // blocks it as mixed content. Panels behind Cloudflare answer https too,
        // so try that first and keep a specific error if it still fails.
        url = url.replace(/^http:\/\//i, 'https://');
        upgraded = true;
        diagLine('upgraded to https for mixed-content safety');
      }
      if (hasNative) {
        return callNative('get', [url]).then(function (value) {
          return typeof value === 'string' ? { ok: true, body: value } : value;
        }, function (err) {
          return { ok: false, error: (err && err.message) || 'request failed' };
        });
      }
      return fetch(url, { cache: 'no-store' }).then(function (r) {
        if (!r.ok) return { ok: false, error: upgraded ? 'mixed-content' : 'HTTP ' + r.status };
        return r.text().then(function (text) { return { ok: true, body: text }; });
      }, function (err) {
        if (upgraded) return { ok: false, error: 'mixed-content' };
        // Distinguish "server unreachable" from "server reachable but the browser
        // is not allowed to read the reply" (no CORS headers). An opaque request
        // succeeds in the second case and fails in the first.
        return fetch(url, { mode: 'no-cors', cache: 'no-store' }).then(function () {
          return { ok: false, error: 'cors' };
        }, function () {
          return { ok: false, error: (err && err.message) || 'network error' };
        });
      });
    },
    config: {
      load: function () { return hasNative ? callNative('configLoad', []) : Promise.resolve(readConfig()); },
      save: function (data) {
        if (hasNative) return callNative('configSave', [data || {}]);
        localStorage.setItem(cfgKey, JSON.stringify(data || {}));
        return Promise.resolve({ ok: true });
      },
      clear: function () {
        if (hasNative) return callNative('configClear', []);
        localStorage.removeItem(cfgKey);
        return Promise.resolve({ ok: true });
      }
    },
    info: function () {
      if (hasNative) return callNative('info', []);
      return Promise.resolve({ version: version, platform: 'web', mpv: false, engine: 'html5' });
    },
    openExternal: function (url) { window.open(url, '_blank'); },
    playExternal: function (url) { window.open(url, '_blank'); },
    playMpv: function (url, title, settings, rect) {
      var v = panelVideo();
      if (!v) { fail('player element missing'); return Promise.resolve({ ok: false, error: 'no player element' }); }
      // app.js hides the element before handing off to the native engine; the
      // web build draws into that same element, so it has to be visible again.
      v.style.visibility = '';
      v.style.display = '';
      clearVideo();
      diagLine('PLAY ' + maskUrl(url) + ' [' + (title || '') + ']');
      var isHls = /\.m3u8(\?|$)/i.test(url);
      var isMkv = /\.mkv(\?|$)/i.test(url);
      if (isMkv) {
        // Safari and Android WebView have no MKV support at all; say so in the
        // panel instead of the generic "engine missing" message.
        fail('صيغة MKV مش مدعومة في المتصفح — الأفلام بصيغة MP4 بس هي اللي هتشتغل');
        return Promise.resolve({ ok: true, engine: 'unsupported-mkv' });
      }
      var nativeHls = v.canPlayType('application/vnd.apple.mpegurl') !== '';
      if (isHls && !nativeHls && window.Hls && window.Hls.isSupported()) {
        hls = new window.Hls({ maxBufferLength: 30, lowLatencyMode: false });
        hls.on(window.Hls.Events.ERROR, function (_e, data) {
          if (data && data.fatal) fail('HLS error: ' + (data.details || data.type || 'unknown'));
        });
        hls.loadSource(url);
        hls.attachMedia(v);
      } else {
        v.src = url;
      }
      if (!hasNative) {
        // Phones have no keyboard and no hover: native controls give a way to
        // start playback if the browser blocks autoplay, and a fullscreen button.
        v.controls = true;
        v.setAttribute('playsinline', '');
        v.setAttribute('webkit-playsinline', '');
      }
      v.onloadedmetadata = function () {
        diagLine('meta ' + (title || '') + ': ' + v.videoWidth + 'x' + v.videoHeight +
                 ' readyState=' + v.readyState + ' duration=' + (isFinite(v.duration) ? Math.round(v.duration) : 'live'));
      };
      v.onerror = function () {
        var e = v.error;
        var why = e ? (e.code + ' ' + (e.message || '')) : 'unknown';
        diagLine('video error ' + why + ' src=' + maskUrl(url));
        // Show the reason on the player itself, in the user's words.
        var msg = e && e.code === 4
          ? 'القناة دي صيغتها مش مدعومة في متصفح الايفون — جرّب قناة تانية، أو استخدم نسخة الويندوز'
          : 'القناة مش راضية تفتح على المتصفح (' + why + ') — جرّب تاني أو جرّب قناة تانية';
        if (typeof window.panelMsg === 'function') window.panelMsg(msg);
      };
      var p = v.play();
      if (p && p.catch) p.catch(function (err) {
        diagLine('autoplay blocked: ' + err);
        if (typeof window.panelMsg === 'function') window.panelMsg('اضغط زر التشغيل ▶ في الشريط تحت الفيديو');
      });
      var engine = isHls ? (nativeHls ? 'avplayer-hls' : 'hls.js') : 'html5';
      diagLine('engine ' + engine + ' | nativeHls=' + nativeHls + ' | hls.js=' + !!(window.Hls && window.Hls.isSupported()));
      return Promise.resolve({ ok: true, engine: engine });
    },
    moveMpv: function () { /* the <video> lives in the panel, nothing to move */ },
    stopMpv: function () { clearVideo(); return Promise.resolve({ ok: true }); },
    onPlayerExit: function (cb) { exitCb = cb; },
    diagGet: function () { return hasNative ? callNative('diagGet', []) : Promise.resolve(diag.join('\n')); },
    diagOpen: function () { return Promise.resolve({ ok: true }); },
    diagClear: function () {
      diag.length = 0;
      return hasNative ? callNative('diagClear', []) : Promise.resolve({ ok: true });
    }
  };

  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('#pp-fs') : null;
    if (!btn) return;
    var v = panelVideo();
    if (v && typeof v.webkitEnterFullscreen === 'function') {
      try { v.webkitEnterFullscreen(); } catch (e) { /* ignore */ }
    }
  }, true);

  diagLine('platform shim ready (' + (hasNative ? (android ? 'android' : 'ios') : 'web') + ')');
})();
