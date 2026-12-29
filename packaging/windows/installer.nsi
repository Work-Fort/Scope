; SPDX-License-Identifier: Apache-2.0
;
; Installs the desktop app for the current user, in the place of the Tauri app's
; installer: same folder, uninstall entry, shortcut and app ID. So it updates that app,
; and that installer can also go back. Built by .mise/tasks/build/go-windows with
; VERSION, EXE, ICON, NOTICES and OUT. /S installs silently.
Unicode true
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2
RequestExecutionLevel user
SetCompressor /SOLID lzma

!include MUI2.nsh
!include FileFunc.nsh
!include LogicLib.nsh
!include x64.nsh
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"

!define BUNDLEID "com.workfort.app"
!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkFort"
!define PRODUCT "Software\workfort\WorkFort"
!define WEBVIEW "Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

Name "WorkFort"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\WorkFort"
InstallDirRegKey HKCU "${PRODUCT}" ""
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "WorkFort"
VIAddVersionKey "FileDescription" "WorkFort installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" ""

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\workfort.exe"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; Gives a shortcut the app's ID, which notifications go by.
; From Tauri's utils.nsh (Apache-2.0 or MIT), Copyright Tauri Programme.
!macro SetLnkAppUserModelId shortcut
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("${shortcut}", ${STGM_READWRITE})'
      ${IUnknown::QueryInterface} $0 '("${IID_IPropertyStore}",.r2)'
      ${If} $2 P<> 0
        System::Call 'Oleaut32::SysAllocString(w "${BUNDLEID}") i.r3'
        System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID})p.r4'
        System::Call '*${SYSSTRUCT_PROPVARIANT}(${VT_BSTR},,&i4 $3)p.r5'
        ${IPropertyStore::SetValue} $2 '($4,$5)'
        System::Call 'Oleaut32::SysFreeString($3)'
        System::Free $4
        System::Free $5
        ${IPropertyStore::Commit} $2 ""
        ${IUnknown::Release} $2 ""
        ${IPersistFile::Save} $1 '("${shortcut}",1)'
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}
!macroend

; Ends a running WorkFort, after asking. Windows doesn't replace a running program.
!macro EndRunning
  ${If} ${FileExists} "$INSTDIR\workfort.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\workfort.exe" a
    ${If} ${Errors}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "WorkFort is running. It will be closed now." /SD IDOK IDOK +2
      Abort
      ReadEnvStr $1 USERNAME
      nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM workfort.exe /FI "USERNAME eq $1"'
      Pop $0
      Sleep 1000
    ${Else}
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "WorkFort needs a 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Section
  ; WebView2 comes with Windows 11 and with updates of Windows 10.
  SetRegView 32
  ReadRegStr $0 HKLM "SOFTWARE\${WEBVIEW}" "pv"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "Software\${WEBVIEW}" "pv"
  ${EndIf}
  SetRegView lastused
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    DetailPrint "Installing Microsoft's WebView2..."
    InitPluginsDir
    ; Only runs what Microsoft signed.
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$ErrorActionPreference = $\'Stop$\'; $$ProgressPreference = $\'SilentlyContinue$\'; [Net.ServicePointManager]::SecurityProtocol = $\'Tls12$\'; $$f = $\'$PLUGINSDIR\webview2.exe$\'; Invoke-WebRequest -UseBasicParsing https://go.microsoft.com/fwlink/p/?LinkId=2124703 -OutFile $$f; $$s = Get-AuthenticodeSignature $$f; if ($$s.Status -ne $\'Valid$\' -or $$s.SignerCertificate.Subject -notlike $\'*O=Microsoft Corporation*$\') { exit 1 }; exit (Start-Process $$f -ArgumentList /silent,/install -Wait -PassThru).ExitCode"'
    Pop $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONSTOP "WorkFort needs Microsoft's WebView2, which couldn't be installed. Check your internet connection, then try again." /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}
  ${EndIf}

  !insertmacro EndRunning
  SetOutPath "$INSTDIR"
  ClearErrors
  File "/oname=workfort.exe" "${EXE}"
  ${If} ${Errors}
    SetErrorLevel 2
    Abort "workfort.exe can't be replaced."
  ${EndIf}
  File "/oname=THIRD-PARTY-NOTICES.txt" "${NOTICES}"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  CreateShortcut "$SMPROGRAMS\WorkFort.lnk" "$INSTDIR\workfort.exe"
  !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\WorkFort.lnk"

  WriteRegStr HKCU "${PRODUCT}" "" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}" "MainBinaryName" "workfort.exe"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "WorkFort"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayIcon" '"$INSTDIR\workfort.exe"'
  WriteRegStr HKCU "${UNINSTALL}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL}" "Publisher" "workfort"
  WriteRegStr HKCU "${UNINSTALL}" "InstallLocation" '"$INSTDIR"'
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTALL}" "EstimatedSize" $0
SectionEnd

; The user's data and sign-ins stay.
Section Uninstall
  !insertmacro EndRunning
  Delete "$INSTDIR\workfort.exe"
  Delete "$INSTDIR\THIRD-PARTY-NOTICES.txt"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\WorkFort.lnk"
  Delete "$DESKTOP\WorkFort.lnk"
  DeleteRegKey HKCU "${UNINSTALL}"
  DeleteRegKey HKCU "${PRODUCT}"
  DeleteRegKey /ifempty HKCU "Software\workfort"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WorkFort"
SectionEnd
