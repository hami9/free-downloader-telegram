import { tasks } from 'sdk';
import { sendCachedEntry } from '../lib/delivery.js';
import {
  deliverYouTubeCommunityPost,
  deliverYouTubeResolved,
  extractResolvedPayload,
  extractYouTubeCommunityPost,
  getMtprotoWorkerConfig,
  getYouTubeMeta,
  handleYouTubeDownload,
  pollMtprotoWorkerJob,
  pollResolverJob,
  resolveDirectYouTube,
  submitMtprotoWorkerJob,
  submitResolverJob,
} from '../lib/extractors/youtube.js';
import {
  cancelKeyboard,
  cleanupDownloadTask,
  escapeHtml,
  getCachedEntry,
  invalidateCacheEntry,
  isTaskCancelled,
  safeDeleteMessage,
  safeEditMessage,
  saveCache,
  sendOrEditStatusError,
  tgCall,
} from '../lib/extractors/common.js';

/**
 * YouTube downloads (videos, Shorts, Music, and Community Posts) run as staged
 * background tasks so the ~3 s tgcloud wall timer never kills long downloads:
 *   - Videos: resolve -> poll (if async) -> deliver (1 part per run, auto-replied in chat)
 *     For > 42 MB..1.95 GB videos when Railway MTProto worker is configured:
 *     deliver -> workerPoll -> single-file MTProto upload + copy_msg cache (falls back to sidx parts on error).
 *     Fallback: `direct` InnerTube stage (also 1 part per run for long videos).
 *   - Community Posts: postFetch -> postDeliver (album or 1 GIF per run).
 */
const MAX_ATTEMPTS = 2;
const MAX_POLL_ATTEMPTS = 24;
const MAX_WORKER_POLLS = 60;
const WORKER_MIN_BYTES = 42 * 1024 * 1024;
const WORKER_MAX_BYTES = 1950 * 1024 * 1024;

function mergeMeta(baseMeta, resolved) {
  if (!baseMeta && !resolved?.title) return baseMeta || null;
  return {
    title: resolved?.title || baseMeta?.title || 'YouTube Video',
    author: resolved?.author || baseMeta?.author || '',
    lengthSeconds: Number(resolved?.lengthSeconds || baseMeta?.lengthSeconds || 0),
  };
}

