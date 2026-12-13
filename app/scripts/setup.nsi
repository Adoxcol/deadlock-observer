Unicode true
!include "MUI2.nsh"
!include "x64.nsh"

Name "Deadlock Observer"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\Deadlock Observer"
InstallDirRegKey HKCU "Software\DeadlockPugs\Observer" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32
Icon "..\src-tauri\icons\icon.ico"
UninstallIcon "..\src-tauri\icons\icon.ico"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Deadlock Observer"
VIAddVersionKey "FileDescription" "Deadlock Observer Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "MIT licensed; see bundled LICENSE.txt"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${PAYLOAD}\LICENSE.txt"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Deadlock Observer.exe"
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Deadlock Observer requires 64-bit Windows."
    Abort
  ${EndIf}
  SetShellVarContext current
FunctionEnd

Section "Deadlock Observer" Main
  SetOutPath "$INSTDIR"
  ; Deliberate allowlist: never include keys, settings, logs or recordings.
  File "${PAYLOAD}\Deadlock Observer.exe"
  File "${PAYLOAD}\observer.exe"
  File "${PAYLOAD}\live-events.exe"
  File "${PAYLOAD}\LICENSE.txt"
  File "${PAYLOAD}\THIRD-PARTY-NOTICES.txt"
  File "${PAYLOAD}\README.txt"
  SetOutPath "$INSTDIR\web\control"
  File "${PAYLOAD}\web\control\index.html"
  File "${PAYLOAD}\web\control\app.js"
  File "${PAYLOAD}\web\control\style.css"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\Deadlock Observer"
  CreateShortcut "$SMPROGRAMS\Deadlock Observer\Deadlock Observer.lnk" "$INSTDIR\Deadlock Observer.exe"
  CreateShortcut "$SMPROGRAMS\Deadlock Observer\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\Deadlock Observer.lnk" "$INSTDIR\Deadlock Observer.exe"
  WriteRegStr HKCU "Software\DeadlockPugs\Observer" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeadlockObserver" "DisplayName" "Deadlock Observer"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeadlockObserver" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeadlockObserver" "DisplayIcon" "$INSTDIR\Deadlock Observer.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeadlockObserver" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeadlockObserver" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeadlockObserver" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeadlockObserver" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$INSTDIR\Deadlock Observer.exe"
  Delete "$INSTDIR\observer.exe"
  Delete "$INSTDIR\live-events.exe"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\THIRD-PARTY-NOTICES.txt"
  Delete "$INSTDIR\README.txt"
  Delete "$INSTDIR\web\control\index.html"
  Delete "$INSTDIR\web\control\app.js"
  Delete "$INSTDIR\web\control\style.css"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR\web\control"
  RMDir "$INSTDIR\web"
  RMDir "$INSTDIR"
  Delete "$DESKTOP\Deadlock Observer.lnk"
  Delete "$SMPROGRAMS\Deadlock Observer\Deadlock Observer.lnk"
  Delete "$SMPROGRAMS\Deadlock Observer\Uninstall.lnk"
  RMDir "$SMPROGRAMS\Deadlock Observer"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeadlockObserver"
  DeleteRegKey HKCU "Software\DeadlockPugs\Observer"
  ; Keep %APPDATA%\com.deadlockpugs.observer, including recordings and the saved key.
SectionEnd
