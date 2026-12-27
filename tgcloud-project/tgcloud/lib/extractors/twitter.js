import { fetchAndRemuxHlsToMp4 } from '../hls.js';
import { mapWithConcurrency, probeRemoteMedia } from '../http.js';
import { sendSlidesAndCache } from '../delivery.js';
import {
  TG_MAX_UPLOAD_BYTES,
  USER_AGENT,
  cancelKeyboard,
  cleanupDownloadTask,
  createDownloadTask,
  escapeHtml,
  fetchWithRetry,
  isTaskCancelled,
  linkifyPlatformMentions,
  safeEditMessage,
  sendOrEditStatusError,
  shouldSendStatusMessage,
  tgCall,
} from './common.js';

export function upgradeTwitterPhotoUrl(rawUrl) {
  if (!rawUrl || !/pbs\.twimg\.com\/media\//i.test(rawUrl)) return rawUrl;
  const qIdx = rawUrl.indexOf('?');
  const base = (qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl).replace(/:(small|medium|large|thumb|orig)$/i, '');
  const query = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '';
  const extMatch = base.match(/\.(jpg|jpeg|png|webp)$/i);
  const parts = query ? query.split('&').filter(p => p && !/^name=/i.test(p)) : [];
  if (extMatch && !parts.some(p => /^format=/i.test(p))) {
    parts.push(`format=${extMatch[1].toLowerCase().replace('jpeg', 'jpg')}`);
  }
  parts.push('name=orig');
  return `${base}?${parts.join('&')}`;
}

async function chooseBestMp4Variant(variants, durationSec = 30) {
  const mp4s = (variants || [])
    .filter(v => v.url && (!v.content_type || v.content_type === 'video/mp4'))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  if (!mp4s.length) return null;

  // Probe top 3 bitrate MP4 variants concurrently to save roundtrips
  const maxBits = TG_MAX_UPLOAD_BYTES * 8;
  const topCandidates = mp4s.slice(0, 3);
  const probes = await mapWithConcurrency(topCandidates, 3, v =>
    probeRemoteMedia(v.url, { 'User-Agent': USER_AGENT }).catch(() => null)
  );
  for (let i = 0; i < topCandidates.length; i++) {
    const p = probes[i];
    if (p?.ok && p.contentLength > 0 && p.contentLength <= TG_MAX_UPLOAD_BYTES) {
      return topCandidates[i].url;
    }
    if (topCandidates[i].bitrate && topCandidates[i].bitrate * durationSec <= maxBits && (!p?.contentLength || p.contentLength <= TG_MAX_UPLOAD_BYTES)) {
      return topCandidates[i].url;
    }
  }
  return mp4s[0].url;
}

async function fetchFromFxTwitter(cleanPath) {
  // One attempt only: the caller (a background task) owns retries, so a slow
  // response cannot stack retries inside a single short-lived run.
  const res = await fetchWithRetry(`https://api.fxtwitter.com${cleanPath}`, { headers: { 'User-Agent': USER_AGENT } }, 1);
  if (!res.ok) return null;
  const data = await res.json();
  return data?.tweet || null;
}



/**
 * Resolve an X post to deliverable slides plus caption.
 * FxTwitter is the only live source: VxTwitter answers a Cloudflare
 * challenge and X syndication answers 403 (checked on the platform
 * 2026-12-26), so the old sequential fallbacks only burned the run's
 * wall-clock budget. Throws on a transient fetch failure so the
 * background task can retry; returns { error } for a final answer.
 */
export async function fetchXSlides(url) {
  const pathMatch = url.match(/https?:\/\/(?:www\.|mobile\.|fx|vx)?(?:x\.com|twitter\.com)(\/[^?#\s]+)/i);
  if (!pathMatch) return { error: 'Invalid X link format' };
  const cleanPath = pathMatch[1];

  const tweet = await fetchFromFxTwitter(cleanPath);
  if (!tweet) throw new Error('FxTwitter did not return the post');

  const author = escapeHtml(tweet.author?.name || 'X');
  const screenName = tweet.author?.screen_name;
  const handle = screenName
    ? ` (<a href="https://x.com/${escapeHtml(screenName)}">@${escapeHtml(screenName)}</a>)`
    : '';
  const text = tweet.text ? linkifyPlatformMentions(escapeHtml(tweet.text), 'x') : '';
  const caption = text ? `🐦 <b>${author}${handle}:</b>\n\n${text}` : `🐦 <b>${author}${handle}</b>`;

  const allMedia = tweet.media?.all || [
    ...(tweet.media?.videos || []).map(v => ({ ...v, type: 'video' })),
    ...(tweet.media?.photos || []).map(p => ({ ...p, type: 'photo' })),
  ];

  if (!allMedia.length) {
    return { error: text ? caption.slice(0, 4000) : '❌ No video or media found in this post.' };
  }

  const slides = [];
  for (let i = 0; i < allMedia.length; i++) {
    const m = allMedia[i];
    if (m.type === 'video' || m.type === 'gif') {
      const dur = m.duration || 30;
      let targetUrl = m.url;
      const mp4s = (m.variants || []).filter(
        v => v.url && (!v.content_type || v.content_type === 'video/mp4')
      );
      if (mp4s.length > 1) {
        targetUrl = (await chooseBestMp4Variant(m.variants, dur)) || targetUrl;
      } else if (mp4s.length === 1) {
        targetUrl = mp4s[0].url;
      }
      if ((!targetUrl || /\.m3u8(?:\?|$)/i.test(targetUrl)) && (m.hlsUrl || targetUrl)) {
        slides.push({ type: 'video', hlsUrl: m.hlsUrl || targetUrl, filename: `x_video_${i + 1}.mp4` });
      } else if (targetUrl) {
        slides.push({ type: 'video', url: targetUrl, filename: `x_video_${i + 1}.mp4` });
      }
    } else if (m.url) {
      const origUrl = upgradeTwitterPhotoUrl(m.url);
      const ext = /[?&]format=png|\.png(?:\?|$)/i.test(origUrl) ? 'png' : 'jpg';
      slides.push({ type: 'photo', url: origUrl, filename: `x_photo_${i + 1}.${ext}` });
    }
  }

  if (!slides.length) return { error: '❌ No video or media found in this post.' };
  return { slides, caption };
}

/** Turn hlsUrl slides into byte slides right before delivery. */
export async function materializeXSlides(slides, shouldCancel = null) {
  const out = [];
  for (const slide of slides || []) {
    if (slide.hlsUrl) {
      const remuxed = await fetchAndRemuxHlsToMp4(slide.hlsUrl, { 'User-Agent': USER_AGENT }, {
        maxBytes: TG_MAX_UPLOAD_BYTES - 1024 * 1024,
        shouldCancel,
      });
      out.push({
        type: 'video',
        bytes: remuxed.buffer,
        width: remuxed.width,
        height: remuxed.height,
        duration: remuxed.durationSec,
        filename: slide.filename,
      });
    } else {
      out.push(slide);
    }
  }
  return out;
}

export async function handleX(chatId, url, replyToMsgId = null) {
  const showStatus = shouldSendStatusMessage(chatId);
  const taskToken = showStatus ? await createDownloadTask(chatId) : null;
  const shouldCancel = showStatus && taskToken ? () => isTaskCancelled(chatId, taskToken) : null;

  const statusMsg = showStatus
    ? await tgCall('sendMessage', {
        chat_id: chatId,
        text: '⏳ <b>Fetching X media...</b>',
        parse_mode: 'HTML',
        reply_markup: cancelKeyboard(taskToken),
        ...(replyToMsgId ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true } : {}),
      }).catch(() => null)
    : null;

  try {
    const { slides, caption, error } = await fetchXSlides(url);
    if (error) {
      await sendOrEditStatusError(chatId, statusMsg?.message_id, error, replyToMsgId);
      return;
    }
    await sendSlidesAndCache(
      chatId,
      url,
      await materializeXSlides(slides, shouldCancel),
      caption,
      { 'User-Agent': USER_AGENT },
      replyToMsgId,
      statusMsg?.message_id || null,
      shouldCancel
    );
  } catch (err) {
    if (err?.code === 'CANCELLED' || String(err?.message || '').includes('CANCELLED_BY_USER')) {
      if (statusMsg?.message_id) {
        await safeEditMessage(chatId, statusMsg.message_id, '🛑 <b>Download cancelled.</b>');
      }
      return;
    }
    await sendOrEditStatusError(
      chatId,
      statusMsg?.message_id,
      `❌ Failed to download X media: ${escapeHtml(err?.description || err?.message || 'Error')}`,
      replyToMsgId
    );
  } finally {
    if (taskToken) await cleanupDownloadTask(chatId, taskToken);
  }
}

export const handleTwitter = handleX;
