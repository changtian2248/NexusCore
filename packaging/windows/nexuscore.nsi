; NexusCore Windows 安装脚本（NSIS 3.x / Unicode + MUI2 现代品牌界面；源文件 UTF-8 无 BOM，编译时需 /INPUTCHARSET UTF8）
; 构建示例：
;   makensis /INPUTCHARSET UTF8 /DPRODUCT_VERSION=0.1.0 /DSTAGE_DIR="<staging 绝对路径>" /DOUTPUT_FILE="<输出 exe 绝对路径>" packaging\windows\nexuscore.nsi
; 说明：
;   - 安装到当前用户目录（默认 $LOCALAPPDATA\NexusCore），RequestExecutionLevel user，无需管理员权限。
;   - 安装包未签名；欢迎页与文档均如实说明 SmartScreen 提示。
;   - 快捷方式：开始菜单顶层 NexusCore.lnk（Win 键即可搜索/看到） + 卸载入口文件夹；桌面快捷方式（读取真实 Desktop 路径，兼容 OneDrive 重定向）。
;   - 用户数据目录 %USERPROFILE%\.nexuscore 独立于安装目录，卸载时默认保留（见 Uninstall 段）。
;   - 支持标准静默安装 /S 与 /D=<目录>（/D= 必须是最后一个参数）；静默卸载 Uninstall.exe /S。
;   - 品牌位图与图标由 packaging\windows\generate-branding.ps1 生成到 assets\（welcome.bmp 164x314、header.bmp 150x57、installer.ico）。

Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

; ---- 可由命令行 /D 覆盖的宏（与 scripts/package/build-windows.ps1 保持一致） ----
!ifndef PRODUCT_VERSION
  !define PRODUCT_VERSION "0.1.0"
!endif
!ifndef STAGE_DIR
  !define STAGE_DIR "..\..\dist-package\staging"
!endif
!ifndef PRODUCT_ARCH
  !define PRODUCT_ARCH "x64"
!endif
!ifndef OUTPUT_FILE
  !define OUTPUT_FILE "..\..\dist-package\NexusCore-Setup-${PRODUCT_VERSION}-win-${PRODUCT_ARCH}.exe"
!endif

!define PRODUCT_NAME "NexusCore"
!define PRODUCT_DISPLAY_NAME "NexusCore · 枢核工作台"
!define PRODUCT_PUBLISHER "NexusCore"
!define PRODUCT_EXE "NexusCore.exe"
!define PRODUCT_URL "https://github.com/changtian2248/NexusCore"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusCore"
!define ASSET_DIR "${__FILEDIR__}\assets"

Name "${PRODUCT_DISPLAY_NAME}"
BrandingText "${PRODUCT_DISPLAY_NAME}  ${PRODUCT_VERSION}"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\NexusCore"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails nevershow
ShowUninstDetails nevershow

; ---- 可执行文件版本资源 ----
VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT_DISPLAY_NAME}"
VIAddVersionKey "CompanyName" "${PRODUCT_PUBLISHER}"
VIAddVersionKey "FileDescription" "NexusCore 安装程序（Windows ${PRODUCT_ARCH}，未签名）"
VIAddVersionKey "FileVersion" "${PRODUCT_VERSION}"
VIAddVersionKey "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright (C) 2026 NexusCore contributors. MIT + NO ANTHROPIC."
VIAddVersionKey "Comments" "Local-first multi-harness AI workbench. Licensed under MIT + NO ANTHROPIC."

; ---- 现代品牌界面（MUI2，简体中文） ----
!define MUI_ICON "${ASSET_DIR}\installer.ico"
!define MUI_UNICON "${ASSET_DIR}\installer.ico"
!define MUI_ABORTWARNING
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "${ASSET_DIR}\header.bmp"
!define MUI_HEADERIMAGE_UNBITMAP "${ASSET_DIR}\header.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${ASSET_DIR}\welcome.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${ASSET_DIR}\unwelcome.bmp"

