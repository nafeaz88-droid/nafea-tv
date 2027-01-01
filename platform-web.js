/* NAFEA TV - web/native shim.
 * Provides the same window.nafea API that the Electron preload exposes, so the
 * existing app.js runs unchanged inside an iOS (WKWebView) or Android (WebView)
 * shell, and in a plain browser for development.
 *
 * Native shells inject window.NAFEA_NATIVE = { platform: 'ios' | 'android' }
 * and a message handler named "nafea" that answers:
 *   { id, method, args }  ->  window.__nafeaReply(id, { ok, value } | { ok:false, error })
 * Supported methods: get, configLoad, configSave, configClear, info, diagGet, diagClear.
 * Playback stays in the web layer: an HTML5 <video> inside the player panel.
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
  var build = window.NAFEA_BUILD || 'dev';
  var version = ((window.NAFEA_NATIVE && window.NAFEA_NATIVE.version) || '1.4.0') + ' · ' + build;
  var playToken = 0;
  var currentPlay = null;

  function nowIso() { return new Date().toISOString(); }

  /* Credentials live inside panel URLs: /live/<user>/<pass>/<id>, and
   * player_api.php?username=..&password=... . Nothing that leaves this file may
   * carry them, including the diagnostic log the user copies and pastes. Two
   * layers, because either one alone has gaps: the values this session knows,
   * masked wherever they appear, and the positional shapes, masked even before
   * the login is known. */
  var secrets = [];

  function addSecret(v) {
    var raw = String(v == null ? '' : v).trim();
    if (raw.length < 3) return;
    [raw, encodeURIComponent(raw)].forEach(function (cand) {
      if (cand && secrets.indexOf(cand) === -1) secrets.push(cand);
    });
  }

  function setSecrets(user, pass) {
    addSecret(user);
    addSecret(pass);
    return secrets.length;
  }

  function rememberConfig(cfg) {
    if (!cfg) return;
    addSecret(cfg.user); addSecret(cfg.pass);
    addSecret(cfg.username); addSecret(cfg.password);
    if (Array.isArray(cfg.playlists)) {
      cfg.playlists.forEach(function (pl) { addSecret(pl && pl.user); addSecret(pl && pl.pass); });
    }
  }

  function scrub(text) {
    var s = String(text == null ? '' : text);
    // 1. named parameters, whatever their value
    s = s.replace(/([?&](?:username|password|user|pass|pw|token|api_key)=)[^&#\s]*/gi, '$1***');
    // 2. the credential values themselves, as a whole path segment, query value
    //    or delimited word, so a shape nobody predicted is still covered
    for (var i = 0; i < secrets.length; i++) {
      var esc = secrets[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      s = s.replace(new RegExp('(^|[\\/?#&=:\\s])' + esc + '(?=[\\/?#&=\\s]|$)', 'gi'), '$1***');
    }
    // 3. positional shapes, so a URL is masked even before the login is known
    s = s.replace(/\/(live|movie|series|timeshift|play|hls|stream)\/[^/\s]+\/[^/\s]+\//gi, '/$1/***/***/');
    s = s.replace(/(:\/\/[^/\s]+)\/[^/\s]+\/[^/\s]+\/(\d+\.(?:m3u8|ts|mp4|mkv|avi|mp3|aac))/gi, '$1/***/***/$2');
    return s;
  }

  function maskUrl(u) { return scrub(u); }
  function sanitizeLine(line) { return scrub(line); }

  function diagLine(text) {
    diag.push(nowIso() + ' ' + sanitizeLine(text));
    if (diag.length > 3000) diag.shift();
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

  /* The web player: an HTML5 <video> inside the panel, and the fallback when
   * the native VLC screen opens but never plays anything (a black screen with
   * no sound), so a channel still ends up with a picture. */
  function webPlay(url, title) {
    var v = panelVideo();
    if (!v) { fail('player element missing'); return Promise.resolve({ ok: false, error: 'no player element' }); }

    // app.js hides the element before handing off to the native engine; the
    // web build draws into that same element, so it has to be visible again.
    v.style.visibility = '';
    v.style.display = '';
    clearVideo();

    var token = ++playToken;
    var isHls = /\.m3u8(\?|$)/i.test(url);
    var isMkv = /\.mkv(\?|$)/i.test(url);
    var nativeHls = v.canPlayType('application/vnd.apple.mpegurl') !== '';
    var mseOk = !!(window.ManagedMediaSource || window.MediaSource);
    var hlsJsOk = !!(window.Hls && window.Hls.isSupported && window.Hls.isSupported());

    diagLine('PLAY ' + maskUrl(url) + ' [' + (title || '') + ']');

    if (isMkv) {
      fail('صيغة MKV مش مدعومة في المتصفح — الأفلام بصيغة MP4 بس هي اللي هتشتغل');
      return Promise.resolve({ ok: true, engine: 'unsupported-mkv' });
    }

    if (!hasNative) {
      // Phones have no keyboard and no hover: native controls give a way to
      // start playback if the browser blocks autoplay, and a fullscreen button.
      v.controls = true;
      v.setAttribute('playsinline', '');
      v.setAttribute('webkit-playsinline', '');
    }

    var engine = 'html5';

    function attachHlsJs() {
      if (!hlsJsOk) return false;
      try {
        hls = new window.Hls({ maxBufferLength: 30, lowLatencyMode: false, enableWorker: true });
        hls.on(window.Hls.Events.MANIFEST_PARSED, function (_e, data) {
          try {
            var lv = (data && data.levels && data.levels[0]) || {};
            diagLine('manifest: levels=' + ((data && data.levels) ? data.levels.length : 0) +
                     ' video=' + (lv.videoCodec || '?') + ' audio=' + (lv.audioCodec || '?'));
          } catch (e) { /* ignore */ }
        });
        hls.on(window.Hls.Events.ERROR, function (_e, data) {
          if (!data) return;
          var resp = data.response || {};
          var detail = 'hls.js ' + (data.fatal ? 'fatal ' : '') + (data.details || data.type || 'error') +
                       ' | status=' + (resp.code || '-') +
                       ' | url=' + maskUrl(data.url || resp.url || '') +
                       ' | text=' + String(resp.text || '').slice(0, 120);
          diagLine(detail);
        });
        hls.loadSource(url);
        hls.attachMedia(v);
        engine = 'hls.js';
        return true;
      } catch (e) {
        diagLine('hls.js setup failed: ' + (e && e.message));
        return false;
      }
    }

    function attachNative() {
      if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
      v.src = url;
      engine = isHls ? 'native-hls' : 'html5';
    }

    // Start with hls.js when the browser can feed it (it transmuxes TS to
    // fMP4, which sidesteps a native HLS path that loads but never decodes).
    if (isHls) {
      // Say out loud whether the manifest is readable from this page at all:
      // a cross-origin playlist without CORS headers kills hls.js before it
      // can transmux anything, and that is a different fault from a codec.
      fetch(url, { method: 'GET', cache: 'no-store' }).then(function (r) {
        diagLine('manifest probe: status=' + r.status + ' final=' + maskUrl(r.url) +
                 ' page=' + location.host + ' readable=true');
      }).catch(function (e) {
        diagLine('manifest probe: readable=false (' + (e && e.message) + ') page=' + location.host +
                 ' target=' + maskUrl(url));
      });
    }
    var started = false;
    if (isHls && !nativeHls && hlsJsOk) started = attachHlsJs();
    if (!started) attachNative();

    diagLine('engine ' + engine + ' | nativeHls=' + nativeHls + ' | mse=' + mseOk + ' | hls.js=' + hlsJsOk);

    v.onloadedmetadata = function () {
      diagLine('meta ' + (title || '') + ': ' + v.videoWidth + 'x' + v.videoHeight +
               ' readyState=' + v.readyState + ' engine=' + engine);
    };
    v.onerror = function () {
      var e = v.error;
      var why = e ? (e.code + ' ' + (e.message || '')) : 'unknown';
      diagLine('video error ' + why + ' engine=' + engine + ' src=' + maskUrl(url));
      if (typeof window.panelMsg === 'function') {
        window.panelMsg(e && e.code === 4
          ? 'صيغة القناة دي مش مدعومة في متصفح الايفون — جرّب قناة تانية'
          : 'القناة مش راضية تفتح على المتصفح (' + why + ')');
      }
    };

    function playNow() {
      var p = v.play();
      if (p && p.catch) p.catch(function (err) {
        var name = (err && err.name) || '';
        if (name === 'AbortError') {
          diagLine('play() aborted (source switched or interrupted)');
          return;
        }
        diagLine('autoplay blocked: ' + (name || err));
        if (typeof window.panelMsg === 'function') window.panelMsg('اضغط زر التشغيل ▶ في الشريط تحت الفيديو');
      });
    }
    playNow();

    // A stream can load, report readyState 1 and still never produce a frame
    // (videoWidth stays 0). Switch engine once, then give up out loud.
    var triedSwitch = false;
    function check(ms) {
      setTimeout(function () {
        if (token !== playToken) return; // another channel started
        if (v.videoWidth > 0) {
          diagLine('video ok ' + v.videoWidth + 'x' + v.videoHeight + ' at ' + ms + 'ms engine=' + engine);
          // A leftover message from an earlier channel covers the picture with
          // a dark panel; with a real frame on screen it must never stay.
          v.style.visibility = '';
          var msgEl = document.getElementById('pp-msg');
          if (msgEl && !msgEl.hidden) {
            if (typeof window.panelMsg === 'function') window.panelMsg('');
            diagLine('cleared a panel message that was covering the picture');
          }
          return;
        }
        // Audio-only with no picture after the first window: on iOS this is the
        // HEVC-in-MPEG-TS case, which Safari's decoder refuses.
        if (engine === 'native-hls') {
          diagLine('native HLS gave audio but no picture at ' + ms + 'ms (videoWidth=0)');
        }
        diagLine('no picture at ' + ms + 'ms: videoWidth=0 readyState=' + v.readyState + ' engine=' + engine);
        if (!triedSwitch) {
          triedSwitch = true;
          if (engine === 'hls.js' && nativeHls) {
            diagLine('falling back to native HLS');
            attachNative();
            playNow();
            check(6000);
            return;
          }
          if (engine !== 'hls.js' && hlsJsOk) {
            diagLine('falling back to hls.js');
            if (attachHlsJs()) { playNow(); check(6000); return; }
          }
        }
        if (typeof window.panelMsg === 'function') {
          window.panelMsg('المتصفح مش قادر يفك صورة القناة دي (الصوت شغال). جرّب قناة تانية، أو استخدم نسخة الويندوز');
        }
      }, ms);
    }
    check(nativeHls ? 8000 : 4000);

    return Promise.resolve({ ok: true, engine: engine });
  }

  /* The native shell calls this when its player came up but never started
   * playing: the same URL goes to the web player instead of leaving a black
   * screen on the phone. */
  window.__nafeaVlcFallback = function (reason) {
    diagLine('vlc started nothing (' + (reason || 'unknown') + ') | using the web player');
    if (hasNative) { callNative('stop', []).catch(function () {}); }
    if (typeof window.panelMsg === 'function') { window.panelMsg('بيفتح بمحرك المتصفح…'); }
    var p = currentPlay;
    if (!p) return;
    webPlay(p.url, p.title);
  };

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
        // is not allowed to read the reply" (no CORS headers).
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
      // Native shell with the VLC engine: it plays what the browser cannot.
      if (hasNative && window.NAFEA_NATIVE && window.NAFEA_NATIVE.engine === 'vlc') {
        diagLine('PLAY (vlc) ' + maskUrl(url) + ' [' + (title || '') + ']');
        currentPlay = { url: url, title: title || '' };
        return callNative('play', [url, title || '']).then(function () {
          return { ok: true, engine: 'vlc' };
        }, function (err) {
          diagLine('vlc refused: ' + ((err && err.message) || 'error') + ' | using the web player');
          return webPlay(url, title);
        });
      }
      return webPlay(url, title);
    },
    moveMpv: function () { /* the <video> lives in the panel, nothing to move */ },
    stopMpv: function () {
      playToken++;
      clearVideo();
      if (hasNative && window.NAFEA_NATIVE && window.NAFEA_NATIVE.engine === 'vlc') {
        callNative('stop', []).catch(function () {});
      }
      return Promise.resolve({ ok: true });
    },
    onPlayerExit: function (cb) { exitCb = cb; },
    diagGet: function () {
      if (hasNative) return callNative('diagGet', []);
      return Promise.resolve(diag.map(sanitizeLine).join('\n'));
    },
    /* The app hands over the credentials it is using, so the redactor knows the
     * exact values as well as the shapes. */
    setSecrets: function (user, pass) { return Promise.resolve(setSecrets(user, pass)); },
    mask: function (text) { return scrub(text); },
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

  rememberConfig(readConfig());
  diagLine('NAFEA TV build ' + build + ' | shim ready (' + (hasNative ? (android ? 'android' : 'ios') : 'web') + ')');
})();
