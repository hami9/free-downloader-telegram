import { tasks } from 'sdk';
import { sendCachedEntry } from '../lib/delivery.js';
import {
  deliverGitHubTaskPayload,
  resolveGitHubTaskPayload,
} from '../lib/extractors/github.js';
import {
  cancelKeyboard,
  cleanupDownloadTask,
  escapeHtml,
  getCachedEntry,
  isTaskCancelled,
  safeDeleteMessage,
  safeEditMessage,
  sendOrEditStatusError,
  tgCall,
} from '../lib/extractors/common.js';

const MAX_ATTEMPTS = 2;

export async function runDownloadGitHub(input, enqueue = null) {
  const enqueueNext =
    enqueue ||
    ((next, options) => tasks.enqueue('downloadGitHub', next, options));

  const {
    chatId,
    url,
    cacheFormatId = '',
    replyToMsgId = null,
    statusMsgId = null,
    taskToken = null,
    stage = 'resolve',
    attempt = 0,
    payload = null,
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
    if (stage === 'resolve') {
      const cached = await getCachedEntry(url, cacheFormatId).catch(() => null);
      if (cached) {
        if (statusMsgId) await safeDeleteMessage(chatId, statusMsgId);
        await sendCachedEntry(chatId, cached, replyToMsgId);
        await finish();
        return { cached: true };
      }

      const resolved = await resolveGitHubTaskPayload(url);
      if (resolved.mode === 'menu') {
        const replyParams = replyToMsgId
          ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true }
          : {};
        if (statusMsgId) {
          await tgCall('editMessageText', {
            chat_id: chatId,
            message_id: statusMsgId,
            text: resolved.caption,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: resolved.inlineKeyboard },
          });
        } else {
          await tgCall('sendMessage', {
            chat_id: chatId,
            text: resolved.caption,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: resolved.inlineKeyboard },
            ...replyParams,
          });
        }
        await finish();
        return { menuShown: true, options: resolved.inlineKeyboard.length };
      }

      await enqueueNext({
        chatId,
        url,
        cacheFormatId,
        replyToMsgId,
        statusMsgId,
        taskToken,
        stage: 'deliver',
        attempt: 0,
        payload: resolved,
      });
      return { queued: 'deliver', deliverKind: resolved.deliverKind };
    }

    // stage === 'deliver'
    const shouldCancel = taskToken ? () => isTaskCancelled(chatId, taskToken) : null;
    await deliverGitHubTaskPayload({
      chatId,
      canonicalUrl: url,
      cacheFormatId,
      payload,
      statusMsgId,
      replyToMsgId,
      shouldCancel,
      cancelMarkup: cancelKeyboard(taskToken),
    });
    await finish();
    return { delivered: true, deliverKind: payload?.deliverKind };
  } catch (err) {
    if (err?.code === 'CANCELLED' || String(err?.message || '').includes('CANCELLED_BY_USER')) {
      if (statusMsgId) {
        await safeEditMessage(chatId, statusMsgId, '🛑 <b>Download cancelled.</b>');
      }
      await finish();
      return { cancelled: true };
    }

    const msg = String(err?.message || '');
    const retryable = !/not found|Invalid or unsupported|contains no files|No published release/i.test(msg);
    if (retryable && attempt + 1 < MAX_ATTEMPTS) {
      await enqueueNext(
        { ...input, attempt: attempt + 1 },
        { delay: 4 * (attempt + 1) }
      );
      return { retry: attempt + 1, stage };
    }

    await sendOrEditStatusError(
      chatId,
      statusMsgId,
      `❌ Failed to download from GitHub: ${escapeHtml(err?.description || msg || 'Error')}`,
      replyToMsgId
    );
    await finish();
    return { failed: true, stage, detail: msg };
  }
}

export default async function (input) {
  return runDownloadGitHub(input);
}
