const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 43123;
const PUBLIC = path.join(__dirname, 'public');
const ODII_STORY_BASE =
  'https://apis.data.go.kr/B551011/Odii/storyLocationBasedList';
const ODII_THEME_BASE =
  'https://apis.data.go.kr/B551011/Odii/themeLocationBasedList';
const KEY_HINT =
  'ODII_KEY가 설정되어 있지 않습니다. Cursor 앱의 Secrets에서 ODII_KEY(공공데이터포털 인증키)를 추가한 뒤 앱을 다시 배포해 주세요.';

const RATE_LIMIT_PER_HOUR = Math.max(
  1,
  Number(process.env.RATE_LIMIT_PER_HOUR) || 20
);
const RATE_LIMIT_PER_DAY = Math.max(
  1,
  Number(process.env.RATE_LIMIT_PER_DAY) || 80
);

/** @type {Map<string, { hourKey: number, hourCount: number, dayKey: string, dayCount: number }>} */
const rateByIp = new Map();

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  if (Array.isArray(xff) && xff[0]) {
    return String(xff[0]).trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function rateLimitState(ip) {
  const now = Date.now();
  const hourKey = Math.floor(now / 3_600_000);
  const dayKey = new Date(now).toISOString().slice(0, 10);

  let st = rateByIp.get(ip);
  if (!st) {
    st = { hourKey, hourCount: 0, dayKey, dayCount: 0 };
    rateByIp.set(ip, st);
  }
  if (st.hourKey !== hourKey) {
    st.hourKey = hourKey;
    st.hourCount = 0;
  }
  if (st.dayKey !== dayKey) {
    st.dayKey = dayKey;
    st.dayCount = 0;
  }
  return st;
}

function consumeRateLimit(ip) {
  const st = rateLimitState(ip);
  if (st.hourCount >= RATE_LIMIT_PER_HOUR || st.dayCount >= RATE_LIMIT_PER_DAY) {
    return false;
  }
  st.hourCount += 1;
  st.dayCount += 1;
  if (rateByIp.size > 20_000) {
    const oldest = rateByIp.keys().next().value;
    if (oldest) rateByIp.delete(oldest);
  }
  return true;
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
  };
  return map[ext] || 'application/octet-stream';
}

function redactSecrets(text) {
  if (!text || typeof text !== 'string') return text;
  return text
    .replace(/serviceKey=[^&\s"']+/gi, 'serviceKey=***')
    .replace(/"serviceKey"\s*:\s*"[^"]*"/gi, '"serviceKey":"***"');
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function parseQuery(url) {
  const q = url.searchParams;
  return {
    lat: q.get('lat'),
    lng: q.get('lng'),
    radius: q.get('radius') || '1000',
    lang: q.get('lang') || 'jp',
  };
}

function validateCoords(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
  if (la < -90 || la > 90 || ln < -180 || ln > 180) return null;
  return { lat: la, lng: ln };
}

const MEDIA_MAX_BYTES = 12 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 30000;

function isAllowedMediaUrl(href) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase();
  if (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h.endsWith('.local') ||
    h.startsWith('10.') ||
    h.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  ) {
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return false;
  return (
    /\.(go\.kr|or\.kr)$/.test(h) ||
    h.includes('odii') ||
    h.includes('visitkorea') ||
    h.includes('knto') ||
    h.includes('.kt') ||
    h.includes('sfj')
  );
}

function normalizeMediaTarget(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  if (s.startsWith('https://')) return s;
  return null;
}

async function fetchMediaBuffer(targetUrl) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), MEDIA_TIMEOUT_MS);
  try {
    const res = await fetch(targetUrl, {
      signal: ac.signal,
      redirect: 'follow',
      headers: { Accept: '*/*' },
    });
    if (!res.ok) {
      const err = new Error('upstream_bad_status');
      err.code = 'upstream_bad_status';
      throw err;
    }
    const ct = res.headers.get('content-type') || 'application/octet-stream';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MEDIA_MAX_BYTES) {
      const err = new Error('too_large');
      err.code = 'too_large';
      throw err;
    }
    return { ct, buf };
  } finally {
    clearTimeout(timer);
  }
}

