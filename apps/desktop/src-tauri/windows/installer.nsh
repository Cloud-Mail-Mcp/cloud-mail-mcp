; mailto: on Windows. Tauri would register the app as the handler of "mailto" itself, overriding
; whatever mail app the person uses. Instead the app is offered as a choice: it appears under
; Settings → Default apps, and Windows asks (or the person picks it there).

!define CMCP_PROGID "CloudMailMCP.mailto"
!define CMCP_CAPABILITIES "Software\CloudMailMCP\Capabilities"

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\${CMCP_PROGID}" "" "Email link"
  WriteRegStr SHCTX "Software\Classes\${CMCP_PROGID}" "URL Protocol" ""
  WriteRegStr SHCTX "Software\Classes\${CMCP_PROGID}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr SHCTX "Software\Classes\${CMCP_PROGID}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  WriteRegStr SHCTX "${CMCP_CAPABILITIES}" "ApplicationName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${CMCP_CAPABILITIES}" "ApplicationDescription" "Your mail, from your own Cloud Mail MCP server"
  WriteRegStr SHCTX "${CMCP_CAPABILITIES}" "ApplicationIcon" "$INSTDIR\${MAINBINARYNAME}.exe,0"
  WriteRegStr SHCTX "${CMCP_CAPABILITIES}\URLAssociations" "mailto" "${CMCP_PROGID}"
  WriteRegStr SHCTX "Software\RegisteredApplications" "${PRODUCTNAME}" "${CMCP_CAPABILITIES}"
  ; SHCNE_ASSOCCHANGED: Windows re-reads the list of apps.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue SHCTX "Software\RegisteredApplications" "${PRODUCTNAME}"
    DeleteRegKey SHCTX "Software\CloudMailMCP"
    DeleteRegKey SHCTX "Software\Classes\${CMCP_PROGID}"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${EndIf}
!macroend
