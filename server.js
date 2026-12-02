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
const SURVEY_GAP_MS = 1000;
const SURVEY_MAX_RUNS_PER_DAY = 2;
const ODII_DAILY_SOFT_CAP = 980;

const ODII_LANG_CODES = new Set(['jp', 'ko', 'en', 'cn1']);

function normalizeOdiiLang(raw) {
  const s = String(raw || 'jp')
    .trim()
    .toLowerCase();
  if (s === 'ja') return 'jp';
  if (ODII_LANG_CODES.has(s)) return s;
  return 'jp';
}

const COVERAGE_SPOTS = [
  { name: '서울 경복궁', lat: 37.5796, lng: 126.977 },
  { name: '서울 북촌한옥마을', lat: 37.5826, lng: 126.9835 },
  { name: '서울 인사동', lat: 37.5744, lng: 126.9856 },
  { name: '서울 명동', lat: 37.5636, lng: 126.9822 },
  { name: '서울 남산서울타워', lat: 37.5512, lng: 126.9882 },
  { name: '서울 광장시장', lat: 37.5701, lng: 126.9996 },
  { name: '서울 동대문디자인플라자', lat: 37.5672, lng: 127.0094 },
  { name: '서울 홍대', lat: 37.5563, lng: 126.9236 },
  { name: '서울 이태원', lat: 37.5345, lng: 126.9946 },
  { name: '서울 성수동', lat: 37.5446, lng: 127.0557 },
  { name: '서울 강남역', lat: 37.4979, lng: 127.0276 },
  { name: '서울 롯데월드타워', lat: 37.5126, lng: 127.1028 },
  { name: '서울 여의도 한강공원', lat: 37.5284, lng: 126.9326 },
  { name: '수원 화성행궁', lat: 37.2819, lng: 127.0141 },
  { name: '전주 한옥마을', lat: 35.815, lng: 127.153 },
  { name: '경주 불국사', lat: 35.7899, lng: 129.332 },
  { name: '경주 황리단길', lat: 35.8387, lng: 129.21 },
  { name: '부산 해운대', lat: 35.1587, lng: 129.1604 },
  { name: '부산 감천문화마을', lat: 35.0975, lng: 129.0106 },
  { name: '제주 성산일출봉', lat: 33.458, lng: 126.9425 },
];

/** @type {Map<string, { dayKey: string, runs: number }>} */
const surveyRunsByIp = new Map();
let odiiCallsToday = { dayKey: '', count: 0 };

/** @type {Map<string, { hourKey: number, hourCount: number, dayKey: string, dayCount: number }>} */
const rateByIp = new Map();

function clientIp(req) {
  const peer = req.socket?.remoteAddress || '';
  const normalized = peer.startsWith('::ffff:') ? peer.slice(7) : peer;
  const fromEdge =
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized.startsWith('10.') ||
    normalized.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(normalized);
  if (fromEdge) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return normalized || 'unknown';
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' https: data: blob:; media-src 'self' https: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
};

function parseRequestUrl(req) {
  try {
    const host = req.headers.host;
    if (!host || !/^[\w.:-]+$/.test(String(host))) return null;
    const path = req.url || '/';
    if (!path.startsWith('/')) return null;
    return new URL(path, `http://${host}`);
  } catch {
    return null;
  }
}

function writeHead(res, status, headers) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function trackOdiiApiCall() {
  const dayKey = new Date().toISOString().slice(0, 10);
  if (odiiCallsToday.dayKey !== dayKey) {
    odiiCallsToday = { dayKey, count: 0 };
  }
  odiiCallsToday.count += 1;
  return odiiCallsToday.count;
}

function odiiBudgetRemaining() {
  const dayKey = new Date().toISOString().slice(0, 10);
  if (odiiCallsToday.dayKey !== dayKey) return ODII_DAILY_SOFT_CAP;
  return Math.max(0, ODII_DAILY_SOFT_CAP - odiiCallsToday.count);
}

