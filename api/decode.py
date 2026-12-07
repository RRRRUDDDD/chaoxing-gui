# -*- coding: utf-8 -*-
"""
超星学习通数据解析模块

该模块负责解析超星学习通平台的课程、章节、任务点等各种数据，
并转换为程序内部使用的结构化数据格式。
"""
import hashlib
import itertools
import json
import re
import os
import tempfile
import threading
import time
import io
import weakref
from collections import OrderedDict
from collections.abc import Mapping
from pathlib import Path
from typing import List, Dict, Tuple, Any, Optional, Union

from bs4 import BeautifulSoup, Comment, Declaration, Doctype, NavigableString, ProcessingInstruction

from api.exceptions import FontDecodeError
from api.font_decoder import FontDecoder
from api.logger import logger
from api.paths import data_dir
from api.question_images import (
    download_image,
    extract_image_text,
    extract_image_text_with_meta,
    extract_latex_formula,
)
from api.config import GlobalConst as gc
from api.session import get_current_session
from api.vision_ocr import (
    OCRResult,
    get_ocr_config,
    is_vision_ocr_enabled,
    ocr_config_fingerprint,
    vision_ocr_result,
)
import requests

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
# HTTP fallback OCR 与外部视觉 OCR 各自复用连接（requests.Session 官方线程安全）。
_HTTP_OCR_SESSION = requests.Session()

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
        ocr_resp = _HTTP_OCR_SESSION.post(ocr_endpoint, files=files, timeout=20)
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


def _ocr_image_to_text(img_url: str) -> str:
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


