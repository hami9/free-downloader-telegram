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
  resolveMediaRef,
  storeMediaRef,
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
  TG_MAX_UPLOAD_BYTES,
  buildDirBrowserView,
  buildReleaseAssetsView,
  buildReleasesListView,
  buildRepoHomeView,
  fetchDirectoryItems,
  getSavedGitHubToken,
  resolveReleaseData,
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
  const isGitHubPick = data.startsWith('gh|');

  if ((!isYtQuality && !isYtPart && !isMediaPart && !isOrigPhoto && !isPostAudio && !isGitHubPick) || !chatId) {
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
  const lockSuffix = isYtPart || isMediaPart || isOrigPhoto || isPostAudio || isGitHubPick ? data : messageId;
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
    if (isGitHubPick) {
      const [, kind, refId, extraStr] = data.split('|');
      const ref = await resolveMediaRef(refId);
      if (!ref) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: '⚠️ GitHub link expired. Please re-send the URL.',
          ...(replyToMsgId ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true } : {}),
        });
        return;
      }

      const editMenu = async view => {
        if (!messageId) return;
        await safeEditMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: view.caption,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: view.inlineKeyboard },
        });
      };

      // In-place menu navigation callbacks
      if (kind === 'home') {
        return await editMenu(buildRepoHomeView(ref, refId));
      }
      if (kind === 'rl') {
        return await editMenu(buildReleasesListView(ref, refId, Number(extraStr) || 0));
      }
      if (kind === 'rp') {
        return await editMenu(buildReleaseAssetsView(ref, refId, Number(extraStr) || 0));
      }
      if (kind === 'rv') {
        const relEntry = ref.releases?.[Number(extraStr) || 0];
        if (!relEntry?.tag) return;
        const token = await getSavedGitHubToken();
        const rel = await resolveReleaseData(ref.owner, ref.repo, relEntry.tag, token);
        const relData = {
          type: 'release',
          owner: ref.owner,
          repo: ref.repo,
          tag: rel.tag,
          name: rel.name,
          htmlUrl: rel.htmlUrl,
          zipUrl: rel.zipUrl,
          body: rel.body,
          assets: rel.assets.slice(0, 40),
          parentRefId: refId,
        };
        const relRefId = await storeMediaRef(relData, 'gh');
        return await editMenu(buildReleaseAssetsView(relData, relRefId, 0));
      }
      if (kind === 'ls') {
        const dirData = { ...ref, repoRefId: ref.repoRefId || refId };
        return await editMenu(buildDirBrowserView(dirData, refId, Number(extraStr) || 0));
      }
      if (kind === 'd') {
        const item = ref.items?.[Number(extraStr) || 0];
        if (!item?.isDir) return;
        const token = await getSavedGitHubToken();
        const childItems = await fetchDirectoryItems(ref.owner, ref.repo, ref.branch, item.path, token);
        const childData = {
          type: 'dir',
          owner: ref.owner,
          repo: ref.repo,
          fullName: ref.fullName || `${ref.owner}/${ref.repo}`,
          htmlUrl: ref.htmlUrl || `https://github.com/${ref.owner}/${ref.repo}`,
          branch: ref.branch,
          subpath: item.path,
          items: childItems,
          parentDirRefId: refId,
          repoRefId: ref.repoRefId || refId,
        };
        const childRefId = await storeMediaRef(childData, 'gh');
        return await editMenu(buildDirBrowserView(childData, childRefId, 0));
      }

      // Download callbacks: assets ('a'), patch ('p'), repo/release ZIP ('s'), single file ('f'), README ('rf'), folder ZIP ('dz')
      let payload;
      let targetUrl;
      if (kind === 'a') {
        const asset = ref.assets?.[Number(extraStr) || 0];
        if (!asset?.url) return;
        if (asset.size > TG_MAX_UPLOAD_BYTES) {
          const mb = (asset.size / (1024 * 1024)).toFixed(1);
          await tgCall('sendMessage', {
            chat_id: chatId,
            text: `⚠️ <b><code>${escapeHtml(asset.name)}</code> (${mb} MB) exceeds Telegram's 50 MB bot upload limit.</b>\n\nUse the direct download link below:`,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: [[{ text: `⬇️ Direct Download (${mb} MB)`, url: asset.url }]] },
            ...(replyToMsgId ? { reply_to_message_id: replyToMsgId, allow_sending_without_reply: true } : {}),
          });
          return;
        }
        targetUrl = asset.url;
        payload = {
          deliverKind: 'file',
          url: asset.url,
          filename: asset.name,
          mimeType: asset.contentType || 'application/octet-stream',
          caption: `🏷 <b><a href="${ref.htmlUrl}">${escapeHtml(ref.owner)}/${escapeHtml(ref.repo)} (${escapeHtml(ref.tag)})</a></b>\n📎 <code>${escapeHtml(asset.name)}</code>`,
        };
      } else if (kind === 'p') {
        targetUrl = ref.patchUrl;
        const shortSha = String(ref.sha || '').slice(0, 7);
        payload = {
          deliverKind: 'file',
          url: ref.patchUrl,
          filename: `${ref.repo}-${shortSha}.patch`,
          mimeType: 'text/plain',
          caption: `📄 <b><a href="${ref.htmlUrl}">${escapeHtml(ref.owner)}/${escapeHtml(ref.repo)} @ ${shortSha}</a></b>`,
        };
      } else if (kind === 'f' || kind === 'rf') {
        const filePath = kind === 'rf' ? ref.readmePath : ref.items?.[Number(extraStr) || 0]?.path;
        if (!filePath) return;
        const encBranch = encodeURIComponent(ref.branch || 'main');
        const encFilePath = filePath.split('/').map(s => encodeURIComponent(s)).join('/');
        const filename = filePath.split('/').pop() || 'file';
        targetUrl = `https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${encBranch}/${encFilePath}`;
        const blobUrl = `https://github.com/${ref.owner}/${ref.repo}/blob/${encBranch}/${encFilePath}`;
        payload = {
          deliverKind: 'blob',
          owner: ref.owner,
          repo: ref.repo,
          refAndPath: `${encBranch}/${encFilePath}`,
          filename,
          mimeType: 'application/octet-stream',
          caption: `📄 <b><a href="${blobUrl}">${escapeHtml(filePath)}</a></b>\n📦 <a href="https://github.com/${ref.owner}/${ref.repo}">${escapeHtml(ref.owner)}/${escapeHtml(ref.repo)}</a>`,
        };
      } else if (kind === 'dz') {
        if (!ref.subpath) return;
        const branch = ref.branch || 'main';
        const encBranch = encodeURIComponent(branch);
        const encSub = ref.subpath.split('/').map(s => encodeURIComponent(s)).join('/');
        const folderName = ref.subpath.split('/').filter(Boolean).pop() || ref.repo;
        targetUrl = `https://github.com/${ref.owner}/${ref.repo}/tree/${encBranch}/${encSub}`;
        payload = {
          deliverKind: 'subfolder',
          owner: ref.owner,
          repo: ref.repo,
          ref: branch,
          subpath: ref.subpath,
          filename: `${folderName}.zip`,
          fallbackZipUrl: `https://codeload.github.com/${ref.owner}/${ref.repo}/zip/refs/heads/${encBranch}`,
          caption: `📁 <b><a href="${targetUrl}">${escapeHtml(ref.owner)}/${escapeHtml(ref.repo)}/${escapeHtml(ref.subpath)}</a></b>\n🌿 <code>${escapeHtml(branch)}</code>`,
        };
      } else {
        targetUrl = ref.zipUrl;
        const refLabel = ref.tag || ref.branch || String(ref.sha || '').slice(0, 7) || 'source';
        payload = {
          deliverKind: 'archive',
          archiveUrls: ref.archiveUrls?.length ? ref.archiveUrls : [ref.zipUrl],
          fallbackApiUrl: ref.fallbackApiUrl || '',
          filename: `${ref.repo}-${refLabel.replace(/\//g, '-')}.zip`,
          caption: `📦 <b><a href="${ref.htmlUrl}">${escapeHtml(ref.owner)}/${escapeHtml(ref.repo)} (${escapeHtml(refLabel)})</a></b>`,
        };
      }

      const cached = await getCachedEntry(targetUrl, '').catch(() => null);
      if (cached) {
        return await sendCachedEntry(chatId, cached, replyToMsgId);
      }

      const showStatus = shouldSendStatusMessage(chatId);
      const taskToken = showStatus ? await createDownloadTask(chatId) : null;
      const statusMsg = showStatus
        ? await tgCall('sendMessage', {
            chat_id: chatId,
            text: `⏳ <b>Fetching <code>${escapeHtml(payload.filename)}</code>...</b>`,
            parse_mode: 'HTML',
            reply_markup: cancelKeyboard(taskToken),
            reply_to_message_id: replyToMsgId,
            allow_sending_without_reply: true,
          }).catch(() => null)
        : null;

      await tasks.enqueue('downloadGitHub', {
        chatId,
        url: targetUrl,
        cacheFormatId: '',
        replyToMsgId,
        statusMsgId: statusMsg?.message_id || null,
        taskToken,
        stage: 'deliver',
        attempt: 0,
        payload,
      });
      return;
    }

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
