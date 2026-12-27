!ifndef BUILD_UNINSTALLER
!define AO_SHORTCUT_RECOVERY_SCRIPT "${__FILEDIR__}\\nsis-shortcut-recovery.ps1"
!macro AOShortcutRecoveryInstall
  SetOutPath $PLUGINSDIR
  File /oname=ao-repair-shortcuts.ps1 "${AO_SHORTCUT_RECOVERY_SCRIPT}"
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\ao-repair-shortcuts.ps1" "$newStartMenuLink" "$newDesktopLink" "$appExe" "$TEMP"' $0
  ${If} $0 != 0
    StrCpy $launchLink "$appExe"
  ${EndIf}
!macroend
!endif
