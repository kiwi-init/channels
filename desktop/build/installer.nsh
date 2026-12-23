!macro longPath _PATH
  System::Call 'kernel32::GetLongPathNameW(w "${_PATH}", w .r8, i ${NSIS_MAX_STRLEN}) i .r9'
  ${If} $9 <> 0
  ${AndIf} $9 < ${NSIS_MAX_STRLEN}
    StrCpy ${_PATH} $8
  ${EndIf}
!macroend

!macro ownPrograms _END
  StrCpy $ownRunning 0
  StrCpy $ownFolder $INSTDIR
  !insertmacro longPath $ownFolder
  System::Call 'shlwapi::PathIsRootW(w "$ownFolder") i .r8'
  StrCpy $ownFolder "$ownFolder\"
  System::Call 'shlwapi::PathIsRootW(w "$ownFolder") i .r9'
  StrLen $7 $ownFolder
  System::Call 'kernel32::GetCurrentProcessId() i .r6'
  System::Alloc 65536
  Pop $0
  System::Call 'kernel32::K32EnumProcesses(p r0, i 65536, *i 0 r1) i .r2'
  IntOp $1 $1 / 4
  ${If} $8 <> 0
  ${OrIf} $9 <> 0
    StrCpy $1 0
  ${EndIf}
  StrCpy $2 0
  ${DoWhile} $2 < $1
    IntOp $3 $2 * 4
    System::Call '*$0(&i$3, i .r4)'
    IntOp $2 $2 + 1
    ${If} $4 = 0
    ${OrIf} $4 = $6
      ${Continue}
    ${EndIf}
    StrCpy $5 0
    !if ${_END} == 1
      System::Call 'kernel32::OpenProcess(i 0x101001, i 0, i r4) p .r5'
    !endif
    ${If} $5 P= 0
      System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r4) p .r5'
    ${EndIf}
    ${If} $5 P= 0
      ${Continue}
    ${EndIf}
    System::Call 'kernel32::QueryFullProcessImageNameW(p r5, i 0, w .r3, *i ${NSIS_MAX_STRLEN}) i .r9'
    ${If} $9 <> 0
      !insertmacro longPath $3
      StrCpy $8 $3 $7
      ${If} $8 == $ownFolder
        IntOp $ownRunning $ownRunning + 1
        !if ${_END} == 1
          System::Call 'kernel32::TerminateProcess(p r5, i 1) i .r9'
          ${If} $9 <> 0
            System::Call 'kernel32::WaitForSingleObject(p r5, i 5000)'
          ${EndIf}
        !endif
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r5)'
  ${Loop}
  System::Free $0
!macroend

!macro customCheckAppRunning
  Var /GLOBAL ownRunning
  Var /GLOBAL ownFolder
  Var /GLOBAL ownTries

  ${If} ${isUpdated}
    Sleep 300
  ${EndIf}
  !insertmacro ownPrograms 0
  ${If} $ownRunning > 0
    ${If} ${isUpdated}
      Sleep 1000
    ${Else}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +2
      Quit
    ${EndIf}
    DetailPrint "$(appClosing)"
    StrCpy $ownTries 0
    ${Do}
      !insertmacro ownPrograms 1
      Sleep 300
      !insertmacro ownPrograms 0
      ${If} $ownRunning = 0
        ${ExitDo}
      ${EndIf}
      IntOp $ownTries $ownTries + 1
      ${If} $ownTries > 2
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +2
        Quit
      ${EndIf}
      Sleep 1000
    ${Loop}
  ${EndIf}
!macroend

!macro dropStoredInstaller
  !ifdef APP_INSTALLER_STORE_FILE
    Push $R0
    Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    ${StdUtils.GetParentPath} $R0 "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    RMDir $R0
    Pop $R0
  !endif
!macroend

!macro customInstall
  !insertmacro dropStoredInstaller
!macroend

!macro customUnInstall
  !insertmacro dropStoredInstaller
!macroend
