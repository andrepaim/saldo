; Uninstall removes the program, never the user's data: the ledger in %USERPROFILE%\.saldo and the settings and
; secrets in %APPDATA%\Saldo stay (deleteAppDataOnUninstall is off).
;
; "Start at login" is a value Electron writes under the current user's Run key, named after the app's
; AppUserModelId (APP_ID). Left behind, Windows would try to start a program that is gone at every login, so a real
; uninstall removes it; an update keeps it, because the new version starts from the same path.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
  ${endIf}
!macroend
