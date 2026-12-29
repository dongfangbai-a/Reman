!include nsDialogs.nsh

; Only a PATH entry inserted by this installer is owned (and removable) by Reman.
!define REMRT_PATH_VALUE "RemrtOwnedPath"
!ifndef REMRT_ENVIRONMENT_KEY
  !define REMRT_ENVIRONMENT_KEY "Environment"
!endif
Var RemrtPathOptIn
Var RemrtPathCheckbox
Var RemrtPathEntry
Var RemrtPathRemove

Function PageRemrtPath
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "命令行工具" "选择是否在终端中直接使用 remrt"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateCheckbox} 0 10u 100% 14u "将 Reman 命令行工具（remrt）加入当前用户的 PATH"
  Pop $RemrtPathCheckbox
  ${If} $RemrtPathOptIn = 1
    ${NSD_Check} $RemrtPathCheckbox
  ${EndIf}
  ${NSD_CreateLabel} 0 33u 100% 30u "不勾选时仍可通过安装目录里的 runtime\cli\remrt.exe 使用。更改 PATH 后，请重新打开终端。"
  Pop $0
  nsDialogs::Show
FunctionEnd

Function PageLeaveRemrtPath
  ${NSD_GetState} $RemrtPathCheckbox $RemrtPathOptIn
FunctionEnd

; Return 0 = failed, 1 = changed, 2 = already in the requested state.
; Read and preserve the raw value (including %VAR% references), registry type, and
; unrelated entries. If it does not fit in an NSIS string, never write it back truncated.
!macro DefineRemrtPathEdit PREFIX
Function ${PREFIX}EditRemrtUserPath
  ${If} $RemrtPathEntry == ""
    Push 2
    Return
  ${EndIf}
  IntOp $R2 ${NSIS_MAX_STRLEN} * 2
  System::Call 'advapi32::RegGetValueW(p 0x80000001, w "${REMRT_ENVIRONMENT_KEY}", w "Path", i 0x10000006, *i .R1, w .R0, *i R2) i .R3'
  ${If} $R3 = 2
    StrCpy $R0 ""
    StrCpy $R1 2
  ${ElseIf} $R3 != 0
    Push 0
    Return
  ${EndIf}

  StrCpy $R2 0 ; offset of current segment
  StrCpy $R3 0 ; offset of current character
  ${Do}
    StrCpy $R4 $R0 1 $R3
    ${If} $R4 == ";"
    ${OrIf} $R4 == ""
      IntOp $R5 $R3 - $R2
      ${If} $R5 > 0
        StrCpy $R5 $R0 $R5 $R2
      ${Else}
        StrCpy $R5 ""
      ${EndIf}
      ${If} $R5 == $RemrtPathEntry
        ${If} $RemrtPathRemove != 1
          Push 2
          Return
        ${EndIf}
        ; Drop this segment and one adjacent delimiter, preserving the rest verbatim.
        ${If} $R4 == ";"
          IntOp $R3 $R3 + 1
        ${ElseIf} $R2 > 0
          IntOp $R2 $R2 - 1
        ${EndIf}
        ${If} $R2 > 0
          StrCpy $R5 $R0 $R2
        ${Else}
          StrCpy $R5 ""
        ${EndIf}
        StrCpy $R4 $R0 "" $R3
        StrCpy $R0 "$R5$R4"
        ${Break}
      ${EndIf}
      ${If} $R4 == ""
        ${If} $RemrtPathRemove = 1
          Push 2
          Return
        ${EndIf}
        StrLen $R2 $RemrtPathEntry
        IntOp $R2 $R2 + $R3
        IntOp $R2 $R2 + 1 ; possible separator
        ${If} $R2 >= ${NSIS_MAX_STRLEN}
          Push 0
          Return
        ${EndIf}
        ${If} $R0 != ""
          StrCpy $R0 "$R0;$RemrtPathEntry"
        ${Else}
          StrCpy $R0 "$RemrtPathEntry"
        ${EndIf}
        ${Break}
      ${EndIf}
      IntOp $R2 $R3 + 1
    ${EndIf}
    IntOp $R3 $R3 + 1
  ${Loop}

  ClearErrors
  ${If} $R1 = 1
    WriteRegStr HKCU "${REMRT_ENVIRONMENT_KEY}" "Path" $R0
  ${Else}
    WriteRegExpandStr HKCU "${REMRT_ENVIRONMENT_KEY}" "Path" $R0
  ${EndIf}
  ${If} ${Errors}
    Push 0
    Return
  ${EndIf}
  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=3000
  Push 1
