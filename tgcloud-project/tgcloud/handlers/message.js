import { tasks } from 'sdk';
import {
  cancelKeyboard,
  createDownloadTask,
  handleInstagram,
  handleYouTubeDownload,
  inspectYouTubeVideo,
  normalizeIgCookie,
  verifyInstagramCookie,
  sendCachedEntry,
  extractYouTubeId,
  extractSupportedMediaLink,
  normalizeMediaUrl,
  runWithSingleflight,
  claimUpdateLock,
  getCachedEntry,
  invalidateCacheEntry,
  safeDeleteMessage,
  saveCache,
  shouldSendStatusMessage,
  tgCall,
  escapeHtml,
  formatDuration,
} from '../lib/media.js';
import { checkMtprotoWorkerHealth } from '../lib/extractors/youtube.js';

const BOT_ID = 9028623823;
const BOT_VERSION = '0.0.25';
const LAST_UPDATE =
  '🐙 <b>GitHub Downloader Added!</b>\n' +
  '- <b>GitHub:</b> Repos & branches (.zip), folders (.zip), single/LFS files, Releases & Gists.\n' +
  '- <b>YouTube:</b> 1080p, 720p, 480p, 360p, Shorts, Music, Posts & auto-split.\n' +
  '- Busy downloads wait in line and retry automatically.';
const FUN_REPLIES = ['ehen', 'hehe', 'fufu', 'meow', 'nuh uh', 'hentai'];

function getMessageSearchableText(msg) {
  if (!msg) return '';
  const parts = [];
  if (msg.text) parts.push(msg.text);
  if (msg.caption) parts.push(msg.caption);
  const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
  for (const ent of entities) {
    if (ent && ent.url) parts.push(ent.url);
  }
  return parts.join(' ').trim();
}

function isReplyToOurBot(message) {
  const replyFrom = message?.reply_to_message?.from;
  if (!replyFrom) return false;
  if (replyFrom.id === BOT_ID) return true;
  if ((replyFrom.username || '').toLowerCase() === 'free_downloads_bot') return true;
  return false;
}

async function isFunReplyEnabled(chatId) {
  const row = await getCachedEntry(`setting:fun_reply:${chatId}`, 'config');
  return !(row && row.fileId === 'off');
}

async function setFunReplyEnabled(chatId, enabled) {
  await saveCache(`setting:fun_reply:${chatId}`, 'config', enabled ? 'on' : 'off', 'setting', '');
}

