; NexusCore Windows 安装脚本（NSIS 3.x / Unicode；源文件 UTF-8 无 BOM，编译时需 /INPUTCHARSET UTF8）
; 构建示例：
;   makensis /INPUTCHARSET UTF8 /DPRODUCT_VERSION=0.1.0 /DSTAGE_DIR="<staging 绝对路径>" /DOUTPUT_FILE="<输出 exe 绝对路径>" packaging\windows\nexuscore.nsi
; 说明：
;   - 安装到当前用户目录（默认 $LOCALAPPDATA\NexusCore），RequestExecutionLevel user，无需管理员权限。
;   - 安装包未签名；欢迎页与文档均如实说明 SmartScreen 提示。
;   - 用户数据目录 %USERPROFILE%\.nexuscore 独立于安装目录，卸载时默认保留（见 Uninstall 段）。
;   - 支持标准静默安装 /S 与 /D=<目录>（/D= 必须是最后一个参数）；静默卸载 Uninstall.exe /S。

Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"

; ---- 可由命令行 /D 覆盖的宏（与 scripts/package/build-windows.ps1 保持一致） ----
!ifndef PRODUCT_VERSION
  !define PRODUCT_VERSION "0.1.0"
!endif
!ifndef STAGE_DIR
  !define STAGE_DIR "..\..\dist-package\staging"
!endif
!ifndef OUTPUT_FILE
  !define OUTPUT_FILE "..\..\dist-package\NexusCore-Setup-${PRODUCT_VERSION}-win-x64.exe"
!endif

!define PRODUCT_NAME "NexusCore"
!define PRODUCT_DISPLAY_NAME "NexusCore · 枢核工作台"
!define PRODUCT_PUBLISHER "NexusCore"
!define PRODUCT_EXE "NexusCore.exe"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusCore"

Name "${PRODUCT_DISPLAY_NAME}"
BrandingText "${PRODUCT_DISPLAY_NAME} ${PRODUCT_VERSION}（未签名）"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\NexusCore"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show

; ---- 可执行文件版本资源 ----
VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT_DISPLAY_NAME}"
VIAddVersionKey "CompanyName" "${PRODUCT_PUBLISHER}"
VIAddVersionKey "FileDescription" "NexusCore 安装程序（Windows x64，未签名）"
VIAddVersionKey "FileVersion" "${PRODUCT_VERSION}"
VIAddVersionKey "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey "LegalCopyright" "NexusCore"

; ---- 现代界面（MUI2，简体中文） ----
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${PRODUCT_DISPLAY_NAME}"
!define MUI_WELCOMEPAGE_TEXT "版本 ${PRODUCT_VERSION}（Windows x64）。$\r$\n$\r$\n本安装包未进行代码签名：首次运行时 Windows SmartScreen 可能提示“已保护你的电脑”，请选择“更多信息 → 仍要运行”。$\r$\n$\r$\n安装到当前用户目录，无需管理员权限。用户数据（数据库、会话、执行器配置、记忆等）保存在 %USERPROFILE%\.nexuscore，与安装目录分离，卸载时默认保留。$\r$\n$\r$\n运行需要 Windows 10/11 x64 与 WebView2 运行时（Windows 11 及已更新的 Windows 10 通常已内置 Edge WebView2）。$\r$\n$\r$\n点击“下一步”继续。"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "NexusCore 安装完成"
!define MUI_FINISHPAGE_TEXT "NexusCore ${PRODUCT_VERSION} 已安装到：$\r$\n$INSTDIR$\r$\n$\r$\n已创建开始菜单与桌面快捷方式，可从那里启动。$\r$\n$\r$\n提示：本软件未签名；用户数据位于 %USERPROFILE%\.nexuscore，卸载时会保留。首次启动后请在界面中配置要使用的执行器（harness）；可先用 mock 模拟执行器离线体验。"
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

; ---- 安装段（必需，不可取消勾选） ----
Section "NexusCore（必需）" SecMain
  SectionIn RO
  SetOutPath "$INSTDIR"

  ; 复制 staging 全部内容：NexusCore.exe、resources\**（node、app/gateway、app/runtime、app/renderer、docs、README）
  File /r "${STAGE_DIR}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; 开始菜单快捷方式
  CreateDirectory "$SMPROGRAMS\NexusCore"
  CreateShortCut "$SMPROGRAMS\NexusCore\NexusCore.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0
  CreateShortCut "$SMPROGRAMS\NexusCore\卸载.lnk" "$INSTDIR\Uninstall.exe"

  ; 桌面快捷方式（默认创建，静默安装同样创建；卸载时清理）
  CreateShortCut "$DESKTOP\NexusCore.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0

  ; 当前用户卸载项（HKCU，无需管理员）
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT_DISPLAY_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${PRODUCT_EXE},0"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

; ---- 卸载段 ----
; 只删除安装目录、快捷方式与 HKCU 卸载项；绝不删除用户数据目录 $PROFILE\.nexuscore。
Section "Uninstall"
  ; 建议先退出正在运行的 NexusCore，再执行卸载。
  Delete "$DESKTOP\NexusCore.lnk"
  Delete "$SMPROGRAMS\NexusCore\NexusCore.lnk"
  Delete "$SMPROGRAMS\NexusCore\卸载.lnk"
  RMDir "$SMPROGRAMS\NexusCore"

  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
SectionEnd
