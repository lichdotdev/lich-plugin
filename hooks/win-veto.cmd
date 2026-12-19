@echo off
rem Runs a hook whose stdout is an answer (veto-subagent.sh, bot-access.sh,
rem report-touched.sh) through a POSIX shell on Windows, where Codex spawns a
rem hook with `cmd.exe /C` and cmd cannot execute a .sh itself. Unlike
rem win-run.cmd it keeps the script's stdout: a veto dropped there would let the
rem native subagent run beside the session lich opened for the same task, or a
rem bot push what the person switched off, and a dropped edit note is never
rem told again. No bash on the machine prints nothing, which Codex
rem reads as allow and no note, and lich hears nothing because nothing asked.
where bash >nul 2>&1 || set "PATH=%PATH%;%ProgramFiles%\Git\bin"
bash %* 2>nul
exit /b 0
