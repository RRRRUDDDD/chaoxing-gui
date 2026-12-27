"""Shared PyInstaller analysis inputs; imported by both spec files in packaging/."""

from importlib.metadata import distribution
from pathlib import Path

from PyInstaller.utils.hooks import collect_submodules, copy_metadata

ROOT = Path(__file__).resolve().parent.parent

# Standalone web UI bundle (web/dist) is added exclusively by packaging/chaoxing.spec.
# The Tauri desktop backend (packaging/chaoxing-backend.spec) does NOT bundle web/dist
# because Tauri already embeds web/dist inside the native host binary (frontendDist).
web_dist_datas = [(str(ROOT / "web/dist"), "web/dist")]

datas = [(str(ROOT / source), target) for source, target in (
    ("resource", "resource"),
    ("config.ini.example", "."),
)]
# Read only the verified model/table; do not import ddddocr or collect beta models.
captcha_assets = distribution("ddddocr")
if captcha_assets.version != "1.6.1":
    raise SystemExit("Captcha packaging requires ddddocr==1.6.1")
datas += [(str(captcha_assets.locate_file("ddddocr/" + name)), "ddddocr")
          for name in ("common_old.onnx", "charsets.py")]
datas += copy_metadata("ddddocr")

hiddenimports = [
    "flask_cors", "loguru", "pyaes", "bs4", "lxml", "onnxruntime", "PIL", "numpy",
    "tqdm", "fontTools", "requests", "urllib3",
] + collect_submodules("api")

# Do not allow optional packages in the builder environment to leak into the app.
excludes = [
    "ddddocr", "cv2", "paddle", "paddleocr", "paddlepaddle", "paddlex", "PaddleOCR", "celery",
    "openai", "httpx", "pydantic", "pydantic_core", "anyio", "jiter", "pygments", "websockets",
]
