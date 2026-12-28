import { api, fetch, InputFile } from 'sdk';
import {
  BROWSER_UA,
  fetchByteRangeSlice,
  fetchMediaBuffer,
  fetchWithTimeout,
  probeRemoteMedia,
  readBodyBytes,
} from '../http.js';
import {
  extractAudioPartsFromRemoteMp4,
  fetchRemoteMp4Metadata,
  muxDashSidxPart,
  muxFmp4StreamsToProgressive,
  parseSidx,
  planDashSidxSplits,
} from '../mp4.js';
import {
  sendBufferAsAudio,
  sendBufferAsVideo,
  sendCachedEntry,
  sendLargeRemoteMp4Part,
  sendSlidesAndCache,
} from '../delivery.js';
import {
  TG_MAX_UPLOAD_BYTES,
  TG_SPLIT_PART_BYTES,
  YTINFO_TTL_SEC,
  cancelKeyboard,
  cleanupDownloadTask,
  createDownloadTask,
  escapeHtml,
  extractYouTubeId,
  extractYouTubePostId,
  formatDuration,
  getCachedEntry,
  invalidateCacheEntry,
  isTaskCancelled,
  safeDeleteMessage,
  safeEditMessage,
  saveCache,
  sendFullCaptionOverflow,
  sendOrEditStatusError,
  shouldSendStatusMessage,
  splitCaption,
  tgCall,
} from './common.js';

const DEFAULT_RESOLVER_BASE = 'https://yt-resolver-bay.vercel.app';
const YT_ORIGIN = 'https://www.youtube.com';

const YT_IOS_PROD_UA = 'com.google.ios.ytproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
const YT_VR_UA =
  'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
const YT_IOS_UA = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
const YT_AND_UA = 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip';

const YT_CLIENT_CONFIGS = {
  IOS_PRODUCER: {
    id: '92',
    ua: YT_IOS_PROD_UA,
    client: {
      clientName: 'IOS_PRODUCER',
      clientVersion: '0.147.945',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US',
    },
  },
  ANDROID_VR: {
    id: '28',
    ua: YT_VR_UA,
    client: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.61.48',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      osName: 'Android',
      osVersion: '12L',
      androidSdkVersion: 32,
      hl: 'en',
      gl: 'US',
    },
  },
  ANDROID: {
    id: '3',
    ua: YT_AND_UA,
    client: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 34,
      osName: 'Android',
      osVersion: '14',
      hl: 'en',
      gl: 'US',
    },
  },
  IOS: {
    id: '5',
    ua: YT_IOS_UA,
    client: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US',
    },
  },
};

/** Pure-JS RFC 3174 SHA-1 (returns lowercase hex) for tgcloud V8 isolates without node:crypto. */
export function sha1Hex(input) {
  const bytes = new TextEncoder().encode(String(input));
  const bitLen = bytes.length * 8;
  const padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64;
  const totalLen = bytes.length + 1 + padLen + 8;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes, 0);
  buf[bytes.length] = 0x80;

  const dv = new DataView(buf.buffer);
  dv.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Int32Array(80);

  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getInt32(off + i * 4, false);
    }
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f;
      let k;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  return [h0, h1, h2, h3, h4].map(v => (v >>> 0).toString(16).padStart(8, '0')).join('');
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

export function normalizeYouTubeCookie(raw) {
  let s = String(raw || '').trim();
  while ((s.startsWith('<') && s.endsWith('>')) || (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/^cookie\s*:\s*/i, '').replace(/[\r\n]+/g, '; ').trim();
  // Telegram italic markdown strips leading __ from __Secure-... cookie names; restore them cleanly.
  s = s.replace(/(^|;\s*)(?<!__)Secure-/g, '$1__Secure-');
  return s;
}

export function buildYouTubeAuthHeaders(cookieStr, origin = YT_ORIGIN) {
  const cleaned = normalizeYouTubeCookie(cookieStr);
  if (!cleaned) return {};
  const cookies = parseCookieMap(cleaned);
  const sapisid = cookies.get('SAPISID') || cookies.get('__Secure-3PAPISID') || '';
  const psid1 = cookies.get('__Secure-1PAPISID') || '';
  const psid3 = cookies.get('__Secure-3PAPISID') || '';
  const ts = Math.floor(Date.now() / 1000);
  const tokens = [];
  if (sapisid) tokens.push(`SAPISIDHASH ${ts}_${sha1Hex(`${ts} ${sapisid} ${origin}`)}`);
  if (psid1) tokens.push(`SAPISID1PHASH ${ts}_${sha1Hex(`${ts} ${psid1} ${origin}`)}`);
  if (psid3) tokens.push(`SAPISID3PHASH ${ts}_${sha1Hex(`${ts} ${psid3} ${origin}`)}`);

  const headers = {
    Cookie: cleaned,
    Origin: origin,
    Referer: `${origin}/`,
    'X-Origin': origin,
  };
  if (tokens.length) headers.Authorization = tokens.join(' ');
  return headers;
}

async function getSavedYouTubeCookie() {
  const row = await getCachedEntry('setting:yt_cookie', 'config').catch(() => null);
  return normalizeYouTubeCookie(row?.fileId || '');
}

export async function getResolverConfig() {
  const [urlRow, tokenRow] = await Promise.all([
    getCachedEntry('setting:resolver_url', 'config').catch(() => null),
    getCachedEntry('setting:resolver_token', 'config').catch(() => null),
  ]);
  const rawBase = (urlRow?.fileId || '').trim();
  const baseUrl =
    rawBase.toLowerCase() === 'off'
      ? ''
      : (rawBase || DEFAULT_RESOLVER_BASE).replace(/\/+$/, '');
  const token = (tokenRow?.fileId || '').trim();
  return { baseUrl, token };
}

export async function getMtprotoWorkerConfig() {
  const [urlRow, tokenRow] = await Promise.all([
    getCachedEntry('setting:yt_worker_url', 'config').catch(() => null),
    getCachedEntry('setting:yt_worker_token', 'config').catch(() => null),
  ]);
  const rawBase = (urlRow?.fileId || '').trim();
  const baseUrl =
    !rawBase || rawBase.toLowerCase() === 'off'
      ? ''
      : rawBase.replace(/\/+$/, '');
  const token = (tokenRow?.fileId || '').trim();
  return { baseUrl, token };
}

export async function checkMtprotoWorkerHealth(customUrl = '') {
  const cfg = await getMtprotoWorkerConfig();
  const baseUrl = (customUrl || cfg.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) return { ok: false, reason: 'not_configured' };
  try {
    const res = await fetchWithTimeout(`${baseUrl}/health`, { headers: { Accept: 'application/json' } }, 5000);
    const body = await readBodyBytes(res, 20000, 5000).catch(() => null);
    const json = safeParseJsonBytes(body);
    if (!res.ok || !json?.ok) return { ok: false, reason: `HTTP ${res.status}` };
    return {
      ok: true,
      configured: Boolean(json.configured),
      mtprotoReady: Boolean(json.mtprotoReady),
      storageChannel: Boolean(json.storageChannel),
      activeJobs: Number(json.activeJobs || 0),
    };
  } catch (err) {
    return { ok: false, reason: String(err?.message || 'unreachable') };
  }
}

export async function submitMtprotoWorkerJob({
  chatId,
  videoId,
  quality,
  replyToMsgId = null,
  statusMsgId = null,
  meta = null,
}) {
  const [{ baseUrl, token }, ytCookie] = await Promise.all([
    getMtprotoWorkerConfig(),
    getSavedYouTubeCookie(),
  ]);
  if (!baseUrl) return null;
  const caption = meta ? buildCaption(meta, videoId) : '';
  const res = await fetchWithTimeout(
    `${baseUrl}/deliver`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-worker-token': token } : {}),
        ...(ytCookie ? { 'x-yt-cookie': ytCookie } : {}),
      },
      body: JSON.stringify({
        chatId,
        videoId,
        quality: String(quality),
        replyToMsgId,
        statusMsgId,
        caption,
        title: meta?.title || '',
        author: meta?.author || '',
        lengthSeconds: Number(meta?.lengthSeconds || 0),
      }),
    },
    10000
  );
  const body = await readBodyBytes(res, 50000, 10000).catch(() => null);
  const json = safeParseJsonBytes(body);
  if (!res.ok || !json?.jobId) {
    throw new Error(json?.error || `worker HTTP ${res.status}`);
  }
  return { jobId: json.jobId };
}

export async function pollMtprotoWorkerJob(jobId) {
  const { baseUrl, token } = await getMtprotoWorkerConfig();
  if (!baseUrl) throw new Error('WORKER_DISABLED');
  const res = await fetchWithTimeout(
    `${baseUrl}/jobs/${encodeURIComponent(jobId)}`,
    {
      headers: token ? { 'x-worker-token': token } : {},
    },
    8000
  );
  const body = await readBodyBytes(res, 50000, 8000).catch(() => null);
  const json = safeParseJsonBytes(body);
  if (!res.ok || !json?.status) {
    throw new Error(json?.error || `worker HTTP ${res.status}`);
  }
  return json;
}

