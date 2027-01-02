import {
  BROWSER_UA,
  concatBytes,
  fetchMediaBuffer,
  fetchWithTimeout,
  mapWithConcurrency,
  parseUrlParts,
  readBodyBytes,
} from '../http.js';
import { sendBufferAsDocument } from '../delivery.js';
import {
  TG_MAX_UPLOAD_BYTES,
  decodeHtmlEntities,
  escapeHtml,
  getCachedEntry,
  safeDeleteMessage,
  safeEditMessage,
  sendOrEditStatusError,
  storeMediaRef,
  tgCall,
} from './common.js';

const GH_API_BASE = 'https://api.github.com';
const GH_UA = 'free-downloader-telegram-bot';
const MAX_SUBFOLDER_FILES = 120;
const MAX_SUBFOLDER_BYTES = 26 * 1024 * 1024;
const MAX_CODELOAD_BYTES = 29 * 1024 * 1024;

// Precomputed IEEE 802.3 CRC-32 lookup table for pure-JS ZIP creation
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Pure-JS uncompressed STORE ZIP builder (PKZIP 2.0 + UTF-8 flag) with zero Node dependencies.
 * Suitable for GitHub subfolders and multi-file Gists inside tgcloud V8 isolates.
 */
export function buildStoreZip(entries) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let centralSize = 0;
  let count = 0;

  for (const item of entries || []) {
    const cleanPath = String(item?.path || `file_${count + 1}`).replace(/^\/+/, '');
    if (!cleanPath) continue;
    const nameBytes = enc.encode(cleanPath);
    const data = item.data instanceof Uint8Array ? item.data : new Uint8Array(item.data || 0);
    const crc = crc32(data);
    const size = data.length >>> 0;

    // Local file header (30 bytes + filename)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lfh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true); // version needed
    ldv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    ldv.setUint16(8, 0, true); // compression: STORE
    ldv.setUint16(10, dosTime, true);
    ldv.setUint16(12, dosDate, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, size, true);
    ldv.setUint32(22, size, true);
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    // Central directory header (46 bytes + filename)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cdh.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint16(12, dosTime, true);
    cdv.setUint16(14, dosDate, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, size, true);
    cdv.setUint32(24, size, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true);
    cdv.setUint16(34, 0, true);
    cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0, true);
    cdv.setUint32(42, offset >>> 0, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, data);
    centralParts.push(cdh);
    offset += lfh.length + data.length;
    centralSize += cdh.length;
    count++;
  }

  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, count, true);
  edv.setUint16(10, count, true);
  edv.setUint32(12, centralSize >>> 0, true);
  edv.setUint32(16, offset >>> 0, true);
  edv.setUint16(20, 0, true);

  return concatBytes([...localParts, ...centralParts, eocd]);
}