function consumeSurveyRun(ip) {
  const dayKey = new Date().toISOString().slice(0, 10);
  let st = surveyRunsByIp.get(ip);
  if (!st || st.dayKey !== dayKey) {
    st = { dayKey, runs: 0 };
  }
  if (st.runs >= SURVEY_MAX_RUNS_PER_DAY) return false;
  st.runs += 1;
  surveyRunsByIp.set(ip, st);
  return true;
}

function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const r = Math.PI / 180;
  const la1 = lat1 * r;
  const la2 = lat2 * r;
  const dl = (lat2 - lat1) * r;
  const dn = (lng2 - lng1) * r;
  const x =
    Math.sin(dl / 2) ** 2 +
    Math.cos(la1) * Math.cos(la2) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

function extractOdiiItems(parsed) {
  const it = parsed?.response?.body?.items;
  const raw = it?.item != null ? it.item : [];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.filter(Boolean) : [raw];
}

function odiiItemCount(parsed, items) {
  const b = parsed?.response?.body;
  const n = b?.totalCount != null ? Number(b.totalCount) : NaN;
  if (Number.isFinite(n) && n >= 0) return n;
  return items.length;
}

function nearestKmFromItems(spot, items) {
  if (!items.length) return null;
  let min = Infinity;
  for (const x of items) {
    const my = Number(x.mapY);
    const mx = Number(x.mapX);
    if (!Number.isFinite(my) || !Number.isFinite(mx)) continue;
    const d = haversineM(spot.lat, spot.lng, my, mx);
    if (d < min) min = d;
  }
  return min === Infinity ? null : Math.round((min / 1000) * 10) / 10;
}

function mediaUrlPresent(v) {
  return !!(v && String(v).trim());
}

async function fetchStoriesForSpot(spot, radius, lang) {
  const data = await proxyLocationList(ODII_STORY_BASE, {
    lat: spot.lat,
    lng: spot.lng,
    radius,
    lang,
  });
  const h = data?.response?.header;
  if (h?.resultCode && h.resultCode !== '0000') {
    const err = new Error('odii_error');
    err.code = 'odii_error';
    err.resultCode = h.resultCode;
    err.resultMsg = h.resultMsg;
    throw err;
  }
  const items = extractOdiiItems(data);
  return { data, items, count: odiiItemCount(data, items) };
}

async function surveyOneSpot(spot, lang, odiiCallsRef) {
  const row = {
    name: spot.name,
    stories1km: 0,
    stories3km: 0,
    withImage: 0,
    withAudio: 0,
    jpStories: 0,
    nearestKm: null,
  };
  let items3 = [];
  for (const rad of ['1000', '3000']) {
    if (odiiCallsRef.count > 0) await sleep(SURVEY_GAP_MS);
    const { items, count } = await fetchStoriesForSpot(spot, rad, lang);
    odiiCallsRef.count += 1;
    if (rad === '1000') row.stories1km = count;
    else {
      row.stories3km = count;
      items3 = items;
    }
  }
  row.withImage = items3.filter((x) => mediaUrlPresent(x.imageUrl)).length;
  row.withAudio = items3.filter((x) => mediaUrlPresent(x.audioUrl)).length;
  row.jpStories = lang === 'jp' ? row.stories3km : 0;
  row.nearestKm = nearestKmFromItems(spot, items3);
  if (row.nearestKm == null && row.stories1km === 0 && row.stories3km === 0) {
    if (odiiBudgetRemaining() > 5) {
      await sleep(SURVEY_GAP_MS);
      const { items } = await fetchStoriesForSpot(spot, '100000', lang);
      odiiCallsRef.count += 1;
      row.nearestKm = nearestKmFromItems(spot, items);
    }
  }
  return row;
}