function buildResolverHeaders(token, extra = {}) {
  return {
    ...extra,
    ...(token ? { 'x-resolver-token': token } : {}),
  };
}

function normalizeResolverStreamUrl(url, baseUrl) {
  if (!url) return '';
  const s = String(url).trim();
  if (!baseUrl) return s;
  if (s.startsWith('/')) return `${baseUrl}${s}`;
  if (s.startsWith(`${baseUrl}/`) || s === baseUrl) return s;
  return `${baseUrl}/stream?u=${encodeURIComponent(s)}`;
}

function isResolverOwnUrl(url, baseUrl) {
  if (!url || !baseUrl) return false;
  const s = String(url).trim();
  return s.startsWith('/') || s.startsWith(`${baseUrl}/`) || s === baseUrl;
}

function safeParseJsonBytes(bytes) {
  if (!bytes || !bytes.length) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function fetchInnertubePlayer(videoId, cfg, extraHeaders = null, timeoutMs = 8000) {
  try {
    const res = await fetchWithTimeout(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': cfg.ua,
          ...(cfg.id ? { 'X-YouTube-Client-Name': cfg.id } : {}),
          ...(cfg.client?.clientVersion ? { 'X-YouTube-Client-Version': cfg.client.clientVersion } : {}),
          ...(extraHeaders || {}),
        },
        body: JSON.stringify({
          videoId,
          context: { client: cfg.client },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      },
      timeoutMs
    );
    if (!res.ok) return null;
    const raw = await readBodyBytes(res, 2 * 1024 * 1024, timeoutMs).catch(() => null);
    return safeParseJsonBytes(raw);
  } catch {
    return null;
  }
}

async function fetchOembedMeta(videoId, timeoutMs = 2000) {
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, timeoutMs);
    if (!res.ok) return null;
    const raw = await readBodyBytes(res, 100000, timeoutMs).catch(() => null);
    const json = safeParseJsonBytes(raw);
    if (!json?.title) return null;
    return {
      videoId,
      title: json.title,
      author: json.author_name || '',
      lengthSeconds: 0,
      isLive: false,
      playable: true,
      reason: '',
    };
  } catch {
    return null;
  }
}

const TG_SINGLE_PART_MUX_BYTES = 42 * 1024 * 1024;
const TG_SIDX_PART_BYTES = 38 * 1024 * 1024;
const TG_LONG_SIDX_PART_BYTES = 28 * 1024 * 1024;

async function fetchInnerTubeClients(videoId, timeoutMs = 8000) {
  const cookieStr = await getSavedYouTubeCookie();
  // Mobile InnerTube clients (IOS_PRODUCER, ANDROID, IOS) reject SAPISIDHASH (HTTP 400)
  // and authenticate cleanly with the repaired Cookie header alone!
  const cookieHdr = cookieStr ? { Cookie: cookieStr } : null;

  let [prodData, vrData, andData] = await Promise.all([
    fetchInnertubePlayer(videoId, YT_CLIENT_CONFIGS.IOS_PRODUCER, cookieHdr, timeoutMs),
    fetchInnertubePlayer(videoId, YT_CLIENT_CONFIGS.ANDROID_VR, null, timeoutMs),
    fetchInnertubePlayer(videoId, YT_CLIENT_CONFIGS.ANDROID, cookieHdr, timeoutMs),
  ]);

  // Retry IOS_PRODUCER up to 2x on transient LOGIN_REQUIRED (tgcloud rotates across multiple egress IPs)
  if (cookieHdr && prodData?.playabilityStatus?.status !== 'OK') {
    const st = prodData?.playabilityStatus?.status || '';
    if (!prodData || st === 'LOGIN_REQUIRED') {
      for (let r = 0; r < 2; r++) {
        const retry = await fetchInnertubePlayer(videoId, YT_CLIENT_CONFIGS.IOS_PRODUCER, cookieHdr, 4000);
        if (retry?.playabilityStatus?.status === 'OK') {
          prodData = retry;
          break;
        }
      }
    }
  }

  return { prodData, vrData, andData, hasAuthCookie: Boolean(cookieHdr) };
}

function collectAdaptivePool(prodData, vrData, andData) {
  // Prefer IOS_PRODUCER first (passes >20 MB ranges without 5 MB PO token 403!)
  const sources = [
    { data: prodData, ua: YT_IOS_PROD_UA, priority: 0 },
    { data: vrData, ua: YT_VR_UA, priority: 1 },
    { data: andData, ua: YT_AND_UA, priority: 2 },
  ];
  const videos = [];
  const audios = [];

  for (const src of sources) {
    const adaptive = src.data?.streamingData?.adaptiveFormats || [];
    for (const f of adaptive) {
      if (!f?.url) continue;
      const bytes = Number(f.contentLength || 0);
      if (bytes <= 0) continue;
      const mime = f.mimeType || '';
      if (/avc1/i.test(mime)) {
        const w = Number(f.width || 0);
        const h = Number(f.height || 0);
        const shortEdge = w > 0 && h > 0 ? Math.min(w, h) : h;
        videos.push({
          ...f,
          bytes,
          h,
          shortEdge,
          ua: src.ua,
          priority: src.priority,
        });
      } else if (/mp4a/i.test(mime)) {
        audios.push({
          ...f,
          bytes,
          ua: src.ua,
          priority: src.priority,
        });
      }
    }
  }

  return { videos, audios };
}

function selectAdaptivePairFromPool(pool, targetHeight) {
  const { videos, audios } = pool;
  // Prefer primary client (IOS_PRODUCER) when it has tracks, then closest resolution (shortEdge handles vertical Shorts!)
  const sortedVideos = [...videos].sort(
    (a, b) =>
      a.priority - b.priority ||
      Math.abs(a.shortEdge - targetHeight) - Math.abs(b.shortEdge - targetHeight) ||
      b.shortEdge - a.shortEdge ||
      a.bytes - b.bytes
  );
  const exactOrClosest = sortedVideos.find(v => v.shortEdge <= targetHeight) || sortedVideos[0] || null;
  const preferredPriority = exactOrClosest ? exactOrClosest.priority : 0;

  const sortedAudios = [...audios].sort(
    (a, b) =>
      (a.priority === preferredPriority ? 0 : 1) - (b.priority === preferredPriority ? 0 : 1) ||
      a.priority - b.priority ||
      Number(b.averageBitrate || b.bitrate || 0) - Number(a.averageBitrate || a.bitrate || 0)
  );
  let chosenAudio = sortedAudios[0] || null;

  // Smart 1-part optimization: if full 128k audio pushes total > 45 MB, pick a lighter AAC track
  // (e.g. itag 139 48k HE-AAC) from the same client when that makes the whole video fit in 1 single part!
  if (exactOrClosest && chosenAudio && exactOrClosest.bytes + chosenAudio.bytes > TG_SINGLE_PART_MUX_BYTES) {
    const sameClientAudios = sortedAudios.filter(a => a.priority === chosenAudio.priority);
    const fittingLight = sameClientAudios.find(a => exactOrClosest.bytes + a.bytes <= TG_SINGLE_PART_MUX_BYTES);
    if (fittingLight) chosenAudio = fittingLight;
  }

  return { video: exactOrClosest, audio: chosenAudio };
}

function pickBestAudioFromPool(pool) {
  const sorted = [...(pool.audios || [])].sort(
    (a, b) =>
      a.priority - b.priority ||
      Number(b.averageBitrate || b.bitrate || 0) - Number(a.averageBitrate || a.bitrate || 0)
  );
  return sorted[0] || null;
}

function pickProgressiveItag18(vrData, andData, prodData) {
  const sources = [
    { data: vrData, ua: YT_VR_UA },
    { data: andData, ua: YT_AND_UA },
    { data: prodData, ua: YT_IOS_PROD_UA },
  ];
  for (const src of sources) {
    const fmts = src.data?.streamingData?.formats || [];
    const f18 = fmts.find(f => Number(f.itag) === 18 && f.url);
    if (f18) return { ...f18, ua: src.ua };
  }
  return null;
}

function extractVideoMeta(prodData, vrData, andData, videoId, fallbackMeta = null) {
  const det =
    prodData?.videoDetails ||
    vrData?.videoDetails ||
    andData?.videoDetails ||
    {};
  const playCandidates = [prodData?.playabilityStatus, vrData?.playabilityStatus, andData?.playabilityStatus].filter(
    Boolean
  );
  const okPlay = playCandidates.find(p => p.status === 'OK');
  const play = okPlay || playCandidates[0] || {};
  return {
    videoId,
    title: det.title || fallbackMeta?.title || 'YouTube Video',
    author: det.author || fallbackMeta?.author || '',
    lengthSeconds: Number(det.lengthSeconds || fallbackMeta?.lengthSeconds || 0),
    isLive: Boolean(det.isLiveContent && !Number(det.lengthSeconds)),
    playable: play.status === 'OK',
    status: play.status || '',
    reason: play.reason || play.messages?.[0] || '',
  };
}

