import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { BotGuardClient, getChallenge } from 'bgutils-js/botguard';
import { WebPoMinter } from 'bgutils-js/webpo';
import { buildURL, getHeaders } from 'bgutils-js/utils';

const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const YT_ORIGIN = 'https://www.youtube.com';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TG_MAX_UPLOAD_BYTES = 48 * 1024 * 1024;

// Warm-instance caches (cuts repeat calls from ~400ms to ~1ms)
let cachedMinter = null;
let cachedMinterExp = 0;
let cachedVisitorData = '';
let cachedVisitorExp = 0;

function setupJsdomGlobals() {
  if (globalThis.__YT_JSDOM_READY__) return;
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
    url: `${YT_ORIGIN}/`,
    referrer: `${YT_ORIGIN}/`,
    userAgent: BROWSER_UA,
  });
  for (const [k, v] of [
    ['window', dom.window],
    ['document', dom.window.document],
    ['navigator', dom.window.navigator],
    ['location', dom.window.location],
    ['HTMLElement', dom.window.HTMLElement],
    ['Element', dom.window.Element],
    ['Node', dom.window.Node],
  ]) {
    try {
      Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    } catch {}
  }
  globalThis.__YT_JSDOM_READY__ = true;
}

export async function getWebPoMinter(forceFresh = false) {
  const now = Date.now();
  if (!forceFresh && cachedMinter && now < cachedMinterExp) {
    return cachedMinter;
  }
  setupJsdomGlobals();
  const challenge = await getChallenge({ fetchFunction: fetch, requestKey: REQUEST_KEY });
  const interpreter = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (!interpreter) throw new Error('no BotGuard interpreter');
  new Function(interpreter)();

  const client = await BotGuardClient.create({
    program: challenge.program,
    globalName: challenge.globalName,
    globalObject: globalThis,
  });
  const webPoSignalOutput = [];
  const botguardResponse = await client.snapshot({ webPoSignalOutput });
  const itRes = await fetch(buildURL('GenerateIT', true), {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify([REQUEST_KEY, botguardResponse]),
  });
  const itJson = await itRes.json();
  const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = itJson;
  const minter = await WebPoMinter.create(
    { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken },
    webPoSignalOutput
  );
  const ttlSec = Math.max(60, Math.min(Number(estimatedTtlSecs || 1800) - 60, 3600));
  cachedMinter = minter;
  cachedMinterExp = now + ttlSec * 1000;
  return minter;
}

export async function fetchVisitorData(forceFresh = false) {
  const now = Date.now();
  if (!forceFresh && cachedVisitorData && now < cachedVisitorExp) {
    return cachedVisitorData;
  }
  try {
    const res = await fetch(`${YT_ORIGIN}/sw.js_data`, {
      headers: { 'User-Agent': BROWSER_UA, Accept: '*/*' },
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const text = await res.text();
      const json = JSON.parse(text.replace(/^\)\]\}'/, ''));
      const vd = json?.[0]?.[2]?.[0]?.[0]?.[13];
      if (vd && typeof vd === 'string') {
        cachedVisitorData = vd;
        cachedVisitorExp = now + 10 * 60 * 1000;
        return vd;
      }
    }
  } catch {}
  return '';
}

function sha1Hex(str) {
  return createHash('sha1').update(String(str), 'utf8').digest('hex');
}

function parseCookieMap(cookieStr) {
  const map = new Map();
  for (const part of String(cookieStr || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && val) map.set(key, val);
  }
  return map;
}

