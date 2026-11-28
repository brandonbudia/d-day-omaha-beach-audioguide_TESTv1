@echo off
setlocal EnableExtensions DisableDelayedExpansion

pushd "%~dp0" || (
    echo Le dossier du lanceur est inaccessible.
    pause
    exit /b 1
)

where node.exe >nul 2>&1
if errorlevel 1 (
    echo Node.js est introuvable sur cet ordinateur.
    goto :failed
)

if not exist "node_modules\tsx\package.json" (
    echo Les modules locaux du projet sont incomplets.
    goto :failed
)

if not exist "tools\editorial\demo.ts" (
    echo Le programme de demonstration est manquant.
    goto :failed
)

set "NODE_ENV=development"
echo Demarrage de la demonstration locale...
echo Cette fenetre maintient les services locaux ouverts.
echo Pour les arreter, revenez ici et appuyez sur Ctrl+C.
node.exe --import tsx tools/editorial/demo.ts --open
set "result=%ERRORLEVEL%"

if not "%result%"=="0" (
    echo.
    echo La demonstration s'est arretee avec le code %result%.
    pause
)
popd
exit /b %result%

:failed
pause
popd
exit /b 1