function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b <= 0) return '';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatCompactCount(n) {
  const num = Number(n || 0);
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function safeDecodeSeg(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function sanitizeFilename(name, fallback = 'download') {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return clean || fallback;
}

function sanitizeZipFilename(name) {
  const clean = sanitizeFilename(name, 'source');
  return clean.toLowerCase().endsWith('.zip') ? clean : `${clean}.zip`;
}

function mimeFromFilename(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  const map = {
    zip: 'application/zip',
    gz: 'application/gzip',
    tgz: 'application/gzip',
    tar: 'application/x-tar',
    pdf: 'application/pdf',
    json: 'application/json',
    js: 'text/javascript',
    mjs: 'text/javascript',
    ts: 'text/plain',
    py: 'text/x-python',
    md: 'text/markdown',
    txt: 'text/plain',
    html: 'text/html',
    css: 'text/css',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    mp3: 'audio/mpeg',
    apk: 'application/vnd.android.package-archive',
  };
  return map[ext] || 'application/octet-stream';
}

export async function getSavedGitHubToken() {
  const row = await getCachedEntry('setting:gh_token', 'config').catch(() => null);
  return (row?.fileId || '').trim();
}

function buildGitHubHeaders(token = '', accept = 'application/vnd.github+json') {
  return {
    'User-Agent': GH_UA,
    Accept: accept,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function fetchGitHubJson(pathOrUrl, token = '', timeoutMs = 8000) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${GH_API_BASE}${pathOrUrl}`;
  const res = await fetchWithTimeout(
    url,
    { headers: buildGitHubHeaders(token) },
    timeoutMs
  );
  if (!res.ok) {
    const err = new Error(`GitHub API HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const bytes = await readBodyBytes(res, 4 * 1024 * 1024, timeoutMs);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function fetchGitHubText(url, headers = { 'User-Agent': BROWSER_UA }, timeoutMs = 8000) {
  const res = await fetchWithTimeout(url, { headers }, timeoutMs);
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const bytes = await readBodyBytes(res, 2 * 1024 * 1024, timeoutMs);
  return new TextDecoder().decode(bytes);
}

/**
 * Parse any supported GitHub URL into a structured descriptor without global URL().
 */
export function parseGitHubUrl(rawUrl) {
  const parts = parseUrlParts(String(rawUrl || '').trim());
  if (!parts) return null;
  const host = parts.host.toLowerCase();
  const segs = parts.pathname.split('/').filter(Boolean);

  if (host === 'raw.githubusercontent.com' && segs.length >= 4) {
    return {
      kind: 'raw_file',
      owner: segs[0],
      repo: segs[1],
      rawUrl: parts.href,
      filename: sanitizeFilename(safeDecodeSeg(segs[segs.length - 1]), 'file'),
    };
  }

  if (host === 'gist.githubusercontent.com' && segs.length >= 4) {
    return {
      kind: 'raw_file',
      owner: segs[0],
      gistId: segs[1],
      rawUrl: parts.href,
      filename: sanitizeFilename(safeDecodeSeg(segs[segs.length - 1]), 'gist.txt'),
    };
  }

  if (host === 'codeload.github.com' && segs.length >= 4) {
    const ext = segs[2] === 'tar.gz' || segs[2] === 'legacy.tar.gz' ? '.tar.gz' : '.zip';
    const refName = safeDecodeSeg(segs.slice(3).join('/')).replace(/^refs\/(?:heads|tags)\//, '');
    return {
      kind: 'archive',
      owner: segs[0],
      repo: segs[1],
      archiveUrl: parts.href,
      filename: sanitizeFilename(`${segs[1]}-${refName.replace(/\//g, '-')}${ext}`, 'source.zip'),
    };
  }

  if (host === 'gist.github.com') {
    const gistId = segs.length >= 2 && /^[a-f0-9]{16,}$/i.test(segs[1])
      ? segs[1]
      : segs.length === 1 && /^[a-f0-9]{16,}$/i.test(segs[0])
        ? segs[0]
        : null;
    if (!gistId) return null;
    return {
      kind: 'gist',
      owner: segs.length >= 2 ? segs[0] : '',
      gistId,
      pageUrl: `https://gist.github.com/${gistId}`,
    };
  }

  if (host !== 'github.com' && host !== 'www.github.com') return null;
  if (segs.length < 2) return null;

  const owner = segs[0];
  let repo = segs[1];
  if (segs.length === 2 && repo.endsWith('.git')) {
    repo = repo.slice(0, -4);
  }
  const rest = segs.slice(2);
  const pageUrl = `https://github.com/${owner}/${repo}`;

  if (rest.length === 0) {
    return { kind: 'repo', owner, repo, pageUrl };
  }

  const head = rest[0].toLowerCase();
  if ((head === 'blob' || head === 'raw') && rest.length >= 3) {
    return {
      kind: 'blob',
      owner,
      repo,
      refAndPath: rest.slice(1).join('/'),
      pageUrl,
    };
  }

  if (head === 'tree' && rest.length >= 2) {
    return {
      kind: 'tree',
      owner,
      repo,
      refAndPath: rest.slice(1).join('/'),
      pageUrl,
    };
  }

  if (head === 'releases') {
    if (rest[1] === 'download' && rest.length >= 4) {
      return {
        kind: 'release_asset',
        owner,
        repo,
        tag: safeDecodeSeg(rest[2]),
        filename: sanitizeFilename(safeDecodeSeg(rest[rest.length - 1]), 'asset.bin'),
        downloadUrl: parts.href,
        pageUrl,
      };
    }
    const tag = rest[1] === 'tag' && rest[2] ? safeDecodeSeg(rest.slice(2).join('/')) : 'latest';
    return {
      kind: 'release',
      owner,
      repo,
      tag,
      pageUrl: tag === 'latest' ? `${pageUrl}/releases/latest` : `${pageUrl}/releases/tag/${encodeURIComponent(tag)}`,
    };
  }

  if (head === 'archive' && rest.length >= 2) {
    const lastSeg = safeDecodeSeg(rest[rest.length - 1]);
    return {
      kind: 'archive',
      owner,
      repo,
      archiveUrl: parts.href,
      filename: sanitizeFilename(`${repo}-${lastSeg}`, `${repo}.zip`),
      pageUrl,
    };
  }

  if (head === 'commit' && rest[1]) {
    const sha = rest[1].replace(/[^a-f0-9]/gi, '');
    if (sha.length >= 6) {
      return { kind: 'commit', owner, repo, sha, pageUrl };
    }
  }

  // Fallback for repo sub-tabs (/issues, /pulls, /actions, /wiki, etc.) -> treat as repo
  return { kind: 'repo', owner, repo, pageUrl };
}

function buildRepoCaption(repoInfo, extraLine = '') {
  const title = repoInfo.fullName || `${repoInfo.owner}/${repoInfo.repo}`;
  const url = repoInfo.htmlUrl || `https://github.com/${repoInfo.owner}/${repoInfo.repo}`;
  const stats = [];
  if (repoInfo.branch) stats.push(`🌿 <code>${escapeHtml(repoInfo.branch)}</code>`);
  if (repoInfo.stars > 0) stats.push(`⭐ ${formatCompactCount(repoInfo.stars)}`);
  if (repoInfo.language) stats.push(`💻 ${escapeHtml(repoInfo.language)}`);
  const metaLine = stats.length ? `\n${stats.join(' • ')}` : '';
  const extra = extraLine ? `\n${extraLine}` : '';
  const desc = repoInfo.description ? `\n\n${escapeHtml(repoInfo.description.slice(0, 600))}` : '';
  return `📦 <b><a href="${url}">${escapeHtml(title)}</a></b>${metaLine}${extra}${desc}`;
}

function parseEmbeddedRouteFromHtml(html) {
  const re = /<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi;
  let route = null;
  let sidebarAbout = null;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1];
    if (!raw || (!raw.includes('codeViewTreeRoute') && !raw.includes('codeViewRepoRoute'))) continue;
    try {
      const j = JSON.parse(raw);
      const p = j?.payload || {};
      route = p.codeViewTreeRoute || p.codeViewRepoRoute || route;
      if (p.sidebarAbout) sidebarAbout = p.sidebarAbout;
      if (route) break;
    } catch {}
  }
  return { route, sidebarAbout };
}

/** Extract codeViewTreeRoute or codeViewRepoRoute items from a GitHub HTML page without consuming API quota. */
function parseCodeViewTreeFromHtml(html) {
  return parseEmbeddedRouteFromHtml(html).route;
}

function normalizeDirItems(items) {
  return [...(items || [])]
    .filter(it => it && (it.contentType === 'directory' || it.contentType === 'file' || it.type === 'dir' || it.type === 'file'))
    .map(it => ({
      name: String(it.name || it.path?.split('/').pop() || ''),
      path: String(it.path || ''),
      isDir: it.contentType === 'directory' || it.type === 'dir',
      size: Number(it.size || 0),
    }))
    .filter(it => it.name && it.path)
    .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
}

async function fetchRepoMetadata(owner, repo, token = '') {
  try {
    const data = await fetchGitHubJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, token);
    return {
      owner,
      repo,
      fullName: data.full_name || `${owner}/${repo}`,
      htmlUrl: data.html_url || `https://github.com/${owner}/${repo}`,
      branch: data.default_branch || 'main',
      stars: Number(data.stargazers_count || 0),
      language: data.language || '',
      description: data.description || '',
      sizeKb: Number(data.size || 0),
      private: Boolean(data.private),
      rootItems: null,
    };
  } catch (err) {
    if (err?.status === 404) {
      throw new Error(`Repository ${owner}/${repo} not found`);
    }
    // Rate-limit fallback: scrape branch, stars, description & root tree items from GitHub HTML page
    try {
      const html = await fetchGitHubText(`https://github.com/${owner}/${repo}`);
      const { route, sidebarAbout } = parseEmbeddedRouteFromHtml(html);
      const branchMatch =
        route?.refInfo?.name ||
        html.match(/"defaultBranch":"([^"]+)"/)?.[1] ||
        html.match(/\/tree\/([^/"'<>\s]+)"/)?.[1] ||
        'main';
      const descMatch = html.match(/<meta\s+name="description"\s+content="([^"]+)"/i);
      const rootItems = route?.tree?.items ? normalizeDirItems(route.tree.items) : null;
      return {
        owner,
        repo,
        fullName: `${owner}/${repo}`,
        htmlUrl: `https://github.com/${owner}/${repo}`,
        branch: decodeHtmlEntities(branchMatch),
        stars: Number(sidebarAbout?.stargazerCount || 0),
        language: '',
        description:
          sidebarAbout?.description ||
          (descMatch ? decodeHtmlEntities(descMatch[1]).replace(/\s*-\s*GitHub.*$/i, '').trim() : ''),
        sizeKb: 0,
        private: false,
        rootItems,
      };
    } catch {
      return {
        owner,
        repo,
        fullName: `${owner}/${repo}`,
        htmlUrl: `https://github.com/${owner}/${repo}`,
        branch: 'main',
        stars: 0,
        language: '',
        description: '',
        sizeKb: 0,
        private: false,
        rootItems: null,
      };
    }
  }
}

export async function fetchDirectoryItems(owner, repo, branch, subpath = '', token = '') {
  const cleanSub = String(subpath || '').replace(/^\/+|\/+$/g, '');
  const encSub = cleanSub ? cleanSub.split('/').map(s => encodeURIComponent(s)).join('/') : '';
  const apiPath = encSub
    ? `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encSub}?ref=${encodeURIComponent(branch)}`
    : `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents?ref=${encodeURIComponent(branch)}`;
  try {
    const res = await fetchGitHubJson(apiPath, token);
    if (Array.isArray(res)) {
      return normalizeDirItems(res);
    }
  } catch {}

  const htmlUrl = encSub
    ? `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(branch)}/${encSub}`
    : `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(branch)}`;
  const html = await fetchGitHubText(htmlUrl);
  const route = parseCodeViewTreeFromHtml(html);
  return normalizeDirItems(route?.tree?.items || []);
}

async function fetchRepoReleasesList(owner, repo, token = '') {
  try {
    const list = await fetchGitHubJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=15`,
      token
    );
    if (Array.isArray(list)) {
      return list
        .filter(r => !r.draft && r.tag_name)
        .map(r => ({
          tag: r.tag_name,
          name: r.name || r.tag_name,
          prerelease: Boolean(r.prerelease),
          assetCount: Array.isArray(r.assets) ? r.assets.length : 0,
        }));
    }
  } catch {}

  try {
    const html = await fetchGitHubText(`https://github.com/${owner}/${repo}/releases`);
    const re = new RegExp(`href="/${owner}/${repo}/releases/tag/([^"]+)"`, 'gi');
    const seen = new Set();
    const out = [];
    let m;
    while ((m = re.exec(html)) !== null && out.length < 15) {
      const tag = safeDecodeSeg(decodeHtmlEntities(m[1]));
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      out.push({ tag, name: tag, prerelease: /beta|rc|alpha/i.test(tag), assetCount: 0 });
    }
    return out;
  } catch {
    return [];
  }
}

function parseHumanSizeToBytes(str) {
  const m = String(str || '').trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*(bytes?|b|kb|mb|gb)$/i);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'gb') return Math.round(val * 1024 * 1024 * 1024);
  if (unit === 'mb') return Math.round(val * 1024 * 1024);
  if (unit === 'kb') return Math.round(val * 1024);
  return Math.round(val);
}

