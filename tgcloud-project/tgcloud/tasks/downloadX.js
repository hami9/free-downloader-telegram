import { tasks } from 'sdk';
import { sendSlidesAndCache } from '../lib/delivery.js';
import { fetchXSlides, materializeXSlides } from '../lib/extractors/twitter.js';
import {
  USER_AGENT,
  cleanupDownloadTask,
  escapeHtml,
  isTaskCancelled,
  safeEditMessage,
  sendOrEditStatusError,
} from '../lib/extractors/common.js';

/**
 * X downloads run as a background task in two short stages.
 *
 * A handler run has a tight wall-clock budget (about 3 s when measured on
 * the platform), and FxTwitter alone sometimes takes most of it. Doing
 * fetch + media download + upload in the handler got runs killed before
 * anything was sent. Stage "fetch" only resolves the post, stage
 * "deliver" only downloads and uploads, and a failed stage re-enqueues
 * itself with a delay instead of retrying inside the same run.
 */
const MAX_ATTEMPTS = 3;

export async function runDownloadX(input, enqueue = null) {
  const enqueueNext =
    enqueue ||
    ((next, options) => tasks.enqueue('downloadX', next, options));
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
      const result = await fetchXSlides(url);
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
      });
      return { queued: 'deliver', slides: result.slides.length };
    }

    const shouldCancel = taskToken
      ? () => isTaskCancelled(chatId, taskToken)
      : null;
    await sendSlidesAndCache(
      chatId,
      url,
      await materializeXSlides(slides, shouldCancel),
      caption,
      { 'User-Agent': USER_AGENT },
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
      `❌ Failed to download X media: ${escapeHtml(err?.description || err?.message || 'Error')}`,
      replyToMsgId
    );
    await finish();
    return { failed: true, stage };
  }
}

export default async function (input) {
  return runDownloadX(input);
}
