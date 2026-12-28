import asyncio
import hashlib
import hmac
import json
import math
import os
import random
import re
import shutil
import tempfile
import time
import uuid
from pathlib import Path

import aiohttp
from aiohttp import web
from telethon import TelegramClient, functions, types
from telethon.sessions import MemorySession

PORT = int(os.environ.get("PORT", "8080"))
API_ID = int(os.environ.get("API_ID", "0") or "0")
API_HASH = os.environ.get("API_HASH", "").strip()
BOT_TOKEN = os.environ.get("BOT_TOKEN", "").strip()
WORKER_TOKEN = os.environ.get("WORKER_TOKEN", "").strip()
STORAGE_CHANNEL = os.environ.get("STORAGE_CHANNEL", "").strip()
DEFAULT_YT_COOKIE = os.environ.get("YT_COOKIE", "").strip()

MAX_UPLOAD_BYTES = 1950 * 1024 * 1024  # ~1.95 GB (Telegram Bot MTProto 2 GB cap)
MAX_CONCURRENT_JOBS = int(os.environ.get("MAX_CONCURRENT_JOBS", "2"))
PART_SIZE = 512 * 1024  # 512 KB MTProto big file chunk size
UPLOAD_CONCURRENCY = 6
JOB_TTL_SEC = 900

IOS_PRODUCER_UA = (
    "com.google.ios.ytproducer/0.147.945 "
    "(iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"
)
IOS_PRODUCER_CLIENT = {
    "clientName": "IOS_PRODUCER",
    "clientVersion": "0.147.945",
    "deviceMake": "Apple",
    "deviceModel": "iPhone16,2",
    "osName": "iPhone",
    "osVersion": "18.3.2.22D82",
    "hl": "en",
    "gl": "US",
}

jobs: dict[str, dict] = {}
job_semaphore = asyncio.Semaphore(MAX_CONCURRENT_JOBS)
tg_client: TelegramClient | None = None
tg_lock = asyncio.Lock()
http_session: aiohttp.ClientSession | None = None


def normalize_youtube_cookie(raw: str) -> str:
    s = (raw or "").strip()
    while (
        (s.startswith("<") and s.endswith(">"))
        or (s.startswith('"') and s.endswith('"'))
        or (s.startswith("'") and s.endswith("'"))
    ):
        s = s[1:-1].strip()
    s = re.sub(r"^cookie\s*:\s*", "", s, flags=re.IGNORECASE)
    s = re.sub(r"[\r\n]+", "; ", s)
    s = re.sub(r"(^|;\s*)(?<!__)Secure-", r"\1__Secure-", s)
    return s.strip()


