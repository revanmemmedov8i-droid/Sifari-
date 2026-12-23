import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const PORT = process.env.PORT || 3000;
const CHANNEL_ID = (process.env.CHANNEL_ID || '').trim();
// Yayının linki və ya video ID-si (istəyə görə)
const VIDEO = (process.env.VIDEO_ID || '').trim();
let videoFromPanel = '';
const VIDEO_ID = VIDEO.match(/(?:v=|youtu\.be\/|\/live\/|^)([\w-]{11})(?![\w-])/)?.[1];
const BG_URL = process.env.BG_URL || '';
const MAX_MIN = Number(process.env.MAX_MINUTES || 10);
const MAX_QUEUE = 30;

const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
  'accept-language': 'en-US,en;q=0.9',
  cookie: 'SOCS=CAI'
};

const state = { status: 'Başlayır...', current: null, queue: [] };
const clients = new Set();
let yt = null; // { key, version }
let seq = 0;
let useDefaultChat = false;

// Mahnı, qaldığı yer və sıra fayla yazılır
const SAVE = `${process.env.RAILWAY_VOLUME_MOUNT_PATH || '.'}/state.json`;
try {
  const old = JSON.parse(readFileSync(SAVE, 'utf8'));
  state.current = old.current; state.queue = old.queue; videoFromPanel = old.video || '';
  seq = Math.max(0, old.current?.id || 0, ...old.queue.map(q => q.id));
} catch {}
function save() {
  try { writeFileSync(SAVE, JSON.stringify({ current: state.current, queue: state.queue, video: videoFromPanel })); }
  catch (e) { console.error('Yadda saxlanmadı:', e.message); }
}

const publicState = () => JSON.stringify({ ...state, bg: BG_URL });
const broadcast = () => save() || clients.forEach(r => r.write(`data: ${publicState()}\n\n`));
const setStatus = s => { if (state.status !== s) { state.status = s; console.log(s); broadcast(); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getText(url) {
  const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`YouTube ${r.status}`);
  return r.text();
}

async function api(path, body) {
  const r = await fetch(`https://www.youtube.com/youtubei/v1/${path}?key=${yt.key}&prettyPrint=false`, {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: yt.version } }, ...body }),
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) {
    const info = await r.json().catch(() => null);
    throw new Error(`YouTube API ${r.status} (${path}): ${info?.error?.message || ''}`);
  }
  return r.json();
}

// Kanalın canlı yayınını və çat açarını tapır
async function findChat() {
  let videoId = videoFromPanel || VIDEO_ID;
  if (!videoId) {
    const page = await getText(`https://www.youtube.com/channel/${CHANNEL_ID}/live`);
    videoId = page.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/)?.[1];
  }
  if (!videoId) return console.log('Kanalda canlı yayın tapılmadı');
  console.log('Yayın:', videoId);

  const html = await getText(`https://www.youtube.com/live_chat?is_popout=1&v=${videoId}`);
  const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
  const version = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1];
  const raw = html.match(/(?:var ytInitialData|window\["ytInitialData"\])\s*=\s*(\{.+?\});\s*<\/script>/s)?.[1];
  if (!key || !version || !raw) return console.log('Çat səhifəsi oxunmadı (YouTube bloklaya bilər)');
  yt = { key, version };

  const chat = JSON.parse(raw).contents?.liveChatRenderer;
  if (!chat) return console.log('Bu videoda canlı çat yoxdur');
  // "Live chat" (bütün mesajlar), yoxdursa "Top chat"
  const all = chat.header?.liveChatHeaderRenderer?.viewSelector?.sortFilterSubMenuRenderer
    ?.subMenuItems?.[1]?.continuation?.reloadContinuationData?.continuation;
  const first = Object.values(chat.continuations?.[0] || {})[0]?.continuation;
  return (useDefaultChat ? first || all : all || first) || null;
}

function findAll(obj, name, out = []) {
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k === name) out.push(v); else findAll(v, name, out);
    }
  }
  return out;
}

const seconds = t => t.split(':').reduce((a, n) => a * 60 + Number(n), 0);

async function search(query) {
  const data = await api('search', { query, params: 'EgIQAQ==' }); // yalnız videolar
  for (const v of findAll(data, 'videoRenderer')) {
    const length = v.lengthText?.simpleText;
    if (!length || seconds(length) > MAX_MIN * 60) continue;
    return {
      videoId: v.videoId,
      title: v.title?.runs?.map(r => r.text).join('') || query,
      artist: v.ownerText?.runs?.[0]?.text || 'Naməlum'
    };
  }
  return null;
}

function next() {
  state.current = state.queue.shift() || null;
  broadcast();
}

