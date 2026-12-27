import { tasks } from 'sdk';
import { sendSlidesAndCache } from '../lib/delivery.js';
import {
  fetchPinterestSlides,
  materializePinterestSlides,
} from '../lib/extractors/pinterest.js';
import {
  cleanupDownloadTask,
  escapeHtml,
  isTaskCancelled,
  safeEditMessage,
  sendOrEditStatusError,
} from '../lib/extractors/common.js';

/**
 * Pinterest downloads run as a background task in two short stages, same
 * reason as downloadX: a handler run dies at the platform wall timer
 * (about 3 s measured) when fetching plus download plus upload stack up.
 * A failed stage re-enqueues itself with a delay.
 */
const MAX_ATTEMPTS = 3;

export async function runDownloadPinterest(input, enqueue = null) {
  const enqueueNext =
    enqueue ||
    ((next, options) => tasks.enqueue('downloadPinterest', next, options));
  const {
    chatId,
    url,
    replyToMsgId = null,
    statusMsgId = null,
    taskToken = null,
    stage = 'fetch',
    attempt = 0,
    slides = null,
    caption = '',
    headers = null,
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
    if (stage === 'fetch') {
      const result = await fetchPinterestSlides(url);
      if (result.error) {
        await sendOrEditStatusError(chatId, statusMsgId, result.error, replyToMsgId);
        await finish();
        return { error: result.error };
      }
      await enqueueNext({
        chatId,
        url,
        replyToMsgId,
        statusMsgId,
        taskToken,
        stage: 'deliver',
        attempt: 0,
        slides: result.slides,
        caption: result.caption,
        headers: result.headers,
      });
      return { queued: 'deliver', slides: result.slides.length };
    }

    const shouldCancel = taskToken
      ? () => isTaskCancelled(chatId, taskToken)
      : null;
    await sendSlidesAndCache(
      chatId,
      url,
      await materializePinterestSlides(slides, shouldCancel),
      caption,
      headers,
      replyToMsgId,
      statusMsgId,
      shouldCancel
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
      `❌ Failed to download Pinterest media: ${escapeHtml(err?.description || err?.message || 'Error')}`,
      replyToMsgId
    );
    await finish();
    return { failed: true, stage };
  }
}

export default async function (input) {
  return runDownloadPinterest(input);
}
