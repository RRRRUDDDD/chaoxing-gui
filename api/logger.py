import os
import sys

from loguru import logger
from tqdm import tqdm

from api.paths import data_dir
from api.privacy import patch_record

_console_sink_id = None

# Full upstream payloads used to reach the file sink at TRACE level and blow
# through the 10 MB rotations; high-volume call sites wrap them in this.
LOG_PAYLOAD_LIMIT = 2048


def truncated(value, limit=LOG_PAYLOAD_LIMIT):
    """Cap a high-volume payload before it reaches the rotating file sink."""
    text = value if isinstance(value, str) else repr(value)
    if len(text) <= limit:
        return text
    return f"{text[:limit]}...[truncated, total {len(text)} chars]"


def ensure_utf8_streams(*streams):
    """Force UTF-8 encoding on text streams so Windows pipes never emit GBK bytes."""
    targets = streams if streams else (sys.stdout, sys.stderr)
    for stream in targets:
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (AttributeError, OSError, ValueError):
                pass


def _ensure_utf8_stream(stream):
    if stream is None or not hasattr(stream, "reconfigure"):
        return
    encoding = getattr(stream, "encoding", None)
    if isinstance(encoding, str) and encoding.lower().replace("_", "-") == "utf-8":
        return
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, OSError, ValueError):
        pass


def _console_sink(message):
    # The standalone exe starts without stderr and swaps in devnull later, so
    # look the stream up per message instead of binding it at import time.
    stream = sys.stderr
    if stream is None:
        return
    _ensure_utf8_stream(stream)
    tqdm.write(message.rstrip(), file=stream)
    stream.flush()


def _is_tty(stream):
    try:
        return bool(stream is not None and stream.isatty())
    except (AttributeError, OSError, ValueError):
        return False


def should_enqueue_logs() -> bool:
    """Android Bionic lacks POSIX sem_open, which loguru's enqueue=True queue requires."""
    return os.environ.get("CHAOXING_ANDROID") != "1"


def add_log_sink(sink, **kwargs):
    """Register a loguru sink, falling back to enqueue=False if sem_open is unavailable."""
    use_enqueue = kwargs.pop("enqueue", should_enqueue_logs())
    if use_enqueue:
        try:
            return logger.add(sink, enqueue=True, **kwargs)
        except OSError:
            pass
    return logger.add(sink, enqueue=False, **kwargs)


def set_console_level(level="INFO"):
    """Reinstall the console sink; loguru cannot change a sink's level in place."""
    global _console_sink_id
    if _console_sink_id is not None:
        logger.remove(_console_sink_id)
    # Piped hosts (Tauri backend.log, tests) must not receive ANSI colors.
    _console_sink_id = add_log_sink(_console_sink, level=level, colorize=_is_tty(sys.stderr))


ensure_utf8_streams()
logger.configure(patcher=patch_record)
logger.remove()
set_console_level()
# Resolve against the shared data directory so test runs (which import this
# module from the repository root) never create ./chaoxing.log.
if os.environ.get("CHAOXING_ANDROID") == "1":
    logger.add(os.path.join(data_dir(), "chaoxing.log"), rotation="2 MB", retention=2, level="DEBUG")
else:
    logger.add(os.path.join(data_dir(), "chaoxing.log"), rotation="10 MB", retention=5, level="TRACE")