!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${PRODUCT_DISPLAY_NAME}"
!define MUI_WELCOMEPAGE_TEXT "版本 ${PRODUCT_VERSION}（Windows ${PRODUCT_ARCH}）· MIT + NO ANTHROPIC$\r$\n$\r$\n本地优先的多 Harness AI 协作工作台：会话、团队、持续思考使命、NexusMemory 统一记忆、可替换 UI 包、通知与决策中心、预算与备份。$\r$\n$\r$\n本安装包未进行代码签名：首次运行时 Windows SmartScreen 可能提示“已保护你的电脑”，请选择“更多信息 → 仍要运行”。$\r$\n$\r$\n安装到当前用户目录，无需管理员权限；会创建桌面与开始菜单快捷方式。用户数据保存在 %USERPROFILE%\.nexuscore，与安装目录分离，卸载时默认保留。$\r$\n$\r$\n运行需要对应架构（${PRODUCT_ARCH}）的 Windows 10/11 与 WebView2 运行时（Windows 11 及已更新的 Windows 10 通常已内置）。$\r$\n$\r$\n点击“下一步”继续。"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "NexusCore 安装完成"
!define MUI_FINISHPAGE_TEXT "NexusCore ${PRODUCT_VERSION} 已安装到：$\r$\n$INSTDIR$\r$\n$\r$\n已创建桌面快捷方式与开始菜单快捷方式（${PRODUCT_NAME}），可从那里或按 Win 键搜索启动。命令行也装好了：新开一个终端敲 nexuscore --help 就能用（桌面只是壳，CLI 调的是同一个服务端和同一份数据）。已经开着的终端不会自动认新 PATH，关掉重开即可。$\r$\n$\r$\n用户数据位于 %USERPROFILE%\.nexuscore，卸载时会保留；首次启动后请在界面中配置要使用的执行器（harness），可先用 mock 模拟执行器离线体验。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即运行 ${PRODUCT_DISPLAY_NAME}"
!define MUI_FINISHPAGE_LINK "项目主页（GitHub）"
!define MUI_FINISHPAGE_LINK_LOCATION "${PRODUCT_URL}"
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

; ---- 用户 PATH：装完桌面，新终端里 nexuscore 就得能用 ----
; 进 PATH 的是 $INSTDIR\bin，不是安装根目录。根目录里有 NexusCore.exe，
; PATHEXT 里 .EXE 排在 .CMD 前面，把根目录加进去的话终端里敲 nexuscore
; 永远会开桌面，CLI 一次都轮不上。bin\ 里只有 nexuscore.cmd，没人跟它抢。
;
; 只动 HKCU\Environment（当前用户），不需要管理员，也不动系统 PATH。
; 逐段比对而不是子串查找：C:\NexusCore\bin-old 不该算「已经有了」，
; 卸载时也不该被顺手删掉。写完广播 WM_SETTINGCHANGE，新开的终端立刻认；
; 已经开着的终端不会，安装完成页上把这句话说清了。
!macro NXC_PATH_FUNCTIONS UN
; $0 = 目录。逐段扫当前用户 PATH，$1 回 1（在）或 0（不在），$2 回原样 PATH。
Function ${UN}NxcPathScan
  Push $3
  Push $4
  Push $5
  Push $6
  ReadRegStr $2 HKCU "Environment" "Path"
  StrCpy $1 0
  StrCpy $3 $2
  ${UN}nxcScanLoop:
    StrCmp $3 "" ${UN}nxcScanDone
    ; 取第一段（到分号为止），剩下的留给下一圈。
    StrCpy $4 ""
    StrCpy $5 0
    ${UN}nxcScanChars:
      StrCpy $6 $3 1 $5
      StrCmp $6 "" ${UN}nxcScanSegment
      StrCmp $6 ";" ${UN}nxcScanSegment
      StrCpy $4 "$4$6"
      IntOp $5 $5 + 1
      Goto ${UN}nxcScanChars
    ${UN}nxcScanSegment:
    IntOp $5 $5 + 1
    StrCpy $3 $3 8192 $5
    ; NSIS 的 StrCmp 默认不分大小写，Windows 路径正好也要这样比。
    StrCmp $4 $0 0 ${UN}nxcScanLoop
    StrCpy $1 1
  ${UN}nxcScanDone:
  Pop $6
  Pop $5
  Pop $4
  Pop $3
FunctionEnd

Function ${UN}NxcPathBroadcast
  System::Call 'user32::SendMessageTimeout(p 0xffff, i 0x001A, p 0, t "Environment", i 0x0002, i 5000, *p .r0)'
FunctionEnd
!macroend

!insertmacro NXC_PATH_FUNCTIONS ""
!insertmacro NXC_PATH_FUNCTIONS "un."

