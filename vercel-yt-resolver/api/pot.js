import { getWebPoMinter } from './resolve.js';

export default async function handler(req, res) {
  const videoId = String(req.query?.videoId || '9sum1uJOQ1o');
  const t0 = Date.now();
  try {
    const minter = await getWebPoMinter();
    const pot = await minter.mintAsWebsafeString(videoId);
    return res.status(200).json({ ok: true, len: pot.length, ms: Date.now() - t0 });
  } catch (e) {
    return res.status(502).json({ ok: false, error: String(e?.message || e), ms: Date.now() - t0 });
  }
}