/** Resolve ref (which might contain slashes, e.g. feat/v2) + subpath inside a repo. */
async function resolveTreeRefAndSubpath(owner, repo, refAndPath, token = '') {
  const segs = String(refAndPath || '').split('/').filter(Boolean);
  if (!segs.length) return { ref: 'main', subpath: '' };
  if (segs.length === 1) return { ref: safeDecodeSeg(segs[0]), subpath: '' };

  // Try matching exact branch names via API first, fallback to HTML codeViewTreeRoute (rate-limit free!)
  try {
    const branches = await fetchGitHubJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`,
      token
    );
    if (Array.isArray(branches)) {
      const decodedFull = segs.map(safeDecodeSeg).join('/');
      const sorted = branches.map(b => b.name).filter(Boolean).sort((a, b) => b.length - a.length);
      for (const bName of sorted) {
        if (decodedFull === bName) return { ref: bName, subpath: '' };
        if (decodedFull.startsWith(`${bName}/`)) {
          return { ref: bName, subpath: decodedFull.slice(bName.length + 1) };
        }
      }
    }
  } catch {
    try {
      const html = await fetchGitHubText(`https://github.com/${owner}/${repo}/tree/${refAndPath}`);
      const route = parseCodeViewTreeFromHtml(html);
      if (route?.refInfo?.name) {
        return { ref: route.refInfo.name, subpath: route.path || '' };
      }
    } catch {}
  }

  return {
    ref: safeDecodeSeg(segs[0]),
    subpath: segs.slice(1).map(safeDecodeSeg).join('/'),
  };
}

function parseGitLfsPointer(bytes) {
  if (!bytes || bytes.length > 512) return null;
  const txt = new TextDecoder().decode(bytes);
  if (!txt.startsWith('version https://git-lfs.github.com/spec/v1')) return null;
  const szMatch = txt.match(/\bsize\s+(\d+)/);
  return { size: szMatch ? Number(szMatch[1]) : 0 };
}

async function fetchRawRepoFile(owner, repo, refAndPath, token = '', shouldCancel = null) {
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${refAndPath}`;
  const mediaUrl = `https://media.githubusercontent.com/media/${owner}/${repo}/${refAndPath}`;
  const headers = token ? { Authorization: `token ${token}`, 'User-Agent': GH_UA } : { 'User-Agent': GH_UA };

  const buf = await fetchMediaBuffer(rawUrl, headers, {
    maxBytes: TG_MAX_UPLOAD_BYTES,
    concurrency: 2,
    shouldCancel,
  });

  const lfs = parseGitLfsPointer(buf);
  if (lfs) {
    if (lfs.size > TG_MAX_UPLOAD_BYTES) {
      const err = new Error('FILE_TOO_LARGE');
      err.code = 'FILE_TOO_LARGE';
      err.totalLength = lfs.size;
      err.directUrl = mediaUrl;
      throw err;
    }
    return await fetchMediaBuffer(mediaUrl, headers, {
      maxBytes: TG_MAX_UPLOAD_BYTES,
      knownLength: lfs.size,
      concurrency: 2,
      shouldCancel,
    });
  }
  return buf;
}

