@echo off
chcp 65001 >nul
setlocal EnableExtensions DisableDelayedExpansion
title Moe Buddy - 界面测试

rem 双击：用隔离测试存档启动 Tauri 调试版；程序不存在时先构建。
rem 启动界面测试.bat --build：重新构建界面与桌面程序后再启动（改过前端代码后用）。
rem 测试存档与 WebView2 缓存都在 target\manual-test，不读写日常存档。

set "MOE_BUDDY_LAUNCH_EXIT=1"
pushd "%~dp0"
if errorlevel 1 goto directory_failed

set "MOE_BUDDY_TEST_EXE=%CD%\target\debug\moe-buddy-tauri.exe"
set "MOE_BUDDY_TEST_ROOT=%CD%\target\manual-test"

if "%~1"=="" goto check_binary
if /i "%~1"=="--build" goto build
if /i "%~1"=="--help" goto help
echo 用法：双击本文件启动；使用 --build 重新构建后启动。
goto failed

:check_binary
if exist "%MOE_BUDDY_TEST_EXE%" goto launch
echo 尚未构建测试程序，开始构建。首次构建需要 Node.js 和 Rust。

:build
if not exist "Cargo.toml" goto missing_source
if not exist "apps\moe-buddy-tauri\package.json" goto missing_source
if exist "%USERPROFILE%\.cargo\bin\cargo.exe" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
where npm.cmd >nul 2>nul
if errorlevel 1 goto missing_npm
where cargo.exe >nul 2>nul
if errorlevel 1 goto missing_cargo

if exist "apps\moe-buddy-tauri\node_modules\" goto build_ui
echo [0/2] 安装锁定的前端依赖...
call npm.cmd --prefix apps\moe-buddy-tauri ci --no-audit --no-fund
set "MOE_BUDDY_LAUNCH_EXIT=%errorlevel%"
if not "%MOE_BUDDY_LAUNCH_EXIT%"=="0" goto failed

:build_ui
rem 调试版在编译期嵌入 dist：必须先构建界面，再构建桌面程序。
echo [1/2] 构建界面...
call npm.cmd --prefix apps\moe-buddy-tauri run build
set "MOE_BUDDY_LAUNCH_EXIT=%errorlevel%"
if not "%MOE_BUDDY_LAUNCH_EXIT%"=="0" goto failed
echo [2/2] 构建桌面程序...
cargo.exe build -p moe-buddy-tauri --locked
set "MOE_BUDDY_LAUNCH_EXIT=%errorlevel%"
if not "%MOE_BUDDY_LAUNCH_EXIT%"=="0" goto failed
if not exist "%MOE_BUDDY_TEST_EXE%" goto missing_binary

:launch
set "MOE_BUDDY_LAUNCH_EXIT=1"
if not exist "%MOE_BUDDY_TEST_ROOT%\data\" mkdir "%MOE_BUDDY_TEST_ROOT%\data"
if not exist "%MOE_BUDDY_TEST_ROOT%\data\" goto failed
if not exist "%MOE_BUDDY_TEST_ROOT%\webview\" mkdir "%MOE_BUDDY_TEST_ROOT%\webview"
if not exist "%MOE_BUDDY_TEST_ROOT%\webview\" goto failed
set "WEBVIEW2_USER_DATA_FOLDER=%MOE_BUDDY_TEST_ROOT%\webview"
echo 正在启动 Moe Buddy...
echo 可以试：左轨切换伙伴、Ctrl K 命令面板、顶栏切深浅色；
echo         双击桌宠打开快捷聊天气泡，右键桌宠打开菜单；
echo         外观与主题页改色相，主窗、桌宠、气泡和菜单会一起变色。
echo 退出用左侧栏底部「退出应用」或托盘退出；窗口 X 只是隐藏到后台。
echo 测试数据："%MOE_BUDDY_TEST_ROOT%"
"%MOE_BUDDY_TEST_EXE%" --data-dir "%MOE_BUDDY_TEST_ROOT%\data"
set "MOE_BUDDY_LAUNCH_EXIT=%errorlevel%"
if not "%MOE_BUDDY_LAUNCH_EXIT%"=="0" goto failed
goto finish

:help
echo 双击本文件：启动已构建的界面测试；程序不存在时自动构建。
echo 启动界面测试.bat --build：重新构建界面和桌面程序，再启动。
echo 测试数据及 WebView2 缓存位于项目的 target\manual-test。
set "MOE_BUDDY_LAUNCH_EXIT=0"
goto finish

:missing_source
echo 未找到项目源码，请把本文件留在 Moe Buddy 项目根目录。
goto failed
:missing_npm
echo 未找到 npm，请安装 Node.js 后重试。
goto failed
:missing_cargo
echo 未找到 Cargo，请安装 Rust 工具链后重试。
goto failed
:missing_binary
echo 构建结束，但未找到测试程序。
set "MOE_BUDDY_LAUNCH_EXIT=1"
:failed
echo.
echo 启动失败，请查看上方错误。若程序已在运行，请先从托盘退出。
pause
:finish
popd
endlocal & exit /b %MOE_BUDDY_LAUNCH_EXIT%

:directory_failed
echo 无法进入项目目录。
pause
endlocal & exit /b 1