; ---- D19 正在运行就先停下 ----
; 覆盖安装/卸载时 NexusCore.exe 还开着，文件被占着，NSIS 会一半成功一半
; 失败，装出一个新旧混杂的目录；服务端还写着数据目录，这时问「删不删
; 数据」更危险。用 tasklist 查进程名（窗口标题能被 UI 包改，不靠它）：
; 交互模式说清并中止让用户先关，静默模式直接以非零退出，不硬杀进程——
; 使命可能正在跑，杀掉它不是安装器该替用户做的决定。
!macro NXC_RUNNING_FUNCTION UN
Function ${UN}NxcCheckRunning
  Push $0
  ExecWait 'cmd /c tasklist /FI "IMAGENAME eq ${PRODUCT_EXE}" /NH 2>nul | find /I "${PRODUCT_EXE}" >nul' $0
  ${If} $0 == 0
    ${If} ${Silent}
      SetErrorLevel 3
      Abort
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "NexusCore 还在运行。$\r$\n$\r$\n请先关掉 NexusCore 窗口（关窗口会停掉服务端和正在跑的使命），再重新运行安装/卸载。安装器不会替你强杀进程，正在跑的任务不该被这样打断。"
      Abort
    ${EndIf}
  ${EndIf}
  Pop $0
FunctionEnd
!macroend

!insertmacro NXC_RUNNING_FUNCTION ""
!insertmacro NXC_RUNNING_FUNCTION "un."

Function NxcPathAdd
  Push $0
  Push $1
  Push $2
  StrCpy $0 "$INSTDIR\bin"
  Call NxcPathScan
  StrCmp $1 1 nxcAddDone
  StrCmp $2 "" nxcAddFresh
  WriteRegExpandStr HKCU "Environment" "Path" "$2;$0"
  Goto nxcAddBroadcast
  nxcAddFresh:
  WriteRegExpandStr HKCU "Environment" "Path" "$0"
  nxcAddBroadcast:
  Call NxcPathBroadcast
  DetailPrint "CLI on PATH: $0"
  nxcAddDone:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 卸载只摘自己那一段，其余原样拼回去（顺序和重复项都不替用户整理，只丢掉空段）。
Function un.NxcPathRemove
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  StrCpy $0 "$INSTDIR\bin"
  Call un.NxcPathScan
  StrCmp $1 0 nxcRemoveDone
  StrCpy $3 $2
  StrCpy $7 ""
  nxcRemoveLoop:
    StrCmp $3 "" nxcRemoveWrite
    StrCpy $4 ""
    StrCpy $5 0
    nxcRemoveChars:
      StrCpy $6 $3 1 $5
      StrCmp $6 "" nxcRemoveSegment
      StrCmp $6 ";" nxcRemoveSegment
      StrCpy $4 "$4$6"
      IntOp $5 $5 + 1
      Goto nxcRemoveChars
    nxcRemoveSegment:
    IntOp $5 $5 + 1
    StrCpy $3 $3 8192 $5
    StrCmp $4 $0 nxcRemoveLoop
    StrCmp $4 "" nxcRemoveLoop
    StrCmp $7 "" nxcRemoveFirst
    StrCpy $7 "$7;$4"
    Goto nxcRemoveLoop
    nxcRemoveFirst:
    StrCpy $7 $4
    Goto nxcRemoveLoop
  nxcRemoveWrite:
  WriteRegExpandStr HKCU "Environment" "Path" "$7"
  Call un.NxcPathBroadcast
  nxcRemoveDone:
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; ---- 安装段（必需，不可取消勾选） ----
Section "NexusCore（必需）" SecMain
  SectionIn RO
  Call NxcCheckRunning
  SetShellVarContext current
  SetOutPath "$INSTDIR"

  ; 复制 staging 全部内容：NexusCore.exe、resources\**（node、app/gateway、app/runtime、app/renderer、docs、README）
  File /r "${STAGE_DIR}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; 开始菜单顶层快捷方式（Win 键开始菜单/搜索可直接看到 NexusCore）+ 卸载入口
  CreateShortCut "$SMPROGRAMS\NexusCore.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0 SW_SHOWNORMAL "" "${PRODUCT_DISPLAY_NAME}"
  CreateDirectory "$SMPROGRAMS\NexusCore"
  CreateShortCut "$SMPROGRAMS\NexusCore\卸载.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0 SW_SHOWNORMAL "" "卸载 ${PRODUCT_DISPLAY_NAME}"
  ; 兼容旧版安装器留下的子文件夹快捷方式
  CreateShortCut "$SMPROGRAMS\NexusCore\NexusCore.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0 SW_SHOWNORMAL "" "${PRODUCT_DISPLAY_NAME}"

  ; 桌面快捷方式：优先读取真实 Desktop 路径（兼容 OneDrive/已知文件夹重定向），再回退 $DESKTOP 与 $PROFILE\Desktop
  ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders" "Desktop"
  ${If} $R0 != ""
    ExpandEnvStrings $R0 "$R0"
    CreateShortCut "$R0\NexusCore.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0 SW_SHOWNORMAL "" "${PRODUCT_DISPLAY_NAME}"
    DetailPrint "Desktop shortcut: $R0\NexusCore.lnk"
  ${EndIf}
  CreateShortCut "$DESKTOP\NexusCore.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0 SW_SHOWNORMAL "" "${PRODUCT_DISPLAY_NAME}"
  ${IfNot} ${FileExists} "$DESKTOP\NexusCore.lnk"
    CreateShortCut "$PROFILE\Desktop\NexusCore.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0 SW_SHOWNORMAL "" "${PRODUCT_DISPLAY_NAME}"
  ${EndIf}
  ; 立即通知外壳刷新桌面/开始菜单图标（无需重新登录或按 F5）
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'

  ; 当前用户卸载项（HKCU，无需管理员）
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT_DISPLAY_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${PRODUCT_EXE},0"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "URLInfoAbout" "${PRODUCT_URL}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "HelpLink" "${PRODUCT_URL}"
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $R1 $R2 $R3
  ${If} $R1 != ""
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" $R1
  ${EndIf}

  ; CLI 进当前用户 PATH（见上面 NXC_PATH_FUNCTIONS 的说明）。
  Call NxcPathAdd