async function handleMessage(m) {
  const text = (m.message?.runs || []).map(r => r.text ?? r.emoji?.shortcuts?.[0] ?? '').join('').trim();
  const badges = (m.authorBadges || []).map(b => b.liveChatAuthorBadgeRenderer?.icon?.iconType);
  if (/^!skip$/i.test(text) && badges.some(b => b === 'OWNER' || b === 'MODERATOR')) return next();

  const query = text.match(/^!sr\s+(.{1,100})/i)?.[1];
  if (!query || state.queue.length >= MAX_QUEUE) return;
  const user = m.authorName?.simpleText || 'İzləyici';
  if (state.queue.filter(s => s.user === user).length >= 3) return;

  console.log('Sifariş gəldi:', query);
  const song = await search(query);
  if (!song) return console.log('Axtarış nəticə vermədi:', query);
  console.log('Tapıldı:', song.title);
  state.queue.push({ ...song, id: ++seq, user, avatar: m.authorPhoto?.thumbnails?.at(-1)?.url || '' });
  if (!state.current) next(); else broadcast();
}

const env_secret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();

// Yayım panelindən gələn imzalı video ID-si
function fromPanel(q) {
  const [id, time, sig] = ['id', 'time', 'sig'].map(k => q.get(k) || '');
  if (!env_secret || !/^[\w-]{11}$/.test(id) || !(Math.abs(Date.now() - Number(time)) < 300000)) return false;
  const good = createHmac('sha256', env_secret).update(`${id}.${time}`).digest('hex');
  if (sig.length !== good.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return false;
  videoFromPanel = id;
  save();
  console.log('Paneldən yeni yayın:', id);
  return true;
}

async function chatLoop() {
  if (!VIDEO_ID && !env_secret && !/^UC[\w-]{22}$/.test(CHANNEL_ID)) return setStatus('CHANNEL_ID düzgün deyil (UC ilə başlamalıdır)');
  const seen = new Set();
  const startedAt = Date.now() * 1000; // köhnə mesajları sayma
  for (;;) {
    try {
      let continuation = await findChat();
      if (!continuation) { setStatus('Canlı yayın gözlənilir...'); await sleep(10000); continue; }
      setStatus('Çata qoşuldu');
      const watching = videoFromPanel;
      while (continuation && watching === videoFromPanel) {
        const data = await api('live_chat/get_live_chat', { continuation });
        const chat = data.continuationContents?.liveChatContinuation;
        if (!chat) break;
        for (const a of chat.actions || []) {
          const m = a.addChatItemAction?.item?.liveChatTextMessageRenderer;
          if (!m || seen.has(m.id) || Number(m.timestampUsec) < startedAt) continue;
          seen.add(m.id);
          console.log('Çat mesajı alındı');
          if (seen.size > 2000) seen.delete(seen.values().next().value);
          await handleMessage(m).catch(e => console.error('Mahnı tapılmadı:', e.message));
        }
        const c = Object.values(chat.continuations?.[0] || {})[0];
        continuation = c?.continuation;
        await sleep(Math.min(Math.max(c?.timeoutMs || 3000, 2000), 5000));
      }
    } catch (e) {
      console.error(e.message);
      if (e.message.includes('get_live_chat')) useDefaultChat = !useDefaultChat;
      setStatus('Bağlantı kəsildi, yenidən cəhd edilir...');
    }
    await sleep(10000);
  }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    res.write(`retry: 1000\ndata: ${publicState()}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/next' && req.method === 'POST') {
    if (state.current && String(state.current.id) === url.searchParams.get('id')) next();
    return res.writeHead(204).end();
  }
  if (url.pathname === '/pos' && req.method === 'POST') {
    const t = Number(url.searchParams.get('t'));
    if (state.current && String(state.current.id) === url.searchParams.get('id') && t > (state.current.position || 0)) {
      state.current.position = t;
      save();
    }
    return res.writeHead(204).end();
  }
  if (url.pathname === '/video' && req.method === 'POST') {
    return res.writeHead(fromPanel(url.searchParams) ? 204 : 403).end();
  }
  if (url.pathname === '/bg.jpg') {
    // public qovluğunda və ya əsas qovluqda ola bilər
    for (const f of ['./public/bg.jpg', './bg.jpg']) {
      try {
        const img = await readFile(new URL(f, import.meta.url));
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'max-age=3600' });
        return res.end(img);
      } catch {}
    }
    return res.writeHead(404).end();
  }
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(await readFile(new URL('./public/index.html', import.meta.url)));
  }
  res.writeHead(404).end();
}).listen(PORT, () => { console.log(`http://localhost:${PORT}`); chatLoop(); });

setInterval(() => clients.forEach(r => r.write(': ping\n\n')), 25000);
