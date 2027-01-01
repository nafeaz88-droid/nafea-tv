/* Redaction test: fake credentials only, never a real login. */
const fs = require('fs');
const path = require('path');

function bootShim(stored) {
  const win = {};
  global.window = win;
  win.window = win;
  global.document = {
    addEventListener() {},
    getElementById() { return null; },
    createElement() { return { style: {}, setAttribute() {}, appendChild() {}, classList: { add() {}, remove() {} } }; },
    body: { appendChild() {}, classList: { add() {}, remove() {} } }
  };
  global.location = { host: 'localhost', protocol: 'https:', href: 'https://localhost/' };
  global.navigator = { userAgent: 'node-test' };
  global.localStorage = {
    getItem(k) { return stored && Object.prototype.hasOwnProperty.call(stored, k) ? stored[k] : null; },
    setItem() {}, removeItem() {}
  };
  win.localStorage = global.localStorage;
  win.document = global.document;
  win.location = global.location;
  win.navigator = global.navigator;
  delete require.cache[require.resolve(path.join(__dirname, '..', 'src', 'platform-web.js'))];
  require(path.join(__dirname, '..', 'src', 'platform-web.js'));
  return win.nafea;
}

let pass = 0, fail = 0;
function check(label, out, secrets) {
  const low = out.toLowerCase();
  const leaked = secrets.filter((s) => low.indexOf(String(s).toLowerCase()) !== -1);
  if (leaked.length) { fail++; console.log('LEAK  ', label, '->', out); }
  else { pass++; console.log('ok    ', label, '->', out); }
}

const U = 'FAKEUSER123';
const P = 'FAKEPASS456';
const nafea = bootShim(null);
nafea.setSecrets(U, P);

const cases = [
  ['live ts', 'http://panel.example:8080/live/' + U + '/' + P + '/12345.ts'],
  ['api query', 'http://panel.example/player_api.php?username=' + U + '&password=' + P + '&action=get_live_streams'],
  ['bare user/pass path', 'http://panel.example:8080/' + U + '/' + P + '/999.m3u8'],
  ['movie path', 'http://panel.example/movie/' + U + '/' + P + '/77.mp4'],
  ['series path with token', 'http://panel.example/series/' + U + '/' + P + '/77.mkv?token=abc'],
  ['hls path', 'http://panel.example/hls/' + U + '/' + P + '/1.m3u8'],
  ['hls.js error line', 'hls.js fatal manifestLoadError | status=0 | url=http://panel.example/live/' + U + '/' + P + '/1.m3u8 | text=Load failed'],
  ['GET line', 'GET http://panel.example:8080/live/' + U + '/' + P + '/1.ts'],
  ['no trailing id', 'http://panel.example/live/' + U + '/' + P],
  ['playlist line', '#EXTINF:-1,Channel Name\nhttp://panel.example:8080/' + U + '/' + P + '/5.ts'],
  ['vlc play line', 'PLAY (vlc) http://panel.example/live/' + U + '/' + P + '/9.m3u8 [Channel]'],
  ['mixed text', 'playback failed: timeout for http://panel.example/live/' + U + '/' + P + '/9.ts (retry)']
];
cases.forEach(([label, input]) => check(label, nafea.mask(input), [U, P]));

/* credentials with characters that get percent-encoded */
const U2 = 'user@ex.com';
const P2 = 'p@ss:w/rd';
nafea.setSecrets(U2, P2);
const enc = 'http://panel.example/live/' + encodeURIComponent(U2) + '/' + encodeURIComponent(P2) + '/12.ts';
check('encoded creds', nafea.mask(enc), [U2, P2, encodeURIComponent(U2), encodeURIComponent(P2)]);
check('raw creds in text', nafea.mask('user=' + U2 + ' pass=' + P2), [U2, P2]);

/* the panel host is not a credential: it must survive while the path is masked,
 * even when the host name happens to contain the user name */
const hostCase = nafea.mask('http://' + U.toLowerCase() + '.tv/live/' + U + '/' + P + '/1.ts');
const hostWant = 'http://' + U.toLowerCase() + '.tv/live/***/***/1.ts';
if (hostCase === hostWant) { pass++; console.log('ok     host kept, path masked ->', hostCase); }
else { fail++; console.log('HOST CASE', hostCase); }

/* a line with no credentials must come back unchanged */
const plain = 'engine native-hls | video ok 640x360 at 6000ms';
if (nafea.mask(plain) === plain) { pass++; console.log('ok     plain line unchanged'); }
else { fail++; console.log('CHANGED', nafea.mask(plain)); }

/* the saved config is enough, even before the app registers the login */
const cfgShim = bootShim({ 'nafea-config': JSON.stringify({ user: U, pass: P, playlists: [{ user: U, pass: P }] }) });
check('from saved config', cfgShim.mask('http://panel.example/live/' + U + '/' + P + '/3.ts'), [U, P]);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