async function proxyLocationList(baseUrl, params) {
  const key = process.env.ODII_KEY;
  if (!key || !String(key).trim()) {
    const err = new Error('missing_key');
    err.code = 'missing_key';
    throw err;
  }

  const coords = validateCoords(params.lat, params.lng);
  if (!coords) {
    const err = new Error('invalid_coords');
    err.code = 'invalid_coords';
    throw err;
  }

  const radius = String(params.radius).replace(/[^\d]/g, '') || '1000';
  const lang = String(params.lang).slice(0, 8);
  const rows = Math.min(100, Math.max(1, Number(params.numOfRows) || 30));

  const upstream = new URL(baseUrl);
  upstream.searchParams.set('serviceKey', key.trim());
  upstream.searchParams.set('MobileOS', 'ETC');
  upstream.searchParams.set('MobileApp', 'DiveK');
  upstream.searchParams.set('_type', 'json');
  upstream.searchParams.set('mapX', String(coords.lng));
  upstream.searchParams.set('mapY', String(coords.lat));
  upstream.searchParams.set('radius', radius);
  upstream.searchParams.set('langCode', lang);
  upstream.searchParams.set('numOfRows', String(rows));
  upstream.searchParams.set('pageNo', '1');

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 25000);
  let response;
  try {
    response = await fetch(upstream.toString(), {
      signal: ac.signal,
      headers: { Accept: 'application/json' },
    });
    const raw = await response.text();
    const safeText = redactSecrets(raw);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const err = new Error('upstream_not_json');
      err.code = 'upstream_not_json';
      err.safePreview = safeText.slice(0, 400);
      throw err;
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function handleMediaProxy(req, res, targetParam) {
  const target = normalizeMediaTarget(targetParam);
  if (!target || !isAllowedMediaUrl(target)) {
    sendJson(res, 400, {
      error: 'invalid_media_url',
      message: '허용되지 않은 미디어 주소입니다.',
    });
    return;
  }
  try {
    const { ct, buf } = await fetchMediaBuffer(target);
    res.writeHead(200, {
      'Content-Type': ct.split(';')[0].trim(),
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(buf);
  } catch (e) {
    if (e.name === 'AbortError') {
      sendJson(res, 504, { error: 'timeout', message: '미디어 응답 시간 초과' });
      return;
    }
    if (e.code === 'too_large') {
      sendJson(res, 413, { error: 'too_large', message: '미디어 용량 제한 초과' });
      return;
    }
    sendJson(res, 502, {
      error: 'media_fetch_failed',
      message: '미디어를 가져오지 못했습니다.',
    });
  }
}

async function handleOdiiProxy(req, res, baseUrl, params) {
  try {
    const data = await proxyLocationList(baseUrl, params);
    const body = JSON.stringify(data);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(redactSecrets(body));
  } catch (e) {
    if (e.code === 'missing_key') {
      sendJson(res, 503, {
        error: 'missing_odii_key',
        message: KEY_HINT,
      });
      return;
    }
    if (e.code === 'invalid_coords') {
      sendJson(res, 400, {
        error: 'invalid_coords',
        message: '위도·경도(lat, lng)를 올바르게 보내 주세요.',
      });
      return;
    }
    if (e.code === 'upstream_not_json') {
      sendJson(res, 502, {
        error: 'upstream_error',
        message:
          '오디 API가 JSON이 아닌 응답을 반환했습니다. 인증키 상태를 확인해 주세요.',
        detail: e.safePreview,
      });
      return;
    }
    if (e.name === 'AbortError') {
      sendJson(res, 504, {
        error: 'timeout',
        message: '오디 API 응답이 지연되어 중단했습니다.',
      });
      return;
    }
    sendJson(res, 502, {
      error: 'proxy_error',
      message: '오디 API 호출 중 문제가 발생했습니다.',
    });
  }
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.(\/|\\|$))+/, '');
  const full = path.join(PUBLIC, filePath);

  if (!full.startsWith(PUBLIC)) {
    res.writeHead(403).end();
    return;
  }

  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType(full) });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/api/media') {
    const ip = clientIp(req);
    if (!consumeRateLimit(ip)) {
      sendJson(res, 429, {
        error: 'rate_limited',
        message:
          '요청이 많아 잠시 멈췄어요. 잠시 후 다시 시도해 주세요. (IP당 시간·일일 호출 제한)',
      });
      return;
    }
    await handleMediaProxy(req, res, url.searchParams.get('u'));
    return;
  }

  if (
    req.method === 'GET' &&
    (url.pathname === '/api/stories' || url.pathname === '/api/themes')
  ) {
    const ip = clientIp(req);
    if (!consumeRateLimit(ip)) {
      sendJson(res, 429, {
        error: 'rate_limited',
        message:
          '요청이 많아 잠시 멈췄어요. 잠시 후 다시 시도해 주세요. (IP당 시간·일일 호출 제한)',
      });
      return;
    }
    const params = parseQuery(url);
    const baseUrl =
      url.pathname === '/api/themes' ? ODII_THEME_BASE : ODII_STORY_BASE;
    await handleOdiiProxy(req, res, baseUrl, params);
    return;
  }

  if (req.method === 'GET') {
    serveStatic(req, res, url.pathname);
    return;
  }

  res.writeHead(405).end();
});

server.listen(PORT, '127.0.0.1', () => {
  // Do not log secrets or env values
  console.log(`Dive K Odii listening on http://127.0.0.1:${PORT}`);
});