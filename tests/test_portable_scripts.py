"""Validate portable entry wiring without running destructive build scripts."""

from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


class PortableScriptTests(unittest.TestCase):
    def test_only_one_portable_build_entry_remains(self):
        for removed in ('build_portable.bat', 'quick_build.bat'):
            self.assertFalse((ROOT / removed).exists())
        readme = (ROOT / 'README.md').read_text(encoding='utf-8')
        self.assertIn('(docs/DEVELOPMENT.md)', readme)
        guide = (ROOT / 'docs' / 'DEVELOPMENT.md').read_text(encoding='utf-8')
        self.assertIn('packaging/clean_and_build_portable.bat', guide)
        self.assertIn('干净的源码副本', guide)
        self.assertIn('不要将用户敏感文件拷贝进便携输出目录', guide)

    def test_flask_cors_comes_from_requirements_not_an_extra_install(self):
        for relpath in ('packaging/clean_and_build_portable.bat', 'start.bat'):
            script = (ROOT / relpath).read_text(encoding='utf-8')
            for line in script.splitlines():
                if 'pip install' in line:
                    self.assertNotIn('flask-cors', line)
            self.assertIn('requirements.txt', script)

    def test_portable_package_never_carries_personal_data(self):
        script = (ROOT / 'packaging' / 'clean_and_build_portable.bat').read_text(encoding='utf-8')
        # web_config.json 以手机号为键保存账号课程选择，不得打进便携包（首次运行自动生成）。
        self.assertNotIn('copy "%SCRIPT_DIR%web_config.json"', script)
        self.assertNotIn('exclude_list.txt', script)
