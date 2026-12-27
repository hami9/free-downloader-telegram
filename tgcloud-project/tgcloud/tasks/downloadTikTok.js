import { tasks } from 'sdk';
import { sendSlidesAndCache } from '../lib/delivery.js';
import {
  fetchTikTokTikwmSlides,
  fetchTikTokWebSlides,
} from '../lib/extractors/tiktok.js';
import {
  cleanupDownloadTask,
  escapeHtml,
  isTaskCancelled,
  safeEditMessage,
  sendOrEditStatusError,
} from '../lib/extractors/common.js';

/**
 * TikTok downloads run as a background task in short stages, same reason
 * as downloadX: a handler run dies at the platform wall timer (about 3 s
 * measured) when a source is slow. Measured 2026-12-26: the TikTok page
 * answered in about 0.5 s, TikWM alone ran past the wall timer, so the
 * web page is tried first and TikWM is its own stage. A failed stage
 * re-enqueues itself with a delay instead of retrying in the same run.
 */
const MAX_ATTEMPTS = 3;

export async function runDownloadTikTok(input, enqueue = null) {
  const enqueueNext =
    enqueue ||
    ((next, options) => tasks.enqueue('downloadTikTok', next, options));
  const {
    chatId,
    url,
    replyToMsgId = null,
    statusMsgId = null,
    taskToken = null,
    stage = 'fetchWeb',
    attempt = 0,
    extracted = null,
  } = input || {};

  const finish = async () => {
    if (taskToken) await cleanupDownloadTask(chatId, taskToken);
  };

  if (taskToken && (await isTaskCancelled(chatId, taskToken))) {
    if (statusMsgId) {
      await safeEditMessage(chatId, statusMsgId, '🛑 <b>Download cancelled.</b>');
    }
    await finish();
    return { cancelled: true };
  }

  try {
    if (stage === 'fetchWeb' || stage === 'fetchTikwm') {
      const result =
        stage === 'fetchWeb'
          ? await fetchTikTokWebSlides(url).catch(() => null)
          : await fetchTikTokTikwmSlides(url).catch(() => null);
      if (!result?.slides?.length) {
        if (stage === 'fetchWeb') {
          await enqueueNext({ ...input, stage: 'fetchTikwm', attempt: 0 });
          return { queued: 'fetchTikwm' };
        }
        if (attempt + 1 < MAX_ATTEMPTS) {
          await enqueueNext(
            { ...input, stage: 'fetchWeb', attempt: attempt + 1 },
            { delay: 5 * (attempt + 1) }
          );
          return { retry: attempt + 1, stage };
        }
        await sendOrEditStatusError(
          chatId,
          statusMsgId,
          '❌ Video not found or post is private.',
          replyToMsgId
        );
        await finish();
        return { error: 'not found' };
      }
      await enqueueNext({
        chatId,
        url,
        replyToMsgId,
        statusMsgId,
        taskToken,
        stage: 'deliver',
        attempt: 0,
        extracted: result,
      });
      return { queued: 'deliver', slides: result.slides.length, via: stage };
    }

    const audioTrack = extracted?.musicUrl
      ? {
          url: extracted.musicUrl,
          headers: extracted.headers,
          title: extracted.musicTitle,
          performer: extracted.musicAuthor,
          filename: 'tiktok_audio.mp3',
          mimeType: 'audio/mpeg',
        }
      : null;
    const shouldCancel = taskToken
      ? () => isTaskCancelled(chatId, taskToken)
      : null;
    await sendSlidesAndCache(
      chatId,
      url,
      extracted.slides,
      extracted.caption,
      extracted.headers,
      replyToMsgId,
      statusMsgId,
      shouldCancel,
      { audioTrack }
    );
    await finish();
    return { delivered: true };
  } catch (err) {
    if (err?.code === 'CANCELLED' || String(err?.message || '').includes('CANCELLED_BY_USER')) {
      if (statusMsgId) {
        await safeEditMessage(chatId, statusMsgId, '🛑 <b>Download cancelled.</b>');
      }
      await finish();
      return { cancelled: true };
    }
    if (attempt + 1 < MAX_ATTEMPTS) {
      await enqueueNext(
        { ...input, attempt: attempt + 1 },
        { delay: 5 * (attempt + 1) }
      );
      return { retry: attempt + 1, stage };
    }
    await sendOrEditStatusError(
      chatId,
      statusMsgId,
      `❌ Failed to download TikTok media: ${escapeHtml(err?.description || err?.message || 'Error')}`,
      replyToMsgId
    );
    await finish();
    return { failed: true, stage };
  }
}

export default async function (input) {
  return runDownloadTikTok(input);
}
