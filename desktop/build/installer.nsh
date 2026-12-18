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
