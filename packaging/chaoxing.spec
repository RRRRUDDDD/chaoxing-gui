# -*- mode: python ; coding: utf-8 -*-
# Shared analysis inputs live in packaging/spec_common.py.
import sys
from pathlib import Path

SPEC_DIR = Path(SPECPATH)
ROOT = SPEC_DIR.parent
sys.path.insert(0, str(SPEC_DIR))
from spec_common import datas, hiddenimports, excludes, web_dist_datas

a = Analysis(
    [str(ROOT / "app.py")],
    pathex=[str(ROOT)],
    binaries=[],
    datas=datas + web_dist_datas,
    hiddenimports=hiddenimports + ["pystray"],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=excludes,
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="chaoxing-gui",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    # Windows hides the console because pystray provides a tray menu; Linux/macOS
    # run as a standalone CLI/browser launcher (and macOS onefile requires console=True without BUNDLE).
    console=sys.platform != "win32",
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=str(ROOT / "resource" / "fav.jpg"),
)