function normalizeYouTubeCookie(raw) {
  let s = String(raw || '').trim();
  while ((s.startsWith('<') && s.endsWith('>')) || (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s
    .replace(/^cookie\s*:\s*/i, '')
    .replace(/[\r\n]+/g, '; ')
    .replace(/(^|;\s*)(?<!__)Secure-/g, '$1__Secure-')
    .trim();
}

async function probeUrlPlayable(url, ua, contentLength = 0) {
  if (!url) return false;
  try {
    const r0 = await fetch(url, {
      headers: { 'User-Agent': ua, Range: 'bytes=0-63' },
      signal: AbortSignal.timeout(4000),
    });
    if (!r0.ok && r0.status !== 206) return false;
    // Also verify past the 5 MB PO-token threshold for larger files so we don't hand out 403 streams!
    if (Number(contentLength || 0) > 6_500_000) {
      const rHi = await fetch(url, {
        headers: { 'User-Agent': ua, Range: 'bytes=6200000-6200063' },
        signal: AbortSignal.timeout(4000),
      });
      if (!rHi.ok && rHi.status !== 206) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const CLIENTS = [
  {
    name: 'IOS_PRODUCER',
    version: '0.147.945',
    id: '92',
    ua: 'com.google.ios.ytproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    extra: { deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82' },
    supportsAuth: true,
  },
  {
    name: 'VISIONOS',
    version: '1.02',
    id: '101',
    ua: 'com.google.ios.youtube/1.02 (RealityDevice17,1; U; CPU visionOS 2_0 like Mac OS X;)',
    extra: { deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '2.0' },
    supportsAuth: true,
  },
  {
    name: 'ANDROID_VR',
    version: '1.61.48',
    id: '28',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    extra: { deviceMake: 'Oculus', deviceModel: 'Quest 3', osName: 'Android', osVersion: '12L', androidSdkVersion: 32 },
    supportsAuth: false,
  },
  {
    name: 'ANDROID',
    version: '20.10.38',
    id: '3',
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
    extra: { androidSdkVersion: 34, osName: 'Android', osVersion: '14' },
    supportsAuth: true,
  },
  {
    name: 'IOS',
    version: '20.10.4',
    id: '5',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    extra: { deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82' },
    supportsAuth: true,
  },
];

async function tryClient(c, videoId, quality, { visitorData, poToken, cookieStr }) {
  const useCookie = Boolean(cookieStr) && c.supportsAuth;
  // Mobile InnerTube clients reject Authorization: SAPISIDHASH AND Origin+Cookie CSRF with HTTP 400; send Cookie header only!
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': c.ua,
    'X-YouTube-Client-Name': c.id,
    'X-YouTube-Client-Version': c.version,
    ...(visitorData && !useCookie ? { 'X-Goog-Visitor-Id': visitorData } : {}),
    ...(useCookie ? { Cookie: cookieStr } : {}),
  };

  const body = {
    videoId,
    context: {
      client: {
        clientName: c.name,
        clientVersion: c.version,
        hl: 'en',
        gl: 'US',
        ...(visitorData && !useCookie ? { visitorData } : {}),
        ...c.extra,
      },
    },
    ...(poToken ? { serviceIntegrityDimensions: { poToken } } : {}),
    contentCheckOk: true,
    racyCheckOk: true,
  };

  const r = await fetch(`${YT_ORIGIN}/youtubei/v1/player?prettyPrint=false`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(7000),
  });
  const j = await r.json().catch(() => ({}));
  if (j.playabilityStatus?.status !== 'OK') {
    throw new Error(`${c.name} ${j.playabilityStatus?.status || r.status} ${j.playabilityStatus?.reason || ''}`.trim());
  }

  const sd = j.streamingData || {};
  const vd = j.videoDetails || {};
  const adaptive = (sd.adaptiveFormats || []).filter(f => f.url);
  const progressive = (sd.formats || []).filter(f => f.url);
  const f18 = progressive.find(f => Number(f.itag) === 18) || progressive[0] || null;

  const wanted = quality === 'audio' ? 0 : Number(quality) || 720;
  const videos = adaptive
    .filter(f => (f.mimeType || '').startsWith('video/mp4') && /avc1/i.test(f.mimeType || '') && f.height)
    .map(f => ({ ...f, shortEdge: f.width && f.height ? Math.min(f.width, f.height) : f.height }))
    .sort((a, b) => b.shortEdge - a.shortEdge);
  const video = videos.find(f => f.shortEdge <= wanted) || videos[videos.length - 1] || null;
  const audios = adaptive
    .filter(f => (f.mimeType || '').startsWith('audio/mp4'))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  let audio = audios[0] || null;
  if (quality !== 'audio' && video && audio) {
    const vLen = Number(video.contentLength || 0);
    const aLen = Number(audio.contentLength || 0);
    if (vLen + aLen > 45 * 1024 * 1024) {
      const lighter = audios.find(a => vLen + Number(a.contentLength || 0) <= 45 * 1024 * 1024);
      if (lighter) audio = lighter;
    }
  }

  const baseMeta = {
    title: vd.title || '',
    author: vd.author || '',
    lengthSeconds: Number(vd.lengthSeconds || 0),
    headers: { 'User-Agent': c.ua },
    direct: true,
    rounds: 1,
  };

  if (quality === 'audio') {
    if (audio && (await probeUrlPlayable(audio.url, c.ua, audio.contentLength))) {
      return {
        ...baseMeta,
        streamUrl: audio.url,
        videoUrl: null,
        audioUrl: audio.url,
        videoBytes: 0,
        audioBytes: Number(audio.contentLength || 0),
        audioInitEnd: audio.initRange?.end !== undefined ? Number(audio.initRange.end) : 0,
        audioIndexEnd: audio.indexRange?.end !== undefined ? Number(audio.indexRange.end) : 0,
        fallbackUrl: f18?.url || null,
        fallbackBytes: Number(f18?.contentLength || 0),
        width: 0,
        height: 0,
        filename: `${videoId}_audio.m4a`,
        mimeType: 'audio/mp4',
        instance: c.name,
      };
    }
    if (f18 && (await probeUrlPlayable(f18.url, c.ua, f18.contentLength))) {
      return {
        ...baseMeta,
        streamUrl: f18.url,
        videoUrl: f18.url,
        audioUrl: null,
        videoBytes: Number(f18.contentLength || 0),
        audioBytes: 0,
        width: f18.width || 0,
        height: f18.height || 360,
        filename: `${videoId}_360p.mp4`,
        mimeType: 'video/mp4',
        instance: `${c.name}+f18`,
      };
    }
    throw new Error(`${c.name} audio 403/missing`);
  }

  const vBytes = Number(video?.contentLength || 0);
  const aBytes = Number(audio?.contentLength || 0);
  const vInitEnd = video?.initRange?.end !== undefined ? Number(video.initRange.end) : 0;
  const vIdxEnd = video?.indexRange?.end !== undefined ? Number(video.indexRange.end) : 0;
  const aInitEnd = audio?.initRange?.end !== undefined ? Number(audio.initRange.end) : 0;
  const aIdxEnd = audio?.indexRange?.end !== undefined ? Number(audio.indexRange.end) : 0;
  const adaptiveFits = video && audio && (vBytes + aBytes === 0 || vBytes + aBytes <= TG_MAX_UPLOAD_BYTES);
  const canSidxSplit = Boolean(video && audio && vIdxEnd > 0 && aIdxEnd > 0);

  if (adaptiveFits || canSidxSplit) {
    const [vOk, aOk] = await Promise.all([
      probeUrlPlayable(video.url, c.ua, vBytes),
      probeUrlPlayable(audio.url, c.ua, aBytes),
    ]);
    if (vOk && aOk) {
      return {
        ...baseMeta,
        streamUrl: video.url,
        videoUrl: video.url,
        audioUrl: audio.url,
        videoBytes: vBytes,
        audioBytes: aBytes,
        videoInitEnd: vInitEnd,
        videoIndexEnd: vIdxEnd,
        audioInitEnd: aInitEnd,
        audioIndexEnd: aIdxEnd,
        fallbackUrl: f18?.url || null,
        fallbackBytes: Number(f18?.contentLength || 0),
        width: video.width || 0,
        height: video.height || 0,
        filename: `${videoId}_${video.shortEdge || quality}p.mp4`,
        mimeType: 'video/mp4',
        instance: c.name,
      };
    }
  }

  if (f18 && (await probeUrlPlayable(f18.url, c.ua, f18.contentLength))) {
    return {
      ...baseMeta,
      streamUrl: f18.url,
      videoUrl: f18.url,
      audioUrl: null,
      videoBytes: Number(f18.contentLength || 0),
      audioBytes: 0,
      width: f18.width || 0,
      height: f18.height || 360,
      filename: `${videoId}_360p.mp4`,
      mimeType: 'video/mp4',
      instance: `${c.name}+f18`,
    };
  }

  throw new Error(`${c.name} stream 403 or missing tracks`);
}

async function resolveYouTube(videoId, quality, rawCookie = '') {
  const t0 = Date.now();
  const cookieStr = normalizeYouTubeCookie(rawCookie);
  const errors = [];

  // Pass 1: Fast Cookie-only mobile clients (IOS_PRODUCER passes >20MB ranges without PO 403!)
  const visitorData = cookieStr ? '' : await fetchVisitorData().catch(() => '');
  for (const c of CLIENTS) {
    try {
      const res = await tryClient(c, videoId, quality, {
        visitorData,
        poToken: null,
        cookieStr,
      });
      return { ...res, ms: Date.now() - t0, totalMs: Date.now() - t0 };
    } catch (e) {
      errors.push(String(e?.message || e));
    }
  }

  // Pass 2: Retry with visitorData + BotGuard PO token if Pass 1 failed
  const poToken = await getWebPoMinter()
    .then(m => m.mintAsWebsafeString(videoId))
    .catch(() => '');
  if (poToken) {
    const vd2 = visitorData || (await fetchVisitorData().catch(() => ''));
    for (const c of CLIENTS.slice(0, 3)) {
      try {
        const res = await tryClient(c, videoId, quality, {
          visitorData: vd2,
          poToken,
          cookieStr,
        });
        return { ...res, instance: `${res.instance}+PO`, ms: Date.now() - t0, totalMs: Date.now() - t0 };
      } catch (e) {
        errors.push(`PO:${String(e?.message || e)}`);
      }
    }
  }

  const err = new Error(errors[errors.length - 1] || 'resolve failed');
  err.details = errors;
  throw err;
}

export default async function handler(req, res) {
  if (process.env.RESOLVER_TOKEN && req.headers['x-resolver-token'] !== process.env.RESOLVER_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const src = req.method === 'POST' ? (req.body || {}) : (req.query || {});
  const videoId = String(src.videoId || '').trim();
  const quality = String(src.quality || '720').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'bad videoId' });
  }

  const cookieStr = String(req.headers['x-yt-cookie'] || process.env.YT_COOKIE || '').trim();
  try {
    const result = await resolveYouTube(videoId, quality, cookieStr);
    return res.status(200).json({ status: 'done', ...result });
  } catch (e) {
    return res.status(502).json({
      status: 'failed',
      detail: e?.details || [String(e?.message || e)],
      needsCookie: !cookieStr && /LOGIN_REQUIRED|403/i.test(String(e?.message || '')),
    });
  }
}
