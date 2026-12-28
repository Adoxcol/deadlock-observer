Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
Var IsUpdate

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
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/UPDATE" $R1
  ${IfNot} ${Errors}
    StrCpy $IsUpdate "yes"
    ${GetOptions} $R0 "/OBSERVERPID=" $R1
    ${IfNot} ${Errors}
      ; Wait for the initiating app to exit before replacing its executable.
      System::Call 'kernel32::OpenProcess(i 0x100000, i 0, i R1) p .r2'
      ${If} $2 != 0
        System::Call 'kernel32::WaitForSingleObject(p r2, i 30000) i .r3'
        System::Call 'kernel32::CloseHandle(p r2)'
        ${If} $3 != 0
          SetErrorLevel 1
          Abort
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Deadlock Observer requires 64-bit Windows."
    Abort
  ${EndIf}
  SetShellVarContext current
FunctionEnd

Function .onInstSuccess
  ${If} $IsUpdate == "yes"
    ; The app then opens on what changed (app/ui/updater.js).
    Exec '"$INSTDIR\Deadlock Observer.exe" --updated'
  ${EndIf}
FunctionEnd

Section "Deadlock Observer" Main
  SetOutPath "$INSTDIR"
  ; Deliberate allowlist: never include keys, settings, logs or recordings.
  File "${PAYLOAD}\Deadlock Observer.exe"
  File "${PAYLOAD}\observer.exe"
  File "${PAYLOAD}\live-events.exe"
  File "${PAYLOAD}\cloudflared.exe"
  File "${PAYLOAD}\LICENSE.txt"
  File "${PAYLOAD}\THIRD-PARTY-NOTICES.txt"
  File "${PAYLOAD}\README.txt"
  SetOutPath "$INSTDIR\web\control"
  File "${PAYLOAD}\web\control\index.html"
  File "${PAYLOAD}\web\control\app.js"
  File "${PAYLOAD}\web\control\qr.js"
  File "${PAYLOAD}\web\control\style.css"
  File "${PAYLOAD}\web\control\overlay.html"
  File "${PAYLOAD}\web\control\overlay.js"
  File "${PAYLOAD}\web\control\overlay.css"
  File "${PAYLOAD}\web\control\replay.html"
  File "${PAYLOAD}\web\control\replay.js"
  File "${PAYLOAD}\web\control\replay.css"
  File "${PAYLOAD}\web\control\scenes.js"
  File "${PAYLOAD}\web\control\scenes.css"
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
  Delete "$INSTDIR\cloudflared.exe"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\THIRD-PARTY-NOTICES.txt"
  Delete "$INSTDIR\README.txt"
  Delete "$INSTDIR\web\control\index.html"
  Delete "$INSTDIR\web\control\app.js"
  Delete "$INSTDIR\web\control\qr.js"
  Delete "$INSTDIR\web\control\style.css"
  Delete "$INSTDIR\web\control\overlay.html"
  Delete "$INSTDIR\web\control\overlay.js"
  Delete "$INSTDIR\web\control\overlay.css"
  Delete "$INSTDIR\web\control\replay.html"
  Delete "$INSTDIR\web\control\replay.js"
  Delete "$INSTDIR\web\control\replay.css"
  Delete "$INSTDIR\web\control\scenes.js"
  Delete "$INSTDIR\web\control\scenes.css"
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
