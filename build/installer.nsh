ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2

# electron-builder's built-in check gives the running app about three seconds,
# then a "SUSHI ROLLS cannot be closed" Retry/Cancel box appears. Electron can
# take longer than that to tear down windows and the ZKTeco bridge, so updates
# stalled on that dialog. Close politely, force-close after ~2 s, and keep
# checking for up to ~12 s before asking the operator to intervene.
!macro SUSHI_STOP_RUNNING_APP
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
  ${if} $R0 == 0
    DetailPrint "$(appClosing)"
    StrCpy $R1 0
    sushiCloseLoop:
      ${if} $R1 == 0
        # Graceful WM_CLOSE first so the app can stop its bridge child process.
        nsExec::Exec '"$SYSDIR\taskkill.exe" /IM "${APP_EXECUTABLE_FILENAME}" /T'
        Pop $0
      ${elseif} $R1 == 4
        nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}" /T'
        Pop $0
      ${endif}
      Sleep 500
      !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
      ${if} $R0 != 0
        Goto sushiCloseDone
      ${endif}
      IntOp $R1 $R1 + 1
      ${if} $R1 >= 24
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY sushiCloseRetry
        Quit
        sushiCloseRetry:
        StrCpy $R1 0
      ${endif}
      Goto sushiCloseLoop
    sushiCloseDone:
  ${endif}
!macroend

!macro customCheckAppRunning
  !insertmacro SUSHI_STOP_RUNNING_APP
!macroend
