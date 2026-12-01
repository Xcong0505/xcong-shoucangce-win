; ============================================================
;  小葱收藏册 · NSIS 附加脚本（electron-builder nsis.include）
;  1) 首装默认目录：%LOCALAPPDATA%\小葱收藏册（仍可改）
;  2) 卸载：默认删程序与 res，询问是否连带删除 data（默认保留）
;  注意：本文件必须是 UTF-8 with BOM，否则中文在英文构建机乱码
; ============================================================

!macro preInit
  StrCpy $INSTDIR "$LOCALAPPDATA\小葱收藏册"
!macroend

!macro customUnInstall
  ; 静默卸载只有更新覆盖安装这一种调用方式：不弹任何提示，全部默认保留。
  ; NSIS 的 MessageBox 在 /S 静默模式下仍会弹出（验收实测），必须先拦住。
  IfSilent keep_all

  ; res 是资源包缓存，随卸载清掉（可重新下载）
  RMDir /r "$LOCALAPPDATA\小葱收藏册\res"
  Delete "$LOCALAPPDATA\小葱收藏册\current.json"

  ; data 里是登录状态与缓存，默认保留，避免重装后要重新登录
  MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除本地数据（登录状态、缓存与日志）？$\r$\n选择「否」将保留，重装后仍可自动登录。" IDNO +2
  RMDir /r "$LOCALAPPDATA\小葱收藏册\data"

keep_all:
!macroend
