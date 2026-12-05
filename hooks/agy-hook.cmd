@echo off
rem Runs an Antigravity hook through a POSIX shell on Windows, where
rem Antigravity spawns hooks with `cmd /c` and cmd cannot execute .sh scripts
rem or POSIX shell syntax directly.
rem Paired with hooks/agy-hook (extensionless): hooks.json invokes
rem `"hooks/agy-hook" <mode> ...`, which resolves to hooks/agy-hook on Unix and
rem to hooks\agy-hook.cmd via PATHEXT on Windows.
rem
rem Git Bash is the shell it looks for, and its default install is not on PATH.
rem Never fails the turn: if bash is missing, prints the neutral Antigravity
rem verdict for the mode and exits 0. Stderr is suppressed so localized cmd.exe
rem / tool messages in CP850 cannot break UTF-8 parsing in the agent.
where bash >nul 2>&1 || set "PATH=%PATH%;%ProgramFiles%\Git\bin"
where bash >nul 2>&1 || goto :fallback
bash hooks/agy-hook %* 2>nul
exit /b 0
:fallback
if "%~1"=="pretool" (echo {"decision":"allow"}) else if "%~1"=="stop" (echo {"decision":""}) else (echo {})
exit /b 0
