// 窗口外观策略（纯函数，便于单测）。
// macOS：隐藏标题栏 + 左上角红黄绿按钮；
// Windows：隐藏系统标题栏与菜单栏，用 Electron 的 Window Controls Overlay
// 把原生最小化/最大化/关闭按钮叠到应用顶栏右侧，颜色跟随应用主题。
export const TITLEBAR_HEIGHT = 53;

export const TITLEBAR_TONES = Object.freeze({
  light: Object.freeze({ color: '#ffffff', symbolColor: '#33504c', backgroundColor: '#f1f6f5' }),
  dark: Object.freeze({ color: '#132422', symbolColor: '#c3d8d4', backgroundColor: '#0c1817' }),
});

/** 把主题偏好 + 系统深浅色解析成实际 tone。 */
export function resolveTitlebarTone(themePref, systemDark = false) {
  const pref = themePref === 'dark' || themePref === 'light' ? themePref : 'system';
  return pref === 'dark' || (pref === 'system' && !!systemDark) ? 'dark' : 'light';
}

/** titleBarOverlay 参数：颜色与顶栏面板色一致，图标用次级文字色。 */
export function titleBarOverlayForTone(tone) {
  const t = TITLEBAR_TONES[tone === 'dark' ? 'dark' : 'light'];
  return { color: t.color, symbolColor: t.symbolColor, height: TITLEBAR_HEIGHT };
}

/** 传给 BrowserWindow 的窗口外观参数。 */
export function windowChromeOptions(platform, tone = 'light') {
  const t = TITLEBAR_TONES[tone === 'dark' ? 'dark' : 'light'];
  if (platform === 'darwin') {
    return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 20 }, backgroundColor: t.backgroundColor };
  }
  if (platform === 'win32') {
    return { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlayForTone(tone), backgroundColor: t.backgroundColor, autoHideMenuBar: true };
  }
  return { titleBarStyle: 'default', backgroundColor: t.backgroundColor, autoHideMenuBar: true };
}

/** 只有 macOS 需要原生应用菜单；Windows 完全去掉菜单栏（编辑/视图/窗口等）。 */
export function shouldInstallAppMenu(platform) {
  return platform === 'darwin';
}
