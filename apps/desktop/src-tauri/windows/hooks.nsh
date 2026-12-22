; Abrogare Windows NSIS installer/uninstaller lifecycle hooks.
;
; Releases NTFS file locks on `$INSTDIR\abrogare-desktop.exe` and
; `$INSTDIR\resources\node\node.exe` before copying or removing files.
; External stdio MCP clients (Hermes, Claude Desktop, Cursor, etc.) can keep
; `$INSTDIR\resources\node\node.exe` running even after the Desktop app exits,
; causing Windows upgrades/uninstalls to fail on locked binaries (Error 1310).
;
; Safety invariants:
; - Never uses `taskkill /T`: during an in-app self-update, the NSIS installer
;   runs as a child of `abrogare-desktop.exe` and `/T` would terminate setup.
; - Invokes native 64-bit PowerShell via `Sysnative` so 32-bit WOW64 NSIS reads
;   64-bit `ExecutablePath` values reliably.
; - Passes `$INSTDIR` via `SetEnvironmentVariableW` (zero quoting/injection risk).
; - Stops ONLY processes executing under `$INSTDIR\` (never touches unrelated
;   `node.exe` processes elsewhere on the machine) and excludes PowerShell, its
;   parent NSIS installer/uninstaller, and `uninstall*.exe`.

!macro ABROGARE_STOP_INSTDIR_PROCS
  Push $0
  Push $1
  ${If} $INSTDIR != ""
    ${If} ${FileExists} "$INSTDIR\*.*"
      System::Call 'kernel32::SetEnvironmentVariableW(w "ABROGARE_INSTDIR", w "$INSTDIR") i.r1'
      ${If} $1 != 0
        StrCpy $0 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
        ${IfNot} ${FileExists} "$0"
          StrCpy $0 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
        ${EndIf}
        nsExec::Exec /TIMEOUT=15000 `"$0" -NoProfile -NonInteractive -WindowStyle Hidden -Command "if ($$env:ABROGARE_INSTDIR -and (Test-Path -LiteralPath $$env:ABROGARE_INSTDIR)) { $$d=[System.IO.Path]::GetFullPath($$env:ABROGARE_INSTDIR).TrimEnd('\')+'\'; $$ppid=(Get-CimInstance Win32_Process -Filter ('ProcessId=' + $$PID) -ErrorAction SilentlyContinue).ParentProcessId; $$deadline=(Get-Date).AddSeconds(3); do { $$procs=@(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d,[System.StringComparison]::OrdinalIgnoreCase) -and $$_.ProcessId -ne $$PID -and $$_.ProcessId -ne $$ppid -and $$_.Name -notlike 'uninstall*.exe' }); if ($$procs.Count -eq 0) { break }; foreach ($$p in $$procs) { Stop-Process -Id $$p.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 150 } while ((Get-Date) -lt $$deadline) }"`
        Pop $1
        System::Call 'kernel32::SetEnvironmentVariableW(w "ABROGARE_INSTDIR", p 0)'
        Sleep 500
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro ABROGARE_STOP_INSTDIR_PROCS
!macroend

!macro NSIS_HOOK_POSTINSTALL
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro ABROGARE_STOP_INSTDIR_PROCS
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
!macroend