export async function runDownloadYouTube(input, enqueue = null) {
  const enqueueNext =
    enqueue ||
    ((next, options) => tasks.enqueue('downloadYouTube', next, options));
  const {
    chatId,
    videoId = null,
    postId = null,
    quality = '720',
    replyToMsgId = null,
    statusMsgId = null,
    taskToken = null,
    stage = 'resolve',
    attempt = 0,
    pollAttempt = 0,
    partIndex = 1,
    itemIndex = 0,
    sentFileIds = [],
    extracted = null,
    resolved = null,
    meta = null,
    directTried = false,
    workerTried = false,
    workerJobId = null,
  } = input || {};
  const url = videoId ? `https://www.youtube.com/watch?v=${videoId}` : input?.url || '';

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
    // --- YOUTUBE COMMUNITY POSTS (PHOTOS & ANIMATED GIFS) ---
    if (stage === 'postFetch') {
      const postUrl = `https://www.youtube.com/post/${postId}`;
      const cached = await getCachedEntry(postUrl, '').catch(() => null);
      if (cached) {
        if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
        await sendCachedEntry(chatId, cached, replyToMsgId);
        await finish();
        return { cached: true, postId };
      }

      const postData = await extractYouTubeCommunityPost(postId);
      if (!postData) throw new Error('YouTube post not found');

      if (!postData.items?.length && postData.embeddedVideoId) {
        await enqueueNext({
          chatId,
          videoId: postData.embeddedVideoId,
          quality: '720',
          replyToMsgId,
          statusMsgId,
          taskToken,
          stage: 'resolve',
          attempt: 0,
          partIndex: 1,
        });
        return { redirectedVideoId: postData.embeddedVideoId };
      }

      await enqueueNext({
        ...input,
        stage: 'postDeliver',
        attempt: 0,
        itemIndex: 0,
        sentFileIds: [],
        extracted: postData,
      });
      return { queued: 'postDeliver', items: postData.items?.length || 0, isGifPost: postData.isGifPost };
    }

    if (stage === 'postDeliver') {
      const shouldCancel = taskToken ? () => isTaskCancelled(chatId, taskToken) : null;
      const res = await deliverYouTubeCommunityPost({
        chatId,
        extracted,
        itemIndex,
        sentFileIds,
        statusMsgId,
        replyToMsgId,
        shouldCancel,
      });
      if (!res.done && res.nextIndex < res.totalItems) {
        if (statusMsgId) {
          await safeEditMessage(
            chatId,
            statusMsgId,
            `📥 <b>Sending GIF ${res.nextIndex + 1}/${res.totalItems}...</b>`,
            cancelKeyboard(taskToken)
          );
        }
        await enqueueNext({
          ...input,
          stage: 'postDeliver',
          attempt: 0,
          itemIndex: res.nextIndex,
          sentFileIds: res.sentFileIds || [],
        });
        return { deliveredItem: itemIndex + 1, totalItems: res.totalItems };
      }
      await finish();
      return { delivered: true, postId, totalItems: res.totalItems || 1 };
    }

    // --- YOUTUBE VIDEOS / SHORTS / MUSIC ---
    if (stage === 'resolve') {
      const cacheKey = partIndex > 1 ? `${quality}_p${partIndex}` : String(quality);
      const cached = await getCachedEntry(url, cacheKey).catch(() => null);
      if (cached) {
        try {
          await sendCachedEntry(chatId, cached, replyToMsgId);
          if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
          await finish();
          return { cached: true };
        } catch (cacheErr) {
          if (cached.mediaType === 'copy_msg') {
            await invalidateCacheEntry(url, cacheKey).catch(() => {});
          } else {
            throw cacheErr;
          }
        }
      }

      // Check cached multi-part series (${quality}_p1, _p2, ...) on partIndex === 1
      if (partIndex === 1) {
        const cachedP1 = await getCachedEntry(url, `${quality}_p1`).catch(() => null);
        if (cachedP1) {
          if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
          await sendCachedEntry(chatId, cachedP1, replyToMsgId);
          for (let k = 2; k <= 100; k++) {
            const pk = await getCachedEntry(url, `${quality}_p${k}`).catch(() => null);
            if (!pk) break;
            await sendCachedEntry(chatId, pk, replyToMsgId);
          }
          await finish();
          return { cached: true, multiPart: true };
        }
      }

      const directResolved = !directTried
        ? await resolveDirectYouTube(videoId, quality, false).catch(() => null)
        : null;
      if (directResolved) {
        const nextMeta = mergeMeta(meta, directResolved);
        await enqueueNext({
          ...input,
          stage: 'deliver',
          attempt: 0,
          pollAttempt: 0,
          directTried: true,
          resolved: directResolved,
          meta: nextMeta,
        });
        return { queued: 'deliver', mode: 'direct' };
      }

      const resolvedMeta = meta || (await getYouTubeMeta(videoId).catch(() => null));
      const jobRes = await submitResolverJob(videoId, quality);

      if (jobRes?.mode === 'sync' && jobRes.resolved) {
        const nextMeta = mergeMeta(resolvedMeta, jobRes.resolved);
        await enqueueNext({
          ...input,
          stage: 'deliver',
          attempt: 0,
          pollAttempt: 0,
          resolved: jobRes.resolved,
          meta: nextMeta,
        });
        return { queued: 'deliver', mode: 'sync' };
      }

      const jobId = typeof jobRes === 'string' ? jobRes : jobRes?.jobId;
      if (!jobId) throw new Error('Resolver did not return a jobId');

      await enqueueNext(
        {
          ...input,
          stage: 'poll',
          attempt: 0,
          pollAttempt: 0,
          jobId,
          meta: resolvedMeta,
        },
        { delay: 4 }
      );
      return { queued: 'poll', jobId };
    }

    if (stage === 'poll') {
      const job = await pollResolverJob(input.jobId);
      const st = String(job.status || '').toLowerCase();

      if (st === 'pending' || st === 'queued' || st === 'processing') {
        if (pollAttempt + 1 < MAX_POLL_ATTEMPTS) {
          const delay = pollAttempt < 6 ? 5 : 8;
          await enqueueNext(
            { ...input, pollAttempt: pollAttempt + 1, attempt: 0 },
            { delay }
          );
          return { pending: true, pollAttempt: pollAttempt + 1 };
        }
        if (!directTried) {
          await enqueueNext({
            ...input,
            stage: 'direct',
            attempt: 0,
            directTried: true,
          });
          return { fallback: 'direct', reason: 'resolver_timeout' };
        }
        throw new Error('Resolver timed out');
      }

      if (st === 'failed' || st === 'error') {
        if (!directTried) {
          await enqueueNext({
            ...input,
            stage: 'direct',
            attempt: 0,
            directTried: true,
          });
          return { fallback: 'direct', reason: job.detail || 'resolver_failed' };
        }
        await sendOrEditStatusError(
          chatId,
          statusMsgId,
          '❌ YouTube download is busy right now. Please try again in a minute.',
          replyToMsgId
        );
        await finish();
        return { failed: true, stage, detail: job.detail };
      }

      const payload = extractResolvedPayload(job);
      if (!payload || (!payload.streamUrl && !payload.videoUrl && !payload.audioUrl)) {
        if (!directTried) {
          await enqueueNext({
            ...input,
            stage: 'direct',
            attempt: 0,
            directTried: true,
          });
          return { fallback: 'direct', reason: 'empty_stream' };
        }
        throw new Error('Resolver returned no stream URL');
      }

      const nextMeta = mergeMeta(meta, payload);
      await enqueueNext({
        ...input,
        stage: 'deliver',
        attempt: 0,
        resolved: payload,
        meta: nextMeta,
      });
      return { queued: 'deliver', filename: payload.filename, rounds: job.rounds };
    }

    if (stage === 'workerPoll') {
      let job;
      try {
        job = await pollMtprotoWorkerJob(workerJobId);
      } catch {
        job = { status: 'failed', detail: 'worker_unreachable' };
      }
      const st = String(job?.status || '').toLowerCase();
      if (st === 'queued' || st === 'downloading' || st === 'muxing' || st === 'uploading') {
        if (pollAttempt + 1 < MAX_WORKER_POLLS) {
          const delay = pollAttempt < 6 ? 5 : 8;
          await enqueueNext(
            { ...input, pollAttempt: pollAttempt + 1, attempt: 0 },
            { delay }
          );
          return { pending: true, workerStatus: st, pollAttempt: pollAttempt + 1 };
        }
        // Timed out waiting on worker -> fall back to tgcloud multi-part delivery
        await enqueueNext({
          ...input,
          stage: 'deliver',
          attempt: 0,
          pollAttempt: 0,
          workerTried: true,
        });
        return { fallback: 'deliver', reason: 'worker_timeout' };
      }

      if (st === 'done') {
        if (job.fromChatId && job.messageId) {
          await saveCache(
            url,
            String(quality),
            JSON.stringify({ fromChatId: job.fromChatId, messageId: job.messageId }),
            'copy_msg',
            ''
          ).catch(() => {});
        }
        await finish();
        return { delivered: true, via: 'mtproto_worker', fileSize: job.fileSize || 0 };
      }

      // Worker failed (e.g. YouTube blocked Railway IP or >1.95 GB) -> seamlessly fall back to tgcloud multi-part!
      await enqueueNext({
        ...input,
        stage: 'deliver',
        attempt: 0,
        pollAttempt: 0,
        workerTried: true,
      });
      return { fallback: 'deliver', reason: job?.detail || 'worker_failed' };
    }

    if (stage === 'direct') {
      const sent = await handleYouTubeDownload(
        chatId,
        url,
        quality,
        statusMsgId,
        replyToMsgId,
        partIndex,
        { taskToken }
      );
      const totalParts = Number(sent?.totalParts || 1);
      if (partIndex < totalParts) {
        const statusMsg = await tgCall('sendMessage', {
          chat_id: chatId,
          text: `⏳ <b>Sending Part ${partIndex + 1}/${totalParts}...</b>`,
          parse_mode: 'HTML',
          reply_markup: cancelKeyboard(taskToken),
          ...(replyToMsgId
            ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true }
            : {}),
        }).catch(() => null);
        await enqueueNext({
          ...input,
          stage: 'direct',
          attempt: 0,
          directTried: true,
          partIndex: partIndex + 1,
          statusMsgId: statusMsg?.message_id || null,
        });
        return { deliveredPart: partIndex, totalParts, via: 'direct' };
      }
      await finish();
      return { delivered: true, totalParts, via: 'direct' };
    }

    // stage === 'deliver'
    // Route > 42 MB..1.95 GB single-file deliveries through Railway MTProto worker if configured!
    if (partIndex === 1 && !workerTried && videoId) {
      const estBytes =
        quality === 'audio'
          ? Number(resolved?.audioBytes || 0)
          : Number(resolved?.videoBytes || 0) + Number(resolved?.audioBytes || 0);
      if (estBytes > WORKER_MIN_BYTES && estBytes <= WORKER_MAX_BYTES) {
        const workerCfg = await getMtprotoWorkerConfig().catch(() => ({ baseUrl: '' }));
        if (workerCfg.baseUrl) {
          try {
            const dispatched = await submitMtprotoWorkerJob({
              chatId,
              videoId,
              quality,
              replyToMsgId,
              statusMsgId,
              meta: mergeMeta(meta, resolved),
            });
            if (dispatched?.jobId) {
              await enqueueNext(
                {
                  ...input,
                  stage: 'workerPoll',
                  attempt: 0,
                  pollAttempt: 0,
                  workerTried: true,
                  workerJobId: dispatched.jobId,
                },
                { delay: 5 }
              );
              return { queued: 'workerPoll', workerJobId: dispatched.jobId };
            }
          } catch {
            // Worker unavailable or sleeping too long -> fall through smoothly to tgcloud sidx multi-part!
          }
        }
      }
    }

    const shouldCancel = taskToken
      ? () => isTaskCancelled(chatId, taskToken)
      : null;
    let activeResolved = resolved;
    let sent;
    try {
      sent = await deliverYouTubeResolved({
        chatId,
        videoId,
        quality,
        resolved: activeResolved,
        meta,
        statusMsgId,
        replyToMsgId,
        partIndex,
        shouldCancel,
        cancelMarkup: cancelKeyboard(taskToken),
      });
    } catch (deliverErr) {
      if (
        activeResolved?.localDirect &&
        /HTTP 403|HTTP 410|HTTP 404/i.test(String(deliverErr?.message || ''))
      ) {
        const fresh = await resolveDirectYouTube(videoId, quality, true).catch(() => null);
        if (fresh) {
          activeResolved = fresh;
          sent = await deliverYouTubeResolved({
            chatId,
            videoId,
            quality,
            resolved: activeResolved,
            meta: mergeMeta(meta, fresh),
            statusMsgId,
            replyToMsgId,
            partIndex,
            shouldCancel,
            cancelMarkup: cancelKeyboard(taskToken),
          });
        } else {
          throw deliverErr;
        }
      } else {
        throw deliverErr;
      }
    }
    const totalParts = Number(sent?.totalParts || 1);
    if (partIndex < totalParts) {
      const statusMsg = await tgCall('sendMessage', {
        chat_id: chatId,
        text: `⏳ <b>Sending Part ${partIndex + 1}/${totalParts}...</b>`,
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
        resolved: activeResolved,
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

    if (String(err?.message || '') === 'RESOLVER_DISABLED' && !directTried && videoId) {
      await enqueueNext({
        ...input,
        stage: 'direct',
        attempt: 0,
        directTried: true,
      });
      return { fallback: 'direct', reason: 'resolver_disabled' };
    }

    if (attempt + 1 < MAX_ATTEMPTS) {
      await enqueueNext(
        { ...input, attempt: attempt + 1 },
        { delay: 4 * (attempt + 1) }
      );
      return { retry: attempt + 1, stage };
    }

    if (videoId && stage !== 'direct' && stage !== 'postFetch' && stage !== 'postDeliver' && !directTried) {
      await enqueueNext({
        ...input,
        stage: 'direct',
        attempt: 0,
        directTried: true,
      });
      return { fallback: 'direct', fromStage: stage };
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