function trimStreamFmt(f) {
  if (!f?.url) return null;
  return {
    url: f.url,
    ua: f.ua || YT_IOS_PROD_UA,
    contentLength: String(f.contentLength || ''),
    bytes: Number(f.contentLength || f.bytes || 0),
    h: Number(f.height || f.h || 0),
    shortEdge: Number(f.shortEdge || f.height || f.h || 0),
    width: Number(f.width || 0),
    ...(f.initRange ? { initRange: { end: f.initRange.end } } : {}),
    ...(f.indexRange ? { indexRange: { end: f.indexRange.end } } : {}),
  };
}

function packYouTubeBundle(prodData, vrData, andData, videoId, fallbackMeta = null) {
  const meta = extractVideoMeta(prodData, vrData, andData, videoId, fallbackMeta);
  const f18 = trimStreamFmt(pickProgressiveItag18(vrData, andData, prodData));
  const pool = collectAdaptivePool(prodData, vrData, andData);
  const pairs = {};
  for (const h of ['1080', '720', '480', '360']) {
    const p = selectAdaptivePairFromPool(pool, Number(h));
    pairs[h] = { video: trimStreamFmt(p.video), audio: trimStreamFmt(p.audio) };
  }
  pairs.audio = { video: null, audio: trimStreamFmt(pickBestAudioFromPool(pool)) };
  const hasAnyAdaptive = Boolean(pool.videos.length || pool.audios.length);
  return { meta, f18, pairs, hasAnyAdaptive };
}

async function getYouTubeBundle(videoId, forceFresh = false) {
  const key = `ytinfo:v3:${videoId}`;
  if (!forceFresh) {
    const cachedRow = await getCachedEntry(key, 'ref', YTINFO_TTL_SEC);
    if (cachedRow?.fileId) {
      try {
        const parsed = JSON.parse(cachedRow.fileId);
        if (parsed?.meta) return { ...parsed, fromCache: true };
      } catch {}
    }
  }
  const { prodData, vrData, andData } = await fetchInnerTubeClients(videoId);
  const needsOembed = !(prodData?.videoDetails?.title || vrData?.videoDetails?.title || andData?.videoDetails?.title);
  const oembedMeta = needsOembed ? await fetchOembedMeta(videoId) : null;
  const bundle = packYouTubeBundle(prodData, vrData, andData, videoId, oembedMeta);
  if (bundle.meta?.playable || bundle.f18 || bundle.hasAnyAdaptive) {
    await saveCache(key, 'ref', JSON.stringify(bundle), 'ref', '');
  }
  return { ...bundle, fromCache: false };
}

async function fetchAdaptiveFmp4Stream(fmt, shouldCancel = null) {
  const total = Number(fmt.contentLength || fmt.bytes || 0);
  if (!total || total > TG_MAX_UPLOAD_BYTES) {
    throw new Error('STREAM_TOO_LARGE');
  }
  const ua = fmt.ua || YT_IOS_PROD_UA;
  const full = await fetchByteRangeSlice(fmt.url, { 'User-Agent': ua }, 0, total - 1, {
    chunkSize: 4 * 1024 * 1024,
    concurrency: 3,
    useQueryRange: false,
    shouldCancel,
  });
  return { init: full, fragments: new Uint8Array(0) };
}

function buildCaption(meta, videoId) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const author = meta?.author ? `👤 <b>${escapeHtml(meta.author)}</b>\n` : '';
  const dur = meta?.lengthSeconds ? ` (${formatDuration(meta.lengthSeconds)})` : '';
  const title = meta?.title || 'YouTube Video';
  return `🎬 <b><a href="${url}">${escapeHtml(title)}</a></b>${dur}\n${author}`;
}

function detectAudioFormat(bytes, fallbackFilename = '', fallbackMime = '') {
  if (bytes && bytes.length >= 12) {
    // ID3 tag or raw MPEG audio sync frame -> MP3
    if (
      (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
      (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
    ) {
      return { ext: 'mp3', mime: 'audio/mpeg' };
    }
    // OggS container
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
      return { ext: 'ogg', mime: 'audio/ogg' };
    }
    // ISO BMFF (M4A / MP4)
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      return { ext: 'm4a', mime: 'audio/mp4' };
    }
    // WebM / Matroska
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return { ext: 'webm', mime: 'audio/webm' };
    }
  }
  const fn = String(fallbackFilename || '').toLowerCase();
  const mime = String(fallbackMime || '').toLowerCase();
  if (fn.endsWith('.mp3') || mime.includes('mpeg')) return { ext: 'mp3', mime: 'audio/mpeg' };
  if (fn.endsWith('.ogg') || fn.endsWith('.opus') || mime.includes('ogg')) return { ext: 'ogg', mime: 'audio/ogg' };
  return { ext: 'm4a', mime: 'audio/mp4' };
}

