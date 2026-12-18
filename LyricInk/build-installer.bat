@echo off
call npm install || exit /b 1
call npm run dist || exit /b 1
echo.
echo Done. Run the installer in the "dist" folder.
pause
