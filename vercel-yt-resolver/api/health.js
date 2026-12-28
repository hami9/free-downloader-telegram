export default async function handler(req, res) {
  return res.status(200).json({
    ok: true,
    service: 'yt-resolver',
    hasCookieEnv: Boolean(process.env.YT_COOKIE),
    hasTokenEnv: Boolean(process.env.RESOLVER_TOKEN),
  });
}