def _normalize_bool(value: Union[str, bool, int, float]) -> bool:
    """统一转换布尔值，避免字符串 'false' 被当成 True 等问题"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {"true", "1", "yes", "y", "passed"}
    return False


def decode_course_list(html_text: str) -> List[Dict[str, str]]:
    """
    解析课程列表页面，提取课程信息
    
    Args:
        html_text: 课程列表页面的HTML内容
        
    Returns:
        课程信息列表，每个课程包含id、title、teacher等信息
    """
    logger.trace("开始解码课程列表...")
    soup = BeautifulSoup(html_text, "lxml")
    raw_courses = soup.select("div.course")
    course_list = []
    
    for course in raw_courses:
        # 跳过未开放课程
        if course.select_one("a.not-open-tip") or course.select_one("div.not-open-tip"):
            continue
        
        course_detail = {
            "id": course.attrs["id"],
            "info": course.attrs["info"],
            "roleid": course.attrs["roleid"],
            "clazzId": course.select_one("input.clazzId").attrs["value"],
            "courseId": course.select_one("input.courseId").attrs["value"],
            "cpi": re.findall(r"cpi=(.*?)&", course.select_one("a").attrs["href"])[0],
            "title": course.select_one("span.course-name").attrs["title"],
            "desc": course.select_one("p.margint10").attrs["title"] if course.select_one("p.margint10") else "",
            "teacher": course.select_one("p.color3").attrs["title"]
        }
        course_list.append(course_detail)
    
    return course_list


def decode_course_folder(html_text: str) -> List[Dict[str, str]]:
    """
    解析二级课程列表页面，提取文件夹信息
    
    Args:
        html_text: 二级课程列表页面的HTML内容
        
    Returns:
        课程文件夹信息列表
    """
    logger.trace("开始解码二级课程列表...")
    soup = BeautifulSoup(html_text, "lxml")
    raw_courses = soup.select("ul.file-list>li")
    course_folder_list = []
    
    for course in raw_courses:
        if not course.attrs.get("fileid"):
            continue
            
        course_folder_detail = {
            "id": course.attrs["fileid"],
            "rename": course.select_one("input.rename-input").attrs["value"]
        }
        course_folder_list.append(course_folder_detail)
    
    return course_folder_list


def decode_job_progress(html_text: str):
    """Only accept an explicit, consistent platform aggregate; never infer it."""
    soup = BeautifulSoup(html_text, "lxml")
    for node in soup(["script", "style"]):
        node.decompose()
    values = re.findall(r"已完成任务点\s*[:：]\s*(\d+)\s*/\s*(\d+)", soup.get_text(" ", strip=True))
    if not values or len(set(values)) != 1:
        return None
    done, total = map(int, values[0])
    return {"done": done, "total": total} if 0 <= done <= total else None


def decode_course_point(html_text: str) -> Dict[str, Any]:
    """
    解析章节列表页面，提取章节点信息
    
    Args:
        html_text: 章节列表页面的HTML内容
        
    Returns:
        章节信息字典，包含是否锁定状态和章节点列表
    """
    logger.trace("开始解码章节列表...")
    soup = BeautifulSoup(html_text, "lxml")
    course_point = {
        "hasLocked": False,  # 用于判断该课程任务是否是需要解锁
        "points": [],
        "jobProgress": decode_job_progress(html_text),
    }

    for chapter_unit in soup.find_all("div", class_="chapter_unit"):
        points = _extract_points_from_chapter(chapter_unit)
        # 检查是否有锁定内容
        for point in points:
            if point.get("need_unlock", False):
                course_point["hasLocked"] = True
                
        course_point["points"].extend(points)
    
    return course_point


def _extract_points_from_chapter(chapter_unit) -> List[Dict[str, Any]]:
    """
    从章节单元中提取章节点信息
    
    Args:
        chapter_unit: BeautifulSoup对象，表示一个章节单元
        
    Returns:
        章节点信息列表
    """
    point_list = []
    raw_points = chapter_unit.find_all("li")
    
    for raw_point in raw_points:
        point = raw_point.div
        if "id" not in point.attrs:
            continue

        id_match = re.fullmatch(r"cur(\d{1,20})", point.attrs["id"])
        if id_match is None:
            logger.warning("跳过未识别的章节点 id: {}", point.attrs["id"])
            continue
        point_id = id_match.group(1)
        point_title = point.select_one("a.clicktitle").text.replace("\n", "").strip()
        
        # 提取任务数量
        job_count = 1  # 默认为1
        need_unlock = False
        if point.select_one("input.knowledgeJobCount"):
            job_count = point.select_one("input.knowledgeJobCount").attrs["value"]
        elif point.select_one("span.bntHoverTips") and "解锁" in point.select_one("span.bntHoverTips").text:
            need_unlock = True
            
        # 判断是否已完成
        is_finished = False
        if point.select_one("span.bntHoverTips") and "已完成" in point.select_one("span.bntHoverTips").text:
            is_finished = True
            
        point_detail = {
            "id": point_id,
            "title": point_title,
            "jobCount": job_count,
            "has_finished": is_finished,
            "need_unlock": need_unlock
        }
        point_list.append(point_detail)
        
    return point_list


_CARD_ARG = re.compile(r"\bmArg\s*=\s*(?=\{)")


def card_page_has_payload(html_text: str) -> bool:
    """A knowledge card page exists when it carries mArg or a locked-chapter marker."""
    return "章节未开放" in html_text or _CARD_ARG.search(html_text) is not None


def decode_course_card(html_text: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """
    解析任务点列表页面，提取任务点信息
    
    Args:
        html_text: 任务点列表页面的HTML内容
        
    Returns:
        待办任务点列表和任务信息的元组；passed_jobs 保留明确已完成的任务身份
    """
    logger.trace("开始解码任务点列表...")
    job_info = {"passed_jobs": []}
    
    # 检查章节是否未开放
    if "章节未开放" in html_text:
        job_info["notOpen"] = True
        return [], job_info

    # Match the object assignment. Pages also initialize `mArg = ""` first,
    # and stripping every space would destroy text inside JSON strings.
    match = _CARD_ARG.search(html_text)
    if not match:
        return [], job_info

    cards_data, _ = json.JSONDecoder().raw_decode(html_text[match.end():].lstrip())

    if not cards_data:
        return [], job_info

    # 提取任务信息
    job_info.update(_extract_job_info(cards_data))

    # 处理所有附件任务
    cards = cards_data.get("attachments", [])
    job_info["passed_jobs"] = _extract_passed_jobs(cards)
    job_list = _process_attachment_cards(cards)

    return job_list, job_info


def _extract_passed_jobs(cards: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """保留明确已完成任务的身份，允许完成后缺少 job 和播放参数。"""
    passed_jobs = []
    for card in cards:
        card_type = card.get("type", "")
        property_data = card.get("property", {})
        if not isinstance(card_type, str) or not isinstance(property_data, dict):
            continue
        is_read = card_type == "read"
        if not (_normalize_bool(card.get("isPassed", False)) or (
            is_read and _normalize_bool(property_data.get("read", False))
        )):
            continue

        # 与待办解析保持一致：无 job 的阅读任务优先，其余按直播特征识别。
        if is_read and card.get("job") is None:
            job_type = "read"
        else:
            job_type = "live" if is_live_card(card) else card_type.lower()
        if job_type not in {"video", "document", "workid", "read", "live"}:
            continue

        # 使用各任务解析器已有的 ID 来源，避免重试时同一任务产生不同的键。
        identity = {"jobid": card.get("jobid", "")}
        if job_type in {"video", "live"}:
            identity["objectid"] = card.get("objectId", "")
        elif job_type == "document":
            identity["objectid"] = property_data.get("objectid", "")
        elif job_type == "read":
            identity["id"] = property_data.get("id", "")
        if job_type == "live" and "jobid" not in card:
            live_id = card.get("id")
            if isinstance(live_id, (str, int)) and not isinstance(live_id, bool):
                identity["jobid"] = str(live_id)
        identity = {
            key: value for key, value in identity.items()
            if isinstance(value, (str, int)) and not isinstance(value, bool) and str(value).strip()
        }
        identifier = identity.get("jobid") or identity.get("objectid") or identity.get("id")
        if identifier is not None:
            passed_jobs.append({"type": job_type, **identity})
    return passed_jobs


def _extract_job_info(cards_data: Dict[str, Any]) -> Dict[str, Any]:
    """
    从卡片数据中提取任务基本信息
    
    Args:
        cards_data: 卡片数据字典
        
    Returns:
        任务基本信息字典
    """
    defaults = cards_data.get("defaults", {})
    if not defaults:
        return {}
        
    return {
        "ktoken": defaults.get("ktoken", ""),
        "mtEnc": defaults.get("mtEnc", ""),
        "reportTimeInterval": defaults.get("reportTimeInterval", 60),
        "defenc": defaults.get("defenc", ""),
        "cardid": defaults.get("cardid", ""),
        "cpi": defaults.get("cpi", ""),
        "qnenc": defaults.get("qnenc", ""),
        "knowledgeid": defaults.get("knowledgeid", "")
    }


def is_live_card(card: Dict[str, Any]) -> bool:
    """Use the same live markers for pending, passed and resource cards."""
    prop = card.get("property") or {}
    if not isinstance(prop, dict):
        return False
    types = (card.get("type"), prop.get("type"), prop.get("resourceType"))
    return (any(isinstance(value, str) and "live" in value.lower() for value in types)
            or any(prop.get(key) is not None for key in ("liveId", "streamName", "vdoid")))


def _process_attachment_cards(cards: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    处理所有附件任务卡片，强化直播任务识别逻辑
    
    Args:
        cards: 附件任务卡片列表
        
    Returns:
        处理后的任务列表
    """
    job_list = []
    
    for index, card in enumerate(cards):
        # 跳过已通过的任务（字符串/数字也能正确识别）
        card_passed = _normalize_bool(card.get("isPassed", False))
        card["isPassed"] = card_passed
        if card_passed:
            continue

        # 处理无job字段的特殊任务
        if card.get("job") is None:
            # 尝试识别阅读任务
            read_job = _process_read_task(card)
            if read_job:
                job_list.append(read_job)
            continue

        # 一开始就把超星api的屎山处理掉，不要用一个屎山行为掩盖另一个屎山 (指根据otherInfo中是否有courseId决定url拼接方式😂)
        # 清理otherInfo字段中的无效参数，这里优化了一下(保留了作者原来的注释TAT）
        if "otherInfo" in card:
            logger.trace("Fixing other info...")
            card["otherInfo"] = card["otherInfo"].split("&")[0]
            logger.trace(f"New info: {card['otherInfo']}")

        card_type = card.get("type", "").lower()
        if is_live_card(card):
            live_job = _process_live_task(card)
            if live_job:
                job_list.append(live_job)
        elif card_type == "video":
            video_job = _process_video_task(card)
            if video_job:
                job_list.append(video_job)
        elif card_type == "document":
            doc_job = _process_document_task(card)
            if doc_job:
                job_list.append(doc_job)
        elif card_type == "workid":
            work_job = _process_work_task(card)
            if work_job:
                job_list.append(work_job)
        else:
            logger.warning(f"Unknown card type: {card_type}")
            logger.warning(card)

    return job_list


