import { api, tasks } from 'sdk';
import {
  handleYouTubeDownload,
  handleMediaPartCallback,
  handleOriginalFileCallback,
  handleAudioCallback,
  cancelDownloadTask,
  sendCachedEntry,
  runWithSingleflight,
  getCachedEntry,
  claimUpdateLock,
  releaseUpdateLock,
  safeDeleteMessage,
  safeEditMessage,
  safeEditMessageText,
  cancelKeyboard,
  createDownloadTask,
  escapeHtml,
  shouldSendStatusMessage,
  tgCall,
} from '../lib/media.js';

export default async function (query, ctx) {
  const data = query.data || '';
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  // Maintain original user's link reply thread if present
  const replyToMsgId = query.message?.reply_to_message?.message_id || messageId;

  // 1. Handle Cancel Download button
  if (data.startsWith('ytc|')) {
    const [, token] = data.split('|');
    if (chatId && token) {
      await cancelDownloadTask(chatId, token);
    }
    try {
      await api.answerCallbackQuery({
        callback_query_id: query.id,
        text: '🛑 Cancelling download...',
      });
    } catch (e) {}
    if (chatId && messageId) {
      await safeEditMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: '🛑 <b>Download cancelled.</b>',
        parse_mode: 'HTML',
      });
    }
    return;
  }

  const isYtQuality = data.startsWith('ytq|');
  const isYtPart = data.startsWith('ytp|');
  const isMediaPart = data.startsWith('mp|');
  const isOrigPhoto = data.startsWith('orig|');
  const isPostAudio = data.startsWith('aud|');

  if ((!isYtQuality && !isYtPart && !isMediaPart && !isOrigPhoto && !isPostAudio) || !chatId) {
    try {
      await api.answerCallbackQuery({ callback_query_id: query.id });
    } catch (e) {}
    return;
  }

  // 2. Prevent Telegram webhook retries for the exact same callback_query.id
  if (query.id) {
    const cbqAcquired = await claimUpdateLock(chatId, `cbq_${query.id}`, 3600);
    if (!cbqAcquired) {
      return;
    }
  }

  // 3. Prevent concurrent double-tap of the same button on the same message
  const lockSuffix = isYtPart || isMediaPart || isOrigPhoto || isPostAudio ? data : messageId;
  const activeMsgLock = lockSuffix ? `ytdl_${lockSuffix}` : null;
  if (activeMsgLock) {
    const msgAcquired = await claimUpdateLock(chatId, activeMsgLock, 300);
    if (!msgAcquired) {
      try {
        await api.answerCallbackQuery({
          callback_query_id: query.id,
          text: '⏳ Download is already in progress...',
        });
      } catch (e) {}
      return;
    }
  }

  try {
    await api.answerCallbackQuery({ callback_query_id: query.id });
  } catch (e) {}

  try {
    if (isOrigPhoto) {
      const [, target, refId] = data.split('|');
      await handleOriginalFileCallback({ chatId, target, refId, replyToMsgId });
      return;
    }

    if (isPostAudio) {
      const [, refId] = data.split('|');
      await handleAudioCallback({ chatId, refId, replyToMsgId });
      return;
    }

    if (isMediaPart) {
      const [, partStr, refId] = data.split('|');
      const partIndex = Math.max(1, Number(partStr) || 1);
      await handleMediaPartCallback({ chatId, partIndex, refId, messageId, replyToMsgId });
      return;
    }

    let quality;
    let videoId;
    let partIndex = 1;
    if (isYtPart) {
      const [, q, partStr, vid] = data.split('|');
      quality = q;
      partIndex = Math.max(1, Number(partStr) || 1);
      videoId = vid;
    } else {
      const [, q, vid] = data.split('|');
      quality = q;
      videoId = vid;
    }

    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const statusMsgId = isYtQuality ? messageId : null;

    // 4. Check SQLite + memory cache & singleflight stampede lock
    const cacheKey = partIndex > 1 ? `${quality}_p${partIndex}` : quality;
    const cached = await getCachedEntry(url, cacheKey);
    if (cached) {
      if (statusMsgId) {
        await safeDeleteMessage(chatId, statusMsgId);
      }
      return await sendCachedEntry(chatId, cached, replyToMsgId);
    }

    // Queue the download: resolving plus downloading plus uploading in
    // one handler run dies at the platform wall timer. The task
    // resolves, then delivers one part per stage until complete.
    const showStatus = shouldSendStatusMessage(chatId);
    const taskToken = showStatus ? await createDownloadTask(chatId) : null;
    const statusLabel =
      quality === 'audio'
        ? '⏳ <b>Fetching YouTube audio...</b>'
        : `⏳ <b>Fetching YouTube ${escapeHtml(quality)}p...</b>`;
    let queueStatusMsgId = statusMsgId;
    if (isYtPart || !queueStatusMsgId) {
      const statusMsg = showStatus
        ? await tgCall('sendMessage', {
            chat_id: chatId,
            text: partIndex > 1 ? `⏳ <b>Fetching YouTube Part ${partIndex}...</b>` : statusLabel,
            parse_mode: 'HTML',
            reply_markup: cancelKeyboard(taskToken),
            reply_to_message_id: replyToMsgId,
            allow_sending_without_reply: true,
          }).catch(() => null)
        : null;
      queueStatusMsgId = statusMsg?.message_id || null;
    } else if (queueStatusMsgId) {
      await safeEditMessage(chatId, queueStatusMsgId, statusLabel, cancelKeyboard(taskToken));
    }
    await tasks.enqueue('downloadYouTube', {
      chatId,
      videoId,
      quality,
      replyToMsgId,
      statusMsgId: queueStatusMsgId,
      taskToken,
      stage: 'resolve',
      attempt: 0,
      partIndex,
    });
  } finally {
    if (activeMsgLock) {
      await releaseUpdateLock(chatId, activeMsgLock);
    }
  }
}
