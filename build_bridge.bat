@echo off
setlocal
cd /d "%~dp0"

echo [1/3] Building bridge.exe via PyInstaller...
pyinstaller --noconfirm --clean bridge.spec
if errorlevel 1 (
  echo ERROR: PyInstaller build failed.
  exit /b 1
)

echo [2/3] Verifying dist\bridge.exe...
if not exist "dist\bridge.exe" (
  echo ERROR: dist\bridge.exe was not created.
  exit /b 1
)

echo [3/3] Running Python gateway and bridge tests...
pytest -v test_ai_gateway.py test_bridge.py
exit /b %ERRORLEVEL%
