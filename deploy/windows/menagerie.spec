# Build only on native Windows, from the reviewed wheel installed in the build env.
from pathlib import Path
from PyInstaller.utils.hooks import collect_all, copy_metadata

root = Path(SPECPATH)
icon = str(root / 'menagerie.ico')
datas, binaries, hiddenimports = collect_all('controlplane')
for package in ('fastapi', 'uvicorn', 'httpx', 'psutil', 'huggingface-hub', 'tqdm'):
    datas += copy_metadata(package, recursive=True)
hiddenimports += ['uvicorn.logging', 'uvicorn.loops.auto', 'uvicorn.protocols.http.auto',
                  'uvicorn.protocols.websockets.auto', 'uvicorn.lifespan.on']

def application(entry, name, console):
    a = Analysis([str(root / entry)], pathex=[], binaries=binaries, datas=datas,
                 hiddenimports=hiddenimports, hookspath=[], runtime_hooks=[], excludes=[], noarchive=False)
    pyz = PYZ(a.pure)
    exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name=name, debug=False,
              bootloader_ignore_signals=False, strip=False, upx=False, console=console, icon=icon)
    return a, exe

gui, launcher = application('launcher_entry.py', 'Menagerie', False)
cli, command = application('cli_entry.py', 'menagerie-cli', True)
coll = COLLECT(launcher, command, gui.binaries, gui.datas, cli.binaries, cli.datas,
               strip=False, upx=False, name='Menagerie')


updater = Analysis([str(root / 'updater_entry.py')], pathex=[], binaries=[], datas=[],
                   hiddenimports=[], hookspath=[], runtime_hooks=[], excludes=[],
                   noarchive=False)
updater_pyz = PYZ(updater.pure)
updater_exe = EXE(updater_pyz, updater.scripts, updater.binaries, updater.datas, [],
                  name='menagerie-update-helper', debug=False,
                  bootloader_ignore_signals=False, strip=False, upx=False, console=True, icon=icon)
