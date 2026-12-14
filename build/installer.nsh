; Remove the autostart entries on uninstall (the app writes them itself, NSIS does not know them).
; Not on update: the uninstaller of the old version runs then as well.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "SSHFS-Win Manager"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "dev.babum.apps.sshfs-win-manager"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "SSHFS-Win Manager"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "dev.babum.apps.sshfs-win-manager"
  ${endIf}
!macroend
