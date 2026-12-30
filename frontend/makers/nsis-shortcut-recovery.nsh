!ifndef BUILD_UNINSTALLER
!define AO_SHORTCUT_RECOVERY_SCRIPT "${__FILEDIR__}\\nsis-shortcut-recovery.ps1"
!macro AOShortcutRecoveryInstall
  File /oname=$PLUGINSDIR\ao-repair-shortcuts.ps1 "${AO_SHORTCUT_RECOVERY_SCRIPT}"
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\ao-repair-shortcuts.ps1" "$newStartMenuLink" "$newDesktopLink" "$appExe" "$TEMP"'
  Pop $0
  ${If} $0 != 0
    StrCpy $launchLink "$appExe"
  ${EndIf}
!macroend
!endif
