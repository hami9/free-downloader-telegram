import { Readable } from 'node:stream';

const ALLOWED_HOSTS = /(?:^|\.)(?:googlevideo\.com|youtube\.com|ytimg\.com)$/i;

export default async function handler(req, res) {
  if (process.env.RESOLVER_TOKEN && req.headers['x-resolver-token'] !== process.env.RESOLVER_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const rawUrl = String(req.query?.u || '').trim();
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return res.status(400).json({ error: 'invalid url' });
  }
  if (!/^https?:$/.test(parsed.protocol) || !ALLOWED_HOSTS.test(parsed.hostname)) {
    return res.status(403).json({ error: 'host not allowed' });
  }

  const fwdHeaders = {};
  if (req.headers.range) fwdHeaders.Range = req.headers.range;
  if (req.headers['user-agent']) fwdHeaders['User-Agent'] = req.headers['user-agent'];

  try {
    const upstream = await fetch(parsed.href, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: fwdHeaders,
      signal: AbortSignal.timeout(25000),
    });

    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (req.method === 'HEAD' || !upstream.body) {
      return res.end();
    }
    await new Promise((resolve, reject) => {
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', reject);
      res.on('finish', resolve);
      res.on('error', reject);
      nodeStream.pipe(res);
    });
  } catch (e) {
    if (!res.headersSent) {
      return res.status(502).json({ error: String(e?.message || e) });
    }
    try {
      res.end();
    } catch {}
  }
}
