# -*- coding: utf-8 -*-
"""
题目图片 OCR 引擎管理、图像预处理与缓存调度模块

负责按任务配置调度外部视觉 OCR、本地 PaddleOCR 与 HTTP fallback OCR，
并提供会话隔离的内存 LRU 缓存与磁盘持久化缓存。
"""
import atexit
import hashlib
import io
import itertools
import json
import os
import tempfile
import threading
import time
import weakref
from collections import OrderedDict
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests

from api.logger import logger
from api.paths import data_dir
from api.question_images import download_image
from api.session import get_current_session
from api.vision_ocr import (
    OCRResult,
    get_ocr_config,
    is_vision_ocr_enabled,
    ocr_config_fingerprint,
    vision_ocr_result,
)

try:
    from PIL import Image, ImageEnhance, ImageFilter
    PIL_AVAILABLE = True
except ImportError:
    PIL_AVAILABLE = False

try:
    import numpy as np
    NUMPY_AVAILABLE = True
except ImportError:
    NUMPY_AVAILABLE = False

_PADDLE_OCR_ENGINE = None
_PADDLE_OCR_INITIALIZED = False
_PADDLE_OCR_DEVICE = None  # 记录当前 OCR 引擎运行的设备（gpu / cpu）
_PADDLE_OCR_LOCK = threading.RLock()
_PADDLE_OCR_RETRY_AT = 0.0
_PADDLE_OCR_RETRY_SECONDS = 60.0

# URL 缓存按借用会话隔离，内容缓存按图片哈希和完整引擎配置复用。
# 有效文本缓存一小时，确认空白缓存一分钟，临时失败只缓存五秒。
_OCR_CACHE_MAXSIZE = 256
_OCR_TEXT_TTL = 3600.0
_OCR_EMPTY_TTL = 60.0
_OCR_FAILURE_TTL = 5.0
_OCR_URL_CACHE = OrderedDict()
_OCR_CONTENT_CACHE = OrderedDict()
_OCR_CACHE_LOCK = threading.Lock()
# 有界分片锁抑制相同 URL/内容的并发重复请求；不在全局缓存锁内联网。
_OCR_URL_LOCKS = [threading.Lock() for _ in range(32)]
_OCR_CONTENT_LOCKS = [threading.Lock() for _ in range(32)]
# 按线程懒创建 HTTP fallback OCR 会话（避免跨线程共享非线程安全的 requests.Session），
# 统一登记并在退出时关闭释放连接池。
_HTTP_OCR_SESSION_LOCAL = threading.local()
_HTTP_OCR_SESSIONS_LOCK = threading.Lock()
_HTTP_OCR_SESSIONS: List[requests.Session] = []
_HTTP_OCR_SESSION_GEN = 0


def _get_http_ocr_session() -> requests.Session:
    cached_gen = getattr(_HTTP_OCR_SESSION_LOCAL, "gen", None)
    session = getattr(_HTTP_OCR_SESSION_LOCAL, "session", None)
    if session is None or cached_gen != _HTTP_OCR_SESSION_GEN:
        session = requests.Session()
        with _HTTP_OCR_SESSIONS_LOCK:
            gen = _HTTP_OCR_SESSION_GEN
            _HTTP_OCR_SESSIONS.append(session)
        _HTTP_OCR_SESSION_LOCAL.session = session
        _HTTP_OCR_SESSION_LOCAL.gen = gen
    return session


def close_http_ocr_sessions() -> None:
    """关闭所有已创建的每线程 HTTP OCR 会话。"""
    global _HTTP_OCR_SESSION_GEN
    with _HTTP_OCR_SESSIONS_LOCK:
        _HTTP_OCR_SESSION_GEN += 1
        sessions = list(_HTTP_OCR_SESSIONS)
        _HTTP_OCR_SESSIONS.clear()
    _HTTP_OCR_SESSION_LOCAL.session = None
    for session in sessions:
        try:
            session.close()
        except Exception as exc:
            logger.debug(f"关闭 HTTP OCR 会话失败: {exc}")


atexit.register(close_http_ocr_sessions)

# 会话令牌表：弱引用键随会话消亡，OCR 缓存键因此不持有已关闭 Session 的强引用，
# id 复用也不会把一个账号的缓存命中到另一个账号。
_OCR_SESSION_TOKENS: "weakref.WeakKeyDictionary[Any, int]" = weakref.WeakKeyDictionary()
_OCR_SESSION_TOKEN_LOCK = threading.Lock()
_OCR_SESSION_TOKEN_SEQ = itertools.count(1)