def _process_live_task(card: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """处理直播类型任务，提取所有必要参数"""
    try:
        property_data = card.get("property", {})
        return {
            "type": "live",
            "jobid": card.get("jobid", str(card.get("id", ""))),  # 兼容不同格式的任务ID
            "name": property_data.get("title", property_data.get("name", "未知直播")),
            "otherinfo": card.get("otherInfo", ""),
            "property": property_data,  # 保留完整属性用于后续处理
            "mid": card.get("mid", ""),
            "objectid": card.get("objectId", ""),
            "aid": card.get("aid", ""),
            # 补充直播特有标识
            "liveId": property_data.get("liveId"),
            "streamName": property_data.get("streamName")
        }
    except Exception as e:
        logger.error(f"解析直播任务失败: {str(e)}, 任务数据: {str(card)[:200]}")
        return None
def _process_read_task(card: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """处理阅读类型任务"""
    read_flag = _normalize_bool(card.get("property", {}).get("read", False))
    if not (card.get("type") == "read" and not read_flag):
        return None
        
    return {
        "title": card.get("property", {}).get("title", ""),
        "type": "read",
        "id": card.get("property", {}).get("id", ""),
        "jobid": card.get("jobid", ""),
        "jtoken": card.get("jtoken", ""),
        "mid": card.get("mid", ""),
        "otherinfo": card.get("otherInfo", ""),
        "enc": card.get("enc", ""),
        "aid": card.get("aid", "")
    }


def _process_video_task(card: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """处理视频类型任务"""
    try:
        return {
            "type": "video",
            "jobid": card.get("jobid", ""),
            "name": card.get("property", {}).get("name", ""),
            "otherinfo": card.get("otherInfo", ""),
            "mid": card["mid"],  # 必须字段，如果不存在会抛出异常
            "objectid": card.get("objectId", ""),
            "aid": card.get("aid", ""),
            "playTime": card.get("playTime", 0),
            "rt": card.get("property", {}).get("rt", ""),
            "attDuration": card.get("attDuration", ""),
            "attDurationEnc": card.get("attDurationEnc", ""),
            "videoFaceCaptureEnc": card.get("videoFaceCaptureEnc", ""),
        }
    except KeyError:
        logger.warning("出现转码失败视频，已跳过...")
        return None


def _process_document_task(card: Dict[str, Any]) -> Dict[str, Any]:
    """处理文档类型任务"""
    return {
        "type": "document",
        "jobid": card.get("jobid", ""),
        "otherinfo": card.get("otherInfo", ""),
        "jtoken": card.get("jtoken", ""),
        "mid": card.get("mid", ""),
        "enc": card.get("enc", ""),
        "aid": card.get("aid", ""),
        "objectid": card.get("property", {}).get("objectid", "")
    }


def _process_work_task(card: Dict[str, Any]) -> Dict[str, Any]:
    """处理作业类型任务"""
    return {
        "type": "workid",
        "jobid": card.get("jobid", ""),
        "otherinfo": card.get("otherInfo", ""),
        "mid": card.get("mid", ""),
        "enc": card.get("enc", ""),
        "aid": card.get("aid", "")
    }


def _find_cxsecret_style(soup: BeautifulSoup):
    """查找页面中的 font-cxsecret 样式节点（兼容章节测验与 mooc2/work/dowork）。"""
    style_tag = soup.find("style", id="cxSecretStyle")
    if style_tag and style_tag.text:
        return style_tag
    for candidate in soup.find_all("style"):
        text = candidate.text or ""
        if "font-cxsecret" in text and "data:application/font-ttf" in text:
            return candidate
    return None


def _is_dowork_question(div_tag) -> bool:
    """判断单个题目容器是否为 /mooc-ans/mooc2/work/dowork 结构。"""
    if div_tag is None:
        return False
    if div_tag.find("div", class_="TiMu") is not None:
        return False
    classes = set(div_tag.get("class") or ())
    return (
        "questionLi" in classes
        or div_tag.select_one(".mark_name, .stem_answer, .readComprehensionQues, .B-info") is not None
    )


def decode_questions_info(html_content: str) -> Dict[str, Any]:
    """
    解析题目信息，提取表单数据和问题列表
    
    Args:
        html_content: 题目页面HTML内容
        
    Returns:
        包含表单数据和问题列表的字典
    """
    soup = BeautifulSoup(html_content, "lxml")
    form_tag = soup.find("form", id="submitForm") or soup.find("form")
    form_data = _extract_form_data(soup, form_tag=form_tag)
    
    # Reuse the soup already built for this page instead of parsing it again.
    style_tag = _find_cxsecret_style(soup)
    font_decoder = None
    if style_tag and style_tag.text:
        font_decoder = FontDecoder()
        font_decoder.load_style(style_tag.text)
    else:
        logger.warning("未找到字体文件，可能是未加密的题目不进行解密")
    
    # 处理所有问题
    questions: List[Dict[str, Any]] = []
    top_question_ids: List[str] = []
    undecodable = None

    search_root = form_tag if form_tag is not None else soup
    question_divs = search_root.find_all("div", class_="singleQuesId")
    if not question_divs:
        question_divs = search_root.find_all("div", class_="questionLi")
    if not question_divs and search_root is not soup:
        question_divs = soup.find_all("div", class_="singleQuesId") or soup.find_all("div", class_="questionLi")

    for seq_idx, div_tag in enumerate(question_divs, 1):
        is_dowork = _is_dowork_question(div_tag)
        qid = str(div_tag.attrs.get("data") or "").strip()
        if qid and qid not in top_question_ids:
            top_question_ids.append(qid)
        try:
            if is_dowork:
                parsed_items = _process_dowork_question(div_tag, font_decoder, seq_index=seq_idx)
            else:
                q_item = _process_question(div_tag, font_decoder)
                parsed_items = [q_item] if q_item else []
        except FontDecodeError as exc:
            # Undecoded glyphs would only mislead the question bank; keep the
            # raw text for logging and let the question take the no-answer path.
            undecodable = exc
            if is_dowork:
                parsed_items = _process_dowork_question(div_tag, None, seq_index=seq_idx)
            else:
                q_item = _process_question(div_tag)
                parsed_items = [q_item] if q_item else []
            for item in parsed_items:
                item["undecodable"] = True
        questions.extend(parsed_items)
    if undecodable is not None:
        logger.warning("加密字体无法解码，相关题目按无答案处理: {}", undecodable)
    
    # 更新表单数据
    form_data["questions"] = questions
    if top_question_ids:
        form_data["answerwqbid"] = ",".join(top_question_ids) + ","
    else:
        form_data["answerwqbid"] = ",".join([q["id"] for q in questions]) + ","
    
    return form_data


def decode_homework_page(html_content: str) -> Dict[str, Any]:
    """解析独立作业页面（/mooc-ans/mooc2/work/dowork），返回表单元信息与全部题目列表。"""
    soup = BeautifulSoup(html_content, "lxml")
    form_tag = soup.find("form", id="submitForm") or soup.find("form")
    data = decode_questions_info(html_content)

    top_ids: List[str] = []
    for q in data.get("questions", []):
        top_id = str(q.get("parent_id") or q.get("id") or "").strip()
        if top_id and top_id not in top_ids:
            top_ids.append(top_id)

    title_node = soup.select_one(".mark_title, .h2_subject, title")
    hw_title = title_node.get_text(" ", strip=True) if title_node else ""

    data["form_action"] = str(form_tag.get("action") or "").strip() if form_tag else ""
    data["form_method"] = str(form_tag.get("method") or "post").strip().lower() if form_tag else "post"
    data["top_question_ids"] = top_ids
    data["homework_title"] = hw_title
    if top_ids:
        data["answerwqbid"] = ",".join(top_ids) + ","
    return data


def _extract_form_data(soup: BeautifulSoup, *, form_tag=None) -> Dict[str, Any]:
    """从BeautifulSoup对象中提取表单数据"""
    form_data = {}
    if form_tag is None:
        form_tag = soup.find("form", id="submitForm") or soup.find("form")
    
    if not form_tag:
        return form_data
    
    # 提取所有非答案字段的input
    for input_tag in form_tag.find_all("input"):
        if "name" not in input_tag.attrs or "answer" in input_tag.attrs["name"]:
            continue
        form_data[input_tag.attrs["name"]] = input_tag.attrs.get("value", "")
    
    return form_data


def _process_question(div_tag, font_decoder=None) -> Dict[str, Any]:
    """处理单个问题"""
    # 提取问题ID和题目类型
    question_id = div_tag.attrs.get("data", "")
    q_type_code = div_tag.find("div", class_="TiMu").attrs.get("data", "")
    q_type = _get_question_type(q_type_code)
    
    # 提取题目内容和选项
    title_div = div_tag.find("div", class_="Zy_TItle")
    options_list = div_tag.find("ul").find_all("li") if div_tag.find("ul") else []
    
    # 解析题目和选项
    raw_title, image_urls = extract_image_text(title_div)
    raw_options, q_options = [], []
    for li in options_list:
        choice = _extract_choices(li, font_decoder)
        q_options.append(choice)
        text, urls = extract_image_text(li)
        if urls and font_decoder:
            text = font_decoder.decode(text)
        raw_options.append(text if urls else choice)
        image_urls.extend(urls)
    if font_decoder:
        raw_title = font_decoder.decode(raw_title)
    q_title = _extract_title(title_div, font_decoder)
    q_options.sort()
    q_options = '\n'.join(q_options)
    
    # 初始化答题字段：至少包含 answer{id} 和 answertype{id}
    answer_field: Dict[str, Any] = {
        f"answer{question_id}": "",
        f"answertype{question_id}": q_type_code,
    }

    # 兼容填空题等可能存在的多个 answer* 字段（例如 answer{id}_0 等）：
    # 收集当前题目 div 下所有 name 中包含 "answer" 且与本题相关的 input 字段名，
    # 以便后续按照原始字段名回填答案。
    for input_tag in div_tag.find_all(["input", "textarea"]):
        name = input_tag.attrs.get("name", "")
        if not name or "answer" not in name:
            continue
        # 仅保留与当前题目 ID 相关的字段，避免污染其他题目的字段
        if question_id and question_id not in name:
            continue
        if name not in answer_field:
            answer_field[name] = input_tag.attrs.get("value", "")

    material_text = _extract_shared_material(div_tag, font_decoder)

    return {
        "id": question_id,
        "title": q_title,
        "options": q_options,
        "type": q_type,
        "answerField": answer_field,
        **({"material": material_text} if material_text else {}),
        **({"_image_context": {"title": raw_title, "options": "\n".join(raw_options), "urls": image_urls}}
           if image_urls else {}),
    }


def _extract_shared_material(div_tag, font_decoder=None) -> str:
    """提取共享阅读/材料题干（若当前子题归属于阅读理解或材料容器）。"""
    if not div_tag:
        return ""
    direct_attr = str(div_tag.attrs.get("data-material") or "").strip()
    if direct_attr:
        return font_decoder.decode(direct_attr) if font_decoder else direct_attr

    parent = div_tag.parent
    while parent is not None and getattr(parent, "name", None) not in (None, "form", "body", "html", "[document]"):
        classes = " ".join(parent.get("class") or ()).lower()
        is_material_container = any(
            token in classes for token in ("readcomprehension", "reading", "material", "passage", "timu", "questionli")
        )
        if is_material_container:
            # Look for a material/stem element owned by the ancestor container (not inside div_tag)
            for selector in (
                ".reading_tit",
                ".read_title",
                ".material_content",
                ".material",
                ".passage",
                ".Zy_TItle",
                ".mark_name",
            ):
                candidate = parent.select_one(selector)
                if candidate is None or candidate is div_tag or div_tag in candidate.parents:
                    continue
                if candidate in div_tag.descendants:
                    continue
                # Ensure candidate is not inside a sibling singleQuesId
                sibling_q = candidate.find_parent("div", class_="singleQuesId")
                if sibling_q is not None and sibling_q is not parent:
                    continue
                text = _extract_title(candidate, font_decoder).strip()
                if text:
                    return text
        parent = parent.parent
    return ""


def _get_question_type(type_code: str, type_name: str = "") -> str:
    """根据题型代码（及可选题型名称）返回规范化题型名称"""
    code = str(type_code or "").strip()
    name = str(type_name or "").strip()

    type_map = {
        "0": "single",      # 单选题
        "1": "multiple",    # 多选题
        "2": "completion",  # 填空题
        "3": "judgement",   # 判断题
        "4": "shortanswer", # 简答题
        "11": "matching",   # 连线题
    }
    if code == "4" and "翻译" in name:
        return "translation"

    if code in type_map:
        return type_map[code]

    # 独立作业扩展题型（如 5/6/10 论述/计算/翻译 或仅通过 typename 标识的题型）
    if name:
        if "连线" in name:
            return "matching"
        if "多选" in name:
            return "multiple"
        if "单选" in name:
            return "single"
        if "判断" in name:
            return "judgement"
        if "填空" in name or "分录" in name:
            return "completion"
        if "翻译" in name:
            return "translation"
        if any(token in name for token in ("简答", "论述", "计算", "问答")):
            return "shortanswer"

    if code in ("5", "6"):
        return "shortanswer"
    if code == "10":
        return "translation"

    logger.info(f"未知题型代码 -> {code} ({name})")
    return "unknown"


_TITLE_END_CLASSES = frozenset({"clear", "stem_answer", "readComprehensionQues", "B-info", "B-answerCon"})
_DISPLAY_NUM_RE = re.compile(r"^\s*[（(]?\s*(\d+)\s*[)）.．、]?\s*")
_LEADING_NUM_RE = re.compile(r"^\s*(?:\d+\s*[.．、]|[（(]\s*\d+\s*[)）])\s*")


def _extract_display_number(node, fallback: int) -> str:
    if node is not None:
        text = node.get_text(" ", strip=True)
        match = _DISPLAY_NUM_RE.match(text)
        if match:
            return match.group(1)
    return str(fallback)


def _strip_meta_and_extract_stem(root_node, title_node, meta_selector: str, font_decoder=None) -> Tuple[str, str, List[str]]:
    """提取 dowork 题干（包含标题后至答题区前的富文本兄弟节点），返回 (title, raw_title, image_urls)。"""
    if title_node is None:
        return "", "", []

    wrapper = BeautifulSoup("<div></div>", "lxml").div
    sibling = title_node
    while sibling is not None:
        if getattr(sibling, "name", None):
            sib_classes = set(sibling.get("class") or ())
            if sibling is not title_node and (
                sibling.name in ("input", "form")
                or bool(sib_classes & _TITLE_END_CLASSES)
            ):
                break
            cloned = BeautifulSoup(str(sibling), "lxml").find(sibling.name)
            if cloned is not None:
                for junk in cloned.select("script, style, input"):
                    junk.decompose()
                if sibling is title_node and meta_selector:
                    for meta in cloned.select(meta_selector):
                        meta.decompose()
                wrapper.append(cloned)
        sibling = sibling.next_sibling

    raw_title, image_urls = extract_image_text(wrapper)
    if font_decoder:
        raw_title = font_decoder.decode(raw_title)
    clean_title = _extract_title(wrapper, font_decoder)
    clean_title = _LEADING_NUM_RE.sub("", clean_title).strip()
    raw_title = _LEADING_NUM_RE.sub("", raw_title).strip()
    return clean_title, raw_title, image_urls


def _extract_dowork_choices(
    container,
    option_selector: str,
    q_type: str,
    font_decoder=None,
) -> Tuple[List[str], List[str], List[str]]:
    """提取 dowork 单选/多选/判断题选项，返回 (q_options, raw_options, image_urls)。"""
    q_options: List[str] = []
    raw_options: List[str] = []
    image_urls: List[str] = []

    nodes = container.select(option_selector)
    for idx, opt_node in enumerate(nodes):
        label_el = opt_node.select_one("span[data]")
        raw_label = str(label_el.get("data") or "").strip() if label_el else ""
        if q_type == "judgement":
            label = chr(ord("A") + idx)
        else:
            label = raw_label.upper() if raw_label else chr(ord("A") + idx)

        text_el = opt_node.select_one(".answer_p") or opt_node
        choice_text = _extract_title(text_el, font_decoder).strip()
        img_text, urls, has_latex = extract_image_text_with_meta(text_el)
        if urls and font_decoder:
            img_text = font_decoder.decode(img_text)
        if urls:
            image_urls.extend(urls)
        display = f"{label}. {choice_text}" if choice_text else label
        raw_display = f"{label}. {img_text.strip()}" if (urls and img_text.strip()) else display
        q_options.append(display)
        raw_options.append(raw_display)

    return q_options, raw_options, image_urls


def _extract_dowork_matching(div_tag, font_decoder=None) -> Tuple[List[str], List[str], List[str], Dict[str, Any]]:
    """提取连线题第1组/第2组条目及内部 data 映射（参考 uxuescript/matching.js）。"""
    group_selectors = (
        ".stem_answer .line_wid_half.fl .lineCt",
        ".stem_answer .line_wid_half.fr .lineCt",
    )
    groups: List[List[Dict[str, str]]] = [[], []]
    options: List[str] = []
    raw_options: List[str] = []
    image_urls: List[str] = []

    for g_idx, selector in enumerate(group_selectors):
        for item_idx, item in enumerate(div_tag.select(selector), 1):
            label_el = item.select_one("span[data]")
            if label_el is None:
                continue
            label = label_el.get_text(" ", strip=True).rstrip(".．、:：") or str(item_idx)
            internal_val = str(label_el.get("data") or label).strip()
            text_el = item.select_one(".wid350") or item
            item_text = _extract_title(text_el, font_decoder).strip()
            img_text, urls, _ = extract_image_text_with_meta(text_el)
            if urls and font_decoder:
                img_text = font_decoder.decode(img_text)
            if urls:
                image_urls.extend(urls)
            groups[g_idx].append({"label": label, "value": internal_val, "text": item_text})
            line = f"第{g_idx + 1}组 {label} {item_text}".strip()
            raw_line = f"第{g_idx + 1}组 {label} {img_text.strip()}".strip() if urls else line
            options.append(line)
            raw_options.append(raw_line)

    template = None
    qid = str(div_tag.attrs.get("data") or "").strip()
    ans_input = div_tag.find("input", attrs={"name": f"answer{qid}"}) if qid else None
    if ans_input is not None and ans_input.get("value"):
        try:
            parsed = json.loads(ans_input.get("value", ""))
            if isinstance(parsed, list):
                template = parsed
        except (ValueError, TypeError):
            template = None

    meta = {"group1": groups[0], "group2": groups[1], "template": template}
    return options, raw_options, image_urls, meta


def _collect_dowork_answer_fields(div_tag, question_id: str, q_type_code: str) -> Tuple[Dict[str, Any], List[str]]:
    """收集 dowork 题目下所有提交相关字段（含 answer{id}、answerEditor{id}N、answer{id}_N、tiankongsize{id}）。"""
    answer_field: Dict[str, Any] = {
        f"answer{question_id}": "",
        f"answertype{question_id}": q_type_code,
    }
    blank_fields: List[str] = []
    editor_prefix = f"answerEditor{question_id}"
    underscore_prefix = f"answer{question_id}_"

    for tag in div_tag.find_all(["input", "textarea"]):
        name = str(tag.attrs.get("name") or "").strip()
        if not name:
            continue
        if question_id and question_id not in name:
            continue
        if name.startswith(f"tiankongsize{question_id}"):
            answer_field[name] = str(tag.attrs.get("value") or "")
            continue
        if "answer" not in name:
            continue
        initial_val = tag.get_text() if tag.name == "textarea" else str(tag.attrs.get("value") or "")
        answer_field[name] = initial_val
        if name.startswith(editor_prefix) and name[len(editor_prefix):].isdigit():
            if name not in blank_fields:
                blank_fields.append(name)
        elif name.startswith(underscore_prefix) and name[len(underscore_prefix):].isdigit():
            if name not in blank_fields:
                blank_fields.append(name)

    if blank_fields:
        def _blank_sort_key(field_name: str) -> int:
            if field_name.startswith(editor_prefix):
                return int(field_name[len(editor_prefix):])
            return int(field_name[len(underscore_prefix):])
        blank_fields.sort(key=_blank_sort_key)

    return answer_field, blank_fields


def _process_dowork_reading(
    div_tag,
    parent_qid: str,
    parent_num: str,
    parent_type_code: str,
    passage_text: str,
    passage_raw: str,
    passage_images: List[str],
    font_decoder=None,
) -> List[Dict[str, Any]]:
    """解析阅读理解/材料共享子题（.readComprehensionQues > .reading_answer）。"""
    reading_box = div_tag.select_one(".readComprehensionQues")
    sub_nodes = reading_box.select(":scope > .reading_answer") if reading_box else []
    if not sub_nodes and reading_box:
        sub_nodes = reading_box.select(".reading_answer")

    if not sub_nodes:
        return [{
            "id": parent_qid,
            "display_num": parent_num,
            "title": passage_text or f"第 {parent_num} 题（阅读理解）",
            "options": "",
            "type": "unknown",
            "answerField": {f"answer{parent_qid}": "", f"answertype{parent_qid}": parent_type_code},
            "unsupported": True,
            "unsupported_reason": "未解析到阅读理解子题结构",
        }]

    # 保留原始 answer{parent_qid} 值以支持部分求解回填
    parent_input = div_tag.find("input", attrs={"name": f"answer{parent_qid}"})
    parent_existing_raw = str(parent_input.get("value") or "") if parent_input is not None else ""

    results: List[Dict[str, Any]] = []
    for sub_idx, sub in enumerate(sub_nodes, 1):
        sub_qtid = str(sub.get("data") or f"{parent_qid}_{sub_idx}").strip()
        item_id = str(sub.get("itemid") or sub.get("itemId") or "").strip()
        sub_qtype_code = str(sub.get("qtype") or "").strip()
        type_el = sub.select_one(".read_type")
        sub_type_name = type_el.get_text(" ", strip=True) if type_el else ""
        sub_qtype = _get_question_type(sub_qtype_code, sub_type_name)

        tit_el = sub.select_one(".reader_answer_tit")
        sub_num = _extract_display_number(tit_el, sub_idx)
        display_num = f"{parent_num}.{sub_num}"
        sub_title, sub_raw_title, sub_images = _strip_meta_and_extract_stem(
            sub, tit_el, ".read_type", font_decoder,
        )

        option_selector = ".stem_answer > .hoverDiv" if sub.select(".stem_answer > .hoverDiv") else ".stem_answer .answerBg"
        q_options, raw_options, opt_images = _extract_dowork_choices(sub, option_selector, sub_qtype, font_decoder)
        all_images = [*passage_images, *sub_images, *opt_images]

        blank_fields: List[str] = []
        if sub_qtype == "completion":
            blank_num_el = sub.select_one(f"#blankNum{sub_qtid}") or sub.select_one("input[id^='blankNum']")
            blank_count = 0
            if blank_num_el and str(blank_num_el.get("value") or "").isdigit():
                blank_count = int(blank_num_el.get("value"))
            else:
                blank_count = len(sub.select("textarea[id^='answerEditor'], input[type='text']"))
            blank_fields = [f"answerEditor{sub_qtid}{i}" for i in range(1, blank_count + 1)]

        unsupported = False
        unsupported_reason = ""
        if not item_id:
            unsupported = True
            unsupported_reason = "阅读理解子题缺少 itemId"
        elif sub_qtype not in ("single", "multiple", "judgement", "completion", "shortanswer", "translation"):
            unsupported = True
            unsupported_reason = f"暂不支持的阅读理解子题类型（{sub_type_name or sub_qtype_code or '未知'}）"
        elif sub_qtype in ("single", "multiple") and not q_options:
            unsupported = True
            unsupported_reason = "阅读理解选择题缺少选项"
        elif sub_qtype == "completion" and not blank_fields:
            unsupported = True
            unsupported_reason = "阅读理解填空题缺少空位"

        sub_answer_field: Dict[str, Any] = {
            f"answer{sub_qtid}": "",
            f"answertype{sub_qtid}": sub_qtype_code,
        }
        for bf in blank_fields:
            sub_answer_field[bf] = ""

        entry: Dict[str, Any] = {
            "id": sub_qtid,
            "parent_id": parent_qid,
            "parent_type_code": parent_type_code,
            "parent_existing_answer": parent_existing_raw,
            "item_id": item_id,
            "sub_qtype_code": sub_qtype_code,
            "is_reading_sub": True,
            "display_num": display_num,
            "title": sub_title,
            "options": "\n".join(q_options),
            "type": sub_qtype,
            "material": passage_text,
            "answerField": sub_answer_field,
        }
        if blank_fields:
            entry["blankFields"] = blank_fields
            entry["blankCount"] = len(blank_fields)
        if unsupported:
            entry["unsupported"] = True
            entry["unsupported_reason"] = unsupported_reason
        if all_images:
            combined_raw_title = f"{passage_raw}\n{sub_raw_title}".strip() if passage_raw else sub_raw_title
            entry["_image_context"] = {
                "title": combined_raw_title,
                "options": "\n".join(raw_options),
                "urls": all_images,
            }
        results.append(entry)
    return results


def _process_dowork_shared_options(
    div_tag,
    parent_qid: str,
    parent_num: str,
    parent_type_code: str,
    stem_text: str,
    stem_images: List[str],
    font_decoder=None,
) -> List[Dict[str, Any]]:
    """解析共用备选答案题组（.B-info，参考 uxuescript/folio.js parseShared）。"""
    shared_opts: List[str] = []
    for opt in div_tag.select(".stem_answer.padleft20 > .padbtom10"):
        label_el = opt.select_one(":scope > span")
        text_el = opt.select_one(".p_wid805")
        if label_el is None or text_el is None:
            continue
        label = label_el.get_text(" ", strip=True).rstrip(".")
        text = _extract_title(text_el, font_decoder).strip()
        shared_opts.append(f"{label}. {text}")

    material_lines = [stem_text] if stem_text else []
    if shared_opts:
        material_lines.append("共用备选答案：")
        material_lines.extend(shared_opts)
    material_text = "\n".join(material_lines)

    sub_items = div_tag.select(".B-answer-ct")
    if not sub_items:
        return [{
            "id": parent_qid,
            "display_num": parent_num,
            "title": stem_text or f"第 {parent_num} 题（共用选项题）",
            "options": "\n".join(shared_opts),
            "type": "unknown",
            "answerField": {f"answer{parent_qid}": "", f"answertype{parent_qid}": parent_type_code},
            "unsupported": True,
            "unsupported_reason": "未解析到共用选项子题",
        }]

    results: List[Dict[str, Any]] = []
    for idx, item in enumerate(sub_items, 1):
        tit = item.select_one(".B-tit")
        sub_num = _extract_display_number(tit, idx)
        display_num = f"{parent_num}.{sub_num}"
        sub_title = _LEADING_NUM_RE.sub("", _extract_title(tit, font_decoder)).strip() if tit else ""
        choice_labels = [
            str(span.get("choice_name") or "").strip().upper()
            for span in item.select(".B-answerCon > span[choice_name]")
            if str(span.get("choice_name") or "").strip()
        ]
        # 仅当子题存在可直接回填的命名表单字段时才允许自动回填，否则显式标记 unsupported
        named_input = item.find("input", attrs={"name": True})
        if named_input is not None:
            field_name = str(named_input.get("name"))
            entry: Dict[str, Any] = {
                "id": f"{parent_qid}.{sub_num}",
                "parent_id": parent_qid,
                "display_num": display_num,
                "title": sub_title,
                "options": "\n".join(shared_opts) if shared_opts else "\n".join(f"{c}. {c}" for c in choice_labels),
                "type": "single",
                "material": material_text,
                "answerField": {field_name: str(named_input.get("value") or "")},
                "primaryAnswerKey": field_name,
            }
            if stem_images:
                entry["_image_context"] = {"title": f"{material_text}\n{sub_title}", "options": entry["options"], "urls": list(stem_images)}
            results.append(entry)
        else:
            results.append({
                "id": f"{parent_qid}.{sub_num}",
                "parent_id": parent_qid,
                "display_num": display_num,
                "title": sub_title,
                "options": "\n".join(shared_opts),
                "type": "single",
                "material": material_text,
                "answerField": {},
                "unsupported": True,
                "unsupported_reason": "共用选项题缺少可安全回填的表单字段，需人工补答",
            })
    return results


def _process_dowork_question(div_tag, font_decoder=None, *, seq_index: int = 1) -> List[Dict[str, Any]]:
    """解析 /mooc-ans/mooc2/work/dowork 中的单个题目容器，返回题目列表（复合题会展开为子题）。"""
    question_id = str(div_tag.attrs.get("data") or "").strip()
    if not question_id:
        id_attr = str(div_tag.attrs.get("id") or "")
        match = re.search(r"(\d+)$", id_attr)
        question_id = match.group(1) if match else str(seq_index)

    type_input = (
        div_tag.find("input", attrs={"name": f"answertype{question_id}"})
        or div_tag.find("input", attrs={"name": f"type{question_id}"})
    )
    q_type_code = str(type_input.get("value") or "").strip() if type_input is not None else ""
    type_name = str(div_tag.attrs.get("typename") or "").strip()
    if not type_name:
        meta_el = div_tag.select_one(".mark_name .colorShallow, h3 .colorShallow")
        if meta_el is not None:
            type_name = meta_el.get_text(" ", strip=True)

    title_el = div_tag.select_one(".mark_name") or div_tag.find("h3")
    display_num = _extract_display_number(title_el, seq_index)
    q_title, raw_title, stem_images = _strip_meta_and_extract_stem(
        div_tag, title_el, ".colorShallow", font_decoder,
    )

    # 1. 阅读理解 / 共享材料子题
    if div_tag.select_one(".readComprehensionQues") is not None:
        return _process_dowork_reading(
            div_tag,
            question_id,
            display_num,
            q_type_code or "15",
            q_title,
            raw_title,
            stem_images,
            font_decoder=font_decoder,
        )

    # 2. 共用备选答案（.B-info）
    if div_tag.select_one(".B-info") is not None:
        return _process_dowork_shared_options(
            div_tag,
            question_id,
            display_num,
            q_type_code,
            q_title,
            stem_images,
            font_decoder=font_decoder,
        )

    q_type = _get_question_type(q_type_code, type_name)
    answer_field, blank_fields = _collect_dowork_answer_fields(div_tag, question_id, q_type_code)

    q_options: List[str] = []
    raw_options: List[str] = []
    opt_images: List[str] = []
    matching_meta: Optional[Dict[str, Any]] = None

    if q_type == "matching":
        q_options, raw_options, opt_images, matching_meta = _extract_dowork_matching(div_tag, font_decoder)
    elif q_type in ("single", "multiple", "judgement"):
        option_selector = ".stem_answer .answerBg"
        if not div_tag.select(option_selector):
            option_selector = ".stem_answer > .hoverDiv"
        q_options, raw_options, opt_images = _extract_dowork_choices(div_tag, option_selector, q_type, font_decoder)

    all_images = [*stem_images, *opt_images]

    # 检测未支持或结构不完整的题型
    unsupported = False
    unsupported_reason = ""
    if q_type == "unknown":
        unsupported = True
        unsupported_reason = f"暂不支持的题型（{type_name or q_type_code or '未知'}）"
    elif q_type in ("single", "multiple") and not q_options:
        unsupported = True
        unsupported_reason = "选择题未解析到有效选项"
    elif q_type == "matching" and (not matching_meta or not matching_meta.get("group1") or not matching_meta.get("group2")):
        unsupported = True
        unsupported_reason = "连线题未解析到完整的两组选项"
    elif q_type == "completion":
        has_single_answer_input = any(
            k == f"answer{question_id}" for k in answer_field
        ) and (div_tag.find(["input", "textarea"], attrs={"name": f"answer{question_id}"}) is not None)
        if not blank_fields and not has_single_answer_input:
            unsupported = True
            unsupported_reason = "填空题未解析到可填写空位"

    # 针对简答/翻译等开放题，确定主回答表单字段名
    primary_key = f"answer{question_id}"
    if q_type in ("shortanswer", "translation"):
        named_textarea = div_tag.find("textarea", attrs={"name": True})
        if named_textarea is not None:
            ta_name = str(named_textarea.get("name") or "").strip()
            if ta_name:
                primary_key = ta_name
                answer_field.setdefault(ta_name, named_textarea.get_text() or "")

    result: Dict[str, Any] = {
        "id": question_id,
        "display_num": display_num,
        "title": q_title,
        "options": "\n".join(q_options),
        "type": q_type,
        "answerField": answer_field,
        "primaryAnswerKey": primary_key,
    }
    if blank_fields:
        result["blankFields"] = blank_fields
        result["blankCount"] = len(blank_fields)
    if matching_meta is not None:
        result["matchingMeta"] = matching_meta
    if unsupported:
        result["unsupported"] = True
        result["unsupported_reason"] = unsupported_reason
    if all_images:
        result["_image_context"] = {
            "title": raw_title,
            "options": "\n".join(raw_options),
            "urls": all_images,
        }
    return [result]


def _extract_title(element, font_decoder=None) -> str:
    """提取标题内容，支持解码加密字体与内联 LaTeX 公式"""
    if not element:
        return ""
        
    # 收集元素中的所有文本、内联 LaTeX 公式和图片
    content = []

    def _walk(node):
        for item in getattr(node, "children", ()):
            if isinstance(item, (Comment, ProcessingInstruction, Declaration, Doctype)):
                continue
            if isinstance(item, NavigableString):
                content.append(item.string or "")
                continue
            latex = extract_latex_formula(item)
            if latex:
                content.append(f"[公式: {latex}]")
                continue
            if item.name == "img":
                img_url = item.get("src", "")
                # 如果启用了本地 OCR，则尝试将图片转换为接近 LaTeX 的文本表达
                ocr_text = _ocr_image_to_text(img_url)
                if ocr_text:
                    content.append(f"[公式: {ocr_text}]")
                else:
                    content.append(f'<img src="{img_url}">')
            else:
                _walk(item)

    top_latex = extract_latex_formula(element)
    if top_latex:
        content.append(f"[公式: {top_latex}]")
    else:
        _walk(element)

    raw_content = "".join(content)
    cleaned_content = raw_content.replace("\r", "").replace("\t", "").replace("\n", "")
    
    # 如果有字体解码器，进行解码
    if font_decoder:
        return font_decoder.decode(cleaned_content)
    
    return cleaned_content

def _extract_choices(element, font_decoder=None) -> str:
    """提取选项内容，支持解码加密字体与内联 LaTeX 公式"""
    if not element:
        return ""
        
    # 提取aria-label属性值作为选项，解决#474
    choice = element.get("aria-label") or element.get_text()
    image_text, image_urls, has_latex = extract_image_text_with_meta(element)
    if image_urls or has_latex:
        choice = image_text
    if not choice:
        return ""

    cleaned_content = re.sub(r"[\r\t\n]", "", choice)

    if font_decoder:
        cleaned_content = font_decoder.decode(cleaned_content)

    cleaned_content = cleaned_content.strip()
    if cleaned_content.endswith("选择"):
        cleaned_content = cleaned_content[:-2].rstrip()

    return cleaned_content
