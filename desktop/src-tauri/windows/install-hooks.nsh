!macro NSIS_HOOK_PREINSTALL
  ; Tauri 默认把 currentUser 安装到 %LOCALAPPDATA%\Reman；
  ; 这里改到专门的程序目录，数据目录仍由运行时放在 %LOCALAPPDATA%\Reman。
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
  SetOutPath "$INSTDIR"
!macroend