function hasMoofBox(bytes) {
  if (!bytes || bytes.length < 32) return false;
  const limit = Math.min(bytes.length - 4, 65536);
  for (let i = 4; i < limit; i++) {
    if (
      bytes[i] === 0x6d &&
      bytes[i + 1] === 0x6f &&
      bytes[i + 2] === 0x6f &&
      bytes[i + 3] === 0x66
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fast inspection before presenting quality buttons so the ~3 s tgcloud
 * handler wall timer never kills the menu response.
 */
export async function inspectYouTubeVideo(urlOrId) {
  const videoId = /^[A-Za-z0-9_-]{11}$/.test(urlOrId) ? urlOrId : extractYouTubeId(urlOrId);
  if (!videoId) return null;

  const cookieStr = await getSavedYouTubeCookie();
  const cookieHdr = cookieStr ? { Cookie: cookieStr } : null;

  const [oembed, quickData] = await Promise.all([
    fetchOembedMeta(videoId, 1800),
    cookieHdr
      ? fetchInnertubePlayer(videoId, YT_CLIENT_CONFIGS.IOS_PRODUCER, cookieHdr, 1800)
      : fetchInnertubePlayer(videoId, YT_CLIENT_CONFIGS.ANDROID_VR, null, 1800),
  ]);

  const meta = extractVideoMeta(quickData, null, null, videoId, oembed);
  // Only mark hard unavailability when YouTube reports an actual unavailable/private video,
  // NOT datacenter bot-check LOGIN_REQUIRED (which the resolver or cookie can still handle).
  const isHardUnavailable =
    !meta.playable &&
    !oembed &&
    meta.status &&
    meta.status !== 'LOGIN_REQUIRED' &&
    Boolean(meta.reason);

  const inlineKeyboard = [
    [
      { text: '🎬 1080p (FHD)', callback_data: `ytq|1080|${videoId}` },
      { text: '🎬 720p (HD)', callback_data: `ytq|720|${videoId}` },
    ],
    [
      { text: '📺 480p (SD)', callback_data: `ytq|480|${videoId}` },
      { text: '📱 360p', callback_data: `ytq|360|${videoId}` },
    ],
    [{ text: '🎵 Audio', callback_data: `ytq|audio|${videoId}` }],
  ];

  return {
    ...meta,
    hasFormats: !isHardUnavailable,
    inlineKeyboard,
  };
}

/**
 * Resolve a YouTube stream directly from tgcloud via InnerTube (IOS_PRODUCER + repaired Cookie).
 * Fast (~200 ms) and IP-matched to tgcloud; returns null when geo-blocked or unauthenticated so
 * the caller can fall back to the remote Vercel resolver.
 */
export async function resolveDirectYouTube(videoId, quality = '720', forceFresh = false) {
  const cookieStr = await getSavedYouTubeCookie();
  if (!cookieStr) return null;
  const bundle = await getYouTubeBundle(videoId, forceFresh).catch(() => null);
  if (!bundle || bundle.meta?.isLive) return null;
  const { meta, f18, pairs, hasAnyAdaptive } = bundle;
  if (!f18 && !hasAnyAdaptive) return null;

  const baseMeta = {
    title: meta?.title || 'YouTube Video',
    author: meta?.author || '',
    lengthSeconds: Number(meta?.lengthSeconds || 0),
    direct: true,
    localDirect: true,
  };

  if (quality === 'audio') {
    const pair = pairs.audio || pairs['720'] || pairs['360'] || {};
    if (pair.audio?.url) {
      return {
        ...baseMeta,
        streamUrl: pair.audio.url,
        videoUrl: null,
        audioUrl: pair.audio.url,
        videoBytes: 0,
        audioBytes: Number(pair.audio.bytes || pair.audio.contentLength || 0),
        videoInitEnd: 0,
        videoIndexEnd: 0,
        audioInitEnd: Number(pair.audio.initRange?.end || 0),
        audioIndexEnd: Number(pair.audio.indexRange?.end || 0),
        fallbackUrl: f18?.url || null,
        fallbackBytes: Number(f18?.bytes || f18?.contentLength || 0),
        width: 0,
        height: 0,
        filename: `${videoId}_audio.m4a`,
        mimeType: 'audio/mp4',
        headers: { 'User-Agent': pair.audio.ua || YT_IOS_PROD_UA },
      };
    }
    if (f18?.url) {
      return {
        ...baseMeta,
        streamUrl: f18.url,
        videoUrl: f18.url,
        audioUrl: null,
        videoBytes: Number(f18.bytes || f18.contentLength || 0),
        audioBytes: 0,
        videoInitEnd: 0,
        videoIndexEnd: 0,
        audioInitEnd: 0,
        audioIndexEnd: 0,
        fallbackUrl: null,
        fallbackBytes: 0,
        width: Number(f18.width || 0),
        height: Number(f18.h || 360),
        filename: `${videoId}_360p.mp4`,
        mimeType: 'video/mp4',
        headers: { 'User-Agent': f18.ua || YT_AND_UA },
      };
    }
    return null;
  }

  const targetKey = pairs[String(quality)] ? String(quality) : '720';
  const pair = pairs[targetKey] || pairs['720'] || {};
  const vBytes = Number(pair.video?.bytes || pair.video?.contentLength || 0);
  const aBytes = Number(pair.audio?.bytes || pair.audio?.contentLength || 0);
  const vInitEnd = Number(pair.video?.initRange?.end || 0);
  const vIdxEnd = Number(pair.video?.indexRange?.end || 0);
  const aInitEnd = Number(pair.audio?.initRange?.end || 0);
  const aIdxEnd = Number(pair.audio?.indexRange?.end || 0);
  const adaptiveFits = Boolean(pair.video?.url && pair.audio?.url && vBytes + aBytes > 0 && vBytes + aBytes <= TG_MAX_UPLOAD_BYTES);
  const canSidxSplit = Boolean(pair.video?.url && pair.audio?.url && vIdxEnd > 0 && aIdxEnd > 0);

  if (adaptiveFits || canSidxSplit) {
    return {
      ...baseMeta,
      streamUrl: pair.video.url,
      videoUrl: pair.video.url,
      audioUrl: pair.audio.url,
      videoBytes: vBytes,
      audioBytes: aBytes,
      videoInitEnd: vInitEnd,
      videoIndexEnd: vIdxEnd,
      audioInitEnd: aInitEnd,
      audioIndexEnd: aIdxEnd,
      fallbackUrl: f18?.url || null,
      fallbackBytes: Number(f18?.bytes || f18?.contentLength || 0),
      width: Number(pair.video.width || 0),
      height: Number(pair.video.h || 0),
      filename: `${videoId}_${pair.video.shortEdge || pair.video.h || quality}p.mp4`,
      mimeType: 'video/mp4',
      headers: { 'User-Agent': pair.video.ua || YT_IOS_PROD_UA },
    };
  }

  if (f18?.url) {
    return {
      ...baseMeta,
      streamUrl: f18.url,
      videoUrl: f18.url,
      audioUrl: null,
      videoBytes: Number(f18.bytes || f18.contentLength || 0),
      audioBytes: 0,
      videoInitEnd: 0,
      videoIndexEnd: 0,
      audioInitEnd: 0,
      audioIndexEnd: 0,
      fallbackUrl: null,
      fallbackBytes: 0,
      width: Number(f18.width || 0),
      height: Number(f18.h || 360),
      filename: `${videoId}_360p.mp4`,
      mimeType: 'video/mp4',
      headers: { 'User-Agent': f18.ua || YT_AND_UA },
    };
  }

  return null;
}

/**
 * Submit a YouTube resolve job to the configured resolver (Vercel or Cloudflare Worker).
 * Supports both async job queues ({ jobId }) and immediate synchronous responses ({ streamUrl / videoUrl / audioUrl }).
 */
export async function submitResolverJob(videoId, quality) {
  const [{ baseUrl, token }, ytCookie] = await Promise.all([
    getResolverConfig(),
    getSavedYouTubeCookie(),
  ]);
  if (!baseUrl) {
    throw new Error('RESOLVER_DISABLED');
  }
  const res = await fetchWithTimeout(
    `${baseUrl}/jobs`,
    {
      method: 'POST',
      headers: buildResolverHeaders(token, {
        'Content-Type': 'application/json',
        ...(ytCookie ? { 'x-yt-cookie': ytCookie } : {}),
      }),
      body: JSON.stringify({
        videoId,
        quality: String(quality),
        url: `https://www.youtube.com/watch?v=${videoId}`,
      }),
    },
    10000
  );
  const body = await readBodyBytes(res, 100000, 10000).catch(() => null);
  const json = safeParseJsonBytes(body);
  if (!res.ok) {
    throw new Error(json?.error || `resolver HTTP ${res.status}`);
  }
  if (json?.jobId) {
    return { mode: 'async', jobId: json.jobId };
  }
  if (json?.streamUrl || json?.videoUrl || json?.audioUrl) {
    return { mode: 'sync', resolved: extractResolvedPayload(json) };
  }
  throw new Error(json?.error || `resolver HTTP ${res.status}`);
}

export async function pollResolverJob(jobId) {
  const { baseUrl, token } = await getResolverConfig();
  if (!baseUrl) {
    throw new Error('RESOLVER_DISABLED');
  }
  const res = await fetchWithTimeout(
    `${baseUrl}/jobs/${encodeURIComponent(jobId)}`,
    {
      headers: buildResolverHeaders(token),
    },
    8000
  );
  const body = await readBodyBytes(res, 100000, 8000).catch(() => null);
  const json = safeParseJsonBytes(body);
  if (!res.ok || !json?.status) {
    throw new Error(json?.error || `resolver HTTP ${res.status}`);
  }
  return json;
}

export function extractResolvedPayload(job) {
  if (!job || typeof job !== 'object') return null;
  return {
    streamUrl: job.streamUrl || job.url || null,
    videoUrl: job.videoUrl || null,
    audioUrl: job.audioUrl || null,
    videoBytes: Number(job.videoBytes || 0),
    audioBytes: Number(job.audioBytes || 0),
    videoInitEnd: Number(job.videoInitEnd || 0),
    videoIndexEnd: Number(job.videoIndexEnd || 0),
    audioInitEnd: Number(job.audioInitEnd || 0),
    audioIndexEnd: Number(job.audioIndexEnd || 0),
    fallbackUrl: job.fallbackUrl || null,
    fallbackBytes: Number(job.fallbackBytes || 0),
    filename: job.filename || null,
    mimeType: job.mimeType || null,
    title: job.title || null,
    author: job.author || null,
    lengthSeconds: Number(job.lengthSeconds || 0),
    width: Number(job.width || 0),
    height: Number(job.height || 0),
    headers: job.headers && typeof job.headers === 'object' ? job.headers : null,
    direct: Boolean(job.direct),
    localDirect: Boolean(job.localDirect),
  };
}

function resolveFetchTarget(rawUrl, resolved, config) {
  const extraHeaders = resolved?.headers || {};
  const useProxy = Boolean(config.baseUrl) && !resolved?.direct;
  const ownUrl = isResolverOwnUrl(rawUrl, config.baseUrl);
  const targetUrl = useProxy ? normalizeResolverStreamUrl(rawUrl, config.baseUrl) : rawUrl;
  const targetHeaders =
    useProxy || ownUrl ? buildResolverHeaders(config.token, extraHeaders) : extraHeaders;
  return { targetUrl, targetHeaders, useProxy, ownUrl, extraHeaders };
}

async function fetchResolvedStreamBuffer(rawUrl, resolved, config, options) {
  const { targetUrl, targetHeaders, useProxy, ownUrl, extraHeaders } = resolveFetchTarget(rawUrl, resolved, config);
  try {
    return await fetchMediaBuffer(targetUrl, targetHeaders, options);
  } catch (err) {
    if (err?.code === 'CANCELLED' || err?.code === 'FILE_TOO_LARGE') throw err;
    if (useProxy && !ownUrl && /^https?:\/\//i.test(rawUrl)) {
      return await fetchMediaBuffer(rawUrl, extraHeaders, options);
    }
    if (
      !useProxy &&
      !ownUrl &&
      !resolved?.localDirect &&
      config.baseUrl &&
      /^https?:\/\//i.test(rawUrl) &&
      /HTTP 403|HTTP 410/i.test(String(err?.message || ''))
    ) {
      const proxyUrl = normalizeResolverStreamUrl(rawUrl, config.baseUrl);
      const proxyHeaders = buildResolverHeaders(config.token, extraHeaders);
      return await fetchMediaBuffer(proxyUrl, proxyHeaders, options);
    }
    throw err;
  }
}

async function fetchResolvedRangeSlice(rawUrl, resolved, config, start, end, options = {}) {
  const { targetUrl, targetHeaders, useProxy, ownUrl, extraHeaders } = resolveFetchTarget(rawUrl, resolved, config);
  const sliceOpts = { chunkSize: 4 * 1024 * 1024, concurrency: 2, ...options };
  try {
    return await fetchByteRangeSlice(targetUrl, targetHeaders, start, end, sliceOpts);
  } catch (err) {
    if (err?.code === 'CANCELLED') throw err;
    if (useProxy && !ownUrl && /^https?:\/\//i.test(rawUrl)) {
      return await fetchByteRangeSlice(rawUrl, extraHeaders, start, end, sliceOpts);
    }
    if (
      !useProxy &&
      !ownUrl &&
      !resolved?.localDirect &&
      config.baseUrl &&
      /^https?:\/\//i.test(rawUrl) &&
      /HTTP 403|HTTP 410/i.test(String(err?.message || ''))
    ) {
      const proxyUrl = normalizeResolverStreamUrl(rawUrl, config.baseUrl);
      const proxyHeaders = buildResolverHeaders(config.token, extraHeaders);
      return await fetchByteRangeSlice(proxyUrl, proxyHeaders, start, end, sliceOpts);
    }
    throw err;
  }
}

/**
 * Split a >48 MB YouTube DASH adaptive stream (true 1080p/720p/480p video+audio OR long audio)
 * using its tiny sidx index box, delivering Part `partIndex` cleanly without manual Part buttons.
 */
async function deliverDashSidxPart({
  chatId,
  videoId,
  quality,
  canonicalUrl,
  caption,
  info,
  statusMsgId,
  replyToMsgId,
  partIndex = 1,
  shouldCancel = null,
  cancelMarkup = undefined,
  videoSpec = null, // { url, initEnd, indexEnd, width, height, resolved, config, useQueryRange }
  audioSpec = null, // { url, initEnd, indexEnd, resolved, config, useQueryRange }
}) {
  const audioOnly = !videoSpec;
  const fetchHead = async spec => {
    if (!spec?.url || !spec.indexEnd) return null;
    if (spec.config) {
      return await fetchResolvedRangeSlice(spec.url, spec.resolved, spec.config, 0, spec.indexEnd, {
        useQueryRange: Boolean(spec.useQueryRange),
        shouldCancel,
      });
    }
    return await fetchByteRangeSlice(spec.url, spec.headers || {}, 0, spec.indexEnd, {
      chunkSize: 4 * 1024 * 1024,
      concurrency: 2,
      useQueryRange: Boolean(spec.useQueryRange),
      shouldCancel,
    });
  };
  const fetchSeg = async (spec, start, end) => {
    if (spec.config) {
      return await fetchResolvedRangeSlice(spec.url, spec.resolved, spec.config, start, end, {
        useQueryRange: Boolean(spec.useQueryRange),
        shouldCancel,
      });
    }
    return await fetchByteRangeSlice(spec.url, spec.headers || {}, start, end, {
      chunkSize: 4 * 1024 * 1024,
      concurrency: 2,
      useQueryRange: Boolean(spec.useQueryRange),
      shouldCancel,
    });
  };

  const [vHead, aHead] = await Promise.all([
    videoSpec ? fetchHead(videoSpec) : Promise.resolve(null),
    audioSpec ? fetchHead(audioSpec) : Promise.resolve(null),
  ]);
  const vSidx = vHead ? parseSidx(vHead, videoSpec.indexEnd + 1) : null;
  const aSidx = aHead ? parseSidx(aHead, audioSpec.indexEnd + 1) : null;

  const sidxRefsCount = (vSidx?.refs?.length || 0) + (aSidx?.refs?.length || 0);
  const maxPartBytes = sidxRefsCount > 4500 ? TG_LONG_SIDX_PART_BYTES : TG_SIDX_PART_BYTES;
  const parts = planDashSidxSplits(vSidx, aSidx, maxPartBytes);
  const targetIdx = Math.max(1, Math.min(partIndex, parts.length));
  const part = parts[targetIdx - 1];
  const rangeLabel = `${formatDuration(part.startSec)} – ${formatDuration(part.endSec)}`;

  if (statusMsgId) {
    await safeEditMessage(
      chatId,
      statusMsgId,
      `📥 <b>Downloading ${parts.length > 1 ? `Part ${targetIdx}/${parts.length} ` : ''}(${rangeLabel})...</b>`,
      cancelMarkup
    );
  }

  let [vFrag, aFrag] = await Promise.all([
    videoSpec && part.vRange ? fetchSeg(videoSpec, part.vRange[0], part.vRange[1]) : Promise.resolve(null),
    audioSpec && part.aRange ? fetchSeg(audioSpec, part.aRange[0], part.aRange[1]) : Promise.resolve(null),
  ]);
  if (shouldCancel && (await shouldCancel())) throw new Error('CANCELLED_BY_USER');

  const vInit = vHead && videoSpec.initEnd ? vHead.subarray(0, videoSpec.initEnd + 1) : vHead;
  const aInit = aHead && audioSpec.initEnd ? aHead.subarray(0, audioSpec.initEnd + 1) : aHead;
  const muxed = muxDashSidxPart(vInit, vFrag, aInit, aFrag, part, { audioOnly });
  vFrag = null;
  aFrag = null;

  const partHeader = parts.length > 1
    ? `${audioOnly ? '🎵' : '🎬'} <b>Part ${targetIdx}/${parts.length}</b> (${rangeLabel})`
    : '';
  const partCaption = partHeader ? (caption ? `${partHeader}\n\n${caption}` : partHeader) : caption;
  const cacheFmt = parts.length > 1 ? `${quality}_p${targetIdx}` : String(quality);

  let sent;
  if (audioOnly) {
    sent = await sendBufferAsAudio(chatId, muxed.buffer, {
      caption: partCaption,
      replyToMsgId,
      filename: parts.length > 1 ? `${videoId}_part${targetIdx}.m4a` : `${videoId}.m4a`,
      mimeType: 'audio/mp4',
      duration: muxed.durationSec,
      title: parts.length > 1 ? `${info?.title || 'Audio'} (${targetIdx}/${parts.length})` : info?.title || 'Audio',
      performer: info?.author || '',
      cacheUrl: canonicalUrl,
      cacheFormatId: cacheFmt,
    });
  } else {
    sent = await sendBufferAsVideo(chatId, muxed.buffer, {
      caption: partCaption,
      replyToMsgId,
      filename: parts.length > 1 ? `yt_${videoId}_${videoSpec.height || quality}p_part${targetIdx}.mp4` : `yt_${videoId}_${videoSpec.height || quality}p.mp4`,
      width: muxed.width || videoSpec.width || 0,
      height: muxed.height || videoSpec.height || 0,
      duration: muxed.durationSec,
      cacheUrl: canonicalUrl,
      cacheFormatId: cacheFmt,
      skipOverflow: targetIdx > 1,
    });
  }
  if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
  if (sent && typeof sent === 'object') sent.totalParts = parts.length;
  return sent;
}

export async function deliverYouTubeResolved({
  chatId,
  videoId,
  quality,
  resolved,
  meta = null,
  statusMsgId = null,
  replyToMsgId = null,
  partIndex = 1,
  shouldCancel = null,
  cancelMarkup = undefined,
}) {
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const info =
    meta ||
    (resolved?.title
      ? {
          title: resolved.title,
          author: resolved.author || '',
          lengthSeconds: Number(resolved.lengthSeconds || 0),
        }
      : null);
  const caption = info ? buildCaption(info, videoId) : '';
  const config = await getResolverConfig();

  if (quality === 'audio') {
    const audioTarget = resolved?.audioUrl || resolved?.streamUrl;
    if (!audioTarget) throw new Error('Resolver returned no audio URL');
    // Long audio > 45 MB -> split cleanly via DASH sidx
    if (resolved?.audioUrl && resolved?.audioBytes > TG_SINGLE_PART_MUX_BYTES && resolved?.audioIndexEnd > 0) {
      return await deliverDashSidxPart({
        chatId,
        videoId,
        quality: 'audio',
        canonicalUrl,
        caption,
        info,
        statusMsgId,
        replyToMsgId,
        partIndex,
        shouldCancel,
        cancelMarkup,
        videoSpec: null,
        audioSpec: {
          url: resolved.audioUrl,
          initEnd: resolved.audioInitEnd,
          indexEnd: resolved.audioIndexEnd,
          resolved,
          config,
        },
      });
    }
    let buf = resolved?.audioBytes > 0
      ? await fetchResolvedRangeSlice(audioTarget, resolved, config, 0, resolved.audioBytes - 1, {
          chunkSize: 4 * 1024 * 1024,
          concurrency: 2,
          shouldCancel,
        })
      : await fetchResolvedStreamBuffer(audioTarget, resolved, config, {
          maxBytes: TG_MAX_UPLOAD_BYTES,
          chunkSize: 4 * 1024 * 1024,
          concurrency: 2,
          shouldCancel,
        });
    let fmt = detectAudioFormat(buf, resolved?.filename, resolved?.mimeType);
    if (fmt.ext === 'm4a' && hasMoofBox(buf)) {
      try {
        const remuxed = muxFmp4StreamsToProgressive(
          [{ init: buf, fragments: new Uint8Array(0) }],
          { audioOnly: true }
        );
        if (remuxed?.buffer?.length) buf = remuxed.buffer;
      } catch {}
    } else if (!resolved?.audioUrl && resolved?.videoUrl && fmt.ext === 'm4a') {
      try {
        const sliceFromBuf = async (s, e) => buf.subarray(s, Math.min(buf.length, e + 1));
        const mp4Meta = await fetchRemoteMp4Metadata(sliceFromBuf, buf.length);
        const parts = mp4Meta?.audioTrack ? await extractAudioPartsFromRemoteMp4(mp4Meta, sliceFromBuf) : [];
        if (parts[0]?.buffer?.length) buf = parts[0].buffer;
      } catch {}
    }
    const sent = await sendBufferAsAudio(chatId, buf, {
      caption,
      replyToMsgId,
      filename: `${videoId}.${fmt.ext}`,
      mimeType: fmt.mime,
      duration: info?.lengthSeconds || 0,
      title: info?.title || 'Audio',
      performer: info?.author || '',
      cacheUrl: canonicalUrl,
      cacheFormatId: 'audio',
    });
    if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
    return sent;
  }

  const total = (resolved?.videoBytes || 0) + (resolved?.audioBytes || 0);
  if (resolved?.videoUrl && resolved?.audioUrl) {
    const canSidx = resolved.videoIndexEnd > 0 && resolved.audioIndexEnd > 0;
    const directLimit = canSidx ? TG_SINGLE_PART_MUX_BYTES : TG_MAX_UPLOAD_BYTES;
    if (total === 0 || total <= directLimit) {
      let [vBuf, aBuf] = await Promise.all([
        resolved.videoBytes > 0
          ? fetchResolvedRangeSlice(resolved.videoUrl, resolved, config, 0, resolved.videoBytes - 1, {
              chunkSize: 4 * 1024 * 1024,
              concurrency: 2,
              shouldCancel,
            })
          : fetchResolvedStreamBuffer(resolved.videoUrl, resolved, config, {
              maxBytes: TG_MAX_UPLOAD_BYTES,
              chunkSize: 4 * 1024 * 1024,
              concurrency: 2,
              shouldCancel,
            }),
        resolved.audioBytes > 0
          ? fetchResolvedRangeSlice(resolved.audioUrl, resolved, config, 0, resolved.audioBytes - 1, {
              chunkSize: 4 * 1024 * 1024,
              concurrency: 2,
              shouldCancel,
            })
          : fetchResolvedStreamBuffer(resolved.audioUrl, resolved, config, {
              maxBytes: TG_MAX_UPLOAD_BYTES,
              chunkSize: 4 * 1024 * 1024,
              concurrency: 2,
              shouldCancel,
            }),
      ]);
      if (shouldCancel && (await shouldCancel())) throw new Error('CANCELLED_BY_USER');
      const muxed = muxFmp4StreamsToProgressive([
        { init: vBuf, fragments: new Uint8Array(0) },
        { init: aBuf, fragments: new Uint8Array(0) },
      ]);
      vBuf = null;
      aBuf = null;
      const sent = await sendBufferAsVideo(chatId, muxed.buffer, {
        caption,
        replyToMsgId,
        filename: `yt_${videoId}_${resolved.height || quality}p.mp4`,
        width: muxed.width || resolved.width || 0,
        height: muxed.height || resolved.height || 0,
        duration: info?.lengthSeconds || muxed.durationSec,
        cacheUrl: canonicalUrl,
        cacheFormatId: String(quality),
      });
      if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
      return sent;
    }

    // Long/HD video > 26 MB -> split in true HD via DASH sidx (no manual Part buttons; task auto-delivers all parts!)
    if (canSidx) {
      try {
        return await deliverDashSidxPart({
          chatId,
          videoId,
          quality,
          canonicalUrl,
          caption,
          info,
          statusMsgId,
          replyToMsgId,
          partIndex,
          shouldCancel,
          cancelMarkup,
          videoSpec: {
            url: resolved.videoUrl,
            initEnd: resolved.videoInitEnd,
            indexEnd: resolved.videoIndexEnd,
            width: resolved.width,
            height: resolved.height,
            resolved,
            config,
          },
          audioSpec: {
            url: resolved.audioUrl,
            initEnd: resolved.audioInitEnd,
            indexEnd: resolved.audioIndexEnd,
            resolved,
            config,
          },
        });
      } catch (err) {
        if (
          err?.code === 'CANCELLED' ||
          String(err?.message || '').includes('CANCELLED_BY_USER') ||
          !resolved.fallbackUrl
        ) {
          throw err;
        }
      }
    }
  }

  const videoTarget = resolved?.fallbackUrl || resolved?.videoUrl || resolved?.streamUrl;
  if (!videoTarget) throw new Error('Resolver returned no video URL');
  const { targetUrl, targetHeaders, useProxy, ownUrl, extraHeaders } = resolveFetchTarget(
    videoTarget,
    resolved,
    config
  );
  const knownLen = Number(resolved?.fallbackUrl ? resolved?.fallbackBytes || 0 : resolved?.videoBytes || 0);

  try {
    return await sendLargeRemoteMp4Part({
      chatId,
      streamUrl: targetUrl,
      headers: targetHeaders,
      pageUrl: canonicalUrl,
      fullCaption: caption,
      statusMsgId,
      replyToMsgId,
      partIndex,
      filenameBase: `yt_${videoId}_${quality}p`,
      shouldCancel,
      cancelMarkup,
      ytSpec: { quality: String(quality), videoId },
      knownTotalLength: knownLen,
      hidePartButtons: true,
    });
  } catch (err) {
    if (
      useProxy &&
      !ownUrl &&
      /^https?:\/\//i.test(videoTarget) &&
      err?.code !== 'CANCELLED' &&
      !String(err?.message || '').includes('CANCELLED_BY_USER')
    ) {
      return await sendLargeRemoteMp4Part({
        chatId,
        streamUrl: videoTarget,
        headers: extraHeaders,
        pageUrl: canonicalUrl,
        fullCaption: caption,
        statusMsgId,
        replyToMsgId,
        partIndex,
        filenameBase: `yt_${videoId}_${quality}p`,
        shouldCancel,
        cancelMarkup,
        ytSpec: { quality: String(quality), videoId },
        knownTotalLength: knownLen,
        hidePartButtons: true,
      });
    }
    throw err;
  }
}

function findObjectByKey(obj, targetKey, maxDepth = 18) {
  if (!obj || typeof obj !== 'object' || maxDepth <= 0) return null;
  if (Object.prototype.hasOwnProperty.call(obj, targetKey) && obj[targetKey]) {
    return obj[targetKey];
  }
  const vals = Array.isArray(obj) ? obj : Object.values(obj);
  for (const v of vals) {
    if (v && typeof v === 'object') {
      const found = findObjectByKey(v, targetKey, maxDepth - 1);
      if (found) return found;
    }
  }
  return null;
}

function upgradeGoogleImageUrl(rawUrl) {
  if (!rawUrl) return { url: '', fallbackUrl: '', isGif: false };
  const isGif = /-rwa\b/i.test(rawUrl);
  const cleanBase = rawUrl.replace(/=[a-z0-9,_=-]+$/i, '');
  const fullRes = /yt3\.ggpht\.com|googleusercontent\.com/i.test(rawUrl) && cleanBase !== rawUrl
    ? `${cleanBase}=s0`
    : rawUrl;
  return { url: fullRes, fallbackUrl: rawUrl, isGif };
}

/**
 * Extract photos and animated GIFs from a YouTube Community Post (/post/Ugkx...).
 */
export async function extractYouTubeCommunityPost(postIdOrUrl) {
  const postId = /^[A-Za-z0-9_-]{10,}$/.test(postIdOrUrl || '')
    ? postIdOrUrl
    : extractYouTubePostId(postIdOrUrl);
  if (!postId) return null;

  const pageUrl = `https://www.youtube.com/post/${postId}`;
  const cookieStr = await getSavedYouTubeCookie();
  const cookieHdr = cookieStr ? `CONSENT=YES+1; ${cookieStr}` : 'CONSENT=YES+1';
  const res = await fetchWithTimeout(
    pageUrl,
    {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: cookieHdr,
      },
    },
    10000
  );
  if (!res.ok) throw new Error(`YouTube post HTTP ${res.status}`);
  const bytes = await readBodyBytes(res, 4 * 1024 * 1024, 10000);
  const html = new TextDecoder().decode(bytes);
  const m =
    html.match(/var ytInitialData\s*=\s*(\{[\s\S]+?\});\s*<\/script>/) ||
    html.match(/window\["ytInitialData"\]\s*=\s*(\{[\s\S]+?\});\s*<\/script>/);
  if (!m) throw new Error('Could not parse YouTube post data');

  const data = JSON.parse(m[1]);
  const post = findObjectByKey(data, 'backstagePostRenderer');
  if (!post) throw new Error('YouTube post not found');

  const author = (post.authorText?.runs || []).map(r => r.text || '').join('').trim();
  const text = (post.contentText?.runs || []).map(r => r.text || '').join('').trim();
  const att = post.backstageAttachment || {};

  const items = [];
  if (att.postMultiImageRenderer?.images?.length) {
    for (const imgObj of att.postMultiImageRenderer.images) {
      const thumbs = imgObj?.backstageImageRenderer?.image?.thumbnails || [];
      const best = thumbs[thumbs.length - 1]?.url;
      if (best) items.push(upgradeGoogleImageUrl(best));
    }
  } else if (att.backstageImageRenderer?.image?.thumbnails?.length) {
    const thumbs = att.backstageImageRenderer.image.thumbnails;
    const best = thumbs[thumbs.length - 1]?.url;
    if (best) items.push(upgradeGoogleImageUrl(best));
  }

  const embeddedVideoId = att.videoRenderer?.videoId || null;
  return {
    postId,
    url: pageUrl,
    author,
    text,
    items,
    isGifPost: items.some(it => it.isGif),
    embeddedVideoId,
  };
}

function buildCommunityPostCaption(extracted) {
  const header = extracted.author
    ? `📝 <b><a href="${extracted.url}">${escapeHtml(extracted.author)}</a></b>`
    : `📝 <b><a href="${extracted.url}">YouTube Post</a></b>`;
  return extracted.text ? `${header}\n\n${escapeHtml(extracted.text)}` : header;
}

/**
 * Deliver a YouTube Community Post (photo album via sendSlidesAndCache OR animated GIFs one per stage).
 */
export async function deliverYouTubeCommunityPost({
  chatId,
  extracted,
  itemIndex = 0,
  sentFileIds = [],
  statusMsgId = null,
  replyToMsgId = null,
  shouldCancel = null,
}) {
  const caption = buildCommunityPostCaption(extracted);
  const items = extracted.items || [];
  const replyParams = replyToMsgId ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true } : {};

  if (!items.length) {
    if (extracted.text) {
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: caption,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...replyParams,
      });
      if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
      return { done: true, textOnly: true };
    }
    throw new Error('No downloadable media found in this YouTube post');
  }

  // Animated GIF post: deliver one GIF per task execution so 4x 6MB GIFs never hit tgcloud's wall timer
  if (extracted.isGifPost) {
    const idx = Math.max(0, Math.min(itemIndex, items.length - 1));
    const item = items[idx];
    let bytes;
    try {
      bytes = await fetchMediaBuffer(item.url, { 'User-Agent': BROWSER_UA }, {
        maxBytes: TG_MAX_UPLOAD_BYTES,
        concurrency: 2,
        shouldCancel,
      });
    } catch (e) {
      if (item.fallbackUrl && item.fallbackUrl !== item.url && e?.code !== 'CANCELLED') {
        bytes = await fetchMediaBuffer(item.fallbackUrl, { 'User-Agent': BROWSER_UA }, {
          maxBytes: TG_MAX_UPLOAD_BYTES,
          concurrency: 2,
          shouldCancel,
        });
      } else {
        throw e;
      }
    }

    const isGifMagic = bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
    const { shortCaption, overflowText } = splitCaption(idx === 0 ? caption : '');
    const sent = await tgCall(() =>
      api.sendAnimation({
        chat_id: chatId,
        animation: new InputFile(bytes, `post_${idx + 1}.${isGifMagic ? 'gif' : 'webp'}`, {
          type: isGifMagic ? 'image/gif' : 'image/webp',
        }),
        ...(shortCaption ? { caption: shortCaption, parse_mode: 'HTML' } : {}),
        ...replyParams,
      })
    );
    const fileId = sent?.animation?.file_id || sent?.document?.file_id || null;
    const updatedIds = fileId ? [...sentFileIds, fileId] : sentFileIds;
    if (idx === 0 && overflowText) {
      await sendFullCaptionOverflow(chatId, overflowText, replyToMsgId);
    }

    if (idx + 1 < items.length) {
      return { done: false, nextIndex: idx + 1, totalItems: items.length, sentFileIds: updatedIds };
    }
    if (updatedIds.length) {
      await saveCache(extracted.url, '', JSON.stringify(updatedIds), 'animations', caption);
    }
    if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
    return { done: true, totalItems: items.length };
  }

  // Photo post (1 to 10+ crisp full-res photos as album + Original Lossless button!)
  const slides = items.map((it, i) => ({
    type: 'photo',
    url: it.url,
    filename: `yt_post_${i + 1}.jpg`,
  }));
  await sendSlidesAndCache(
    chatId,
    extracted.url,
    slides,
    caption,
    { 'User-Agent': BROWSER_UA },
    replyToMsgId,
    statusMsgId,
    shouldCancel
  );
  return { done: true, totalItems: slides.length };
}

