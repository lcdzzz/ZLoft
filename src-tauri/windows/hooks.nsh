; ZLoft Windows NSIS uninstaller hooks.
; Included by Tauri's generated installer.nsi via bundle.windows.nsis.installerHooks.

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ; Close any running ZLoft window BEFORE touching AI client configs or server hub data.
    ; If the user cancels closing ZLoft, NSIS aborts before any files are modified.
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ${If} $DeleteAppDataCheckboxState = 1
        DetailPrint "Cleaning ZLoft AI client integrations, backups, and server hub data..."
        ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall --from-nsis --yes --purge-data' $0
      ${Else}
        DetailPrint "Cleaning ZLoft AI client integrations..."
        ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall --from-nsis --yes' $0
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