def _session_cache_token(session) -> Optional[int]:
    if session is None:
        return None
    try:
        token = _OCR_SESSION_TOKENS.get(session)
        if token is not None:
            return token
        with _OCR_SESSION_TOKEN_LOCK:
            token = _OCR_SESSION_TOKENS.get(session)
            if token is None:
                token = next(_OCR_SESSION_TOKEN_SEQ)
                _OCR_SESSION_TOKENS[session] = token
        return token
    except TypeError:
        # 不可弱引用/哈希的会话对象退化为对象 id；正常 requests.Session 不走此分支。
        return id(session)


class _OcrPersistentCache:
    """(url, OCR 配置指纹) → 识别文本 的小型磁盘缓存。

    只持久化成功且非空的结果，跨任务与重启跳过重复识别；键包含配置指纹，
    OCR 引擎、提示词或管线版本变化后自然失效。条目有界，超出淘汰最旧；
    读写失败只影响持久化本身，不阻断识别流程。
    """

    FILE_NAME = "ocr_cache.json"
    VERSION = 1

    def __init__(self, file: Optional[str] = None, *, maxsize: int = 512):
        self.file = file  # None → 共享数据目录
        self._maxsize = maxsize
        self._lock = threading.Lock()
        self._entries: Optional[Dict[str, str]] = None

    def _path(self) -> Path:
        return Path(self.file) if self.file else Path(data_dir()) / self.FILE_NAME

    def _load_locked(self) -> Dict[str, str]:
        if self._entries is None:
            entries: Dict[str, str] = {}
            try:
                path = self._path()
                if path.is_file():
                    with path.open("r", encoding="utf8") as fp:
                        loaded = json.load(fp)
                    if (isinstance(loaded, dict) and loaded.get("version") == self.VERSION
                            and isinstance(loaded.get("entries"), dict)):
                        entries = {str(key): str(value) for key, value in loaded["entries"].items()}
            except (OSError, ValueError, UnicodeDecodeError) as exc:
                logger.debug(f"OCR 持久缓存读取失败，按空缓存继续: {exc}")
            self._entries = entries
        return self._entries

    @classmethod
    def _key(cls, url: str, fingerprint: str) -> str:
        return hashlib.sha256(f"{cls.VERSION}\x00{url}\x00{fingerprint}".encode("utf8")).hexdigest()

    def get(self, url: str, fingerprint: str) -> Optional[str]:
        with self._lock:
            return self._load_locked().get(self._key(url, fingerprint))

    def put(self, url: str, fingerprint: str, text: str) -> None:
        key = self._key(url, fingerprint)
        with self._lock:
            entries = self._load_locked()
            if entries.get(key) == text:
                return
            entries[key] = text
            while len(entries) > self._maxsize:
                del entries[next(iter(entries))]
            try:
                path = self._path()
                path.parent.mkdir(parents=True, exist_ok=True)
                fd, tmp_path = tempfile.mkstemp(prefix=self.FILE_NAME, dir=str(path.parent))
                try:
                    with os.fdopen(fd, "w", encoding="utf8") as fp:
                        json.dump({"version": self.VERSION, "entries": entries}, fp,
                                  ensure_ascii=False, separators=(",", ":"))
                        fp.flush()
                        os.fsync(fp.fileno())
                    os.replace(tmp_path, str(path))
                finally:
                    if os.path.exists(tmp_path):
                        try:
                            os.remove(tmp_path)
                        except OSError:
                            pass
            except OSError as exc:
                logger.debug(f"OCR 持久缓存写入失败，下次将重新识别: {exc}")


# 测试把该全局置为 None 即可禁用持久化；生产路径始终走真实实例。
_OCR_PERSISTENT_CACHE: Optional[_OcrPersistentCache] = _OcrPersistentCache()


def _get_ocr_cache(cache, key) -> Optional[OCRResult]:
    with _OCR_CACHE_LOCK:
        entry = cache.get(key)
        if entry is not None:
            expires_at, result = entry
            if expires_at > time.monotonic():
                cache.move_to_end(key)
                return result
            del cache[key]
    return None