async function runCoverageSurveySSE(res, lang) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const odiiCallsRef = { count: 0 };
  const estCalls = COVERAGE_SPOTS.length * 2;
  res.write(
    `event: init\ndata: ${JSON.stringify({
      spots: COVERAGE_SPOTS.length,
      estimatedCalls: estCalls,
      odiiCallsToday: odiiCallsToday.count,
      budgetRemaining: odiiBudgetRemaining(),
    })}\n\n`
  );
  try {
    for (const spot of COVERAGE_SPOTS) {
      if (odiiBudgetRemaining() < 2) {
        res.write(
          `event: survey_error\ndata: ${JSON.stringify({
            message:
              '오늘 API 호출 한도에 가까워 조사를 중단했습니다.',
            odiiCalls: odiiCallsRef.count,
            odiiCallsToday: odiiCallsToday.count,
          })}\n\n`
        );
        break;
      }
      const row = await surveyOneSpot(spot, lang, odiiCallsRef);
      res.write(
        `event: row\ndata: ${JSON.stringify({
          row,
          odiiCalls: odiiCallsRef.count,
          odiiCallsToday: odiiCallsToday.count,
        })}\n\n`
      );
    }
    res.write(
      `event: done\ndata: ${JSON.stringify({
        odiiCalls: odiiCallsRef.count,
        odiiCallsToday: odiiCallsToday.count,
        budgetRemaining: odiiBudgetRemaining(),
      })}\n\n`
    );
  } catch (e) {
    if (e.code === 'missing_key') {
      res.write(
        `event: survey_error\ndata: ${JSON.stringify({
          error: 'missing_odii_key',
          message: KEY_HINT,
        })}\n\n`
      );
    } else {
      res.write(
        `event: survey_error\ndata: ${JSON.stringify({
          message: '조사 중 오류가 발생했습니다.',
        })}\n\n`
      );
    }
  }
  res.end();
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
  writeHead(res, status, {
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(body));
}

function assertOdiiBudget() {
  if (odiiBudgetRemaining() <= 0) {
    const err = new Error('odii_daily_cap');
    err.code = 'odii_daily_cap';
    throw err;
  }
}

function parseQuery(url) {
  const q = url.searchParams;
  return {
    lat: q.get('lat'),
    lng: q.get('lng'),
    radius: q.get('radius') || '1000',
    lang: normalizeOdiiLang(q.get('lang')),
  };
}

function validateCoords(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
  if (la < -90 || la > 90 || ln < -180 || ln > 180) return null;
  return { lat: la, lng: ln };
}

const MEDIA_MAX_BYTES = 20 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 30000;

function isAllowedMediaHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h.includes('..') || !/^[a-z0-9.-]+$/.test(h)) return false;
  if (h === 'localhost' || h.endsWith('.local')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return false;
  if (
    h.startsWith('10.') ||
    h.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    h === '127.0.0.1' ||
    h === '0.0.0.0'
  ) {
    return false;
  }
  if (h === 'odii.kr' || h.endsWith('.odii.kr')) return true;
  if (h === 'knto.or.kr' || h.endsWith('.knto.or.kr')) return true;
  if (h === 'visitkorea.or.kr' || h.endsWith('.visitkorea.or.kr')) return true;
  if (h === 'korean.visitkorea.or.kr') return true;
  return false;
}

function isAllowedMediaUrl(href) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  return isAllowedMediaHost(u.hostname);
}

