@echo off
REM Publishes a new version so installed copies update themselves.
REM 1) bump "version" in package.json   2) set GH_TOKEN=<GitHub token with repo access>   3) run this file
if "%GH_TOKEN%"=="" (echo Set GH_TOKEN first: set GH_TOKEN=your_token & exit /b 1)
call npm install || exit /b 1
call npm run release || exit /b 1
echo Published. Installed copies will pick it up automatically.
pause