def _put_ocr_cache(cache, key, result: OCRResult) -> None:
    ttl = _OCR_TEXT_TTL if result.text and result.success else (
        _OCR_EMPTY_TTL if result.success else _OCR_FAILURE_TTL
    )
    with _OCR_CACHE_LOCK:
        cache[key] = (time.monotonic() + ttl, result)
        cache.move_to_end(key)
        while len(cache) > _OCR_CACHE_MAXSIZE:
            cache.popitem(last=False)


def _import_paddle_ocr_class():
    """Import the installed paddleocr package.

    The vendored PaddleOCR source tree is not a fallback. It is large, mostly
    documentation, and can disagree with the installed PaddleX version.
    """
    from paddleocr import PaddleOCR  # type: ignore

    return PaddleOCR


def _parse_paddle_ocr_result(ocr_result: Any) -> List[str]:
    """从 PaddleOCR 2.x/3.x 返回值中提取识别文本。

    PaddleOCR 3.x 返回 ``OCRResult``（可按字典访问 ``rec_texts``），而 2.x
    返回嵌套列表。结果对象在不同 PaddleX 版本中可能只实现 ``__getitem__``
    或属性访问，因此这里按这三种方式依次读取。
    """
    if ocr_result is None:
        return []

    def _get_field(value: Any, name: str) -> Any:
        if isinstance(value, Mapping):
            return value.get(name)
        try:
            return value[name]
        except (KeyError, IndexError, TypeError, AttributeError):
            return getattr(value, name, None)

    def _append_texts(value: Any, output: List[str]) -> None:
        if isinstance(value, str):
            if value.strip():
                output.append(value.strip())
            return
        if value is None:
            return
        try:
            iterator = iter(value)
        except TypeError:
            return
        for item in iterator:
            if isinstance(item, str) and item.strip():
                output.append(item.strip())

    parsed_texts: List[str] = []
    pages: List[Any]
    if isinstance(ocr_result, Mapping) or not isinstance(ocr_result, (list, tuple)):
        pages = [ocr_result]
    else:
        pages = list(ocr_result)

    # 3.x: one result object per input image, with a rec_texts field.
    for page in pages:
        rec_texts = _get_field(page, "rec_texts")
        if rec_texts is not None:
            _append_texts(rec_texts, parsed_texts)

    if parsed_texts:
        return parsed_texts

    # 2.x: [[box, (text, score)], ...], optionally wrapped by a page list.
    def _walk_legacy(value: Any) -> None:
        if isinstance(value, (str, bytes)):
            return
        try:
            items = list(value)
        except (TypeError, ValueError):
            return
        if len(items) >= 2 and isinstance(items[1], (list, tuple)):
            text = items[1][0] if items[1] else None
            if isinstance(text, str) and text.strip():
                parsed_texts.append(text.strip())
                return
        for item in items:
            if isinstance(item, (list, tuple)):
                _walk_legacy(item)

    _walk_legacy(ocr_result)
    return parsed_texts


