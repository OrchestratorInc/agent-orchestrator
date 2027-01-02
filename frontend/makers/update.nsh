!include LogicLib.nsh
!include Win\WinError.nsh
!define /redef StdUtils.TestParameter '!insertmacro AOTestParameter'

!macro AOTestParameter out name
  Push "${name}"
  !ifdef BUILD_UNINSTALLER
    Call un.AOTestParameter
  !else
    Call AOTestParameter
  !endif
  Pop ${out}
!macroend

!ifndef BUILD_UNINSTALLER
!macro customHeader
  !cd "${AO_INSTALL_UTIL_DIR}"
!macroend

!macro AOCheckUninstall
  ${If} $R0 = 0xC0000374
  ${AndIf} $installationDir != ""
    Push $1
    Push $2
    StrCpy $1 "$installationDir\${APP_EXECUTABLE_FILENAME}"
    System::Call 'kernel32::GetFileAttributesW(w r1) i .r1 ?e'
    Pop $2
    ${If} $1 = -1
      ${If} $2 = ${ERROR_FILE_NOT_FOUND}
      ${OrIf} $2 = ${ERROR_PATH_NOT_FOUND}
        StrCpy $R0 0
      ${EndIf}
    ${EndIf}
    Pop $2
    Pop $1
  ${EndIf}
!macroend
!endif

!ifdef BUILD_UNINSTALLER
Function un.AOTestParameter
!else
Function AOTestParameter
!endif
  Exch $5
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  StrCpy $0 $CMDLINE
  System::Call 'shell32::CommandLineToArgvW(w r0, *i .r1) p .r0'
  ${If} $0 P<> 0
    StrCpy $2 $0
    ${While} $1 > 1
      IntOp $1 $1 - 1
      IntOp $2 $2 + ${NSIS_PTR_SIZE}
      System::Call '*$2(p .r3)'
      System::Call 'kernel32::lstrcmpiW(p r3, w "--$5") i .r4'
      ${If} $4 != 0
        System::Call 'kernel32::lstrcmpiW(p r3, w "/$5") i .r4'
      ${EndIf}
      ${If} $4 == 0
        StrCpy $5 "true"
        ${Break}
      ${EndIf}
    ${EndWhile}
    System::Call 'kernel32::LocalFree(p r0)'
  ${EndIf}
  ${If} $5 != "true"
    StrCpy $5 "false"
  ${EndIf}
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Exch $5
FunctionEnd
