"""Native messaging host for the YT Downloader Chrome extension.

Chrome starts this process (via run_host.bat) and talks to it over stdin/stdout
using the native messaging protocol: each message is a 4-byte native-endian
length followed by UTF-8 JSON. Downloads are done with yt-dlp.

Run `python yt_host.py --selftest` to check the installation.
"""

import ctypes
import json
import logging
import logging.handlers
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time

HOST_VERSION = "1.0.0"
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS_DIR = os.path.dirname(sys.executable)

log = logging.getLogger("yt_host")


# ---------------------------------------------------------------------------
# stdio protection
# ---------------------------------------------------------------------------
# stdout carries the protocol. Anything else that writes to it (yt-dlp, a
# stray print, ffmpeg/deno child processes) would corrupt the stream, so we
# move the real pipes to private fds and point fds 0/1 at NUL.

def _take_stdio():
    in_fd = os.dup(0)
    out_fd = os.dup(1)
    if os.name == "nt":
        import msvcrt
        msvcrt.setmode(in_fd, os.O_BINARY)
        msvcrt.setmode(out_fd, os.O_BINARY)
    null_fd = os.open(os.devnull, os.O_RDWR)
    os.dup2(null_fd, 0)
    os.dup2(null_fd, 1)
    os.close(null_fd)
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
    sys.stdin = open(os.devnull, "r", encoding="utf-8")
    return os.fdopen(in_fd, "rb", buffering=0), os.fdopen(out_fd, "wb", buffering=0)


_proto_in = None
_proto_out = None
_write_lock = threading.Lock()


def send(msg):
    data = json.dumps(msg, ensure_ascii=False).encode("utf-8")
    with _write_lock:
        _proto_out.write(struct.pack("=I", len(data)))
        _proto_out.write(data)
        _proto_out.flush()