SectionEnd

; ---- 卸载段 ----
; 清理安装目录、快捷方式、HKCU 卸载项、WebView2 缓存（%LOCALAPPDATA%\com.NexusCore.desktop）；
; 个人数据目录 %USERPROFILE%\.nexuscore：默认保留。交互卸载会问一次，但默认按钮是“否”（保留），一路回车不会丢数据；静默 /S 同样保留，传 /PURGEDATA 时才删除。
Section "Uninstall"
  Call un.NxcCheckRunning
  SetShellVarContext current

  ; 开始菜单/桌面快捷方式（含旧版子文件夹位置与 OneDrive 重定向桌面）
  Delete "$SMPROGRAMS\NexusCore.lnk"
  Delete "$SMPROGRAMS\NexusCore\NexusCore.lnk"
  Delete "$SMPROGRAMS\NexusCore\卸载.lnk"
  RMDir "$SMPROGRAMS\NexusCore"

  Delete "$DESKTOP\NexusCore.lnk"
  ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders" "Desktop"
  ${If} $R0 != ""
    ExpandEnvStrings $R0 "$R0"
    Delete "$R0\NexusCore.lnk"
  ${EndIf}
  Delete "$PROFILE\Desktop\NexusCore.lnk"

  ; WebView2 用户数据/缓存（Tauri 默认位置，旧版本可能创建）+ 可能的 Roaming 残留
  RMDir /r "$LOCALAPPDATA\com.NexusCore.desktop"
  RMDir /r "$APPDATA\com.NexusCore.desktop"

  ; 个人数据目录：交互询问但默认保留（BUG-A21-1：以前默认“是”还写着“推荐彻底删除”，一路回车就没了全部会话和记忆），静默模式仅 /PURGEDATA 时删除
  ${If} ${Silent}
    ${GetParameters} $R2
    ClearErrors
    ${GetOptions} $R2 "/PURGEDATA" $R3
    IfErrors uninstallDataDone
    RMDir /r "$PROFILE\.nexuscore"
  ${Else}
    MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION "是否同时删除个人数据目录？$\r$\n$\r$\n$PROFILE\.nexuscore$\r$\n$\r$\n选择“否”（默认）：保留。以后重装，会话、使命、记忆和配置都还在。$\r$\n选择“是”：彻底删除数据库、会话、使命、记忆、执行器配置和 WebView 缓存，删了找不回来（除非你另有备份）。" IDNO uninstallDataDone
    RMDir /r "$PROFILE\.nexuscore"
  ${EndIf}
  uninstallDataDone:

  ; 先摘 PATH 再删目录：顺序反了的话，中途失败会留下一条指向空气的 PATH。
  Call un.NxcPathRemove
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
SectionEnd