def write_netscape_cookies(cookie_str: str, path: Path) -> None:
    lines = ["# Netscape HTTP Cookie File"]
    expiry = str(int(time.time()) + 365 * 86400)
    for part in cookie_str.split(";"):
        if "=" not in part:
            continue
        name, val = part.split("=", 1)
        name = name.strip()
        val = val.strip()
        if not name or not val:
            continue
        secure = "TRUE" if name.startswith("__Secure-") or name.startswith("__Host-") else "FALSE"
        lines.append(f".youtube.com\tTRUE\t/\t{secure}\t{expiry}\t{name}\t{val}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def cleanup_old_jobs() -> None:
    now = time.time()
    expired = [jid for jid, j in jobs.items() if now - j.get("updatedAt", now) > JOB_TTL_SEC]
    for jid in expired:
        jobs.pop(jid, None)


def check_auth(request: web.Request) -> bool:
    if not WORKER_TOKEN:
        return True
    provided = request.headers.get("x-worker-token", "").strip()
    return bool(provided) and hmac.compare_digest(provided, WORKER_TOKEN)


async def get_http_session() -> aiohttp.ClientSession:
    global http_session
    if http_session is None or http_session.closed:
        connector = aiohttp.TCPConnector(limit=32, ttl_dns_cache=300)
        http_session = aiohttp.ClientSession(connector=connector)
    return http_session


async def bot_api_call(method: str, payload: dict) -> dict | None:
    if not BOT_TOKEN:
        return None
    sess = await get_http_session()
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/{method}"
    try:
        async with sess.post(url, json=payload, timeout=aiohttp.ClientTimeout(total=15)) as resp:
            data = await resp.json(content_type=None)
            return data if data.get("ok") else None
    except Exception:
        return None


async def edit_status(chat_id: int, status_msg_id: int | None, text: str) -> None:
    if not status_msg_id or not BOT_TOKEN:
        return
    await bot_api_call(
        "editMessageText",
        {
            "chat_id": chat_id,
            "message_id": status_msg_id,
            "text": text,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        },
    )


async def delete_status(chat_id: int, status_msg_id: int | None) -> None:
    if not status_msg_id or not BOT_TOKEN:
        return
    await bot_api_call("deleteMessage", {"chat_id": chat_id, "message_id": status_msg_id})


async def get_tg_client() -> TelegramClient:
    global tg_client
    async with tg_lock:
        if tg_client is not None and tg_client.is_connected():
            return tg_client
        if not (API_ID and API_HASH and BOT_TOKEN):
            raise RuntimeError("Missing API_ID, API_HASH, or BOT_TOKEN environment variables")
        client = TelegramClient(MemorySession(), API_ID, API_HASH)
        await client.start(bot_token=BOT_TOKEN)
        tg_client = client
        return tg_client


async def resolve_input_peer(client: TelegramClient, chat_ref: int | str):
    """Resolve user, group, supergroup, or channel for a bot using MemorySession."""
    if isinstance(chat_ref, str) and not chat_ref.lstrip("-").isdigit():
        username = chat_ref.lstrip("@").strip()
        return await client.get_input_entity(username)

    chat_id = int(chat_ref)
    try:
        return await client.get_input_entity(chat_id)
    except Exception:
        pass

    if chat_id > 0:
        users = await client(
            functions.users.GetUsersRequest([types.InputUser(chat_id, access_hash=0)])
        )
        if users and not isinstance(users[0], types.UserEmpty):
            return types.InputPeerUser(users[0].id, users[0].access_hash)
    elif chat_id < -1000000000000:
        chan_id = abs(chat_id) - 1000000000000
        res = await client(
            functions.channels.GetChannelsRequest([types.InputChannel(chan_id, access_hash=0)])
        )
        if res.chats:
            return types.InputPeerChannel(res.chats[0].id, res.chats[0].access_hash)
    else:
        return types.InputPeerChat(abs(chat_id))

    raise RuntimeError(f"Could not resolve Telegram peer {chat_ref}")


async def upload_file_parallel(
    client: TelegramClient,
    file_path: Path,
    progress_cb=None,
) -> types.InputFileBig | types.InputFile:
    """Fast parallel 512 KB chunk MTProto uploader (up to 2 GB)."""
    file_size = file_path.stat().st_size
    if file_size <= 0:
        raise RuntimeError("Empty output file")
    is_big = file_size > 10 * 1024 * 1024
    part_count = math.ceil(file_size / PART_SIZE)
    file_id = random.getrandbits(63)
    md5 = hashlib.md5() if not is_big else None

    if md5 is not None:
        with file_path.open("rb") as f:
            while chunk := f.read(1024 * 1024):
                md5.update(chunk)

    uploaded_bytes = 0
    last_report = 0.0
    sem = asyncio.Semaphore(UPLOAD_CONCURRENCY)

    async def upload_part(part_idx: int) -> None:
        nonlocal uploaded_bytes, last_report
        offset = part_idx * PART_SIZE
        with file_path.open("rb") as f:
            f.seek(offset)
            data = f.read(PART_SIZE)
        async with sem:
            if is_big:
                ok = await client(
                    functions.upload.SaveBigFilePartRequest(
                        file_id=file_id,
                        file_part=part_idx,
                        file_total_parts=part_count,
                        bytes=data,
                    )
                )
            else:
                ok = await client(
                    functions.upload.SaveFilePartRequest(
                        file_id=file_id,
                        file_part=part_idx,
                        bytes=data,
                    )
                )
            if not ok:
                raise RuntimeError(f"Telegram rejected upload part {part_idx}")
            uploaded_bytes += len(data)
            now = time.time()
            if progress_cb and (now - last_report >= 3.5 or uploaded_bytes >= file_size):
                last_report = now
                await progress_cb(uploaded_bytes, file_size)

    # Bounded batching keeps peak memory low (< 12 MB) even for 1.9 GB files
    batch_size = UPLOAD_CONCURRENCY * 2
    for start in range(0, part_count, batch_size):
        end = min(part_count, start + batch_size)
        await asyncio.gather(*(upload_part(idx) for idx in range(start, end)))

    if is_big:
        return types.InputFileBig(id=file_id, parts=part_count, name=file_path.name)
    return types.InputFile(
        id=file_id,
        parts=part_count,
        name=file_path.name,
        md5_checksum=md5.hexdigest(),
    )


async def resolve_ios_producer(video_id: str, quality: str, cookie_str: str) -> dict | None:
    sess = await get_http_session()
    headers = {
        "Content-Type": "application/json",
        "User-Agent": IOS_PRODUCER_UA,
        "X-YouTube-Client-Name": "92",
        "X-YouTube-Client-Version": IOS_PRODUCER_CLIENT["clientVersion"],
    }
    if cookie_str:
        headers["Cookie"] = cookie_str

    payload = {
        "videoId": video_id,
        "context": {"client": IOS_PRODUCER_CLIENT},
        "contentCheckOk": True,
        "racyCheckOk": True,
    }

    data = None
    for _ in range(3):
        try:
            async with sess.post(
                "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
                headers=headers,
                json=payload,
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                if resp.status != 200:
                    continue
                j = await resp.json(content_type=None)
                if j.get("playabilityStatus", {}).get("status") == "OK":
                    data = j
                    break
        except Exception:
            continue

    if not data:
        return None

    adaptive = [f for f in data.get("streamingData", {}).get("adaptiveFormats", []) if f.get("url")]
    vd = data.get("videoDetails", {})
    audios = sorted(
        [f for f in adaptive if "mp4a" in (f.get("mimeType") or "").lower()],
        key=lambda f: int(f.get("averageBitrate") or f.get("bitrate") or 0),
        reverse=True,
    )
    if not audios:
        return None

    if quality == "audio":
        best_a = audios[0]
        return {
            "audioOnly": True,
            "audioUrl": best_a["url"],
            "audioBytes": int(best_a.get("contentLength") or 0),
            "title": vd.get("title") or "Audio",
            "author": vd.get("author") or "",
            "lengthSeconds": int(vd.get("lengthSeconds") or 0),
            "ua": IOS_PRODUCER_UA,
        }

    wanted = int(quality) if str(quality).isdigit() else 720
    videos = []
    for f in adaptive:
        mime = (f.get("mimeType") or "").lower()
        if "avc1" not in mime:
            continue
        w = int(f.get("width") or 0)
        h = int(f.get("height") or 0)
        short_edge = min(w, h) if w > 0 and h > 0 else h
        if short_edge > 0:
            videos.append({**f, "_short": short_edge, "_bytes": int(f.get("contentLength") or 0)})
    if not videos:
        return None

    videos.sort(key=lambda f: (abs(f["_short"] - wanted), -f["_short"], f["_bytes"]))
    chosen_v = next((v for v in videos if v["_short"] <= wanted), videos[0])
    best_a = audios[0]
    return {
        "audioOnly": False,
        "videoUrl": chosen_v["url"],
        "videoBytes": int(chosen_v.get("contentLength") or 0),
        "audioUrl": best_a["url"],
        "audioBytes": int(best_a.get("contentLength") or 0),
        "width": int(chosen_v.get("width") or 0),
        "height": int(chosen_v.get("height") or 0),
        "title": vd.get("title") or "YouTube Video",
        "author": vd.get("author") or "",
        "lengthSeconds": int(vd.get("lengthSeconds") or 0),
        "ua": IOS_PRODUCER_UA,
    }


async def download_ranged_to_file(
    url: str,
    ua: str,
    total_bytes: int,
    dest: Path,
    chunk_size: int = 8 * 1024 * 1024,
    concurrency: int = 4,
) -> int:
    sess = await get_http_session()
    headers_base = {"User-Agent": ua}

    if total_bytes <= 0:
        async with sess.get(url, headers={**headers_base, "Range": "bytes=0-1"}, timeout=aiohttp.ClientTimeout(total=15)) as r:
            cr = r.headers.get("Content-Range", "")
            m = re.search(r"/(\d+)\s*$", cr)
            if m:
                total_bytes = int(m.group(1))

    if total_bytes <= 0:
        async with sess.get(url, headers=headers_base, timeout=aiohttp.ClientTimeout(total=300)) as r:
            if r.status >= 400:
                raise RuntimeError(f"Download HTTP {r.status}")
            written = 0
            with dest.open("wb") as f:
                async for chunk in r.content.iter_chunked(256 * 1024):
                    f.write(chunk)
                    written += len(chunk)
            return written

    if total_bytes > MAX_UPLOAD_BYTES:
        raise RuntimeError("TOO_LARGE_FOR_MTPROTO")

    # Pre-allocate file so parallel range workers write directly to disk with minimal RAM
    with dest.open("wb") as f:
        f.truncate(total_bytes)

    ranges = [
        (off, min(total_bytes - 1, off + chunk_size - 1))
        for off in range(0, total_bytes, chunk_size)
    ]
    sem = asyncio.Semaphore(concurrency)

    async def fetch_range(start: int, end: int) -> None:
        async with sem:
            hdrs = {**headers_base, "Range": f"bytes={start}-{end}"}
            for attempt in range(3):
                try:
                    async with sess.get(url, headers=hdrs, timeout=aiohttp.ClientTimeout(total=60)) as r:
                        if r.status not in (200, 206):
                            raise RuntimeError(f"HTTP {r.status} on range {start}-{end}")
                        data = await r.read()
                        with dest.open("r+b") as f:
                            f.seek(start)
                            f.write(data)
                        return
                except Exception:
                    if attempt == 2:
                        raise
                    await asyncio.sleep(0.5 * (attempt + 1))

    await asyncio.gather(*(fetch_range(s, e) for s, e in ranges))
    return total_bytes


async def run_cmd(*args: str, timeout: int = 300) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise RuntimeError(f"Command timed out: {args[0]}")
    return proc.returncode, out.decode("utf-8", "ignore"), err.decode("utf-8", "ignore")


async def probe_media(path: Path) -> dict:
    code, out, _ = await run_cmd(
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        str(path),
        timeout=20,
    )
    if code != 0 or not out.strip():
        return {}
    try:
        info = json.loads(out)
        streams = info.get("streams", [])
        v = next((s for s in streams if s.get("codec_type") == "video"), None)
        dur = float(info.get("format", {}).get("duration") or (v.get("duration") if v else 0) or 0)
        return {
            "width": int(v.get("width") or 0) if v else 0,
            "height": int(v.get("height") or 0) if v else 0,
            "duration": max(1, int(round(dur))) if dur > 0 else 0,
        }
    except Exception:
        return {}


async def download_with_ytdlp(video_id: str, quality: str, cookie_str: str, work_dir: Path) -> Path:
    url = f"https://www.youtube.com/watch?v={video_id}"
    out_tpl = str(work_dir / ("ytdlp_out.%(ext)s"))
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-warnings",
        "--max-filesize",
        "1950M",
        "-o",
        out_tpl,
    ]
    if cookie_str:
        cookie_file = work_dir / "cookies.txt"
        write_netscape_cookies(cookie_str, cookie_file)
        cmd.extend(["--cookies", str(cookie_file)])

    if quality == "audio":
        cmd.extend(["-f", "bestaudio[ext=m4a]/bestaudio", "--remux-video", "m4a", url])
    else:
        wanted = int(quality) if str(quality).isdigit() else 720
        cmd.extend(
            [
                "-f",
                f"bestvideo[height<={wanted}][vcodec^=avc1]+bestaudio[ext=m4a]/bestvideo[height<={wanted}][ext=mp4]+bestaudio[ext=m4a]/best[height<={wanted}][ext=mp4]/best",
                "--merge-output-format",
                "mp4",
                url,
            ]
        )

    code, _, err = await run_cmd(*cmd, timeout=600)
    if code != 0:
        raise RuntimeError(f"yt-dlp failed: {err.strip()[-200:]}")
    candidates = [p for p in work_dir.glob("ytdlp_out.*") if p.is_file() and p.stat().st_size > 0]
    if not candidates:
        raise RuntimeError("yt-dlp produced no output file")
    return candidates[0]


async def process_job(job_id: str, req_data: dict) -> None:
    job = jobs[job_id]
    work_dir = Path(tempfile.mkdtemp(prefix=f"yt_{job_id[:8]}_"))
    chat_id = int(req_data["chatId"])
    video_id = str(req_data["videoId"])
    quality = str(req_data.get("quality") or "720")
    reply_to_msg_id = int(req_data["replyToMsgId"]) if req_data.get("replyToMsgId") else None
    status_msg_id = int(req_data["statusMsgId"]) if req_data.get("statusMsgId") else None
    caption = str(req_data.get("caption") or "")
    cookie_str = normalize_youtube_cookie(req_data.get("cookie") or DEFAULT_YT_COOKIE)

    try:
        async with job_semaphore:
            job["status"] = "downloading"
            job["updatedAt"] = time.time()

            out_path: Path | None = None
            meta = {
                "title": req_data.get("title") or "YouTube Video",
                "author": req_data.get("author") or "",
                "lengthSeconds": int(req_data.get("lengthSeconds") or 0),
                "width": 0,
                "height": 0,
            }

            # 1. Try fast direct IOS_PRODUCER + ffmpeg -c copy
            resolved = await resolve_ios_producer(video_id, quality, cookie_str)
            if resolved:
                meta["title"] = resolved.get("title") or meta["title"]
                meta["author"] = resolved.get("author") or meta["author"]
                meta["lengthSeconds"] = resolved.get("lengthSeconds") or meta["lengthSeconds"]
                meta["width"] = resolved.get("width") or 0
                meta["height"] = resolved.get("height") or 0
                total_est = (resolved.get("videoBytes") or 0) + (resolved.get("audioBytes") or 0)
                if total_est > MAX_UPLOAD_BYTES:
                    raise RuntimeError("TOO_LARGE_FOR_MTPROTO")

                mb_label = f"{total_est / 1048576:.1f} MB" if total_est > 0 else ""
                await edit_status(
                    chat_id,
                    status_msg_id,
                    f"📥 <b>Downloading full {quality if quality == 'audio' else quality + 'p'} ({mb_label})...</b>",
                )

                try:
                    if resolved["audioOnly"]:
                        raw_a = work_dir / "audio.m4a"
                        await download_ranged_to_file(
                            resolved["audioUrl"], resolved["ua"], resolved["audioBytes"], raw_a
                        )
                        out_path = work_dir / f"{video_id}.m4a"
                        code, _, _ = await run_cmd(
                            "ffmpeg", "-y", "-i", str(raw_a), "-c", "copy", "-movflags", "+faststart", str(out_path)
                        )
                        if code != 0 or not out_path.exists():
                            out_path = raw_a
                    else:
                        raw_v = work_dir / "video.m4v"
                        raw_a = work_dir / "audio.m4a"
                        await asyncio.gather(
                            download_ranged_to_file(
                                resolved["videoUrl"], resolved["ua"], resolved["videoBytes"], raw_v
                            ),
                            download_ranged_to_file(
                                resolved["audioUrl"], resolved["ua"], resolved["audioBytes"], raw_a
                            ),
                        )
                        job["status"] = "muxing"
                        job["updatedAt"] = time.time()
                        await edit_status(chat_id, status_msg_id, "⚙️ <b>Muxing single-file MP4...</b>")
                        out_path = work_dir / f"yt_{video_id}_{quality}p.mp4"
                        code, _, err = await run_cmd(
                            "ffmpeg",
                            "-y",
                            "-i",
                            str(raw_v),
                            "-i",
                            str(raw_a),
                            "-c",
                            "copy",
                            "-movflags",
                            "+faststart",
                            str(out_path),
                        )
                        if code != 0 or not out_path.exists():
                            raise RuntimeError(f"ffmpeg mux failed: {err[-150:]}")
                        raw_v.unlink(missing_ok=True)
                        raw_a.unlink(missing_ok=True)
                except Exception as direct_err:
                    if "TOO_LARGE_FOR_MTPROTO" in str(direct_err):
                        raise
                    out_path = None

            # 2. Fallback to yt-dlp if direct IOS_PRODUCER failed
            if out_path is None:
                await edit_status(
                    chat_id,
                    status_msg_id,
                    f"📥 <b>Downloading full {quality if quality == 'audio' else quality + 'p'}...</b>",
                )
                out_path = await download_with_ytdlp(video_id, quality, cookie_str, work_dir)
                if quality != "audio" and out_path.suffix.lower() == ".mp4":
                    fast_path = work_dir / f"yt_{video_id}_{quality}p_fast.mp4"
                    code, _, _ = await run_cmd(
                        "ffmpeg", "-y", "-i", str(out_path), "-c", "copy", "-movflags", "+faststart", str(fast_path)
                    )
                    if code == 0 and fast_path.exists() and fast_path.stat().st_size > 0:
                        out_path.unlink(missing_ok=True)
                        out_path = fast_path

            file_size = out_path.stat().st_size
            if file_size > MAX_UPLOAD_BYTES:
                raise RuntimeError("TOO_LARGE_FOR_MTPROTO")

            probed = await probe_media(out_path)
            width = probed.get("width") or meta["width"]
            height = probed.get("height") or meta["height"]
            duration = probed.get("duration") or meta["lengthSeconds"]

            # Generate video thumbnail
            thumb_path: Path | None = None
            if quality != "audio":
                cand_thumb = work_dir / "thumb.jpg"
                seek_sec = min(5, max(1, duration // 4)) if duration > 2 else 0
                code, _, _ = await run_cmd(
                    "ffmpeg",
                    "-y",
                    "-ss",
                    str(seek_sec),
                    "-i",
                    str(out_path),
                    "-vframes",
                    "1",
                    "-vf",
                    "scale=320:-2",
                    "-q:v",
                    "4",
                    str(cand_thumb),
                    timeout=30,
                )
                if code == 0 and cand_thumb.exists() and cand_thumb.stat().st_size > 0:
                    thumb_path = cand_thumb

            # 3. Upload via parallel MTProto (supports up to 2 GB!)
            job["status"] = "uploading"
            job["updatedAt"] = time.time()
            total_mb = file_size / 1048576
            await edit_status(chat_id, status_msg_id, f"📤 <b>Uploading {total_mb:.1f} MB (0%)...</b>")

            client = await get_tg_client()

            async def on_progress(sent_bytes: int, total_bytes: int) -> None:
                pct = min(99, int((sent_bytes / max(1, total_bytes)) * 100))
                await edit_status(
                    chat_id,
                    status_msg_id,
                    f"📤 <b>Uploading {total_mb:.1f} MB ({pct}%)...</b>",
                )

            input_file = await upload_file_parallel(client, out_path, progress_cb=on_progress)

            if quality == "audio":
                attrs = [
                    types.DocumentAttributeAudio(
                        duration=duration,
                        title=meta["title"][:128],
                        performer=meta["author"][:128],
                    ),
                    types.DocumentAttributeFilename(out_path.name),
                ]
                mime_type = "audio/mp4"
            else:
                attrs = [
                    types.DocumentAttributeVideo(
                        duration=duration,
                        w=width or 1280,
                        h=height or 720,
                        supports_streaming=True,
                    ),
                    types.DocumentAttributeFilename(out_path.name),
                ]
                mime_type = "video/mp4"

            # Trim caption to Telegram's 1024-char media caption limit cleanly
            send_caption = caption[:1024] if len(caption) > 1024 else caption

            # Upload to STORAGE_CHANNEL (if set) -> Bot API copyMessage, OR send directly to chatId!
            if STORAGE_CHANNEL:
                storage_peer = await resolve_input_peer(client, STORAGE_CHANNEL)
                stored_msg = await client.send_file(
                    storage_peer,
                    input_file,
                    caption=send_caption,
                    parse_mode="html",
                    thumb=str(thumb_path) if thumb_path else None,
                    attributes=attrs,
                    mime_type=mime_type,
                    supports_streaming=(quality != "audio"),
                )
                copy_res = await bot_api_call(
                    "copyMessage",
                    {
                        "chat_id": chat_id,
                        "from_chat_id": STORAGE_CHANNEL,
                        "message_id": stored_msg.id,
                        **(
                            {
                                "reply_to_message_id": reply_to_msg_id,
                                "allow_sending_without_reply": True,
                            }
                            if reply_to_msg_id
                            else {}
                        ),
                    },
                )
                if not copy_res:
                    raise RuntimeError("Bot API copyMessage from STORAGE_CHANNEL failed")
                from_chat_ref = STORAGE_CHANNEL
                saved_msg_id = stored_msg.id
            else:
                target_peer = await resolve_input_peer(client, chat_id)
                sent_msg = await client.send_file(
                    target_peer,
                    input_file,
                    caption=send_caption,
                    parse_mode="html",
                    reply_to=reply_to_msg_id,
                    thumb=str(thumb_path) if thumb_path else None,
                    attributes=attrs,
                    mime_type=mime_type,
                    supports_streaming=(quality != "audio"),
                )
                from_chat_ref = str(chat_id)
                saved_msg_id = sent_msg.id

            await delete_status(chat_id, status_msg_id)
            job.update(
                {
                    "status": "done",
                    "fromChatId": from_chat_ref,
                    "messageId": saved_msg_id,
                    "fileSize": file_size,
                    "width": width,
                    "height": height,
                    "duration": duration,
                    "updatedAt": time.time(),
                }
            )
    except Exception as exc:
        job.update(
            {
                "status": "failed",
                "detail": str(exc)[:300],
                "updatedAt": time.time(),
            }
        )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


async def handle_health(_request: web.Request) -> web.Response:
    cleanup_old_jobs()
    configured = bool(API_ID and API_HASH and BOT_TOKEN)
    active = sum(1 for j in jobs.values() if j["status"] not in ("done", "failed"))
    return web.json_response(
        {
            "ok": True,
            "configured": configured,
            "mtprotoReady": bool(tg_client and tg_client.is_connected()),
            "storageChannel": bool(STORAGE_CHANNEL),
            "activeJobs": active,
        }
    )


async def handle_deliver(request: web.Request) -> web.Response:
    if not check_auth(request):
        return web.json_response({"ok": False, "error": "unauthorized"}, status=401)
    if not (API_ID and API_HASH and BOT_TOKEN):
        return web.json_response({"ok": False, "error": "worker_not_configured"}, status=503)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "bad_json"}, status=400)

    video_id = str(body.get("videoId") or "").strip()
    chat_id = body.get("chatId")
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id) or not chat_id:
        return web.json_response({"ok": False, "error": "bad_params"}, status=400)

    cookie_hdr = request.headers.get("x-yt-cookie", "").strip()
    if cookie_hdr and not body.get("cookie"):
        body["cookie"] = cookie_hdr

    cleanup_old_jobs()
    job_id = uuid.uuid4().hex
    jobs[job_id] = {
        "jobId": job_id,
        "status": "queued",
        "videoId": video_id,
        "quality": str(body.get("quality") or "720"),
        "createdAt": time.time(),
        "updatedAt": time.time(),
    }
    asyncio.create_task(process_job(job_id, body))
    return web.json_response({"ok": True, "jobId": job_id, "status": "queued"}, status=202)


async def handle_job_status(request: web.Request) -> web.Response:
    if not check_auth(request):
        return web.json_response({"ok": False, "error": "unauthorized"}, status=401)
    job_id = request.match_info.get("jobId", "")
    job = jobs.get(job_id)
    if not job:
        return web.json_response({"ok": False, "error": "not_found"}, status=404)
    return web.json_response(job)


async def on_cleanup(_app: web.Application) -> None:
    global tg_client, http_session
    if tg_client is not None:
        await tg_client.disconnect()
        tg_client = None
    if http_session is not None and not http_session.closed:
        await http_session.close()
        http_session = None


def create_app() -> web.Application:
    app = web.Application()
    app.router.add_get("/", handle_health)
    app.router.add_get("/health", handle_health)
    app.router.add_post("/deliver", handle_deliver)
    app.router.add_get("/jobs/{jobId}", handle_job_status)
    app.on_cleanup.append(on_cleanup)
    return app


if __name__ == "__main__":
    web.run_app(create_app(), host="0.0.0.0", port=PORT)
