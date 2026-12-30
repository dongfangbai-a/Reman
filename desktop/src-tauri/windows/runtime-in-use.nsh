; Check only the embedded Node executable in this installation. Never stop it:
; the reman CLI may be running an instance outside the desktop shell.
!macro CheckBundledRuntimeUnlocked
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  StrCpy $4 ""
  ${For} $3 0 1
    ${If} $3 = 0
      StrCpy $0 "$INSTDIR\runtime\node.exe"
    ${Else}
      StrCpy $0 "$INSTDIR\resources\runtime\node.exe"
    ${EndIf}
    ; OPEN_EXISTING with GENERIC_WRITE asks Windows whether the image can be
    ; replaced, without writing any bytes. A running executable cannot be opened for write.
    System::Call 'kernel32::CreateFileW(w r0, i 0x40000000, i 7, p 0, i 3, i 0x80, p 0) p .r1 ?e'
    Pop $2
    ${If} $1 != -1
      System::Call 'kernel32::CloseHandle(p r1)'
    ${ElseIf} $2 != 2
    ${AndIf} $2 != 3
      StrCpy $4 "无法更新或卸载 Reman：安装目录中的运行时文件无法写入（Windows 错误 $2）。请在启动它的终端按 Ctrl+C 停止 reman start，再重试。$\r$\n$0"
      ${Break}
    ${EndIf}
  ${Next}
  ${If} $4 != ""
    DetailPrint "$4"
    ${If} ${Silent}
      !insertmacro WriteErrorToConsole "$4$\n"
    ${Else}
      MessageBox MB_ICONEXCLAMATION|MB_OK "$4"
    ${EndIf}
    SetErrorLevel 1
    Abort
  ${EndIf}
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend
