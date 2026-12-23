// Yayım paneli: linki yapışdır, "Yayını aç" bas, YouTube-da canlı yayın açılır
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const { spawn } = require('child_process');

const env = k => (process.env[k] || '').trim();
const CLIENT_ID = env('GOOGLE_CLIENT_ID');
const SECRET = env('GOOGLE_CLIENT_SECRET');
const CHANNEL_ID = env('CHANNEL_ID');
const FPS = Number(env('FPS') || 24);
const BITRATE = Number(env('BITRATE') || 2500);
const PORT = env('PORT') || 8080;
const RESTART_MIN = Number(env('RESTART_MINUTES') || 60);
const DEFAULT_URL = env('SITE_URL') || 'https://sifari-production.up.railway.app';

let auth = null;      // { access, refresh, expires }
let session = '';     // daxil olmuş brauzerin kukisi
let oauthState = '';
let live = null;      // { id, procs, stopped }
let busy = false;
let message = '';
let timer = null;     // saatlıq yenilənmə

const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const origin = req => `https://${env('RAILWAY_PUBLIC_DOMAIN') || req.headers.host}`;

async function token(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: SECRET, ...params })
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`Google: ${d.error_description || d.error}`);
  return { access: d.access_token, refresh: d.refresh_token, expires: Date.now() + (d.expires_in - 60) * 1000 };
}

async function yt(method, path, body, a = auth) {
  if (Date.now() > a.expires && a.refresh) {
    const n = await token({ grant_type: 'refresh_token', refresh_token: a.refresh });
    Object.assign(a, { access: n.access, expires: n.expires });
  }
  const r = await fetch(`https://www.googleapis.com/youtube/v3/${path}`, {
    method,
    headers: { authorization: `Bearer ${a.access}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`YouTube ${r.status}: ${d.error?.message || path}`);
  return d;
}

// Sifariş saytına yayının ID-sini bildirir
async function tellSite(siteUrl, videoId) {
  const time = String(Date.now());
  const sig = crypto.createHmac('sha256', SECRET).update(`${videoId}.${time}`).digest('hex');
  try {
    const r = await fetch(new URL(`/video?id=${videoId}&time=${time}&sig=${sig}`, siteUrl), { method: 'POST' });
    return r.status === 204;
  } catch { return false; }
}

// Prosesi işə salır, bağlansa yenidən açır
function keep(session_, cmd, args, key) {
  if (session_.stopped) return;
  const p = spawn(cmd, args, { detached: true, env: { ...process.env, DISPLAY: ':99', PULSE_SINK: 'yayim' } });
  session_.procs.add(p);
  const log = d => { if (cmd === 'ffmpeg') process.stdout.write(String(d).split(key).join('***')); };
  p.stdout.on('data', log);
  p.stderr.on('data', log);
  p.on('error', e => console.error(cmd, e.message));
  p.on('close', () => {
    session_.procs.delete(p);
    if (!session_.stopped) setTimeout(() => keep(session_, cmd, args, key), 3000);
  });
}

function capture(s, url, rtmp, key) {
  keep(s, 'chromium', ['--no-sandbox', '--kiosk', '--no-first-run', '--disable-gpu', '--disable-dev-shm-usage',
    '--lang=az', '--disable-features=Translate,TranslateUI', '--autoplay-policy=no-user-gesture-required',
    `--user-data-dir=/tmp/chrome-${s.id}`, '--window-position=0,0', '--window-size=1280,720', url], key);
  setTimeout(() => keep(s, 'ffmpeg', ['-hide_banner', '-loglevel', 'warning',
    '-thread_queue_size', '512', '-f', 'x11grab', '-draw_mouse', '0', '-framerate', String(FPS), '-video_size', '1280x720', '-i', ':99',
    '-thread_queue_size', '512', '-f', 'pulse', '-i', 'yayim.monitor',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', String(FPS * 2),
    '-b:v', `${BITRATE}k`, '-maxrate', `${BITRATE}k`, '-bufsize', `${BITRATE * 2}k`,
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-f', 'flv', `${rtmp}/${key}`], key), 8000);
}

async function start(url, title, privacy, hourly) {
  if (live) throw new Error('Yayım artıq açıqdır');
  const broadcast = await yt('POST', 'liveBroadcasts?part=snippet,status,contentDetails', {
    snippet: { title, scheduledStartTime: new Date().toISOString() },
    status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
    contentDetails: { enableAutoStart: true, enableAutoStop: false, monitorStream: { enableMonitorStream: false } }
  });
  const stream = await yt('POST', 'liveStreams?part=snippet,cdn', {
    snippet: { title },
    cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' }
  });
  await yt('POST', `liveBroadcasts/bind?id=${broadcast.id}&streamId=${stream.id}&part=id`);
  const info = stream.cdn.ingestionInfo;
  live = { id: broadcast.id, procs: new Set(), stopped: false };
  capture(live, url, info.ingestionAddress, info.streamName);
  if (hourly) schedule([url, title, privacy, hourly], RESTART_MIN * 60000);
  const current = live;
  message = 'Yayın açıldı. YouTube-da 1 dəqiqəyə görünəcək.';
  // sayt açıq deyilsə, bir neçə dəfə cəhd edilir
  (async () => {
    for (let i = 0; i < 6 && live === current; i++) {
      if (await tellSite(url, current.id)) return console.log('Sayt çatı izləyir:', current.id);
      await sleep(5000);
    }
    if (live === current) message = 'Yayın açıldı, amma sifariş saytı çata qoşulmadı (GOOGLE_CLIENT_SECRET hər iki servisdə eyni olmalıdır).';
  })();
}

// Vaxt tamam olanda yayını bağlayıb yenisini açır. Alınmasa, 1 dəqiqədən bir yenidən cəhd edir
function schedule(params, delay) {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    if (busy) return schedule(params, 5000);
    busy = true;
    try {
      await stop();
      await sleep(5000);
      await start(...params);
      console.log('Yayın yeniləndi');
    } catch (e) {
      console.error(e.message);
      message = `Yenidən açılmadı: ${e.message}`;
      schedule(params, 60000);
    }
    busy = false;
  }, delay);
}

async function stop() {
  clearTimeout(timer);
  if (!live) return;
  const old = live;
  live = null;
  old.stopped = true;
  old.procs.forEach(p => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} });
  await yt('POST', `liveBroadcasts/transition?broadcastStatus=complete&id=${old.id}&part=status`)
    .catch(e => console.log(e.message));
  message = 'Yayın dayandırıldı.';
}

const page = body => `<!doctype html><html lang="az"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Yayım paneli</title><style>body{margin:0;background:#0b1f3a;color:#fff;font-family:system-ui,sans-serif;padding:20px}
main{max-width:460px;margin:auto}input,select,button,a.btn{box-sizing:border-box;width:100%;font-size:17px;padding:13px;margin:6px 0 14px;border-radius:10px;border:0;display:block;text-align:center}
button,a.btn{background:#f7b45c;color:#000;font-weight:700;text-decoration:none}button.stop{background:#e05a5a}a{color:#ffe2b0}</style>
<main><h2>Yayım paneli</h2>${body}</main></html>`;

function home() {
  const note = message ? `<p>${esc(message)}</p>` : '';
  if (live) return page(`${note}<p><a href="https://youtu.be/${esc(live.id)}">Yayına bax</a></p>
    <form method="post" action="/stop"><button class="stop">Yayını dayandır</button></form>`);
  return page(`${note}<form method="post" action="/start">
    <label>Sifariş saytının linki<input name="url" type="url" required value="${esc(DEFAULT_URL)}"></label>
    <label>Yayının adı<input name="title" maxlength="100" required value="Canlı yayım"></label>
    <label>Görünüş<select name="privacy"><option value="public">Public</option><option value="unlisted">Unlisted</option></select></label>
    <label>Yenilənmə<select name="hourly"><option value="1">Hər ${RESTART_MIN} dəqiqədən bir bağlanıb açılsın</option><option value="">Söndürülsün</option></select></label>
    <button>▶ Yayını aç</button></form>`);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const send = (code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(body); };
  const go = (to, headers = {}) => send(303, '', { location: to, ...headers });

  if (!CLIENT_ID || !SECRET || !CHANNEL_ID) return send(200, page('<p>Railway Variables: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET və CHANNEL_ID əlavə edin.</p>'));

  if (url.pathname === '/login') {
    oauthState = crypto.randomBytes(16).toString('hex');
    return go('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: `${origin(req)}/callback`, response_type: 'code',
      scope: 'https://www.googleapis.com/auth/youtube', access_type: 'offline', prompt: 'consent', state: oauthState
    }));
  }
  if (url.pathname === '/callback') {
    if (!oauthState || url.searchParams.get('state') !== oauthState) return go('/');
    oauthState = '';
    const a = await token({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: `${origin(req)}/callback` });
    const me = await yt('GET', 'channels?part=id&mine=true', undefined, a);
    if (!me.items?.some(c => c.id === CHANNEL_ID)) return send(403, page('<p>Bu hesab CHANNEL_ID kanalına aid deyil.</p>'));
    auth = a;
    session = crypto.randomBytes(24).toString('hex');
    return go('/', { 'set-cookie': `s=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` });
  }

  const loggedIn = session && (req.headers.cookie || '').split('; ').includes(`s=${session}`);
  if (!loggedIn) return send(200, page('<a class="btn" href="/login">Google ilə daxil ol</a>'));

  if (req.method === 'POST') {
    if (req.headers.origin && req.headers.origin !== origin(req)) return send(403, '');
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 5000) return send(413, ''); }
    const form = new URLSearchParams(raw);
    if (busy) return go('/');
    busy = true;
    try {
      if (url.pathname === '/start') {
        const site = new URL(form.get('url'));
        if (site.protocol !== 'https:') throw new Error('Link https:// ilə başlamalıdır');
        await start(site.href, (form.get('title') || 'Canlı yayım').slice(0, 100),
          form.get('privacy') === 'unlisted' ? 'unlisted' : 'public', form.get('hourly') === '1');
      }
      if (url.pathname === '/stop') await stop();
    } catch (e) { console.error(e.message); message = e.message; }
    busy = false;
    return go('/');
  }
  send(200, home());
}

// Virtual ekran və səs. Əvvəlki işdən qalan kilid faylları ekranın açılmasına mane olur
for (const f of ['/tmp/.X99-lock', '/tmp/.X11-unix/X99']) fs.rmSync(f, { force: true });
function screen() {
  const x = spawn('Xvfb', [':99', '-screen', '0', '1280x720x24', '-nolisten', 'tcp']);
  let error = '';
  x.stderr.on('data', d => { error = (error + d).slice(-600); });
  x.on('error', e => console.error('Xvfb:', e.message));
  x.on('close', code => {
    console.error('Virtual ekran bağlandı, yenidən açılır', code, error);
    for (const f of ['/tmp/.X99-lock', '/tmp/.X11-unix/X99']) fs.rmSync(f, { force: true });
    setTimeout(screen, 3000);
  });
}
screen();
spawn('pulseaudio', ['-n', '-D', '--exit-idle-time=-1', '-L', 'module-null-sink sink_name=yayim', '-L', 'module-native-protocol-unix'])
  .on('error', e => console.error(e.message));

http.createServer((req, res) => handle(req, res).catch(e => {
  console.error(e.message);
  res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(e.message);
})).listen(PORT, () => console.log(`Panel hazırdır: http://localhost:${PORT}`));
