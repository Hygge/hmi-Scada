Unicode True
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!define APPKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ScadaServer"
Name "SCADA Server"
OutFile "..\..\target\SCADA-Windows-x64\SCADA-Server-Setup.exe"
InstallDir "$PROGRAMFILES64\SCADA Server"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show
BrandingText "SCADA Server"
!define MUI_WELCOMEPAGE_TITLE "安装 SCADA Server"
!define MUI_WELCOMEPAGE_TEXT "安装后将立即启动 Windows 采集服务，并在每次开机时自动启动。请先退出桌面端，确认 8080 端口可用。$\r$\n$\r$\n服务使用独立数据库。首次安装包含模拟工程，无需导入原有的数据目录。重新安装将恢复服务原有的运行中工程。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "SCADA Server 已启动"
!define MUI_FINISHPAGE_TEXT "请重启新版 Studio 和 Runtime，通过本机 127.0.0.1:8080 登录。$\r$\n$\r$\n请由管理员读取登录令牌并按角色分配。配置文件位于$\r$\n$INSTDIR\private\server.json$\r$\n$\r$\n请妥善保管该文件。卸载时保留配置和工程数据。"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "需要 64 位 Windows。"
    Abort
  ${EndIf}
  SetRegView 64
  StrCpy $INSTDIR "$PROGRAMFILES64\SCADA Server"
  ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\ScadaServer" "ImagePath"
  ${If} $0 != ""
    MessageBox MB_ICONSTOP "检测到同名服务。升级前请先卸载旧服务，配置和数据将保留。"
    Abort
  ${EndIf}
FunctionEnd

Section "SCADA Server"
  SetOutPath "$INSTDIR"
  File "..\..\target\release\scada-server.exe"
  File "..\..\target\ua\scada-opcua.exe"
  File "..\..\target\ua\OPC-LICENSE.txt"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  DetailPrint "正在注册服务、配置访问权限并等待采集引擎就绪…"
  nsExec::ExecToLog '"$INSTDIR\scada-server.exe" --install'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "安装失败，请查看安装详情和 $INSTDIR\private\data\server.log。请检查端口和账号配置。"
    SetErrorLevel 1
    Abort
  ${EndIf}
  SetRegView 64
  WriteRegStr HKLM "${APPKEY}" "DisplayName" "SCADA Server"
  WriteRegStr HKLM "${APPKEY}" "DisplayVersion" "0.1.0"
  WriteRegStr HKLM "${APPKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${APPKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "${APPKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${APPKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetRegView 64
  StrCpy $INSTDIR "$PROGRAMFILES64\SCADA Server"
  nsExec::ExecToLog '"$INSTDIR\scada-server.exe" --uninstall'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "无法停止或注销服务，请先检查服务状态。"
    SetErrorLevel 1
    Abort
  ${EndIf}
  DeleteRegKey HKLM "${APPKEY}"
  Delete "$INSTDIR\scada-server.exe"
  Delete "$INSTDIR\scada-opcua.exe"
  Delete "$INSTDIR\OPC-LICENSE.txt"
  Delete "$INSTDIR\Uninstall.exe"
  DetailPrint "已保留 $INSTDIR\private 中的凭据、工程和历史数据。"
SectionEnd
