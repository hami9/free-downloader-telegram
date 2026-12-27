import { tasks } from 'sdk';
import {
  deliverYouTubeResolved,
  handleYouTubeDownload,
  pollResolverJob,
  submitResolverJob,
} from '../lib/extractors/youtube.js';
import {
  cancelKeyboard,
  cleanupDownloadTask,
  escapeHtml,
  getCachedEntry,
  isTaskCancelled,
  safeEditMessage,
  sendOrEditStatusError,
  tgCall,
} from '../lib/extractors/common.js';

/**
 * YouTube downloads run as a background task in short stages. Resolving
 * a stream through Cobalt alone measured about 2 s on the platform
 * (2026-12-28), close to the roughly 3 s wall timer, so resolve and
 * deliver are separate executions and a long video delivers one part
 * per execution, re-enqueueing the next part until the whole video has
 * arrived as replies in the chat. A failed stage re-enqueues itself
 * with a delay; after the last attempt the old in-handler path is the
 * fallback for small videos.
 */
const MAX_ATTEMPTS = 3;

export async function runDownloadYouTube(input, enqueue = null) {
  const enqueueNext =
    enqueue ||
    ((next, options) => tasks.enqueue('downloadYouTube', next, options));
  const {
    chatId,
    videoId,
    quality = '720',
    replyToMsgId = null,
    statusMsgId = null,
    taskToken = null,
    stage = 'resolve',
    attempt = 0,
    partIndex = 1,
    resolved = null,
    meta = null,
  } = input || {};
  const url = `https://www.youtube.com/watch?v=${videoId}`;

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
    if (stage === 'resolve') {
      const cacheKey = partIndex > 1 ? `${quality}_p${partIndex}` : String(quality);
      const cached = await getCachedEntry(url, cacheKey).catch(() => null);
      if (cached && partIndex === 1) {
        const { sendCachedEntry } = await import('../lib/delivery.js');
        await sendCachedEntry(chatId, cached, replyToMsgId);
        await finish();
        return { cached: true };
      }
      const jobId = await submitResolverJob(videoId, quality);
      await enqueueNext(
        { ...input, stage: 'poll', attempt: 0, jobId },
        { delay: 5 }
      );
      return { queued: 'poll', jobId };
    }

    if (stage === 'poll') {
      const job = await pollResolverJob(input.jobId);
      if (job.status === 'pending') {
        if (attempt + 1 < 90) {
          await enqueueNext(
            { ...input, attempt: attempt + 1 },
            { delay: 10 }
          );
          return { pending: true, attempt: attempt + 1 };
        }
        throw new Error('resolver timed out');
      }
      if (job.status === 'failed') {
        await sendOrEditStatusError(
          chatId,
          statusMsgId,
          '❌ YouTube download is busy right now. Please try again in a minute.',
          replyToMsgId
        );
        await finish();
        return { failed: true, stage, detail: job.detail };
      }
      await enqueueNext({
        ...input,
        stage: 'deliver',
        attempt: 0,
        resolved: { streamUrl: job.streamUrl, filename: job.filename },
      });
      return { queued: 'deliver', filename: job.filename, rounds: job.rounds };
    }

    const shouldCancel = taskToken
      ? () => isTaskCancelled(chatId, taskToken)
      : null;
    const sent = await deliverYouTubeResolved({
      chatId,
      videoId,
      quality,
      resolved,
      meta,
      statusMsgId,
      replyToMsgId,
      partIndex,
      shouldCancel,
      cancelMarkup: cancelKeyboard(taskToken),
    });
    const totalParts = Number(sent?.totalParts || 1);
    if (partIndex < totalParts) {
      const statusMsg = await tgCall('sendMessage', {
        chat_id: chatId,
        text: `⏳ <b>Preparing Part ${partIndex + 1}/${totalParts}...</b>`,
        parse_mode: 'HTML',
        reply_markup: cancelKeyboard(taskToken),
        ...(replyToMsgId
          ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true }
          : {}),
      }).catch(() => null);
      await enqueueNext({
        ...input,
        stage: 'deliver',
        attempt: 0,
        partIndex: partIndex + 1,
        statusMsgId: statusMsg?.message_id || null,
      });
      return { deliveredPart: partIndex, totalParts };
    }
    await finish();
    return { delivered: true, totalParts };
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
    if (stage === 'resolve' && partIndex === 1) {
      await handleYouTubeDownload(chatId, url, quality, statusMsgId, replyToMsgId, 1);
      await finish();
      return { fallback: true };
    }
    await sendOrEditStatusError(
      chatId,
      statusMsgId,
      `❌ Failed to download YouTube media: ${escapeHtml(err?.description || err?.message || 'Error')}`,
      replyToMsgId
    );
    await finish();
    return { failed: true, stage };
  }
}

export default async function (input) {
  return runDownloadYouTube(input);
}
