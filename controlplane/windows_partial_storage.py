"""Remove only a checked partial file on Windows, through its open handle."""

import ctypes
import msvcrt
import os
import stat
from contextlib import ExitStack
from ctypes import wintypes

_READ_ATTRIBUTES = 0x80
_READ_WRITE = 0xC0000000
_DELETE = 0x10000
_SHARE_READ_WRITE = 3
_OPEN_EXISTING = 3
_OPEN_ALWAYS = 4
_OPEN_REPARSE_POINT = 0x00200000
_BACKUP_SEMANTICS = 0x02000000
_DIRECTORY = 0x10
_REPARSE_POINT = 0x400

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
create_file = kernel32.CreateFileW
create_file.argtypes = [
    wintypes.LPCWSTR,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.LPVOID,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.HANDLE,
]
create_file.restype = wintypes.HANDLE
close_handle = kernel32.CloseHandle
close_handle.argtypes = [wintypes.HANDLE]
close_handle.restype = wintypes.BOOL
get_information = kernel32.GetFileInformationByHandleEx
set_information = kernel32.SetFileInformationByHandle
for call in (get_information, set_information):
    call.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        wintypes.LPVOID,
        wintypes.DWORD,
    ]
    call.restype = wintypes.BOOL


def _check_handle(handle, directory):
    # FileAttributeTagInfo: first DWORD is the attributes, second the reparse tag.
    info = (wintypes.DWORD * 2)()
    if not get_information(handle, 9, ctypes.byref(info), ctypes.sizeof(info)):
        raise ctypes.WinError(ctypes.get_last_error())
    if info[0] & _REPARSE_POINT or bool(info[0] & _DIRECTORY) != directory:
        raise OSError("Unexpected storage file type")


def _open(path, access, share, disposition, *, directory=False):
    flags = _OPEN_REPARSE_POINT | (_BACKUP_SEMANTICS if directory else 0)
    handle = create_file(str(path), access, share, None, disposition, flags, None)
    if handle in (None, ctypes.c_void_p(-1).value):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        _check_handle(handle, directory)
    except OSError:
        close_handle(handle)
        raise
    return handle


def unlink_partial(root, repo, name, lock_key, prior, identity):
    cache = root / "models" / "hf"
    locks = cache / ".locks" / repo
    blobs = cache / repo / "blobs"
    with ExitStack() as stack:
        pinned = set()

        def pin(directory):
            # No handle allows FILE_SHARE_DELETE. Open ancestors in order,
            # rejecting junctions before opening any path beneath them.
            for folder in (*reversed(directory.parents), directory):
                if folder in pinned:
                    continue
                handle = _open(
                    folder,
                    _READ_ATTRIBUTES,
                    _SHARE_READ_WRITE,
                    _OPEN_EXISTING,
                    directory=True,
                )
                stack.callback(close_handle, handle)
                pinned.add(folder)

        pin(locks)
        pin(blobs)
        lock = _open(
            locks / (lock_key + ".lock"), _READ_WRITE, _SHARE_READ_WRITE, _OPEN_ALWAYS
        )
        try:
            fd = msvcrt.open_osfhandle(lock, os.O_RDWR | os.O_BINARY)
        except OSError:
            close_handle(lock)
            raise
        stack.callback(os.close, fd)
        # The Hub's Windows FileLock locks the same first byte with msvcrt.
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        path = blobs / name
        # Allow neither writers nor replacement while verifying and removing
        # this file. Mark the handle for deletion, never unlink by path.
        handle = _open(path, _READ_ATTRIBUTES | _DELETE, 1, _OPEN_EXISTING)
        stack.callback(close_handle, handle)
        info = path.lstat()
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_dev != root.stat().st_dev
            or info.st_nlink != 1
            or identity(info) != prior
        ):
            raise OSError("Managed file changed")
        # FileDispositionInfo uses a Win32 BOOLEAN (one byte).
        remove = ctypes.c_ubyte(1)
        if not set_information(handle, 4, ctypes.byref(remove), ctypes.sizeof(remove)):
            raise ctypes.WinError(ctypes.get_last_error())
