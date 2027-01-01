/* Wiring test for the VLC "prove it plays" fallback, with a stubbed shell and a
 * stubbed <video>. No device and no real stream involved. */
const path = require('path');

function fakeVideo() {
  const v = {
    style: {}, readyState: 0, videoWidth: 0, videoHeight: 0, src: '', currentTime: 0,
    canPlayType() { return 'maybe'; },
    play() { return Promise.resolve(); },
    pause() {}, load() {}, removeAttribute() {}, setAttribute() {},
    addEventListener() {}, removeEventListener() {},
    attachMedia() {}, appendBuffer() {}
  };
  return v;
}

function boot(opts) {
  const win = {};
  global.window = win; win.window = win;
  const video = fakeVideo();
  global.document = {
    addEventListener() {},
    getElementById(id) { return id === 'video' ? video : null; },
    createElement() { return fakeVideo(); },
    body: { appendChild() {}, classList: { add() {}, remove() {} } }
  };
  global.location = { host: 'localhost', protocol: 'file:', href: 'file:///index.html' };
  global.navigator = { userAgent: 'node-test' };
  global.localStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };
  win.document = global.document; win.location = global.location;
  win.navigator = global.navigator; win.localStorage = global.localStorage;

  const calls = [];
  if (opts.native) {
    win.NAFEA_NATIVE = { platform: 'ios', engine: 'vlc' };
    win.webkit = { messageHandlers: { nafea: { postMessage(msg) {
      calls.push(msg.method);
      if (opts.reply) setTimeout(() => win.__nafeaReply(msg.id, opts.reply(msg)), 0);
    } } } };
  }
  delete require.cache[require.resolve(path.join(__dirname, '..', 'src', 'platform-web.js'))];
  require(path.join(__dirname, '..', 'src', 'platform-web.js'));
  return { nafea: win.nafea, win, video, calls };
}

let pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log('ok    ', label); }
  else { fail++; console.log('FAIL  ', label, extra === undefined ? '' : extra); }
}

(async () => {
  // 1. the shell accepts the play: no fallback, engine reported as vlc
  let t = boot({ native: true, reply: () => ({ ok: true, value: { ok: true, engine: 'vlc' } }) });
  let r = await t.nafea.playMpv('http://panel.example/live/u/p/1.m3u8', 'Channel');
  ok('native play accepted', r && r.ok && r.engine === 'vlc', r);
  ok('shell got play', t.calls.indexOf('play') !== -1, t.calls);

  // 2. the shell reports "never started playing": the web player takes over
  t.win.__nafeaVlcFallback('no playback after 8s');
  await new Promise((res) => setTimeout(res, 30));
  ok('fallback stops the native player', t.calls.indexOf('stop') !== -1, t.calls);
  ok('fallback plays in the web player', String(t.video.src).indexOf('/live/u/p/1.m3u8') !== -1, t.video.src);

  // 3. the shell refuses the play outright: same fallback, no black screen
  t = boot({ native: true, reply: () => ({ ok: false, error: 'no view controller' }) });
  r = await t.nafea.playMpv('http://panel.example/live/u/p/2.ts', 'Channel 2');
  await new Promise((res) => setTimeout(res, 30));
  ok('refused play falls back to the web player', String(t.video.src).indexOf('/live/u/p/2.ts') !== -1, t.video.src);

  // 4. the fallback must not throw when nothing was ever requested
  t = boot({ native: true, reply: () => ({ ok: true, value: {} }) });
  try { t.win.__nafeaVlcFallback('stray'); ok('stray fallback is harmless', true); }
  catch (e) { ok('stray fallback is harmless', false, e.message); }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
