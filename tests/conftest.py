"""Pytest bootstrap: isolate CHAOXING_DATA_DIR before any api module is imported."""

import os
import shutil
import sys
import tempfile

_PYTEST_DATA_DIR: str | None = None

if not os.environ.get("CHAOXING_DATA_DIR"):
    _PYTEST_DATA_DIR = tempfile.mkdtemp(prefix="chaoxing-pytest-data-")
    os.environ["CHAOXING_DATA_DIR"] = _PYTEST_DATA_DIR


def pytest_unconfigure(config):
    global _PYTEST_DATA_DIR
    if not _PYTEST_DATA_DIR:
        return
    target = _PYTEST_DATA_DIR
    _PYTEST_DATA_DIR = None
    # Release loguru's rotating file sink handle before deleting on Windows.
    if "api.logger" in sys.modules:
        try:
            from api.logger import logger

            logger.complete()
            logger.remove()
        except Exception:
            pass
    shutil.rmtree(target, ignore_errors=True)