def _init_paddle_ocr(preferred_device: Optional[str] = None):
    """延迟初始化 PaddleOCR 引擎。

    - 只使用环境中安装的 paddleocr 包（与 PaddleX 版本保持一致），不回退到源码副本；
    - 初始化失败后 60 秒内不重复导入或构建引擎，不影响主流程。
    """
    global _PADDLE_OCR_ENGINE, _PADDLE_OCR_INITIALIZED, _PADDLE_OCR_DEVICE
    global _PADDLE_OCR_RETRY_AT

    with _PADDLE_OCR_LOCK:
        if time.monotonic() < _PADDLE_OCR_RETRY_AT:
            return None
        if preferred_device and preferred_device != _PADDLE_OCR_DEVICE:
            # 强制切换设备时需要重新初始化
            _PADDLE_OCR_INITIALIZED = False
            _PADDLE_OCR_ENGINE = None

        if _PADDLE_OCR_INITIALIZED and _PADDLE_OCR_ENGINE is not None:
            return _PADDLE_OCR_ENGINE

        _PADDLE_OCR_INITIALIZED = True
        try:
            PaddleOCR = _import_paddle_ocr_class()

            devices_to_try: List[str] = []
            if preferred_device:
                devices_to_try.append(preferred_device)
                if preferred_device != "cpu":
                    devices_to_try.append("cpu")
            else:
                devices_to_try = ["gpu", "cpu"]

            last_exc: Optional[Exception] = None
            for device in devices_to_try:
                try:
                    # 使用 PaddleOCR 3.x 参数，关闭不需要的文档预处理以降低开销。
                    modern_kwargs = {
                        "lang": "ch",
                        "device": device,
                        "text_det_thresh": 0.2,
                        "text_det_box_thresh": 0.4,
                        "text_det_unclip_ratio": 1.8,
                        "use_textline_orientation": True,
                        "use_doc_orientation_classify": False,
                        "use_doc_unwarping": False,
                    }
                    try:
                        engine = PaddleOCR(**modern_kwargs)
                    except TypeError as modern_exc:
                        # 仅兼容仍在使用 PaddleOCR 2.x 的环境；3.x 不会走此分支。
                        try:
                            engine = PaddleOCR(
                                lang="ch",
                                use_gpu=device.lower().startswith("gpu"),
                                det_db_thresh=0.2,
                                det_db_box_thresh=0.4,
                                det_db_unclip_ratio=1.8,
                                use_angle_cls=True,
                            )
                        except TypeError:
                            raise modern_exc
                    _PADDLE_OCR_ENGINE = engine
                    _PADDLE_OCR_DEVICE = device
                    _PADDLE_OCR_RETRY_AT = 0.0
                    logger.info(f"PaddleOCR 初始化成功 ({device.upper()})，将用于题目图片 OCR")
                    return _PADDLE_OCR_ENGINE
                except Exception as exc_device:
                    last_exc = exc_device
                    logger.warning(f"PaddleOCR {device.upper()} 初始化失败: {exc_device}")

            if last_exc:
                raise last_exc
        except Exception as exc:
            cause = getattr(exc, "__cause__", None)
            if cause is not None:
                logger.warning(
                    f"PaddleOCR 初始化失败，将不使用本地 OCR: {exc} (底层依赖错误: {cause})"
                )
            else:
                logger.warning(f"PaddleOCR 初始化失败，将不使用本地 OCR: {exc}")
            _PADDLE_OCR_ENGINE = None
            _PADDLE_OCR_DEVICE = None
            _PADDLE_OCR_RETRY_AT = time.monotonic() + _PADDLE_OCR_RETRY_SECONDS

        return _PADDLE_OCR_ENGINE


def _preprocess_image_for_ocr(image_bytes: bytes, enhance_mode: int = 0) -> Optional["np.ndarray"]:
    """预处理图片以提高 OCR 识别率。

    enhance_mode:
        0 - 标准预处理：调整大小、增强对比度
        1 - 高对比度模式：更强的对比度增强 + 锐化
        2 - 二值化模式：转灰度后进行阈值处理

    返回处理后的 BGR uint8 ndarray——PaddleOCR 对 ndarray 输入按 OpenCV 的
    BGR 约定解码——全程内存传递，不再经过 PNG 编码与临时文件往返；
    无法处理时返回 None。
    """
    if not (PIL_AVAILABLE and NUMPY_AVAILABLE):
        return None

    try:
        img = Image.open(io.BytesIO(image_bytes))

        # 转换为 RGB（处理 RGBA 或其他模式）
        if img.mode in ('RGBA', 'LA', 'P'):
            background = Image.new('RGB', img.size, (255, 255, 255))
            if img.mode == 'P':
                img = img.convert('RGBA')
            background.paste(img, mask=img.split()[-1] if img.mode in ('RGBA', 'LA') else None)
            img = background
        elif img.mode != 'RGB':
            img = img.convert('RGB')

        # 如果图片太小，放大以提高识别率
        min_dimension = 100
        width, height = img.size
        if width < min_dimension or height < min_dimension:
            scale = max(min_dimension / width, min_dimension / height, 2.0)
            new_size = (int(width * scale), int(height * scale))
            img = img.resize(new_size, Image.Resampling.LANCZOS)

        # 如果图片太大，缩小以加快处理速度
        max_dimension = 2000
        width, height = img.size
        if width > max_dimension or height > max_dimension:
            scale = min(max_dimension / width, max_dimension / height)
            new_size = (int(width * scale), int(height * scale))
            img = img.resize(new_size, Image.Resampling.LANCZOS)

        if enhance_mode == 0:
            # 标准模式：轻微增强对比度和锐度
            enhancer = ImageEnhance.Contrast(img)
            img = enhancer.enhance(1.3)
            enhancer = ImageEnhance.Sharpness(img)
            img = enhancer.enhance(1.2)
        elif enhance_mode == 1:
            # 高对比度模式
            enhancer = ImageEnhance.Contrast(img)
            img = enhancer.enhance(1.8)
            enhancer = ImageEnhance.Sharpness(img)
            img = enhancer.enhance(1.5)
            # 轻微去噪
            img = img.filter(ImageFilter.MedianFilter(size=3))
        elif enhance_mode == 2:
            # 二值化模式：转灰度，增强对比度，然后用阈值处理
            img = img.convert('L')
            enhancer = ImageEnhance.Contrast(img)
            img = enhancer.enhance(2.0)
            # 简单阈值二值化
            threshold = 180
            img = img.point(lambda p: 255 if p > threshold else 0)
            img = img.convert('RGB')

        array = np.asarray(img, dtype=np.uint8)
        return np.ascontiguousarray(array[:, :, ::-1])
    except Exception as exc:
        logger.debug(f"图片预处理失败: {exc}")
        return None