export async function resolveReleaseData(owner, repo, tag, token = '') {
  const apiPath =
    tag && tag !== 'latest'
      ? `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tag)}`
      : `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
  try {
    const rel = await fetchGitHubJson(apiPath, token);
    const resolvedTag = rel.tag_name || tag;
    return {
      tag: resolvedTag,
      name: rel.name || resolvedTag,
      htmlUrl: rel.html_url || `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(resolvedTag)}`,
      body: (rel.body || '').trim(),
      zipUrl: rel.zipball_url || `https://codeload.github.com/${owner}/${repo}/zip/refs/tags/${encodeURIComponent(resolvedTag)}`,
      assets: (rel.assets || []).map(a => ({
        name: sanitizeFilename(a.name, 'asset.bin'),
        size: Number(a.size || 0),
        url: a.browser_download_url || a.url,
        contentType: a.content_type || 'application/octet-stream',
      })),
    };
  } catch (err) {
    if (err?.status === 404) {
      throw new Error(`No published release found for ${owner}/${repo}`);
    }
    // Rate-limit fallback: resolve tag from /releases/latest redirect then scrape expanded_assets HTML with sizes
    let resolvedTag = tag;
    if (!resolvedTag || resolvedTag === 'latest') {
      const r = await fetchWithTimeout(
        `https://github.com/${owner}/${repo}/releases/latest`,
        { headers: { 'User-Agent': BROWSER_UA } },
        8000
      );
      const m = (r.url || '').match(/\/releases\/tag\/([^/?#]+)/);
      if (!m) throw new Error(`Could not resolve latest release for ${owner}/${repo}`);
      resolvedTag = safeDecodeSeg(m[1]);
    }
    const assetsHtml = await fetchGitHubText(
      `https://github.com/${owner}/${repo}/releases/expanded_assets/${encodeURIComponent(resolvedTag)}`
    );
    const assets = [];
    const seen = new Set();
    const rowRe = /<li[^>]*class="Box-row[\s\S]*?<\/li>/gi;
    const hrefRe = new RegExp(`href="(/${owner}/${repo}/releases/download/[^"]+)"`, 'i');
    let rowMatch;
    while ((rowMatch = rowRe.exec(assetsHtml)) !== null) {
      const blk = rowMatch[0];
      const hm = blk.match(hrefRe);
      if (!hm) continue;
      const href = `https://github.com${decodeHtmlEntities(hm[1])}`;
      if (seen.has(href)) continue;
      seen.add(href);
      const sm = blk.match(/>\s*([0-9]+(?:\.[0-9]+)?\s*(?:Bytes?|B|KB|MB|GB))\s*<\/span>/i);
      const fname = sanitizeFilename(safeDecodeSeg(href.split('/').pop()), 'asset.bin');
      assets.push({
        name: fname,
        size: sm ? parseHumanSizeToBytes(sm[1]) : 0,
        url: href,
        contentType: mimeFromFilename(fname),
      });
    }
    return {
      tag: resolvedTag,
      name: resolvedTag,
      htmlUrl: `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(resolvedTag)}`,
      body: '',
      zipUrl: `https://codeload.github.com/${owner}/${repo}/zip/refs/tags/${encodeURIComponent(resolvedTag)}`,
      assets,
    };
  }
}

async function resolveGistData(gistId, token = '') {
  try {
    const data = await fetchGitHubJson(`/gists/${encodeURIComponent(gistId)}`, token);
    const files = Object.values(data.files || {}).map(f => ({
      name: sanitizeFilename(f.filename, 'file.txt'),
      rawUrl: f.raw_url,
      size: Number(f.size || 0),
      content: typeof f.content === 'string' && !f.truncated ? f.content : null,
      type: f.type || mimeFromFilename(f.filename),
    }));
    return {
      gistId,
      owner: data.owner?.login || '',
      description: data.description || '',
      htmlUrl: data.html_url || `https://gist.github.com/${gistId}`,
      files,
    };
  } catch {
    const html = await fetchGitHubText(`https://gist.github.com/${gistId}`);
    const files = [];
    const seen = new Set();
    const re = new RegExp(`href="(/[^/]+/${gistId}/raw/[^"]+)"`, 'gi');
    let m;
    while ((m = re.exec(html)) !== null) {
      const rawUrl = `https://gist.githubusercontent.com${decodeHtmlEntities(m[1])}`;
      if (seen.has(rawUrl)) continue;
      seen.add(rawUrl);
      const name = sanitizeFilename(safeDecodeSeg(rawUrl.split('/').pop()), `file_${files.length + 1}.txt`);
      files.push({ name, rawUrl, size: 0, content: null, type: mimeFromFilename(name) });
    }
    if (!files.length) throw new Error('Gist not found or contains no downloadable files');
    return {
      gistId,
      owner: '',
      description: '',
      htmlUrl: `https://gist.github.com/${gistId}`,
      files,
    };
  }
}

function makeDirectLinkKeyboard(downloadUrl, label = '⬇️ Direct Download') {
  if (!downloadUrl) return undefined;
  return { inline_keyboard: [[{ text: label, url: downloadUrl }]] };
}

export function buildRepoHomeView(repoRef, repoRefId) {
  const rels = repoRef.releases || [];
  const latestRel = rels[0] || null;
  const relLine = latestRel
    ? `🏷 Latest Release: <code>${escapeHtml(latestRel.tag)}</code> (${rels.length}${rels.length >= 15 ? '+' : ''} releases)`
    : '';
  const caption = `${buildRepoCaption(repoRef, relLine)}\n\n<b>Choose what to download:</b>`;

  const rows = [];
  const row1 = [{ text: `📦 Source Code (${repoRef.branch}.zip)`, callback_data: `gh|s|${repoRefId}` }];
  if (rels.length) {
    row1.push({ text: `🏷 Releases (${rels.length}${rels.length >= 15 ? '+' : ''})`, callback_data: `gh|rl|${repoRefId}|0` });
  }
  rows.push(row1);

  const row2 = [{ text: '📂 Browse Files', callback_data: `gh|ls|${repoRefId}|0` }];
  if (repoRef.readmePath) {
    const rName = repoRef.readmePath.split('/').pop() || 'README.md';
    row2.push({ text: `📄 ${rName}`, callback_data: `gh|rf|${repoRefId}` });
  }
  rows.push(row2);

  if (latestRel) {
    rows.push([{ text: `⚡ Latest Release (${latestRel.tag})`, callback_data: `gh|rv|${repoRefId}|0` }]);
  }

  return { caption, inlineKeyboard: rows };
}

export function buildReleasesListView(repoRef, repoRefId, page = 0) {
  const rels = repoRef.releases || [];
  const perPage = 6;
  const totalPages = Math.max(1, Math.ceil(rels.length / perPage));
  const curPage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = rels.slice(curPage * perPage, (curPage + 1) * perPage);

  const rows = slice.map((r, idx) => {
    const absIdx = curPage * perPage + idx;
    const badge = absIdx === 0 ? ' (Latest)' : r.prerelease ? ' (Pre)' : '';
    return [{ text: `🏷 ${r.tag}${badge}`, callback_data: `gh|rv|${repoRefId}|${absIdx}` }];
  });

  const nav = [];
  if (curPage > 0) nav.push({ text: '◀️ Prev', callback_data: `gh|rl|${repoRefId}|${curPage - 1}` });
  nav.push({ text: '⬅️ Repo Menu', callback_data: `gh|home|${repoRefId}` });
  if (curPage + 1 < totalPages) nav.push({ text: 'Next ▶️', callback_data: `gh|rl|${repoRefId}|${curPage + 1}` });
  rows.push(nav);

  return {
    caption:
      `🏷 <b><a href="${repoRef.htmlUrl}/releases">${escapeHtml(repoRef.fullName)} — Releases</a></b>\n` +
      `Page ${curPage + 1}/${totalPages} • Select a release to view & download its files:`,
    inlineKeyboard: rows,
  };
}

export function buildReleaseAssetsView(relRef, relRefId, page = 0) {
  const assets = relRef.assets || [];
  const perPage = 7;
  const totalPages = Math.max(1, Math.ceil(assets.length / perPage));
  const curPage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = assets.slice(curPage * perPage, (curPage + 1) * perPage);

  const rows = slice.map((a, idx) => {
    const absIdx = curPage * perPage + idx;
    const sz = a.size ? ` (${formatBytes(a.size)})` : '';
    const icon = a.size > TG_MAX_UPLOAD_BYTES ? '🔗' : '📎';
    return [{ text: `${icon} ${a.name.slice(0, 34)}${sz}`, callback_data: `gh|a|${relRefId}|${absIdx}` }];
  });
  rows.push([{ text: `📦 Source Code (${relRef.tag}.zip)`, callback_data: `gh|s|${relRefId}` }]);

  const nav = [];
  if (curPage > 0) nav.push({ text: '◀️ Prev', callback_data: `gh|rp|${relRefId}|${curPage - 1}` });
  if (relRef.parentRefId) nav.push({ text: '⬅️ Releases', callback_data: `gh|rl|${relRef.parentRefId}|0` });
  if (curPage + 1 < totalPages) nav.push({ text: 'Next ▶️', callback_data: `gh|rp|${relRefId}|${curPage + 1}` });
  if (nav.length) rows.push(nav);

  const notes = relRef.body ? `\n\n${escapeHtml(relRef.body.slice(0, 400))}` : '';
  const pageBadge = totalPages > 1 ? ` (Page ${curPage + 1}/${totalPages})` : '';
  return {
    caption:
      `🏷 <b><a href="${relRef.htmlUrl}">${escapeHtml(relRef.owner)}/${escapeHtml(relRef.repo)} — ${escapeHtml(relRef.name)}</a></b>${pageBadge}${notes}\n\n` +
      `<b>Select asset or source to download:</b>`,
    inlineKeyboard: rows,
  };
}

export function buildDirBrowserView(dirRef, dirRefId, page = 0) {
  const items = dirRef.items || [];
  const perPage = 8;
  const totalPages = Math.max(1, Math.ceil(items.length / perPage));
  const curPage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = items.slice(curPage * perPage, (curPage + 1) * perPage);

  const rows = [];
  if (dirRef.subpath) {
    const folderName = dirRef.subpath.split('/').filter(Boolean).pop() || dirRef.repo;
    rows.push([{ text: `📦 Download ${folderName}.zip`, callback_data: `gh|dz|${dirRefId}` }]);
  }

  for (let i = 0; i < slice.length; i++) {
    const it = slice[i];
    const absIdx = curPage * perPage + i;
    const icon = it.isDir ? '📁' : '📄';
    const cb = it.isDir ? `gh|d|${dirRefId}|${absIdx}` : `gh|f|${dirRefId}|${absIdx}`;
    const sz = !it.isDir && it.size ? ` (${formatBytes(it.size)})` : '';
    rows.push([{ text: `${icon} ${it.name.slice(0, 34)}${it.isDir ? '/' : sz}`, callback_data: cb }]);
  }

  const nav = [];
  if (curPage > 0) nav.push({ text: '◀️ Prev', callback_data: `gh|ls|${dirRefId}|${curPage - 1}` });
  if (dirRef.parentDirRefId) {
    nav.push({ text: '⬆️ Up', callback_data: `gh|ls|${dirRef.parentDirRefId}|0` });
  }
  nav.push({ text: '🏠 Repo Menu', callback_data: `gh|home|${dirRef.repoRefId}` });
  if (curPage + 1 < totalPages) nav.push({ text: 'Next ▶️', callback_data: `gh|ls|${dirRefId}|${curPage + 1}` });
  rows.push(nav);

  const pathLabel = dirRef.subpath ? `/${escapeHtml(dirRef.subpath)}` : '/';
  const pageBadge = totalPages > 1 ? ` • Page ${curPage + 1}/${totalPages}` : '';
  return {
    caption:
      `📂 <b><a href="${dirRef.htmlUrl}">${escapeHtml(dirRef.owner)}/${escapeHtml(dirRef.repo)}</a></b>\n` +
      `Path: <code>${pathLabel}</code> • 🌿 <code>${escapeHtml(dirRef.branch)}</code>${pageBadge}\n\n` +
      `<i>Tap any folder to open or any file to download it:</i>`,
    inlineKeyboard: rows,
  };
}

async function sendArchiveWithFallback({
  chatId,
  archiveUrls,
  fallbackApiUrl = '',
  token = '',
  filename,
  caption,
  cacheUrl,
  cacheFormatId = '',
  replyToMsgId = null,
  statusMsgId = null,
  shouldCancel = null,
}) {
  const headers = token ? { Authorization: `Bearer ${token}`, 'User-Agent': GH_UA } : { 'User-Agent': GH_UA };
  let buf = null;
  let lastErr = null;
  const candidates = [...archiveUrls.filter(Boolean)];
  if (fallbackApiUrl && token) candidates.push(fallbackApiUrl);

  for (const url of candidates) {
    try {
      buf = await fetchMediaBuffer(url, headers, {
        maxBytes: MAX_CODELOAD_BYTES,
        concurrency: 2,
        shouldCancel,
      });
      if (buf?.length) break;
    } catch (err) {
      if (
        err?.code === 'CANCELLED' ||
        err?.code === 'FILE_TOO_LARGE' ||
        err?.code === 'STREAM_TOO_LARGE' ||
        /too large/i.test(String(err?.message || ''))
      ) {
        err.directUrl = url;
        throw err;
      }
      lastErr = err;
    }
  }

  if (!buf?.length) {
    throw lastErr || new Error('Could not download GitHub repository archive');
  }

  const sent = await sendBufferAsDocument(chatId, buf, {
    caption,
    replyToMsgId,
    filename: sanitizeZipFilename(filename),
    mimeType: 'application/zip',
    cacheUrl,
    cacheFormatId,
  });
  if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
  return sent;
}

/**
 * Stage 1 ('resolve'): Classify GitHub URL, fetch lightweight metadata, and either
 * present an interactive menu (repos / releases / commits) or return a ready payload for direct download.
 */
export async function resolveGitHubTaskPayload(rawUrl) {
  const parsed = parseGitHubUrl(rawUrl);
  if (!parsed) throw new Error('Invalid or unsupported GitHub link');
  const token = await getSavedGitHubToken();

  if (parsed.kind === 'raw_file') {
    return {
      mode: 'deliver',
      deliverKind: 'file',
      url: parsed.rawUrl,
      filename: parsed.filename,
      mimeType: mimeFromFilename(parsed.filename),
      caption: parsed.owner && parsed.repo
        ? `📄 <b>${escapeHtml(parsed.filename)}</b>\n📦 <a href="https://github.com/${parsed.owner}/${parsed.repo}">${escapeHtml(parsed.owner)}/${escapeHtml(parsed.repo)}</a>`
        : `📄 <b><a href="${parsed.rawUrl}">${escapeHtml(parsed.filename)}</a></b>`,
    };
  }

  if (parsed.kind === 'archive') {
    return {
      mode: 'deliver',
      deliverKind: 'archive',
      archiveUrls: [parsed.archiveUrl],
      filename: parsed.filename,
      caption: parsed.owner && parsed.repo
        ? `📦 <b><a href="${parsed.pageUrl || parsed.archiveUrl}">${escapeHtml(parsed.owner)}/${escapeHtml(parsed.repo)}</a></b>\n📎 <code>${escapeHtml(parsed.filename)}</code>`
        : `📦 <b><a href="${parsed.archiveUrl}">${escapeHtml(parsed.filename)}</a></b>`,
    };
  }

  if (parsed.kind === 'release_asset') {
    return {
      mode: 'deliver',
      deliverKind: 'file',
      url: parsed.downloadUrl,
      filename: parsed.filename,
      mimeType: mimeFromFilename(parsed.filename),
      caption: `🏷 <b><a href="${parsed.pageUrl}/releases/tag/${encodeURIComponent(parsed.tag)}">${escapeHtml(parsed.owner)}/${escapeHtml(parsed.repo)} (${escapeHtml(parsed.tag)})</a></b>\n📎 <code>${escapeHtml(parsed.filename)}</code>`,
    };
  }

  if (parsed.kind === 'blob') {
    const segs = parsed.refAndPath.split('/').filter(Boolean);
    const filename = sanitizeFilename(safeDecodeSeg(segs[segs.length - 1] || 'file'), 'file');
    const pathPreview = safeDecodeSeg(segs.slice(1).join('/') || filename);
    return {
      mode: 'deliver',
      deliverKind: 'blob',
      owner: parsed.owner,
      repo: parsed.repo,
      refAndPath: parsed.refAndPath,
      filename,
      mimeType: mimeFromFilename(filename),
      caption: `📄 <b><a href="${rawUrl}">${escapeHtml(pathPreview)}</a></b>\n📦 <a href="${parsed.pageUrl}">${escapeHtml(parsed.owner)}/${escapeHtml(parsed.repo)}</a>`,
    };
  }

  if (parsed.kind === 'gist') {
    const gist = await resolveGistData(parsed.gistId, token);
    const desc = gist.description ? `\n\n${escapeHtml(gist.description.slice(0, 500))}` : '';
    const countLabel = gist.files.length > 1 ? ` (${gist.files.length} files)` : `: <code>${escapeHtml(gist.files[0]?.name || '')}</code>`;
    return {
      mode: 'deliver',
      deliverKind: 'gist',
      gist,
      caption: `📝 <b><a href="${gist.htmlUrl}">GitHub Gist</a></b>${countLabel}${desc}`,
    };
  }

  if (parsed.kind === 'release') {
    const rel = await resolveReleaseData(parsed.owner, parsed.repo, parsed.tag, token);
    if (!rel.assets.length) {
      return {
        mode: 'deliver',
        deliverKind: 'archive',
        archiveUrls: [
          rel.zipUrl,
          `https://codeload.github.com/${parsed.owner}/${parsed.repo}/zip/refs/tags/${encodeURIComponent(rel.tag)}`,
        ],
        filename: `${parsed.repo}-${rel.tag}.zip`,
        caption: `🏷 <b><a href="${rel.htmlUrl}">${escapeHtml(parsed.owner)}/${escapeHtml(parsed.repo)} — ${escapeHtml(rel.name)}</a></b>\n📦 Source Code (.zip)`,
      };
    }

    const refData = {
      type: 'release',
      owner: parsed.owner,
      repo: parsed.repo,
      tag: rel.tag,
      name: rel.name,
      htmlUrl: rel.htmlUrl,
      zipUrl: rel.zipUrl,
      body: rel.body,
      assets: rel.assets.slice(0, 40),
    };
    const refId = await storeMediaRef(refData, 'gh');
    return {
      mode: 'menu',
      ...buildReleaseAssetsView(refData, refId, 0),
    };
  }

  if (parsed.kind === 'commit') {
    const shortSha = parsed.sha.slice(0, 7);
    const refData = {
      owner: parsed.owner,
      repo: parsed.repo,
      sha: parsed.sha,
      htmlUrl: `${parsed.pageUrl}/commit/${parsed.sha}`,
      patchUrl: `https://github.com/${parsed.owner}/${parsed.repo}/commit/${parsed.sha}.patch`,
      zipUrl: `https://codeload.github.com/${parsed.owner}/${parsed.repo}/zip/${parsed.sha}`,
    };
    const refId = await storeMediaRef(refData, 'gh');
    return {
      mode: 'menu',
      caption: `🔖 <b><a href="${refData.htmlUrl}">${escapeHtml(parsed.owner)}/${escapeHtml(parsed.repo)} @ ${shortSha}</a></b>\n\n<b>Select format:</b>`,
      inlineKeyboard: [
        [
          { text: `📄 Patch (.patch)`, callback_data: `gh|p|${refId}` },
          { text: `📦 Source (${shortSha}.zip)`, callback_data: `gh|s|${refId}` },
        ],
      ],
    };
  }

  let repoBranchOverride = null;
  if (parsed.kind === 'tree') {
    const { ref, subpath } = await resolveTreeRefAndSubpath(parsed.owner, parsed.repo, parsed.refAndPath, token);
    if (subpath) {
      const folderName = sanitizeFilename(subpath.split('/').filter(Boolean).pop() || parsed.repo, parsed.repo);
      return {
        mode: 'deliver',
        deliverKind: 'subfolder',
        owner: parsed.owner,
        repo: parsed.repo,
        ref,
        subpath: subpath.replace(/\/+$/, ''),
        filename: `${folderName}.zip`,
        fallbackZipUrl: `https://codeload.github.com/${parsed.owner}/${parsed.repo}/zip/${encodeURIComponent(ref)}`,
        caption: `📁 <b><a href="${rawUrl}">${escapeHtml(parsed.owner)}/${escapeHtml(parsed.repo)}/${escapeHtml(subpath)}</a></b>\n🌿 <code>${escapeHtml(ref)}</code>`,
      };
    }
    repoBranchOverride = ref;
  }

  // parsed.kind === 'repo' (or branch root '/tree/<branch>'): scan repo + releases + root files and show menu!
  const [repoInfo, releases] = await Promise.all([
    fetchRepoMetadata(parsed.owner, parsed.repo, token),
    fetchRepoReleasesList(parsed.owner, parsed.repo, token),
  ]);
  const branch = repoBranchOverride || repoInfo.branch || 'main';
  const rootItems =
    (!repoBranchOverride && repoInfo.rootItems) ||
    (await fetchDirectoryItems(parsed.owner, parsed.repo, branch, '', token).catch(() => []));
  const readmeItem = rootItems.find(it => !it.isDir && /^readme(?:\.[a-z0-9]+)?$/i.test(it.name)) || null;

  const zipUrl = `https://codeload.github.com/${parsed.owner}/${parsed.repo}/zip/refs/heads/${encodeURIComponent(branch)}`;
  const repoRef = {
    type: 'repo',
    owner: parsed.owner,
    repo: parsed.repo,
    fullName: repoInfo.fullName || `${parsed.owner}/${parsed.repo}`,
    htmlUrl: repoInfo.htmlUrl || `https://github.com/${parsed.owner}/${parsed.repo}`,
    branch,
    stars: repoInfo.stars || 0,
    language: repoInfo.language || '',
    description: repoInfo.description || '',
    readmePath: readmeItem?.path || null,
    zipUrl,
    archiveUrls: [
      zipUrl,
      ...(branch === 'main' ? [`https://codeload.github.com/${parsed.owner}/${parsed.repo}/zip/refs/heads/master`] : []),
    ],
    fallbackApiUrl: `${GH_API_BASE}/repos/${parsed.owner}/${parsed.repo}/zipball/${encodeURIComponent(branch)}`,
    releases,
    items: rootItems,
    subpath: '',
  };
  const repoRefId = await storeMediaRef(repoRef, 'gh');
  repoRef.repoRefId = repoRefId;

  return {
    mode: 'menu',
    ...buildRepoHomeView(repoRef, repoRefId),
  };
}

/**
 * Stage 2 ('deliver'): Download files / pack folder ZIPs / upload via sendBufferAsDocument.
 */
export async function deliverGitHubTaskPayload({
  chatId,
  canonicalUrl,
  cacheFormatId = '',
  payload,
  statusMsgId = null,
  replyToMsgId = null,
  shouldCancel = null,
  cancelMarkup = undefined,
}) {
  const token = await getSavedGitHubToken();
  const kind = payload?.deliverKind;

  try {
    if (kind === 'file') {
      if (statusMsgId) {
        await safeEditMessage(
          chatId,
          statusMsgId,
          `📥 <b>Downloading <code>${escapeHtml(payload.filename)}</code>...</b>`,
          cancelMarkup
        );
      }
      const headers = token ? { Authorization: `token ${token}`, 'User-Agent': GH_UA } : { 'User-Agent': GH_UA };
      const buf = await fetchMediaBuffer(payload.url, headers, {
        maxBytes: TG_MAX_UPLOAD_BYTES,
        concurrency: 2,
        shouldCancel,
      });
      const sent = await sendBufferAsDocument(chatId, buf, {
        caption: payload.caption || '',
        replyToMsgId,
        filename: payload.filename,
        mimeType: payload.mimeType || mimeFromFilename(payload.filename),
        cacheUrl: canonicalUrl,
        cacheFormatId,
      });
      if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
      return sent;
    }

    if (kind === 'blob') {
      if (statusMsgId) {
        await safeEditMessage(
          chatId,
          statusMsgId,
          `📥 <b>Downloading <code>${escapeHtml(payload.filename)}</code>...</b>`,
          cancelMarkup
        );
      }
      const buf = await fetchRawRepoFile(payload.owner, payload.repo, payload.refAndPath, token, shouldCancel);
      const sent = await sendBufferAsDocument(chatId, buf, {
        caption: payload.caption || '',
        replyToMsgId,
        filename: payload.filename,
        mimeType: payload.mimeType || mimeFromFilename(payload.filename),
        cacheUrl: canonicalUrl,
        cacheFormatId,
      });
      if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
      return sent;
    }

    if (kind === 'archive') {
      if (statusMsgId) {
        await safeEditMessage(
          chatId,
          statusMsgId,
          `📥 <b>Downloading source archive (<code>${escapeHtml(payload.filename)}</code>)...</b>`,
          cancelMarkup
        );
      }
      return await sendArchiveWithFallback({
        chatId,
        archiveUrls: payload.archiveUrls || [],
        fallbackApiUrl: payload.fallbackApiUrl || '',
        token,
        filename: payload.filename,
        caption: payload.caption || '',
        cacheUrl: canonicalUrl,
        cacheFormatId,
        replyToMsgId,
        statusMsgId,
        shouldCancel,
      });
    }

    if (kind === 'gist') {
      const files = payload.gist?.files || [];
      if (!files.length) throw new Error('Gist contains no files');
      if (statusMsgId) {
        await safeEditMessage(
          chatId,
          statusMsgId,
          `📥 <b>Downloading Gist (${files.length} file${files.length > 1 ? 's' : ''})...</b>`,
          cancelMarkup
        );
      }
      const headers = token ? { Authorization: `token ${token}`, 'User-Agent': GH_UA } : { 'User-Agent': GH_UA };
      if (files.length === 1) {
        const f = files[0];
        const buf =
          typeof f.content === 'string'
            ? new TextEncoder().encode(f.content)
            : await fetchMediaBuffer(f.rawUrl, headers, { maxBytes: MAX_SUBFOLDER_BYTES, concurrency: 1, shouldCancel });
        const sent = await sendBufferAsDocument(chatId, buf, {
          caption: payload.caption || '',
          replyToMsgId,
          filename: f.name,
          mimeType: f.type || mimeFromFilename(f.name),
          cacheUrl: canonicalUrl,
          cacheFormatId,
        });
        if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
        return sent;
      }

      const enc = new TextEncoder();
      const loaded = await mapWithConcurrency(files.slice(0, 60), 4, async f => {
        if (shouldCancel && (await shouldCancel())) throw new Error('CANCELLED_BY_USER');
        const data =
          typeof f.content === 'string'
            ? enc.encode(f.content)
            : await fetchMediaBuffer(f.rawUrl, headers, { maxBytes: 10 * 1024 * 1024, concurrency: 1, shouldCancel });
        return { path: f.name, data };
      });
      const zipBuf = buildStoreZip(loaded);
      const sent = await sendBufferAsDocument(chatId, zipBuf, {
        caption: payload.caption || '',
        replyToMsgId,
        filename: `gist-${payload.gist.gistId.slice(0, 12)}.zip`,
        mimeType: 'application/zip',
        cacheUrl: canonicalUrl,
        cacheFormatId,
      });
      if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
      return sent;
    }

    if (kind === 'subfolder') {
      const { owner, repo, ref, subpath, filename } = payload;
      if (statusMsgId) {
        await safeEditMessage(
          chatId,
          statusMsgId,
          `📁 <b>Listing files in <code>${escapeHtml(subpath)}</code>...</b>`,
          cancelMarkup
        );
      }

      const prefix = `${subpath}/`;
      let matching = [];
      try {
        const treeData = await fetchGitHubJson(
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
          token
        );
        matching = (treeData.tree || []).filter(
          item => item.type === 'blob' && item.path && item.path.startsWith(prefix)
        );
      } catch {
        // Rate-limit fallback: BFS traverse GitHub HTML tree pages (codeViewTreeRoute)
        const dirQueue = [subpath];
        const visitedDirs = new Set();
        while (dirQueue.length && visitedDirs.size < 25 && matching.length <= MAX_SUBFOLDER_FILES) {
          const curDir = dirQueue.shift();
          if (visitedDirs.has(curDir)) continue;
          visitedDirs.add(curDir);
          const encDir = curDir.split('/').map(s => encodeURIComponent(s)).join('/');
          const treeUrl = `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(ref)}/${encDir}`;
          const html = await fetchGitHubText(treeUrl);
          const route = parseCodeViewTreeFromHtml(html);
          const items = route?.tree?.items || [];
          for (const it of items) {
            if (!it?.path) continue;
            if (it.contentType === 'directory') {
              dirQueue.push(it.path);
            } else if (it.contentType === 'file') {
              matching.push({ path: it.path, size: 0 });
              if (matching.length > MAX_SUBFOLDER_FILES) break;
            }
          }
        }
      }
      if (!matching.length) {
        throw new Error(`No files found under ${subpath}`);
      }
      const totalUncompressed = matching.reduce((acc, it) => acc + Number(it.size || 0), 0);
      if (matching.length > MAX_SUBFOLDER_FILES || totalUncompressed > MAX_SUBFOLDER_BYTES) {
        const err = new Error('SUBFOLDER_TOO_LARGE');
        err.code = 'FILE_TOO_LARGE';
        err.totalLength = totalUncompressed;
        err.fileCount = matching.length;
        err.directUrl = payload.fallbackZipUrl;
        throw err;
      }

      if (statusMsgId) {
        await safeEditMessage(
          chatId,
          statusMsgId,
          `📥 <b>Packing ${matching.length} files into <code>${escapeHtml(filename)}</code>...</b>`,
          cancelMarkup
        );
      }

      const rootFolder = filename.replace(/\.zip$/i, '');
      const rawHeaders = token ? { Authorization: `token ${token}`, 'User-Agent': GH_UA } : { 'User-Agent': GH_UA };
      let downloadedBytes = 0;
      const entries = await mapWithConcurrency(matching, 4, async item => {
        if (shouldCancel && (await shouldCancel())) throw new Error('CANCELLED_BY_USER');
        const encodedPath = item.path.split('/').map(s => encodeURIComponent(s)).join('/');
        const fileUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${encodedPath}`;
        const bytes = await fetchMediaBuffer(fileUrl, rawHeaders, {
          maxBytes: 15 * 1024 * 1024,
          concurrency: 1,
          shouldCancel,
        });
        downloadedBytes += bytes.length;
        if (downloadedBytes > MAX_SUBFOLDER_BYTES) {
          const err = new Error('SUBFOLDER_TOO_LARGE');
          err.code = 'FILE_TOO_LARGE';
          err.totalLength = downloadedBytes;
          err.fileCount = matching.length;
          err.directUrl = payload.fallbackZipUrl;
          throw err;
        }
        const relPath = item.path.slice(prefix.length);
        return { path: `${rootFolder}/${relPath}`, data: bytes };
      });

      const zipBuf = buildStoreZip(entries);
      if (zipBuf.length > TG_MAX_UPLOAD_BYTES) {
        const err = new Error('FILE_TOO_LARGE');
        err.code = 'FILE_TOO_LARGE';
        err.totalLength = zipBuf.length;
        err.directUrl = payload.fallbackZipUrl;
        throw err;
      }

      const sent = await sendBufferAsDocument(chatId, zipBuf, {
        caption: `${payload.caption || ''}\n📄 Files: ${entries.length} (${formatBytes(zipBuf.length)})`,
        replyToMsgId,
        filename: sanitizeZipFilename(filename),
        mimeType: 'application/zip',
        cacheUrl: canonicalUrl,
        cacheFormatId,
      });
      if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
      return sent;
    }

    throw new Error('Unknown GitHub delivery mode');
  } catch (err) {
    if (
      err?.code === 'FILE_TOO_LARGE' ||
      err?.code === 'STREAM_TOO_LARGE' ||
      /too large|SUBFOLDER_TOO_LARGE/i.test(String(err?.message || ''))
    ) {
      const sizeText = err.totalLength ? ` (${formatBytes(err.totalLength)})` : '';
      const countText = err.fileCount ? ` — ${err.fileCount} files` : '';
      const dlUrl = err.directUrl || payload.url || payload.archiveUrls?.[0] || payload.fallbackZipUrl;
      const tip =
        kind === 'subfolder'
          ? 'Tip: Send a direct file link (<code>/blob/...</code>) inside this folder.'
          : 'Tip: Send a specific file (<code>/blob/...</code>) or subfolder (<code>/tree/.../folder</code>) link for direct upload.';
      const msgHtml =
        `⚠️ <b>GitHub file/archive exceeds bot direct upload limit${sizeText}${countText}.</b>\n\n` +
        `${tip}`;
      const kb = makeDirectLinkKeyboard(dlUrl, '⬇️ Download Direct (.zip / File)');
      if (statusMsgId) {
        await tgCall('editMessageText', {
          chat_id: chatId,
          message_id: statusMsgId,
          text: msgHtml,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...(kb ? { reply_markup: kb } : {}),
        }).catch(() => {});
      } else {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: msgHtml,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...(kb ? { reply_markup: kb } : {}),
          ...(replyToMsgId ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true } : {}),
        }).catch(() => {});
      }
      return { tooLarge: true };
    }
    throw err;
  }
}