FunctionEnd
!macroend
!insertmacro DefineRemrtPathEdit ""
!insertmacro DefineRemrtPathEdit "un."

Function ApplyRemrtPathChoice
  ReadRegStr $RemrtPathEntry HKCU "${MANUPRODUCTKEY}" "${REMRT_PATH_VALUE}"
  StrCpy $RemrtPathRemove 1
  ${If} $RemrtPathOptIn = 1
    StrCpy $0 "$INSTDIR\runtime\cli"
    ${IfNot} ${FileExists} "$0\remrt.exe"
      StrCpy $0 "$INSTDIR\resources\runtime\cli"
    ${EndIf}
    ${IfNot} ${FileExists} "$0\remrt.exe"
      Goto path_error
    ${EndIf}
    ; A semicolon in the selected install location cannot be a raw PATH entry.
    ${StrLoc} $1 "$0" ";" ">"
    ${If} $1 != ""
      Goto path_error
    ${EndIf}
    ${If} $RemrtPathEntry == $0
      StrCpy $RemrtPathRemove 0
    ${EndIf}
  ${EndIf}
  Call EditRemrtUserPath
  Pop $1
  ${If} $1 = 0
    Goto path_error
  ${EndIf}
  ${If} $RemrtPathRemove = 1
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "${REMRT_PATH_VALUE}"
    ${If} $RemrtPathOptIn = 1
      StrCpy $RemrtPathRemove 0
      StrCpy $RemrtPathEntry $0
      Call EditRemrtUserPath
      Pop $1
      ${If} $1 = 0
        Goto path_error
      ${ElseIf} $1 = 1
        WriteRegStr HKCU "${MANUPRODUCTKEY}" "${REMRT_PATH_VALUE}" $RemrtPathEntry
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Return

  path_error:
    DetailPrint "无法更新用户 PATH；仍可用完整路径运行 remrt.exe。"
    IfSilent +2 0
    MessageBox MB_ICONEXCLAMATION|MB_OK "无法更新用户 PATH（例如 PATH 太长）。原有条目未被截断。仍可用安装目录里的 remrt.exe，或在系统设置里手动管理 PATH。"
FunctionEnd

Function un.RemoveOwnedRemrtPath
  ReadRegStr $RemrtPathEntry HKCU "${MANUPRODUCTKEY}" "${REMRT_PATH_VALUE}"
  ${If} $RemrtPathEntry != "$INSTDIR\runtime\cli"
  ${AndIf} $RemrtPathEntry != "$INSTDIR\resources\runtime\cli"
    Return ; Another installation owns the PATH registration.
  ${EndIf}
  StrCpy $RemrtPathRemove 1
  Call un.EditRemrtUserPath
  Pop $1
  ${If} $1 != 0
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "${REMRT_PATH_VALUE}"
  ${Else}
    DetailPrint "无法从用户 PATH 移除 remrt，请手动清理安装目录的 cli 项。"
    IfSilent +2 0
    MessageBox MB_ICONEXCLAMATION|MB_OK "无法从用户 PATH 移除 remrt（例如 PATH 太长）。请在系统设置里手动移除此项：$\r$\n$RemrtPathEntry"
  ${EndIf}
FunctionEnd
