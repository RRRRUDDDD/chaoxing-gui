# 打包配置与构建脚本

`spec_common.py` 为同目录下的两份 PyInstaller spec 提供共用 `datas`、`hiddenimports` 和 `excludes`（以及专供独立版使用的 `web_dist_datas`），防止两种发行包的验证码模型、资源与依赖名单漂移。同目录还收口了 Windows 打包入口脚本 `build_tauri.bat` 与 `clean_and_build_portable.bat`。

在仓库根目录使用已安装构建依赖的 Python 运行：

```sh
python -m PyInstaller --clean --noconfirm packaging/chaoxing.spec
python -m PyInstaller --clean --noconfirm packaging/chaoxing-backend.spec
```

- 独立版：onefile、无控制台、包含 `pystray` 并打包 `web/dist`。
- 桌面后端：onedir、保留管道控制台、排除 `pystray`，且不打包重复的 `web/dist`（桌面前端由 Tauri 宿主内置提供）。
- 两种包都只带 ddddocr 1.6.1 的 `common_old.onnx`、`charsets.py` 和元数据。
- `resource/fav.jpg` 随 `resource` 目录只打包一次，供独立版托盘与 EXE 图标使用。

目录刻意不设 `__init__.py`，避免遮蔽构建工具依赖的第三方 `packaging` 包。spec 通过 `SPECPATH` 直接导入同目录的 `spec_common`。

测试入口：`python -m unittest tests.test_packaging_specs`。实际 EXE 仍需运行 `--check-captcha-ocr`，不能仅凭配置测试声称打包成功。

参见 [设计说明](DESIGN.md)。
