@echo off
cd /d "%~dp0"
chcp 65001 >nul
set CHAOXING_ENABLE_OCR=1
echo ========================================
echo   超星学习通 - Web前端启动脚本
echo ========================================
echo.

echo [检查] 检查依赖安装状态...
echo.

REM 检查后端核心依赖（覆盖全部核心包，避免仅检测单一模块而漏装）
echo [1/5] 检查后端依赖...
python -c "import requests, pyaes, bs4, lxml, loguru, flask, flask_cors, fontTools, ddddocr, numpy, onnxruntime, PIL, tqdm, urllib3, chardet" 2>nul
if errorlevel 1 (
    echo    ⚠️  后端依赖不完整，正在按 requirements.txt 安装...
    python -m pip install -r "%~dp0requirements.txt"
    if errorlevel 1 (
        echo    ❌ 后端依赖安装失败！
        pause
        exit /b 1
    )
    echo    ✅ 后端依赖安装成功！
) else (
    echo    ✅ 后端依赖已安装
)
echo.

REM 检查 OCR 依赖
echo [2/5] 检查 OCR 依赖 (paddlepaddle / paddleocr)...
python -c "import paddle" 2>nul
if errorlevel 1 (
    echo    ⚠️  OCR 依赖 paddlepaddle 未安装，正在安装...
    REM paddlepaddle 不固定版本：CPU 专用源安装最新稳定 3.x，与 requirements-ocr.txt 中的
    REM paddleocr>=3.7.0,<3.8.0 配套（paddleocr 3.x 需要 paddlepaddle 3.x）；升级时需一并复核。
    python -m pip install paddlepaddle -i https://www.paddlepaddle.org.cn/packages/stable/cpu/
    if errorlevel 1 (
        echo    ❌ OCR 依赖 paddlepaddle 安装失败！
        pause
        exit /b 1
    )
    echo    ✅ OCR 依赖 paddlepaddle 安装成功！
) else (
    echo    ✅ OCR 依赖 paddlepaddle 已安装
)

python -c "import paddleocr" 2>nul
if errorlevel 1 (
    echo    ⚠️  OCR 依赖 paddleocr 未安装，正在按 requirements-ocr.txt 安装...
    python -m pip install -r "%~dp0requirements-ocr.txt"
    if errorlevel 1 (
        echo    ❌ OCR 依赖 paddleocr 安装失败！
        pause
        exit /b 1
    )
    echo    ✅ OCR 依赖 paddleocr 安装成功！
) else (
    echo    ✅ OCR 依赖 paddleocr 已安装
)
echo.

REM 检查前端依赖
echo [3/5] 检查前端依赖 (node_modules)...
if not exist "web\node_modules" (
    echo    ⚠️  前端依赖未安装，正在安装...
    pushd web
    call npm install
    if errorlevel 1 (
        echo    ❌ 前端依赖安装失败！
        popd
        pause
        exit /b 1
    )
    popd
    echo    ✅ 前端依赖安装成功！
) else (
    echo    ✅ 前端依赖已安装
)
echo.

echo [4/5] 启动后端服务...
start "超星后端服务" cmd /k "cd /d \"%~dp0\" && python app.py"
timeout /t 3 /nobreak >nul

echo [5/5] 启动前端服务...
pushd web
start "超星前端服务" cmd /k "npm run dev"
popd

echo.
echo ========================================
echo   服务启动完成！
echo   后端地址: http://localhost:5000
echo   前端地址: http://localhost:3000
echo ========================================
echo.
echo 请等待浏览器自动打开...
timeout /t 5 /nobreak >nul
start http://localhost:3000

pause
