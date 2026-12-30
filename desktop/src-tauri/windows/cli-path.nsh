!include nsDialogs.nsh

; The user's choice is independent of ownership: never take over a pre-existing PATH entry.
!define CLI_PATH_CHOICE "CliAddToPath"
!define CLI_PATH_VALUE "CliOwnedPath"
!ifndef CLI_ENVIRONMENT_KEY
  !define CLI_ENVIRONMENT_KEY "Environment"
!endif
Var CliPathOptIn
Var CliPathCheckbox
Var CliPathEntry
Var CliPathRemove

; Read before the maintenance page can uninstall the old version. Older installers
; recorded only the directory they added, not an explicit unchecked choice.
Function InitCliPathChoice
  ReadRegDWORD $CliPathOptIn HKCU "${MANUPRODUCTKEY}" "${CLI_PATH_CHOICE}"
  ${If} $CliPathOptIn == ""
    ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" "${CLI_PATH_VALUE}"
    ${If} $0 != ""
      StrCpy $CliPathOptIn 1
    ${EndIf}
  ${EndIf}
  ClearErrors
FunctionEnd

Function PageCliPath
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "命令行工具" "配置 Reman 命令行环境"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateCheckbox} 0 10u 100% 14u "将 reman 命令加入当前用户的 PATH"
  Pop $CliPathCheckbox
  ; Default to checked on the interactive page only. An empty string is not a saved zero.
  ${If} $CliPathOptIn != "0"
    ${NSD_Check} $CliPathCheckbox
  ${EndIf}
  ${NSD_CreateLabel} 0 33u 100% 16u "勾选后，可在任意目录直接使用 reman 命令。"
  Pop $0
  ${NSD_OnBack} PageLeaveCliPath
  nsDialogs::Show
FunctionEnd

Function PageLeaveCliPath
  ${NSD_GetState} $CliPathCheckbox $CliPathOptIn
FunctionEnd

; Return 0 = failed, 1 = changed, 2 = already in the requested state.
; Read and preserve the raw value (including %VAR% references), registry type, and
; unrelated entries. If it does not fit in an NSIS string, never write it back truncated.
!macro DefineCliPathEdit PREFIX
Function ${PREFIX}EditCliUserPath
  ${If} $CliPathEntry == ""
    Push 2
    Return
  ${EndIf}
  IntOp $R2 ${NSIS_MAX_STRLEN} * 2
  System::Call 'advapi32::RegGetValueW(p 0x80000001, w "${CLI_ENVIRONMENT_KEY}", w "Path", i 0x10000006, *i .R1, w .R0, *i R2) i .R3'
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
      ${If} $R5 == $CliPathEntry
        ${If} $CliPathRemove != 1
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
        ${If} $CliPathRemove = 1
          Push 2
          Return
        ${EndIf}
        StrLen $R2 $CliPathEntry
        IntOp $R2 $R2 + $R3
        IntOp $R2 $R2 + 1 ; possible separator
        ${If} $R2 >= ${NSIS_MAX_STRLEN}
          Push 0
          Return
        ${EndIf}
        ${If} $R0 != ""
          StrCpy $R0 "$R0;$CliPathEntry"
        ${Else}
          StrCpy $R0 "$CliPathEntry"
        ${EndIf}
        ${Break}
      ${EndIf}
      IntOp $R2 $R3 + 1
    ${EndIf}
    IntOp $R3 $R3 + 1
  ${Loop}

  ClearErrors
  ${If} $R1 = 1
    WriteRegStr HKCU "${CLI_ENVIRONMENT_KEY}" "Path" $R0
  ${Else}
    WriteRegExpandStr HKCU "${CLI_ENVIRONMENT_KEY}" "Path" $R0
  ${EndIf}
  ${If} ${Errors}
    Push 0
    Return
  ${EndIf}
  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=3000
  Push 1
FunctionEnd
!macroend
!insertmacro DefineCliPathEdit ""
!insertmacro DefineCliPathEdit "un."

Function ApplyCliPathChoice
  ; A silent update without a prior choice must not opt the user in.
  ${If} $CliPathOptIn == ""
    Return
  ${EndIf}
  WriteRegDWORD HKCU "${MANUPRODUCTKEY}" "${CLI_PATH_CHOICE}" $CliPathOptIn
  ReadRegStr $CliPathEntry HKCU "${MANUPRODUCTKEY}" "${CLI_PATH_VALUE}"
  StrCpy $CliPathRemove 1
  ${If} $CliPathOptIn = 1
    StrCpy $0 "$INSTDIR\runtime\cli"
    ${IfNot} ${FileExists} "$0\reman.exe"
      StrCpy $0 "$INSTDIR\resources\runtime\cli"
    ${EndIf}
    ${IfNot} ${FileExists} "$0\reman.exe"
      Goto path_error
    ${EndIf}
    ; A semicolon in the selected install location cannot be a raw PATH entry.
    ${StrLoc} $1 "$0" ";" ">"
    ${If} $1 != ""
      Goto path_error
    ${EndIf}
    ${If} $CliPathEntry == $0
      StrCpy $CliPathRemove 0
    ${EndIf}
  ${EndIf}
  Call EditCliUserPath
  Pop $1
  ${If} $1 = 0
    Goto path_error
  ${EndIf}
  ${If} $CliPathRemove = 1
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "${CLI_PATH_VALUE}"
    ${If} $CliPathOptIn = 1
      StrCpy $CliPathRemove 0
      StrCpy $CliPathEntry $0
      Call EditCliUserPath
      Pop $1
      ${If} $1 = 0
        Goto path_error
      ${ElseIf} $1 = 1
        WriteRegStr HKCU "${MANUPRODUCTKEY}" "${CLI_PATH_VALUE}" $CliPathEntry
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Return

  path_error:
    DetailPrint "无法更新用户 PATH；仍可用完整路径运行 reman.exe。"
    IfSilent +2 0
    MessageBox MB_ICONEXCLAMATION|MB_OK "无法更新用户 PATH（例如 PATH 太长）。原有条目未被截断。仍可用安装目录里的 reman.exe，或在系统设置里手动管理 PATH。"
FunctionEnd

Function un.RemoveOwnedCliPath
  ReadRegStr $CliPathEntry HKCU "${MANUPRODUCTKEY}" "${CLI_PATH_VALUE}"
  ${If} $CliPathEntry != "$INSTDIR\runtime\cli"
  ${AndIf} $CliPathEntry != "$INSTDIR\resources\runtime\cli"
    Return ; Another installation owns the PATH registration.
  ${EndIf}
  StrCpy $CliPathRemove 1
  Call un.EditCliUserPath
  Pop $1
  ${If} $1 != 0
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "${CLI_PATH_VALUE}"
  ${Else}
    DetailPrint "无法从用户 PATH 移除 reman，请手动清理安装目录的 cli 项。"
    IfSilent +2 0
    MessageBox MB_ICONEXCLAMATION|MB_OK "无法从用户 PATH 移除 reman（例如 PATH 太长）。请在系统设置里手动移除此项：$\r$\n$CliPathEntry"
  ${EndIf}
FunctionEnd