def _call_http_ocr(ocr_endpoint: str, image_bytes: bytes, img_url: str) -> OCRResult:
    """调用 HTTP OCR 服务"""
    ocr_resp = None
    try:
        files = {"file": ("question.png", image_bytes, "image/png")}
        ocr_resp = _get_http_ocr_session().post(ocr_endpoint, files=files, timeout=20)
        if ocr_resp.status_code != 200:
            logger.debug(f"HTTP OCR 服务返回异常状态码: {ocr_resp.status_code}")
            return OCRResult()
        data = ocr_resp.json()
        # 显式空字段表示成功但未识别到文字，缺失字段属于无效响应。
        for key in ("latex", "text", "result", "data"):
            value = data.get(key)
            if isinstance(value, str):
                if value.strip():
                    logger.debug(f"HTTP OCR 识别成功: {value[:100]}... 来自 {img_url}")
                    return OCRResult(value.strip(), success=True)
        return OCRResult(success=any(isinstance(data.get(key), str) for key in ("latex", "text", "result", "data")))
    except Exception as exc:
        logger.debug(f"调用 HTTP OCR 服务失败: {exc}")
        return OCRResult()
    finally:
        if ocr_resp is not None:
            ocr_resp.close()


def _download_ocr_image(img_url: str, session) -> Optional[bytes]:
    try:
        return download_image(img_url, session)
    except (ValueError, OSError, requests.RequestException):
        logger.debug("题目图片下载失败（地址、网络或大小限制）")
        return None


def _local_ocr_result(image_bytes: bytes, img_url: str) -> OCRResult:
    engine = _init_paddle_ocr()
    if engine is not None:
        if not (PIL_AVAILABLE and NUMPY_AVAILABLE):
            # 引擎存在而 Pillow/numpy 缺失时无法在内存中预处理；PaddleOCR
            # 自身依赖 numpy，此分支仅防御异常裁剪的安装环境。
            logger.debug("缺少 Pillow/numpy，本地 OCR 无法在内存中预处理图片")
            return OCRResult()
        try:
            # 尝试多种预处理模式，直到获得有效文本
            # 模式 0: 标准预处理（对比度+锐化）
            # 模式 1: 高对比度模式
            # 模式 2: 二值化模式
            preprocessing_modes = [0, 1, 2]

            final_texts: List[str] = []
            had_error = False
            for preprocess_mode in preprocessing_modes:
                # 预处理图片：内存 ndarray 直接交给引擎，不落临时文件
                processed = _preprocess_image_for_ocr(image_bytes, enhance_mode=preprocess_mode)
                if processed is None:
                    had_error = True
                    continue

                # 执行 OCR
                for device_attempt in range(2):
                    try:
                        with _PADDLE_OCR_LOCK:
                            predict = getattr(engine, "predict", None)
                            if callable(predict):
                                ocr_result = predict(processed)
                            else:
                                # PaddleOCR 2.x fallback; 3.x exposes predict().
                                ocr_result = engine.ocr(processed)
                            final_texts = _parse_paddle_ocr_result(ocr_result)
                        break
                    except Exception as exc:
                        if (
                            device_attempt == 0
                            and isinstance(_PADDLE_OCR_DEVICE, str)
                            and _PADDLE_OCR_DEVICE.lower().startswith("gpu")
                        ):
                            logger.debug(f"PaddleOCR GPU 推理失败，切换到 CPU: {exc}")
                            engine = _init_paddle_ocr(preferred_device="cpu")
                            if engine is None:
                                had_error = True
                                break
                            continue
                        logger.debug(f"PaddleOCR 识别失败 (模式{preprocess_mode}): {exc}")
                        had_error = True
                        break

                if final_texts:
                    logger.debug(
                        f"PaddleOCR 提取文本成功 (预处理模式{preprocess_mode}): {' '.join(final_texts)} 来自 {img_url}"
                    )
                    break
                elif engine is None:
                    break
                else:
                    logger.debug(f"PaddleOCR 预处理模式{preprocess_mode}未识别出文本，尝试下一模式")

            if not final_texts:
                logger.debug(f"PaddleOCR 所有预处理模式均未识别出文本 来自 {img_url}")

            if final_texts:
                # 将多行结果合并为一行，交给大模型进一步理解
                return OCRResult(" ".join(final_texts), success=True)
            return OCRResult(success=not had_error)
        except Exception as exc:
            logger.debug(f"PaddleOCR 识别失败: {exc}")
            return OCRResult()

    return OCRResult()