def _read_exact(n):
    buf = b""
    while len(buf) < n:
        chunk = _proto_in.read(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def read_message():
    header = _read_exact(4)
    if header is None:
        return None
    (length,) = struct.unpack("=I", header)
    body = _read_exact(length)
    if body is None:
        return None
    return json.loads(body.decode("utf-8"))


# ---------------------------------------------------------------------------
# environment helpers
# ---------------------------------------------------------------------------

def setup_logging():
    handler = logging.handlers.RotatingFileHandler(
        os.path.join(HERE, "host.log"), maxBytes=1_000_000, backupCount=1, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    log.addHandler(handler)
    log.setLevel(logging.INFO)


def downloads_dir():
    """The user's Downloads folder (honours a relocated folder on Windows)."""
    if os.name == "nt":
        try:
            class GUID(ctypes.Structure):
                _fields_ = [("d1", ctypes.c_ulong), ("d2", ctypes.c_ushort),
                            ("d3", ctypes.c_ushort), ("d4", ctypes.c_ubyte * 8)]
            # FOLDERID_Downloads {374DE290-123F-4565-9164-39C4925E467B}
            fid = GUID(0x374DE290, 0x123F, 0x4565,
                       (ctypes.c_ubyte * 8)(0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B))
            ptr = ctypes.c_wchar_p()
            if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(fid), 0, None, ctypes.byref(ptr)) == 0:
                path = ptr.value
                ctypes.windll.ole32.CoTaskMemFree(ptr)
                if path:
                    return path
        except Exception:
            log.exception("SHGetKnownFolderPath failed")
    return os.path.join(os.path.expanduser("~"), "Downloads")


def find_ffmpeg():
    path = shutil.which("ffmpeg")
    if path:
        return path
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def find_deno():
    local = os.path.join(SCRIPTS_DIR, "deno.exe" if os.name == "nt" else "deno")
    if os.path.isfile(local):
        return local
    return shutil.which("deno")


def ytdlp_version():
    try:
        from yt_dlp.version import __version__
        return __version__
    except Exception:
        return None


# ---------------------------------------------------------------------------
# download jobs
# ---------------------------------------------------------------------------

JOBS = {}
JOBS_LOCK = threading.Lock()

VIDEO_QUALITIES = {"best": None, "2160": 2160, "1440": 1440, "1080": 1080,
                   "720": 720, "480": 480, "360": 360}


def format_options(quality):
    # Audio is picked by container on purpose: YouTube also serves HLS audio
    # in codecs such as IAMF that ordinary players cannot decode.
    if quality == "mp3":
        return {
            "format": "ba[ext=webm]/ba[ext=m4a]/ba/b",
            "postprocessors": [
                {"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "192"},
                {"key": "FFmpegMetadata"},
            ],
        }
    if quality == "m4a":
        return {
            "format": "ba[ext=m4a]/ba/b",
            "postprocessors": [
                {"key": "FFmpegExtractAudio", "preferredcodec": "m4a"},
                {"key": "FFmpegMetadata"},
            ],
        }
    if quality not in VIDEO_QUALITIES:
        raise ValueError(f"unknown quality: {quality}")
    height = VIDEO_QUALITIES[quality]
    return {
        # Separate video + AAC audio streams (that is where 1080p+ and Premium
        # formats live); fall back to a single muxed file if that's all there is.
        "format": "bv+ba[ext=m4a]/bv+ba/b",
        # Highest resolution up to the cap. "source" ranks YouTube Premium
        # enhanced-bitrate formats first (+100 when signed in with Premium) and
        # pushes broken ones (missing PO token, possible DRM) down. After that,
        # prefer H.264 so the result is a widely playable MP4.
        "format_sort": ["res" if height is None else f"res:{height}", "fps", "source", "vcodec:h264"],
        "merge_output_format": "mp4/mkv",
    }


def make_format_capture(job):
    """A 'before_dl' postprocessor that records which streams will be downloaded.

    yt-dlp strips `requested_formats` from the info dict it passes to progress
    hooks, so this is the only point where the full list is visible.
    """
    from yt_dlp.postprocessor import PostProcessor

    class CaptureFormats(PostProcessor):
        def run(self, info):
            formats = info.get("requested_formats") or [info]
            job.parts = [(f.get("format_id"), f.get("filesize") or f.get("filesize_approx") or 0)
                         for f in formats]
            return [], info

    return CaptureFormats()


class YtLogger:
    def __init__(self, job):
        self.job = job

    def debug(self, msg):
        if not msg.startswith("[debug] "):
            log.info("[%s] %s", self.job.id, msg)

    def info(self, msg):
        log.info("[%s] %s", self.job.id, msg)

    def warning(self, msg):
        log.warning("[%s] %s", self.job.id, msg)

    def error(self, msg):
        log.error("[%s] %s", self.job.id, msg)
        self.job.last_error = msg


class Job(threading.Thread):
    def __init__(self, job_id, url, quality, out_dir, cookies=None):
        super().__init__(daemon=True)
        self.id = job_id
        self.url = url
        self.quality = quality
        self.out_dir = out_dir
        self.cookies = cookies
        self.cancel_event = threading.Event()
        self.last_error = None
        self.final_path = None
        self.parts = []  # [(format_id, expected size)] for the streams about to download
        self.touched_files = set()
        self._last_sent = 0.0
        self._stage = None

    # -- messaging ---------------------------------------------------------
    def emit(self, **fields):
        send({"type": "job", "id": self.id, **fields})

    def set_stage(self, stage):
        if stage != self._stage:
            self._stage = stage
            self.emit(status=stage)

    # -- yt-dlp hooks --------------------------------------------------------
    def on_progress(self, d):
        from yt_dlp.utils import DownloadCancelled
        if self.cancel_event.is_set():
            raise DownloadCancelled()
        for key in ("tmpfilename", "filename"):
            if d.get(key):
                self.touched_files.add(d[key])
        if d.get("status") != "downloading":
            return

        now = time.monotonic()
        if self._stage == "downloading" and now - self._last_sent < 0.3:
            return
        self._last_sent = now
        self._stage = "downloading"

        info = d.get("info_dict") or {}
        done = d.get("downloaded_bytes") or 0
        total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
        parts = self.parts
        percent = None
        if len(parts) > 1:
            # Video and audio download one after the other; report one overall bar.
            idx = next((i for i, (fid, _) in enumerate(parts) if fid == info.get("format_id")), 0)
            sizes = [size for _, size in parts]
            if total:
                sizes[idx] = total
            if all(sizes):
                percent = (sum(sizes[:idx]) + done) / sum(sizes) * 100
            elif total:
                percent = (idx + done / total) / len(parts) * 100
            total_all = sum(sizes) if all(sizes) else None
            part = f"{idx + 1}/{len(parts)}"
        else:
            if total:
                percent = done / total * 100
            total_all = total or None
            part = None

        self.emit(status="downloading",
                  percent=None if percent is None else round(min(percent, 100), 1),
                  speed=d.get("speed"), eta=d.get("eta"),
                  totalBytes=total_all, part=part)

    def on_postprocess(self, d):
        if d.get("status") != "started":
            return
        name = d.get("postprocessor")
        if name == "Merger":
            self.set_stage("merging")
        elif name == "ExtractAudio":
            self.set_stage("converting")

    def on_finished(self, path):
        self.final_path = path

    # -- run -----------------------------------------------------------------
    def build_options(self, cookie_file):
        opts = {
            **format_options(self.quality),
            "outtmpl": {"default": "%(title).150B [%(id)s].%(ext)s"},
            "paths": {"home": self.out_dir},
            "noplaylist": True,
            "quiet": True,
            "noprogress": True,
            "color": "no_color",
            "windowsfilenames": True,
            "concurrent_fragment_downloads": 4,
            "logger": YtLogger(self),
            "progress_hooks": [self.on_progress],
            "postprocessor_hooks": [self.on_postprocess],
            "post_hooks": [self.on_finished],
        }
        ffmpeg = find_ffmpeg()
        if ffmpeg:
            opts["ffmpeg_location"] = ffmpeg
        deno = find_deno()
        if deno:
            opts["js_runtimes"] = {"deno": {"path": deno}}
        if cookie_file:
            opts["cookiefile"] = cookie_file
        return opts

    def run(self):
        cookie_file = None
        try:
            import yt_dlp
            os.makedirs(self.out_dir, exist_ok=True)
            if self.cookies:
                fd, cookie_file = tempfile.mkstemp(prefix="ytdl-cookies-", suffix=".txt")
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(self.cookies)

            self.set_stage("preparing")
            with yt_dlp.YoutubeDL(self.build_options(cookie_file)) as ydl:
                ydl.add_post_processor(make_format_capture(self), when="before_dl")
                info = ydl.extract_info(self.url, download=True)

            # A cancel that arrives during merging/converting is too late to
            # stop anything, so the finished file is reported as done.
            path = self.final_path
            if not path and info:
                downloads = info.get("requested_downloads") or [{}]
                path = downloads[0].get("filepath")
            info = info or {}
            fmt = info.get("format") or ""
            self.emit(status="done", path=path, title=info.get("title"),
                      height=info.get("height"), premium="Premium" in fmt, format=fmt)
            log.info("[%s] done: %s", self.id, path)
        except BaseException as exc:  # noqa: BLE001 - report every failure to the UI
            if self.cancel_event.is_set():
                self.cleanup_partial()
                self.emit(status="cancelled")
                log.info("[%s] cancelled", self.id)
            else:
                log.exception("[%s] failed", self.id)
                self.emit(status="error", error=clean_error(self.last_error or str(exc)))
        finally:
            if cookie_file:
                try:
                    os.remove(cookie_file)
                except OSError:
                    pass
            with JOBS_LOCK:
                JOBS.pop(self.id, None)

    def cleanup_partial(self):
        """Remove .part/.ytdl files and unmerged per-format files (".f137.mp4")."""
        candidates = set()
        for path in self.touched_files:
            candidates.update((path + ".part", path + ".ytdl"))
            if path.endswith((".part", ".ytdl")) or COMPONENT_FILE_RE.search(os.path.basename(path)):
                candidates.add(path)
        for path in candidates:
            try:
                if os.path.isfile(path):
                    os.remove(path)
            except OSError:
                log.warning("could not remove %s", path)


# yt-dlp names the separate video/audio streams "<title> [<id>].f<format_id>.<ext>"
COMPONENT_FILE_RE = re.compile(r"\]\.f[\w-]+\.\w+$")

SIGN_IN_HINT = "Chrome에서 YouTube에 로그인한 상태로, 팝업 아래쪽 '내 계정으로 받기'를 켜고 다시 시도하세요."
ERROR_HINTS = [
    ("DRM", "DRM으로 보호된 콘텐츠(구매·대여한 영화/TV, Primetime 채널 등)는 다운로드할 수 없습니다."),
    ("confirm your age", "연령 제한 영상입니다. " + SIGN_IN_HINT),
    ("not a bot", "YouTube가 봇 확인을 요구합니다. " + SIGN_IN_HINT),
    ("members-only", "채널 멤버십 전용 영상입니다. 해당 채널 멤버인 계정으로 로그인되어 있어야 합니다. " + SIGN_IN_HINT),
    ("Private video", "비공개 영상입니다. 볼 권한이 있는 계정이라면: " + SIGN_IN_HINT),
    ("Requested format is not available", "선택한 화질을 찾을 수 없습니다. 다른 화질을 선택하세요."),
    ("ffmpeg not found", "ffmpeg를 찾을 수 없습니다. install.bat을 다시 실행하세요."),
]


def clean_error(msg):
    msg = (msg or "알 수 없는 오류").strip()
    if msg.startswith("ERROR: "):
        msg = msg[len("ERROR: "):]
    for needle, hint in ERROR_HINTS:
        if needle in msg:
            return f"{hint}\n({msg})"
    return msg


# ---------------------------------------------------------------------------
# other requests
# ---------------------------------------------------------------------------

_dialog_lock = threading.Lock()


def choose_folder(initial):
    if not _dialog_lock.acquire(blocking=False):
        raise RuntimeError("폴더 선택 창이 이미 열려 있습니다.")
    try:
        import tkinter
        from tkinter import filedialog
        # An invisible, topmost owner window so the dialog opens above Chrome
        # (a withdrawn root can leave the dialog hidden behind the browser).
        root = tkinter.Tk()
        root.overrideredirect(True)
        root.geometry("1x1+200+200")
        root.attributes("-alpha", 0.0)
        root.attributes("-topmost", True)
        root.lift()
        root.focus_force()
        root.update()
        try:
            path = filedialog.askdirectory(parent=root, initialdir=initial or downloads_dir(),
                                           title="다운로드 폴더 선택", mustexist=True)
        finally:
            root.destroy()
        return os.path.normpath(path) if path else None
    finally:
        _dialog_lock.release()


def reveal(path):
    if path and os.path.isfile(path):
        subprocess.Popen(["explorer", "/select,", os.path.normpath(path)])
    elif path and os.path.isdir(path):
        subprocess.Popen(["explorer", os.path.normpath(path)])
    else:
        raise FileNotFoundError(f"not found: {path}")


def update_ytdlp():
    with JOBS_LOCK:
        if JOBS:
            raise RuntimeError("다운로드가 진행 중일 때는 업데이트할 수 없습니다.")
    proc = subprocess.run(
        [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "-q", "-U",
         "yt-dlp[default]", "yt-dlp-ejs", "deno"],
        capture_output=True, text=True, stdin=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or "pip 실패").strip()[-500:])
    out = subprocess.run(
        [sys.executable, "-c", "from yt_dlp.version import __version__; print(__version__)"],
        capture_output=True, text=True, stdin=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return out.stdout.strip()


def host_status():
    return {
        "hostVersion": HOST_VERSION,
        "ytdlp": ytdlp_version(),
        "ffmpeg": bool(find_ffmpeg()),
        "deno": bool(find_deno()),
        "defaultDir": downloads_dir(),
    }


def run_request(rid, fn, *args):
    """Run fn in a thread and answer with {type:'reply', rid, ok, result|error}."""
    def worker():
        try:
            send({"type": "reply", "rid": rid, "ok": True, "result": fn(*args)})
        except Exception as exc:  # noqa: BLE001
            log.exception("request failed")
            send({"type": "reply", "rid": rid, "ok": False, "error": str(exc)})
    threading.Thread(target=worker, daemon=True).start()


def handle(msg):
    kind = msg.get("type")
    rid = msg.get("rid")
    if kind == "ping":
        send({"type": "reply", "rid": rid, "ok": True, "result": host_status()})
    elif kind == "download":
        job_id = msg["id"]
        job = Job(job_id, msg["url"], msg.get("quality", "best"),
                  msg.get("outDir") or downloads_dir(), msg.get("cookies"))
        with JOBS_LOCK:
            JOBS[job_id] = job
        job.start()
    elif kind == "cancel":
        with JOBS_LOCK:
            job = JOBS.get(msg.get("id"))
        if job:
            job.cancel_event.set()
            job.emit(status="cancelling")
    elif kind == "chooseFolder":
        run_request(rid, choose_folder, msg.get("initial"))
    elif kind == "reveal":
        run_request(rid, reveal, msg.get("path"))
    elif kind == "update":
        run_request(rid, update_ytdlp)
    else:
        send({"type": "reply", "rid": rid, "ok": False, "error": f"unknown message type: {kind}"})


def main():
    global _proto_in, _proto_out
    setup_logging()
    _proto_in, _proto_out = _take_stdio()
    log.info("host started (pid %s, args %s)", os.getpid(), sys.argv[1:])
    while True:
        try:
            msg = read_message()
        except Exception:
            log.exception("bad message")
            break
        if msg is None:
            break
        try:
            handle(msg)
        except Exception as exc:  # noqa: BLE001
            log.exception("handler failed")
            if msg.get("type") == "download" and msg.get("id"):
                send({"type": "job", "id": msg["id"], "status": "error", "error": str(exc)})
    # Chrome closed the port: stop running downloads and clean up.
    with JOBS_LOCK:
        running = list(JOBS.values())
    for job in running:
        job.cancel_event.set()
    for job in running:
        job.join(timeout=5)
    log.info("host exiting")


def selftest():
    status = host_status()
    for key, value in status.items():
        print(f"{key:12} {value}")
    ok = bool(status["ytdlp"] and status["ffmpeg"] and status["deno"])
    print("OK" if ok else "MISSING COMPONENTS")
    return 0 if ok else 1


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        sys.exit(selftest())
    main()