function isSafeMediaContentType(contentType) {
  const base = String(contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (base === 'image/svg+xml') return false;
  return (
    (base.startsWith('image/') && base !== 'image/svg+xml') ||
    base.startsWith('audio/')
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
      redirect: 'manual',
      headers: { Accept: 'image/*,audio/*' },
    });
    if (res.status >= 300 && res.status < 400) {
      const err = new Error('redirect_not_allowed');
      err.code = 'redirect_not_allowed';
      throw err;
    }
    if (!res.ok) {
      const err = new Error('upstream_bad_status');
      err.code = 'upstream_bad_status';
      throw err;
    }
    const ct = res.headers.get('content-type') || '';
    if (!isSafeMediaContentType(ct)) {
      const err = new Error('unsafe_content_type');
      err.code = 'unsafe_content_type';
      throw err;
    }
  const safeCt = ct.split(';')[0].trim();
    if (!res.body) {
      const err = new Error('empty_body');
      err.code = 'empty_body';
      throw err;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MEDIA_MAX_BYTES) {
        const err = new Error('too_large');
        err.code = 'too_large';
        throw err;
      }
      chunks.push(value);
    }
    return { ct: safeCt, buf: Buffer.concat(chunks) };
  } finally {
    clearTimeout(timer);
  }
}

async function proxyLocationList(baseUrl, params) {
  assertOdiiBudget();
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
  const lang = normalizeOdiiLang(params.lang);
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

  trackOdiiApiCall();

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 25000);
  let response;
  try {
    response = await fetch(upstream.toString(), {
      signal: ac.signal,
      headers: { Accept: 'application/json' },
    });
    const raw = await response.text();
    const safePreview = redactSecrets(raw).slice(0, 200).replace(/\s+/g, ' ');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.log(
        JSON.stringify({
          evt: 'odii_upstream',
          lang,
          path: baseUrl.includes('theme') ? 'theme' : 'story',
          httpStatus: response.status,
          parse: 'fail',
          preview: safePreview,
        })
      );
      const err = new Error('upstream_not_json');
      err.code = 'upstream_not_json';
      err.safePreview = safePreview;
      throw err;
    }
    const h = parsed?.response?.header;
    console.log(
      JSON.stringify({
        evt: 'odii_upstream',
        lang,
        path: baseUrl.includes('theme') ? 'theme' : 'story',
        httpStatus: response.status,
        resultCode: h?.resultCode ?? null,
        resultMsg: h?.resultMsg ? String(h.resultMsg).slice(0, 80) : null,
        preview: safePreview,
      })
    );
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
    writeHead(res, 200, {
      'Content-Type': ct,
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
    writeHead(res, 200, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify(data));
  } catch (e) {
    if (e.code === 'odii_daily_cap') {
      sendJson(res, 429, {
        error: 'odii_daily_cap',
        message: '오늘 오디 API 호출 한도에 도달했습니다. 내일 다시 시도해 주세요.',
        odiiCallsToday: odiiCallsToday.count,
      });
      return;
    }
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
    writeHead(res, 200, { 'Content-Type': contentType(full) });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = parseRequestUrl(req);
  if (!url) {
    sendJson(res, 400, { error: 'bad_request', message: '잘못된 요청입니다.' });
    return;
  }

  try {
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

  if (req.method === 'GET' && url.pathname === '/api/coverage-survey') {
    const ip = clientIp(req);
    if (!consumeSurveyRun(ip)) {
      sendJson(res, 429, {
        error: 'survey_quota',
        message:
          '전체 조사는 하루에 ' +
          SURVEY_MAX_RUNS_PER_DAY +
          '번까지 할 수 있어요. 내일 다시 시도해 주세요.',
      });
      return;
    }
  if (odiiBudgetRemaining() < 45) {
      sendJson(res, 429, {
        error: 'odii_daily_cap',
        message:
          '오늘 오디 API 호출이 한도에 가까워 전체 조사를 시작할 수 없어요.',
        odiiCallsToday: odiiCallsToday.count,
      });
      return;
    }
    const lang = normalizeOdiiLang(url.searchParams.get('lang'));
    await runCoverageSurveySSE(res, lang);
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

  writeHead(res, 405, {});
  res.end();
  } catch {
    if (!res.headersSent) {
      sendJson(res, 500, {
        error: 'internal_error',
        message: '서버 처리 중 오류가 발생했습니다.',
      });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  // Do not log secrets or env values
  console.log(`Dive K Odii listening on http://127.0.0.1:${PORT}`);
});