export async function getYouTubeMeta(videoId) {
  const cachedRow = await getCachedEntry(`ytinfo:v3:${videoId}`, 'ref', YTINFO_TTL_SEC).catch(() => null);
  if (cachedRow?.fileId) {
    try {
      const parsed = JSON.parse(cachedRow.fileId);
      if (parsed?.meta?.title) return parsed.meta;
    } catch {}
  }
  const oembed = await fetchOembedMeta(videoId, 2000).catch(() => null);
  if (oembed) return oembed;
  const bundle = await getYouTubeBundle(videoId).catch(() => null);
  return bundle?.meta || null;
}

export async function handleYouTubeDownload(
  chatId,
  url,
  quality = '720',
  statusMsgId = null,
  replyToMsgId = null,
  partIndex = 1,
  options = {}
) {
  const videoId = extractYouTubeId(url);
  if (!videoId) return;
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const cacheKey = partIndex > 1 ? `${quality}_p${partIndex}` : String(quality);
  const cached = await getCachedEntry(canonicalUrl, cacheKey);
  if (cached) {
    if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
    return await sendCachedEntry(chatId, cached, replyToMsgId);
  }

  let msgId = statusMsgId;
  const showStatus = Boolean(msgId) || shouldSendStatusMessage(chatId);
  const externalToken = options?.taskToken || null;
  const ownedTaskToken = !externalToken && showStatus ? await createDownloadTask(chatId) : null;
  const activeToken = externalToken || ownedTaskToken;
  const cancelMarkup = activeToken ? cancelKeyboard(activeToken) : null;
  const shouldCancel = activeToken ? () => isTaskCancelled(chatId, activeToken) : null;

  if (!msgId) {
    if (showStatus) {
      const m = await tgCall('sendMessage', {
        chat_id: chatId,
        text: '⏳ <b>Fetching YouTube stream info...</b>',
        parse_mode: 'HTML',
        reply_markup: cancelMarkup,
        ...(replyToMsgId ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true } : {}),
      }).catch(() => null);
      msgId = m?.message_id || null;
    }
  } else {
    await safeEditMessage(chatId, msgId, '⏳ <b>Fetching YouTube stream info...</b>', cancelMarkup);
  }

  const runWithBundle = async bundle => {
    const { meta, f18, pairs, hasAnyAdaptive } = bundle;
    const caption = buildCaption(meta, videoId);

    if (meta.isLive) {
      await sendOrEditStatusError(
        chatId,
        msgId,
        '❌ Live streams are not supported for direct file download.',
        replyToMsgId
      );
      return;
    }

    if (!f18 && !hasAnyAdaptive) {
      const reason = meta.reason ? `: ${escapeHtml(meta.reason)}` : '';
      await sendOrEditStatusError(chatId, msgId, `❌ Video unavailable${reason}`, replyToMsgId);
      return;
    }

    // 1. AUDIO (.m4a) EXTRACTION (Direct adaptive <= 45 MB, sidx split > 45 MB, OR remote MOOV extraction from f18)
    if (quality === 'audio') {
      const pair = pairs.audio || pairs['720'] || pairs['360'] || {};
      if (pair.audio && pair.audio.bytes > TG_SINGLE_PART_MUX_BYTES && Number(pair.audio.indexRange?.end || 0) > 0) {
        try {
          return await deliverDashSidxPart({
            chatId,
            videoId,
            quality: 'audio',
            canonicalUrl,
            caption,
            info: meta,
            statusMsgId: msgId,
            replyToMsgId,
            partIndex,
            shouldCancel,
            cancelMarkup,
            videoSpec: null,
            audioSpec: {
              url: pair.audio.url,
              headers: { 'User-Agent': pair.audio.ua || YT_IOS_PROD_UA },
              initEnd: Number(pair.audio.initRange?.end || 0),
              indexEnd: Number(pair.audio.indexRange?.end || 0),
              useQueryRange: false,
            },
          });
        } catch (err) {
          if (err?.code === 'CANCELLED' || String(err?.message || '').includes('CANCELLED_BY_USER') || !f18) {
            throw err;
          }
        }
      }

      if (pair.audio && pair.audio.bytes > 0 && pair.audio.bytes <= TG_MAX_UPLOAD_BYTES) {
        try {
          await safeEditMessage(chatId, msgId, '📥 <b>Downloading audio track...</b>', cancelMarkup);
          const aStream = await fetchAdaptiveFmp4Stream(pair.audio, shouldCancel);
          if (shouldCancel && (await shouldCancel())) throw new Error('CANCELLED_BY_USER');
          const res = muxFmp4StreamsToProgressive([aStream], { audioOnly: true });
          const sent = await sendBufferAsAudio(chatId, res.buffer, {
            caption,
            replyToMsgId,
            filename: `${videoId}.m4a`,
            mimeType: 'audio/mp4',
            duration: meta.lengthSeconds || res.durationSec,
            title: meta.title,
            performer: meta.author,
            cacheUrl: canonicalUrl,
            cacheFormatId: 'audio',
          });
          await safeDeleteMessage(chatId, msgId);
          return sent;
        } catch (err) {
          if (err?.code === 'CANCELLED' || String(err?.message || '').includes('CANCELLED_BY_USER') || !f18) {
            throw err;
          }
        }
      }

      if (!f18) {
        await sendOrEditStatusError(
          chatId,
          msgId,
          '❌ Audio track is blocked by YouTube on this video.',
          replyToMsgId
        );
        return;
      }

      const f18Ua = f18.ua || YT_AND_UA;
      let totalLen = Number(f18.contentLength || 0);
      if (!totalLen) {
        const probed = await probeRemoteMedia(f18.url, { 'User-Agent': f18Ua }).catch(() => null);
        if (probed?.contentLength) totalLen = probed.contentLength;
      }
      await safeEditMessage(
        chatId,
        msgId,
        `🎵 <b>Extracting AAC audio cleanly${partIndex > 1 ? ` (Part ${partIndex})` : ''}...</b>`,
        cancelMarkup
      );

      const fetchSlice = (s, e) =>
        fetchByteRangeSlice(f18.url, { 'User-Agent': f18Ua }, s, e, {
          chunkSize: 8 * 1024 * 1024,
          concurrency: 3,
          shouldCancel,
        });

      const mp4Meta = await fetchRemoteMp4Metadata(fetchSlice, totalLen);
      const audioParts = await extractAudioPartsFromRemoteMp4(mp4Meta, fetchSlice, TG_SPLIT_PART_BYTES, {
        partIndex,
        shouldCancel,
      });
      const ap = audioParts[0];
      if (!ap) throw new Error('Audio extraction produced no samples');

      const partCaption =
        ap.totalParts > 1 ? `🎵 <b>Audio Part ${ap.partIndex}/${ap.totalParts}</b>\n\n${caption}` : caption;

      const sent = await sendBufferAsAudio(chatId, ap.buffer, {
        caption: partCaption,
        replyToMsgId,
        filename: ap.totalParts > 1 ? `${videoId}_part${ap.partIndex}.m4a` : `${videoId}.m4a`,
        mimeType: 'audio/mp4',
        duration: ap.durationSec || meta.lengthSeconds,
        title: ap.totalParts > 1 ? `${meta.title} (${ap.partIndex}/${ap.totalParts})` : meta.title,
        performer: meta.author,
        cacheUrl: canonicalUrl,
        cacheFormatId: ap.totalParts > 1 ? `audio_p${ap.partIndex}` : 'audio',
      });
      await safeDeleteMessage(chatId, msgId);
      if (sent && typeof sent === 'object') sent.totalParts = ap.totalParts;
      return sent;
    }

    // 2. ADAPTIVE MUXED VIDEO (All qualities 360p-1080p: Direct <= 45 MB OR sidx DASH split > 45 MB!)
    const targetKey = pairs[String(quality)] ? String(quality) : '720';
    const pair = pairs[targetKey] || pairs['720'] || {};
    const combinedBytes = (pair.video?.bytes || 0) + (pair.audio?.bytes || 0);
    if (pair.video && pair.audio && combinedBytes > 0) {
      const labelQ = pair.video.shortEdge || pair.video.h || quality;
      const canSidx = Number(pair.video.indexRange?.end || 0) > 0 && Number(pair.audio.indexRange?.end || 0) > 0;
      const directLimit = canSidx ? TG_SINGLE_PART_MUX_BYTES : TG_MAX_UPLOAD_BYTES;
      if (combinedBytes <= directLimit) {
        try {
          const totalMb = (combinedBytes / 1048576).toFixed(1);
          await safeEditMessage(
            chatId,
            msgId,
            `📥 <b>Downloading ${labelQ}p + AAC (${totalMb} MB)...</b>`,
            cancelMarkup
          );

          let [vStream, aStream] = await Promise.all([
            fetchAdaptiveFmp4Stream(pair.video, shouldCancel),
            fetchAdaptiveFmp4Stream(pair.audio, shouldCancel),
          ]);
          if (shouldCancel && (await shouldCancel())) throw new Error('CANCELLED_BY_USER');

          await safeEditMessage(chatId, msgId, '📤 <b>Muxing & uploading MP4...</b>');
          const muxed = muxFmp4StreamsToProgressive([vStream, aStream]);
          vStream = null;
          aStream = null;
          const sent = await sendBufferAsVideo(chatId, muxed.buffer, {
            caption,
            replyToMsgId,
            filename: `yt_${videoId}_${labelQ}p.mp4`,
            width: muxed.width || pair.video.width || 0,
            height: muxed.height || pair.video.h || 0,
            duration: meta.lengthSeconds || muxed.durationSec,
            cacheUrl: canonicalUrl,
            cacheFormatId: String(quality),
          });
          await safeDeleteMessage(chatId, msgId);
          return sent;
        } catch (err) {
          if (err?.code === 'CANCELLED' || String(err?.message || '').includes('CANCELLED_BY_USER') || !f18) {
            throw err;
          }
        }
      } else if (Number(pair.video.indexRange?.end || 0) > 0 && Number(pair.audio.indexRange?.end || 0) > 0) {
        try {
          return await deliverDashSidxPart({
            chatId,
            videoId,
            quality,
            canonicalUrl,
            caption,
            info: meta,
            statusMsgId: msgId,
            replyToMsgId,
            partIndex,
            shouldCancel,
            cancelMarkup,
            videoSpec: {
              url: pair.video.url,
              headers: { 'User-Agent': pair.video.ua || YT_IOS_PROD_UA },
              initEnd: Number(pair.video.initRange?.end || 0),
              indexEnd: Number(pair.video.indexRange?.end || 0),
              width: pair.video.width,
              height: pair.video.h,
              useQueryRange: false,
            },
            audioSpec: {
              url: pair.audio.url,
              headers: { 'User-Agent': pair.audio.ua || YT_IOS_PROD_UA },
              initEnd: Number(pair.audio.initRange?.end || 0),
              indexEnd: Number(pair.audio.indexRange?.end || 0),
              useQueryRange: false,
            },
          });
        } catch (err) {
          if (err?.code === 'CANCELLED' || String(err?.message || '').includes('CANCELLED_BY_USER') || !f18) {
            throw err;
          }
        }
      }
    }

    // 3. PROGRESSIVE FALLBACK -> itag 18 (Direct <= 48 MB OR GOP-split < 44 MB parts, auto-delivered without Part buttons!)
    if (!f18) {
      await sendOrEditStatusError(
        chatId,
        msgId,
        '❌ YouTube blocked this stream and no progressive format was returned.',
        replyToMsgId
      );
      return;
    }

    return await sendLargeRemoteMp4Part({
      chatId,
      streamUrl: f18.url,
      headers: { 'User-Agent': f18.ua || YT_AND_UA },
      pageUrl: canonicalUrl,
      fullCaption: caption,
      statusMsgId: msgId,
      replyToMsgId,
      partIndex,
      filenameBase: `yt_${videoId}_360p`,
      shouldCancel,
      cancelMarkup,
      ytSpec: { quality: '360', videoId },
      knownTotalLength: Number(f18.contentLength || 0),
      hidePartButtons: true,
    });
  };

  try {
    let bundle = await getYouTubeBundle(videoId, false);
    if (shouldCancel && (await shouldCancel())) throw new Error('CANCELLED_BY_USER');
    try {
      return await runWithBundle(bundle);
    } catch (err) {
      const msg = String(err?.message || '');
      if (bundle.fromCache && /HTTP 403|HTTP 410|HTTP 404/i.test(msg)) {
        await invalidateCacheEntry(`ytinfo:v3:${videoId}`, 'ref');
        bundle = await getYouTubeBundle(videoId, true);
        if (shouldCancel && (await shouldCancel())) throw new Error('CANCELLED_BY_USER');
        return await runWithBundle(bundle);
      }
      throw err;
    }
  } catch (err) {
    if (err?.code === 'CANCELLED' || String(err?.message || '').includes('CANCELLED_BY_USER')) {
      if (msgId) {
        await safeEditMessage(chatId, msgId, '🛑 <b>Download cancelled.</b>');
      }
      return;
    }
    await sendOrEditStatusError(
      chatId,
      msgId,
      `❌ Failed to download YouTube media: ${escapeHtml(err?.description || err?.message || 'Error')}`,
      replyToMsgId
    );
  } finally {
    if (ownedTaskToken) await cleanupDownloadTask(chatId, ownedTaskToken);
  }
}