export default async function (message, ctx) {
  const chatId = message.chat.id;
  const chatType = message.chat?.type; // 'private', 'group', 'supergroup', 'channel'
  const isGroup = chatType === 'group' || chatType === 'supergroup';
  const text = getMessageSearchableText(message);
  const lowerText = text.toLowerCase();

  // 1. Direct commands handling (/start, /help, /fun, /funoff, /funon)
  const isStart = lowerText === '/start' || lowerText.startsWith('/start@');
  const isHelp = lowerText === '/help' || lowerText.startsWith('/help@');

  if (isStart || isHelp) {
    if (isGroup) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: (
          `👋 <b>Free Downloads Bot</b>\n\n` +
          `Send any link from <b>YouTube, Instagram, TikTok, X, Pinterest, or GitHub</b> to download automatically!\n\n` +
          `⚙️ <b>Fun Reply Settings:</b>\n` +
          `• <code>/funoff</code> — Turn off fun replies completely\n` +
          `• <code>/funon</code> — Turn on fun replies`
        ),
        parse_mode: 'HTML',
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
      });
    }

    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: (
        `👋 <b>Hello ${escapeHtml(message.from?.first_name || 'there')}!</b>\n\n` +
        `Send me a link from any of the following platforms:\n` +
        `• <b>YouTube</b> (Multiple qualities, MP3, Retry & Cancel)\n` +
        `• <b>Instagram</b> (Reels, Posts & Full Carousels/Albums)\n` +
        `• <b>TikTok</b> (Videos & Photo Slideshows, No watermark)\n` +
        `• <b>X / Twitter</b> (Videos, Photos & Multi-Slide Albums)\n` +
        `• <b>Pinterest</b> (Videos, Story Pins & Images)\n` +
        `• <b>GitHub</b> (Repo & Folder .zip, Files, Releases & Gists)\n\n` +
        `📥 <i>Just send the link to download with full caption!</i>`
      ),
      parse_mode: 'HTML',
    });
  }

  if (lowerText === '/about' || lowerText.startsWith('/about@')) {
    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: (
        `📥 <b>Free Downloads Bot</b>\n` +
        `Send a link from <b>YouTube, Instagram, TikTok, X, Pinterest, or GitHub</b> and get the media or source right here.\n\n` +
        `🔖 <b>Version:</b> v${BOT_VERSION}\n\n` +
        `🆕 <b>Last update:</b>\n${LAST_UPDATE}\n\n` +
        `👨‍💻 <b>Creator:</b> @ham1235i\n` +
        `📢 <b>Channel:</b> @hami294`
      ),
      parse_mode: 'HTML',
      reply_to_message_id: message.message_id,
      allow_sending_without_reply: true,
    });
  }

  // One-time private admin binding: /claimadmin <token>
  if (!isGroup && /^\/claimadmin(?:@free_downloads_bot)?(?:\s|$)/i.test(text)) {
    const existingAdmin = await getCachedEntry('setting:admin_id', 'config').catch(() => null);
    if (existingAdmin?.fileId) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '🔒 Admin account is already configured.',
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
      });
    }
    const tokenRow = await getCachedEntry('setting:admin_claim_token', 'config').catch(() => null);
    const provided = text.replace(/^\/claimadmin(?:@free_downloads_bot)?\s*/i, '').trim();
    if (!tokenRow?.fileId || !provided || provided !== tokenRow.fileId) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '❌ Invalid or expired setup token.',
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
      });
    }
    await saveCache('setting:admin_id', 'config', String(message.from?.id || chatId), 'setting', '');
    await invalidateCacheEntry('setting:admin_claim_token', 'config');
    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: '✅ Admin access granted. You can now use <code>/igcookie &lt;sessionid_or_cookie&gt;</code>, <code>/igcookie status</code>, or <code>/igcookie clear</code>.',
      parse_mode: 'HTML',
    });
  }

  // Private admin command: /igcookie <cookie_or_sessionid|status|clear>
  if (!isGroup && /^\/igcookie(?:@free_downloads_bot)?(?:\s|$)/i.test(text)) {
    const adminRow = await getCachedEntry('setting:admin_id', 'config').catch(() => null);
    if (!adminRow?.fileId) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '🔒 Admin account is not configured yet.',
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
      });
    }
    if (String(message.from?.id || chatId) !== String(adminRow.fileId)) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '⛔ This command is restricted to the bot admin.',
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
      });
    }
    const arg = text.replace(/^\/igcookie(?:@free_downloads_bot)?\s*/i, '').trim();
    if (!arg || /^status$/i.test(arg)) {
      const current = await getCachedEntry('setting:ig_cookie', 'config').catch(() => null);
      if (!current?.fileId) {
        return await tgCall('sendMessage', {
          chat_id: chatId,
          text: 'ℹ️ No Instagram session cookie is set.\nSend <code>/igcookie &lt;sessionid_or_cookie&gt;</code> to configure it.',
          parse_mode: 'HTML',
        });
      }
      const check = await verifyInstagramCookie(current.fileId);
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: check.ok
          ? `✅ Instagram session cookie is active (logged in as <b>@${escapeHtml(check.username)}</b>).`
          : `⚠️ Instagram session cookie is saved, but verification failed (${escapeHtml(check.reason)}).`,
        parse_mode: 'HTML',
      });
    }
    if (/^clear$/i.test(arg)) {
      await invalidateCacheEntry('setting:ig_cookie', 'config');
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '🗑 Instagram session cookie removed.',
      });
    }
    const normalized = normalizeIgCookie(arg);
    const check = await verifyInstagramCookie(normalized);
    if (!check.cookie) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '❌ Invalid cookie format. Pass a valid <code>sessionid</code> or full Instagram cookie string.',
        parse_mode: 'HTML',
      });
    }
    await saveCache('setting:ig_cookie', 'config', check.cookie, 'setting', check.username || '');
    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: check.ok
        ? `✅ Instagram session cookie saved and verified (logged in as <b>@${escapeHtml(check.username)}</b>).`
        : `⚠️ Instagram session cookie saved, though profile check returned: ${escapeHtml(check.reason)}.`,
      parse_mode: 'HTML',
    });
  }

  // Private admin command: /ytcookie <cookie|status|clear>
  if (!isGroup && /^\/ytcookie(?:@free_downloads_bot)?(?:\s|$)/i.test(text)) {
    const adminRow = await getCachedEntry('setting:admin_id', 'config').catch(() => null);
    const callerId = String(message.from?.id || chatId);
    if (callerId !== '5894069228' && (!adminRow?.fileId || callerId !== String(adminRow.fileId))) {
      return await tgCall('sendMessage', { chat_id: chatId, text: '⛔ This command is restricted to the bot admin.' });
    }
    const arg = text.replace(/^\/ytcookie(?:@free_downloads_bot)?\s*/i, '').trim();
    if (!arg || /^status$/i.test(arg)) {
      const current = await getCachedEntry('setting:yt_cookie', 'config').catch(() => null);
      return await tgCall('sendMessage', { chat_id: chatId, text: current?.fileId ? '✅ YouTube cookie is saved.' : 'ℹ️ No YouTube cookie is set. Send <code>/ytcookie &lt;cookie&gt;</code>.', parse_mode: 'HTML' });
    }
    if (/^clear$/i.test(arg)) {
      await invalidateCacheEntry('setting:yt_cookie', 'config');
      return await tgCall('sendMessage', { chat_id: chatId, text: '🗑 YouTube cookie removed.' });
    }
    let cleanedCookie = arg;
    while (
      (cleanedCookie.startsWith('<') && cleanedCookie.endsWith('>')) ||
      (cleanedCookie.startsWith('"') && cleanedCookie.endsWith('"')) ||
      (cleanedCookie.startsWith("'") && cleanedCookie.endsWith("'"))
    ) {
      cleanedCookie = cleanedCookie.slice(1, -1).trim();
    }
    cleanedCookie = cleanedCookie
      .replace(/^cookie\s*:\s*/i, '')
      .replace(/[\r\n]+/g, '; ')
      .replace(/(^|;\s*)(?<!__)Secure-/g, '$1__Secure-')
      .trim();
    if (!/SAPISID=|__Secure-1PSID=|__Secure-3PAPISID=/.test(cleanedCookie)) {
      return await tgCall('sendMessage', { chat_id: chatId, text: '❌ Cookie must include SAPISID, __Secure-3PAPISID, or __Secure-1PSID.' });
    }
    await saveCache('setting:yt_cookie', 'config', cleanedCookie, 'setting', '');
    await safeDeleteMessage(chatId, message.message_id);
    return await tgCall('sendMessage', { chat_id: chatId, text: '✅ YouTube cookie saved (your message was deleted for safety).' });
  }

  // Private admin command: /ytresolver <url|token <val>|off|status|clear>
  if (!isGroup && /^\/ytresolver(?:@free_downloads_bot)?(?:\s|$)/i.test(text)) {
    const adminRow = await getCachedEntry('setting:admin_id', 'config').catch(() => null);
    const callerId = String(message.from?.id || chatId);
    if (callerId !== '5894069228' && (!adminRow?.fileId || callerId !== String(adminRow.fileId))) {
      return await tgCall('sendMessage', { chat_id: chatId, text: '⛔ This command is restricted to the bot admin.' });
    }
    const arg = text.replace(/^\/ytresolver(?:@free_downloads_bot)?\s*/i, '').trim();
    if (!arg || /^status$/i.test(arg)) {
      const [uRow, tRow] = await Promise.all([
        getCachedEntry('setting:resolver_url', 'config').catch(() => null),
        getCachedEntry('setting:resolver_token', 'config').catch(() => null),
      ]);
      const urlLabel = uRow?.fileId ? escapeHtml(uRow.fileId) : 'default (yt-resolver-bay.vercel.app)';
      const tokLabel = tRow?.fileId ? 'set' : 'not set';
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: `ℹ️ <b>YouTube Resolver</b>\n• URL: <code>${urlLabel}</code>\n• Token: <b>${tokLabel}</b>\n\nUsage:\n• <code>/ytresolver https://yt-resolver-bay.vercel.app</code>\n• <code>/ytresolver token &lt;secret&gt;</code>\n• <code>/ytresolver off</code> (direct InnerTube only)\n• <code>/ytresolver clear</code>`,
        parse_mode: 'HTML',
      });
    }
    if (/^clear$/i.test(arg)) {
      await invalidateCacheEntry('setting:resolver_url', 'config');
      return await tgCall('sendMessage', { chat_id: chatId, text: '🗑 Custom YouTube resolver URL cleared (reverted to default).' });
    }
    if (/^off$/i.test(arg)) {
      await saveCache('setting:resolver_url', 'config', 'off', 'setting', '');
      return await tgCall('sendMessage', { chat_id: chatId, text: '✅ External YouTube resolver disabled (using direct InnerTube only).' });
    }
    if (/^token\s+/i.test(arg)) {
      const tok = arg.replace(/^token\s+/i, '').trim();
      if (!tok || /^clear$/i.test(tok)) {
        await invalidateCacheEntry('setting:resolver_token', 'config');
        return await tgCall('sendMessage', { chat_id: chatId, text: '🗑 YouTube resolver token cleared.' });
      }
      await saveCache('setting:resolver_token', 'config', tok, 'setting', '');
      await safeDeleteMessage(chatId, message.message_id);
      return await tgCall('sendMessage', { chat_id: chatId, text: '✅ YouTube resolver token saved (your message was deleted for safety).' });
    }
    if (!/^https?:\/\/[^\s]+$/i.test(arg)) {
      return await tgCall('sendMessage', { chat_id: chatId, text: '❌ Invalid URL. Pass a valid https:// URL, `off`, `clear`, or `token <value>`.' });
    }
    const cleaned = arg.replace(/\/+$/, '');
    await saveCache('setting:resolver_url', 'config', cleaned, 'setting', '');
    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: `✅ YouTube resolver URL set to <code>${escapeHtml(cleaned)}</code>.`,
      parse_mode: 'HTML',
    });
  }

  // Private admin command: /ytworker <url|token <val>|off|status|clear> (Railway MTProto 2 GB single-file worker)
  if (!isGroup && /^\/ytworker(?:@free_downloads_bot)?(?:\s|$)/i.test(text)) {
    const adminRow = await getCachedEntry('setting:admin_id', 'config').catch(() => null);
    const callerId = String(message.from?.id || chatId);
    if (callerId !== '5894069228' && (!adminRow?.fileId || callerId !== String(adminRow.fileId))) {
      return await tgCall('sendMessage', { chat_id: chatId, text: '⛔ This command is restricted to the bot admin.' });
    }
    const arg = text.replace(/^\/ytworker(?:@free_downloads_bot)?\s*/i, '').trim();
    if (!arg || /^status$/i.test(arg)) {
      const [uRow, tRow] = await Promise.all([
        getCachedEntry('setting:yt_worker_url', 'config').catch(() => null),
        getCachedEntry('setting:yt_worker_token', 'config').catch(() => null),
      ]);
      const rawUrl = (uRow?.fileId || '').trim();
      const urlLabel = !rawUrl || rawUrl === 'off' ? 'disabled' : escapeHtml(rawUrl);
      const tokLabel = tRow?.fileId ? 'set' : 'not set';
      let healthLine = '';
      if (rawUrl && rawUrl !== 'off') {
        const h = await checkMtprotoWorkerHealth(rawUrl);
        healthLine = h.ok
          ? h.configured
            ? `\n• Health: ✅ <b>Online & ready</b> (active jobs: ${h.activeJobs})`
            : '\n• Health: ⚠️ <b>Online, waiting for API_ID / API_HASH / BOT_TOKEN on Railway</b>'
          : `\n• Health: ❌ <b>${escapeHtml(h.reason)}</b>`;
      }
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: `ℹ️ <b>YouTube MTProto Worker (2 GB Single-File)</b>\n• URL: <code>${urlLabel}</code>\n• Token: <b>${tokLabel}</b>${healthLine}\n\nUsage:\n• <code>/ytworker https://your-app.up.railway.app</code>\n• <code>/ytworker token &lt;secret&gt;</code>\n• <code>/ytworker off</code>\n• <code>/ytworker clear</code>`,
        parse_mode: 'HTML',
      });
    }
    if (/^(?:clear|off)$/i.test(arg)) {
      await invalidateCacheEntry('setting:yt_worker_url', 'config');
      return await tgCall('sendMessage', { chat_id: chatId, text: '🗑 YouTube MTProto worker disabled.' });
    }
    if (/^token\s+/i.test(arg)) {
      const tok = arg.replace(/^token\s+/i, '').trim();
      if (!tok || /^clear$/i.test(tok)) {
        await invalidateCacheEntry('setting:yt_worker_token', 'config');
        return await tgCall('sendMessage', { chat_id: chatId, text: '🗑 YouTube MTProto worker token cleared.' });
      }
      await saveCache('setting:yt_worker_token', 'config', tok, 'setting', '');
      await safeDeleteMessage(chatId, message.message_id);
      return await tgCall('sendMessage', { chat_id: chatId, text: '✅ YouTube MTProto worker token saved (your message was deleted for safety).' });
    }
    if (!/^https?:\/\/[^\s]+$/i.test(arg)) {
      return await tgCall('sendMessage', { chat_id: chatId, text: '❌ Invalid URL. Pass a valid https:// URL, `off`, `clear`, or `token <value>`.' });
    }
    const cleaned = arg.replace(/\/+$/, '');
    await saveCache('setting:yt_worker_url', 'config', cleaned, 'setting', '');
    const h = await checkMtprotoWorkerHealth(cleaned);
    const statusNote = h.ok
      ? h.configured
        ? '\n✅ Health check passed — MTProto worker is ready for up to 2 GB single-file uploads!'
        : '\n⚠️ Worker is reachable, but set <code>API_ID</code>, <code>API_HASH</code>, and <code>BOT_TOKEN</code> in Railway Variables.'
      : `\n⚠️ Saved, but health check returned: <code>${escapeHtml(h.reason)}</code> (if Railway is still deploying, run <code>/ytworker status</code> in a minute).`;
    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: `✅ YouTube MTProto worker URL set to <code>${escapeHtml(cleaned)}</code>.${statusNote}`,
      parse_mode: 'HTML',
    });
  }

  // Private admin command: /ghtoken <token|status|clear> (optional GitHub PAT for private repos / higher rate limit)
  if (!isGroup && /^\/ghtoken(?:@free_downloads_bot)?(?:\s|$)/i.test(text)) {
    const adminRow = await getCachedEntry('setting:admin_id', 'config').catch(() => null);
    const callerId = String(message.from?.id || chatId);
    if (callerId !== '5894069228' && (!adminRow?.fileId || callerId !== String(adminRow.fileId))) {
      return await tgCall('sendMessage', { chat_id: chatId, text: '⛔ This command is restricted to the bot admin.' });
    }
    const arg = text.replace(/^\/ghtoken(?:@free_downloads_bot)?\s*/i, '').trim();
    if (!arg || /^status$/i.test(arg)) {
      const current = await getCachedEntry('setting:gh_token', 'config').catch(() => null);
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: current?.fileId
          ? '✅ GitHub token is saved (5000 req/hr & private repos enabled).'
          : 'ℹ️ No GitHub token set (public repos/files work without a token).\nSend <code>/ghtoken &lt;token&gt;</code> if needed.',
        parse_mode: 'HTML',
      });
    }
    if (/^clear$/i.test(arg)) {
      await invalidateCacheEntry('setting:gh_token', 'config');
      return await tgCall('sendMessage', { chat_id: chatId, text: '🗑 GitHub token removed.' });
    }
    let cleanedTok = arg;
    while (
      (cleanedTok.startsWith('<') && cleanedTok.endsWith('>')) ||
      (cleanedTok.startsWith('"') && cleanedTok.endsWith('"')) ||
      (cleanedTok.startsWith("'") && cleanedTok.endsWith("'"))
    ) {
      cleanedTok = cleanedTok.slice(1, -1).trim();
    }
    if (!cleanedTok || cleanedTok.length < 10) {
      return await tgCall('sendMessage', { chat_id: chatId, text: '❌ Invalid GitHub token.' });
    }
    await saveCache('setting:gh_token', 'config', cleanedTok, 'setting', '');
    await safeDeleteMessage(chatId, message.message_id);
    return await tgCall('sendMessage', { chat_id: chatId, text: '✅ GitHub token saved (your message was deleted for safety).' });
  }

  // Handle /fun, /funoff, /funon commands to toggle or disable fun replies in groups/chats
  const funCmdMatch = lowerText.match(/^\/(fun|funoff|funon)(?:@free_downloads_bot)?(?:\s+(on|off))?$/);
  if (funCmdMatch) {
    const cmd = funCmdMatch[1];
    const arg = funCmdMatch[2];
    let nextState;

    if (cmd === 'funoff' || arg === 'off') {
      nextState = false;
    } else if (cmd === 'funon' || arg === 'on') {
      nextState = true;
    } else {
      const current = await isFunReplyEnabled(chatId);
      nextState = !current;
    }

    await setFunReplyEnabled(chatId, nextState);
    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: nextState
        ? '🔊 <b>Fun replies are now ON in this chat.</b>'
        : '🔇 <b>Fun replies are now OFF in this chat.</b>',
      parse_mode: 'HTML',
      reply_to_message_id: message.message_id,
      allow_sending_without_reply: true,
    });
  }

  // 2. Identify supported link ONLY in the current message itself (never from reply_to_message!)
  const matched = extractSupportedMediaLink(text);
  const targetMsgId = message.message_id;

  // 3. If no supported link was found in the current message:
  if (!matched) {
    // If someone replied directly to the bot and their message is NOT a supported link, send a random fun word (if enabled)!
    if (isReplyToOurBot(message) && (await isFunReplyEnabled(chatId))) {
      const randomReply = FUN_REPLIES[Math.floor(Math.random() * FUN_REPLIES.length)];
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: randomReply,
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
      });
    }

    if (isGroup) {
      // Silently ignore all non-link messages and replies in groups!
      return;
    }

    // In private chats: guide the user
    const hasAnyUrl = /https?:\/\//i.test(text);
    if (hasAnyUrl) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '⚠️ This platform is currently not supported.\nSupported platforms: YouTube, Instagram, TikTok, X, Pinterest, GitHub.',
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
      });
    }

    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: '⚠️ Please send a valid link from YouTube, Instagram, TikTok, X, Pinterest, or GitHub.',
      reply_to_message_id: message.message_id,
      allow_sending_without_reply: true,
    });
  }

  const { platform } = matched;
  const url = normalizeMediaUrl(matched.url);

  // 4. Prevent duplicate webhook retries from processing the same message multiple times
  const msgLockKey = `msg_${message.message_id}`;
  const acquired = await claimUpdateLock(chatId, msgLockKey, 3600);
  if (!acquired) {
    return;
  }

  // 5. Check built-in SQLite + memory cache & singleflight stampede lock (for non-YouTube links)
  if (platform !== 'youtube') {
    const cached = await getCachedEntry(url, '');
    if (cached && !(cached.caption && cached.caption.includes('Post not found'))) {
      return await sendCachedEntry(chatId, cached, targetMsgId);
    }

    const sf = await runWithSingleflight(url, async () => {
      if (platform === 'tiktok') {
        // Queue the work, same as X: TikWM alone can run past the run's
        // wall-clock budget. The task tries the TikTok page first, then
        // TikWM, then delivers, each in its own stage.
        const showStatus = shouldSendStatusMessage(chatId);
        const taskToken = showStatus ? await createDownloadTask(chatId) : null;
        const statusMsg = showStatus
          ? await tgCall('sendMessage', {
              chat_id: chatId,
              text: '⏳ <b>Fetching TikTok media...</b>',
              parse_mode: 'HTML',
              reply_markup: cancelKeyboard(taskToken),
              reply_to_message_id: targetMsgId,
              allow_sending_without_reply: true,
            }).catch(() => null)
          : null;
        await tasks.enqueue('downloadTikTok', {
          chatId,
          url,
          replyToMsgId: targetMsgId,
          statusMsgId: statusMsg?.message_id || null,
          taskToken,
          stage: 'fetchWeb',
          attempt: 0,
        });
        return;
      }
      if (platform === 'x') {
        // Queue the work: a handler run is too short for a slow FxTwitter
        // response plus download and upload. The task fetches and delivers
        // in separate stages and retries with a delay.
        const showStatus = shouldSendStatusMessage(chatId);
        const taskToken = showStatus ? await createDownloadTask(chatId) : null;
        const statusMsg = showStatus
          ? await tgCall('sendMessage', {
              chat_id: chatId,
              text: '⏳ <b>Fetching X media...</b>',
              parse_mode: 'HTML',
              reply_markup: cancelKeyboard(taskToken),
              reply_to_message_id: targetMsgId,
              allow_sending_without_reply: true,
            }).catch(() => null)
          : null;
        await tasks.enqueue('downloadX', {
          chatId,
          url,
          replyToMsgId: targetMsgId,
          statusMsgId: statusMsg?.message_id || null,
          taskToken,
          stage: 'fetch',
          attempt: 0,
        });
        return;
      }
      if (platform === 'instagram') {
        return await handleInstagram(chatId, url, targetMsgId);
      }
      if (platform === 'youtube_post') {
        const showStatus = shouldSendStatusMessage(chatId);
        const taskToken = showStatus ? await createDownloadTask(chatId) : null;
        const statusMsg = showStatus
          ? await tgCall('sendMessage', {
              chat_id: chatId,
              text: '⏳ <b>Fetching YouTube post...</b>',
              parse_mode: 'HTML',
              reply_markup: cancelKeyboard(taskToken),
              reply_to_message_id: targetMsgId,
              allow_sending_without_reply: true,
            }).catch(() => null)
          : null;
        await tasks.enqueue('downloadYouTube', {
          chatId,
          postId: matched.postId,
          url,
          replyToMsgId: targetMsgId,
          statusMsgId: statusMsg?.message_id || null,
          taskToken,
          stage: 'postFetch',
          attempt: 0,
        });
        return;
      }
      if (platform === 'pinterest') {
        // Queue the work, same as X and TikTok.
        const showStatus = shouldSendStatusMessage(chatId);
        const taskToken = showStatus ? await createDownloadTask(chatId) : null;
        const statusMsg = showStatus
          ? await tgCall('sendMessage', {
              chat_id: chatId,
              text: '⏳ <b>Fetching Pinterest media...</b>',
              parse_mode: 'HTML',
              reply_markup: cancelKeyboard(taskToken),
              reply_to_message_id: targetMsgId,
              allow_sending_without_reply: true,
            }).catch(() => null)
          : null;
        await tasks.enqueue('downloadPinterest', {
          chatId,
          url,
          replyToMsgId: targetMsgId,
          statusMsgId: statusMsg?.message_id || null,
          taskToken,
          stage: 'fetch',
          attempt: 0,
        });
        return;
      }
      if (platform === 'github') {
        const showStatus = shouldSendStatusMessage(chatId);
        const taskToken = showStatus ? await createDownloadTask(chatId) : null;
        const statusMsg = showStatus
          ? await tgCall('sendMessage', {
              chat_id: chatId,
              text: '⏳ <b>Fetching from GitHub...</b>',
              parse_mode: 'HTML',
              reply_markup: cancelKeyboard(taskToken),
              reply_to_message_id: targetMsgId,
              allow_sending_without_reply: true,
            }).catch(() => null)
          : null;
        await tasks.enqueue('downloadGitHub', {
          chatId,
          url,
          cacheFormatId: '',
          replyToMsgId: targetMsgId,
          statusMsgId: statusMsg?.message_id || null,
          taskToken,
          stage: 'resolve',
          attempt: 0,
        });
        return;
      }
    });
    if (sf.role === 'hit' && sf.cached) {
      return await sendCachedEntry(chatId, sf.cached, targetMsgId);
    }
    return sf.result;
  }

  if (platform === 'youtube') {
    const videoId = matched.id || extractYouTubeId(url);
    if (!videoId) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '❌ Invalid YouTube video link.',
        reply_to_message_id: targetMsgId,
        allow_sending_without_reply: true,
      });
    }

    // YouTube Music links are songs: deliver audio only, no choices.
    // Shorts are short: deliver directly at 1080p, no choices.
    const isMusic = /music\.youtube\.com/i.test(matched.url);
    const isShort = /youtube\.com\/shorts\//i.test(matched.url);
    if (isMusic || isShort) {
      const quality = isMusic ? 'audio' : '1080';
      const showStatus = shouldSendStatusMessage(chatId);
      const taskToken = showStatus ? await createDownloadTask(chatId) : null;
      const statusMsg = showStatus
        ? await tgCall('sendMessage', {
            chat_id: chatId,
            text: isMusic
              ? '🎵 <b>Fetching YouTube Music audio...</b>'
              : '⏳ <b>Fetching YouTube Short...</b>',
            parse_mode: 'HTML',
            reply_markup: cancelKeyboard(taskToken),
            reply_to_message_id: targetMsgId,
            allow_sending_without_reply: true,
          }).catch(() => null)
        : null;
      await tasks.enqueue('downloadYouTube', {
        chatId,
        videoId,
        quality,
        replyToMsgId: targetMsgId,
        statusMsgId: statusMsg?.message_id || null,
        taskToken,
        stage: 'resolve',
        attempt: 0,
        partIndex: 1,
      });
      return;
    }

    const info = await inspectYouTubeVideo(videoId).catch(() => null);
    if (info?.isLive) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: '❌ Live streams cannot be downloaded directly.',
        reply_to_message_id: targetMsgId,
        allow_sending_without_reply: true,
      });
    }

    if (info && !info.hasFormats && !info.playable && info.reason) {
      return await tgCall('sendMessage', {
        chat_id: chatId,
        text: `❌ YouTube video unavailable: ${escapeHtml(info.reason)}`,
        parse_mode: 'HTML',
        reply_to_message_id: targetMsgId,
        allow_sending_without_reply: true,
      });
    }

    const inlineKeyboard = info?.hasFormats
      ? info.inlineKeyboard
      : [
          [
            { text: '🎬 1080p (FHD)', callback_data: `ytq|1080|${videoId}` },
            { text: '🎬 720p (HD)', callback_data: `ytq|720|${videoId}` },
          ],
          [
            { text: '📺 480p (SD)', callback_data: `ytq|480|${videoId}` },
            { text: '📱 360p', callback_data: `ytq|360|${videoId}` },
          ],
          [
            { text: '🎵 Audio', callback_data: `ytq|audio|${videoId}` },
          ],
        ];

    const headerTitle = info?.title ? `📺 <b>${escapeHtml(info.title)}</b>` : '📺 <b>YouTube</b>';
    const durBadge = info?.lengthSeconds ? ` (${formatDuration(info.lengthSeconds)})` : '';
    const promptText = `${headerTitle}${durBadge}\n\n<b>Select format:</b>`;

    return await tgCall('sendMessage', {
      chat_id: chatId,
      text: promptText,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: inlineKeyboard },
      reply_to_message_id: targetMsgId,
      allow_sending_without_reply: true,
    });
  }
}
