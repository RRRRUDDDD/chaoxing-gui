"""Execute both specs without installing PyInstaller in the test environment."""

from pathlib import Path
import runpy
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]


class PackagingSpecTests(unittest.TestCase):
    def specs(self, version='1.6.1'):
        hooks = ModuleType('PyInstaller.utils.hooks')
        hooks.collect_submodules = lambda name: ['api.base', 'api.captcha']
        hooks.copy_metadata = lambda name: [('metadata', 'ddddocr-1.6.1.dist-info')]
        assets = SimpleNamespace(version=version, locate_file=lambda name: ROOT / 'wheel' / name)
        calls = []
        exe_calls = []
        exe_args = []
        analysis = Mock(side_effect=lambda *args, **kwargs: (
            calls.append(kwargs) or SimpleNamespace(pure=[], scripts=[], binaries=[], datas=[])))
        exe = Mock(side_effect=lambda *args, **kwargs: (exe_args.append(args) or exe_calls.append(kwargs) or Mock()))
        packaging_dir = ROOT / 'packaging'
        context = dict(SPECPATH=str(packaging_dir), Analysis=analysis, PYZ=Mock(), EXE=exe, COLLECT=Mock())
        with patch.dict(sys.modules, {'PyInstaller.utils.hooks': hooks}), \
                patch('importlib.metadata.distribution', return_value=assets), patch.object(sys, 'path', sys.path[:]):
            sys.modules.pop('spec_common', None)
            try:
                for name in ('chaoxing.spec', 'chaoxing-backend.spec'):
                    runpy.run_path(str(packaging_dir / name), init_globals=context)
            finally:
                sys.modules.pop('spec_common', None)
        return calls, exe_calls, exe_args

    def test_shared_resources_are_identical_and_tray_settings_do_not_leak(self):
        (gui, backend), (gui_exe, backend_exe), (_gui_args, backend_args) = self.specs()
        web_dist_entry = (str(ROOT / 'web/dist'), 'web/dist')
        self.assertIn(web_dist_entry, gui['datas'])
        self.assertNotIn(web_dist_entry, backend['datas'])
        self.assertFalse(any(target == 'web/dist' for _src, target in backend['datas']))
        self.assertEqual(gui['datas'], backend['datas'] + [web_dist_entry])
        self.assertIn('pystray', gui['hiddenimports'])
        self.assertNotIn('pystray', backend['hiddenimports'])
        self.assertNotIn('pystray', gui['excludes'])
        self.assertIn('pystray', backend['excludes'])
        expected_icon = ROOT / 'resource' / 'fav.jpg'
        for spec in (gui, backend):
            self.assertIn((str(ROOT / 'resource'), 'resource'), spec['datas'])
            duplicate_icons = [entry for entry in spec['datas'] if Path(entry[0]).name == 'fav.jpg']
            self.assertEqual(duplicate_icons, [])
            models = [Path(source).name for source, target in spec['datas'] if target == 'ddddocr']
            self.assertEqual(models, ['common_old.onnx', 'charsets.py'])
            self.assertIn('openai', spec['excludes'])
            self.assertIn('pydantic_core', spec['excludes'])
        for exe in (gui_exe, backend_exe):
            self.assertEqual(Path(exe['icon']), expected_icon)
            self.assertTrue(Path(exe['icon']).is_file(), f"Missing EXE icon: {exe['icon']}")
        self.assertIn([('X utf8', None, 'OPTION')], backend_args)

    def test_unverified_captcha_version_fails_packaging(self):
        with self.assertRaisesRegex(SystemExit, 'ddddocr==1.6.1'):
            self.specs(version='other')