def _recognize_ocr_image(image_bytes: bytes, img_url: str, config: dict) -> OCRResult:
    # 保留原有优先级：外部视觉 > 本地（未配置外部时）> HTTP fallback。
    has_primary = is_vision_ocr_enabled(config) or config["enable_local"]
    result = OCRResult()
    if is_vision_ocr_enabled(config):
        result = vision_ocr_result(image_bytes, config)
    elif config["enable_local"]:
        result = _local_ocr_result(image_bytes, img_url)
    if result.text:
        return result

    if config["http_endpoint"]:
        fallback = _call_http_ocr(config["http_endpoint"], image_bytes, img_url)
        if fallback.text or not has_primary:
            return fallback
        # 任一引擎暂时失败时使用短重试窗口，不能让空白兜底掩盖故障。
        return OCRResult(success=result.success and fallback.success)
    return result


def ocr_image_to_text(img_url: str) -> str:
    """按任务配置识别题目图片，缓存有界且临时网络失败可短期重试。"""
    if not img_url:
        return ""
    config = get_ocr_config()
    if not (is_vision_ocr_enabled(config) or config["enable_local"] or config["http_endpoint"]):
        return ""
    fingerprint = ocr_config_fingerprint(config)
    session = get_current_session()
    # 缓存键存会话令牌而非会话对象：令牌随会话消亡，已关闭 Session 不会
    # 因 LRU 未淘汰而无法回收，id 复用也不会命中其他账号的缓存。
    url_key = (_session_cache_token(session), img_url, fingerprint)
    persist = _OCR_PERSISTENT_CACHE
    with _OCR_URL_LOCKS[hash(url_key) % len(_OCR_URL_LOCKS)]:
        cached = _get_ocr_cache(_OCR_URL_CACHE, url_key)
        if cached is not None:
            return cached.text

        if persist is not None:
            persisted = persist.get(img_url, fingerprint)
            if persisted is not None:
                # 持久缓存命中：跳过下载与识别。
                result = OCRResult(persisted, success=True)
                _put_ocr_cache(_OCR_URL_CACHE, url_key, result)
                return result.text

        result = OCRResult()
        try:
            image_bytes = _download_ocr_image(img_url, session)
            if image_bytes is not None:
                content_key = (hashlib.sha256(image_bytes).hexdigest(), fingerprint)
                with _OCR_CONTENT_LOCKS[hash(content_key) % len(_OCR_CONTENT_LOCKS)]:
                    result = _get_ocr_cache(_OCR_CONTENT_CACHE, content_key)
                    if result is None:
                        result = _recognize_ocr_image(image_bytes, img_url, config)
                        _put_ocr_cache(_OCR_CONTENT_CACHE, content_key, result)
        except Exception as exc:
            logger.debug(f"题目图片 OCR 失败: {exc}")
            result = OCRResult()
        _put_ocr_cache(_OCR_URL_CACHE, url_key, result)
        if persist is not None and result.success and result.text:
            persist.put(img_url, fingerprint, result.text)
        return result.text


_ocr_image_to_text = ocr_image_to_text

__all__ = ["ocr_image_to_text"]
