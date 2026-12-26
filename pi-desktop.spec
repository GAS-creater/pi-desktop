# -*- mode: python ; coding: utf-8 -*-
# onedir 打包：启动时不用把 12MB 解压到 temp，比 onefile 快 1-3 秒。
# 产物：dist\pi-desktop\pi-desktop.exe + _internal\
#
# 图标：assets/icon.ico（由 assets/icon.png 生成的多尺寸 ico），
# 同时覆盖 exe 图标、任务栏按钮、标题栏；运行时窗口图标见 pet/pet.ico（同一份）。

import os
import sys

WEBVIEW_LIB = os.path.join(sys.prefix, 'Lib', 'site-packages', 'webview', 'lib')
ICON = os.path.join(SPECPATH, 'assets', 'icon.ico')

a = Analysis(
    ['desktop\\app.py'],
    pathex=[],
    binaries=[],
    datas=[(WEBVIEW_LIB, 'webview\\lib'), (os.path.join(SPECPATH, 'VERSION'), '.')],
    hiddenimports=[],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='pi-desktop',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=[ICON],
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='pi-desktop',
)
