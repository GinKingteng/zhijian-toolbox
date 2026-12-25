import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TITLEBAR_HEIGHT, resolveTitlebarTone, titleBarOverlayForTone, windowChromeOptions, shouldInstallAppMenu,
} from '../src/core/window-chrome.mjs';

test('Windows 使用隐藏标题栏 + 原生窗口按钮 Overlay，无菜单栏', () => {
  const o = windowChromeOptions('win32', 'light');
  assert.equal(o.titleBarStyle, 'hidden');
  assert.equal(o.autoHideMenuBar, true);
  assert.deepEqual(o.titleBarOverlay, { color: '#ffffff', symbolColor: '#33504c', height: TITLEBAR_HEIGHT });
  assert.equal(o.backgroundColor, '#f1f6f5');
  assert.equal(shouldInstallAppMenu('win32'), false);
  assert.equal(shouldInstallAppMenu('linux'), false);
  const d = windowChromeOptions('win32', 'dark');
  assert.equal(d.titleBarOverlay.color, '#132422');
  assert.equal(d.titleBarOverlay.symbolColor, '#c3d8d4');
  assert.equal(d.titleBarOverlay.height, TITLEBAR_HEIGHT);
  assert.equal(d.backgroundColor, '#0c1817');
});

test('macOS 保持 hiddenInset 与左上角红黄绿按钮，保留应用菜单', () => {
  const m = windowChromeOptions('darwin', 'light');
  assert.equal(m.titleBarStyle, 'hiddenInset');
  assert.deepEqual(m.trafficLightPosition, { x: 18, y: 20 });
  assert.equal(m.titleBarOverlay, undefined);
  assert.equal(m.autoHideMenuBar, undefined);
  assert.equal(shouldInstallAppMenu('darwin'), true);
});

test('主题偏好与系统深浅色解析', () => {
  assert.equal(resolveTitlebarTone('light', true), 'light');
  assert.equal(resolveTitlebarTone('dark', false), 'dark');
  assert.equal(resolveTitlebarTone('system', true), 'dark');
  assert.equal(resolveTitlebarTone('system', false), 'light');
  assert.equal(resolveTitlebarTone(undefined, true), 'dark');
  assert.deepEqual(titleBarOverlayForTone('dark'), { color: '#132422', symbolColor: '#c3d8d4', height: TITLEBAR_HEIGHT });
  assert.deepEqual(titleBarOverlayForTone('light'), { color: '#ffffff', symbolColor: '#33504c', height: TITLEBAR_HEIGHT });
});
