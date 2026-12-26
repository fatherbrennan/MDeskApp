"""Run a Python UI check on a private Windows desktop. Never switch the input desktop."""
import ctypes as c
from ctypes import wintypes as w
from pathlib import Path
import os, runpy, subprocess, sys, tempfile, time, uuid

u, k = c.windll.user32, c.windll.kernel32
for func in [u.CreateDesktopW, u.GetThreadDesktop, u.OpenInputDesktop, u.GetDC, u.GetWindow]:
    func.restype = c.c_void_p

class Startup(c.Structure):
    _fields_ = [('size', w.DWORD), ('reserved', w.LPWSTR), ('desktop', w.LPWSTR),
                ('title', w.LPWSTR), ('rest', c.c_byte * 80)]

class Process(c.Structure):
    _fields_ = [('process', w.HANDLE), ('thread', w.HANDLE), ('pid', w.DWORD), ('tid', w.DWORD)]

def name(handle):
    buf = c.create_unicode_buffer(256)
    if not u.GetUserObjectInformationW(c.c_void_p(handle), 2, buf, c.sizeof(buf), None):
        raise c.WinError()
    return buf.value

def private():
    desk = 'mdesk-' + uuid.uuid4().hex
    handle = u.CreateDesktopW(desk, None, None, 0, 0x1ff, None)
    if not handle:
        raise c.WinError()
    try:
        with tempfile.TemporaryDirectory(prefix='mdesk-check-') as folder:
            log = Path(folder) / 'result.log'
            si = Startup(c.sizeof(Startup), None, desk)
            proc = Process()
            cmd = subprocess.list2cmdline([sys.executable, __file__, '--child', desk, str(log), *sys.argv[1:]])
            if not k.CreateProcessW(None, c.create_unicode_buffer(cmd), None, None, False, 0x08000000,
                                    None, None, c.byref(si), c.byref(proc)):
                raise c.WinError()
            k.CloseHandle(c.c_void_p(proc.thread))
            k.WaitForSingleObject(c.c_void_p(proc.process), -1)
            code = w.DWORD()
            k.GetExitCodeProcess(c.c_void_p(proc.process), c.byref(code))
            k.CloseHandle(c.c_void_p(proc.process))
            print(log.read_text(encoding='utf8'))
            return code.value
    finally:
        u.CloseDesktop(c.c_void_p(handle))

def text(hwnd):
    buf = c.create_unicode_buffer(2048)
    u.SendMessageW(hwnd, 13, len(buf), buf)
    return buf.value

def windows(parent=0):
    result = []
    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def collect(hwnd, _):
        if u.IsWindowVisible(hwnd):
            result.append(hwnd)
        return True
    if parent:
        u.EnumChildWindows(parent, collect, 0)
    else:
        u.EnumWindows(collect, 0)
    return result

def pid(hwnd):
    p = w.DWORD()
    u.GetWindowThreadProcessId(hwnd, c.byref(p))
    return p.value

def wait_for(get, timeout=12):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        msg = w.MSG()
        while u.PeekMessageW(c.byref(msg), 0, 0, 0, 1):
            u.TranslateMessage(c.byref(msg))
            u.DispatchMessageW(c.byref(msg))
        value = get()
        if value:
            return value
        time.sleep(.04)
    raise TimeoutError('Expected window state was not reached')

def app_window(process):
    # Electron's portable launcher owns a child browser in a private temp directory.
    def find():
        if process.poll() is not None:
            raise RuntimeError(f'App exited early with code {process.returncode}')
        for hwnd in windows():
            if not text(hwnd) or u.GetWindow(hwnd, 4):  # GW_OWNER excludes prompts
                continue
            if pid(hwnd) == process.pid:
                return hwnd
            if Path(process.args[0]).name == 'MDeskApp-electron-windows-x64.exe':
                handle = k.OpenProcess(0x1000, False, pid(hwnd))
                if not handle:
                    continue
                try:
                    path, size = c.create_unicode_buffer(32768), w.DWORD(32768)
                    if k.QueryFullProcessImageNameW(handle, 0, path, c.byref(size)):
                        if Path(path.value).match('mdesk-electron-*/MDeskApp.exe'):
                            return hwnd
                finally:
                    k.CloseHandle(handle)
    return wait_for(find, 30)

def dialog():
    return next((h for h in windows() if text(h)=='MDeskApp' and
                 any(text(ch)=='Deny' for ch in windows(h))), None)

def click(hwnd, title):
    button = next(ch for ch in windows(hwnd) if text(ch).split('\n')[0].strip() == title)
    u.PostMessageW(button, 0xf5, 0, 0)
    wait_for(lambda: not u.IsWindow(hwnd))

def focus(hwnd):
    # GUITHREADINFO has two DWORDs followed by six window handles and a RECT.
    info = c.create_string_buffer(8 + 6*c.sizeof(w.HWND) + c.sizeof(w.RECT))
    w.DWORD.from_buffer(info).value = len(info)
    if u.GetGUIThreadInfo(u.GetWindowThreadProcessId(hwnd, None), c.byref(info)):
        return w.HWND.from_buffer(info, 8 + c.sizeof(w.HWND)).value

def key(hwnd, code):
    flags = 1 | (u.MapVirtualKeyW(code, 0) << 16)
    assert u.PostMessageW(hwnd, 0x100, code, flags)
    assert u.PostMessageW(hwnd, 0x101, code, 0xc0000000 | flags)

def snapshot(hwnd, dest):
    import struct
    g = c.windll.gdi32
    for func in [g.CreateCompatibleDC, g.CreateCompatibleBitmap, g.SelectObject]:
        func.restype = c.c_void_p
    box = w.RECT()
    u.GetWindowRect(hwnd,c.byref(box))
    x, y = box.right-box.left, box.bottom-box.top
    dc = c.c_void_p(u.GetDC(0))
    mem = c.c_void_p(g.CreateCompatibleDC(dc))
    bmp = c.c_void_p(g.CreateCompatibleBitmap(dc, x, y))
    old = c.c_void_p(g.SelectObject(mem, bmp))
    try:
        if not u.PrintWindow(hwnd, mem, 2):
            raise c.WinError()
        g.SelectObject(mem, old)
        pixels = c.create_string_buffer(x*y*4)
        header = struct.pack('<IiiHHIIiiII',40,x,y,1,32,0,len(pixels),0,0,0,0)
        if not g.GetDIBits(mem, bmp, 0, y, pixels, header, 0):
            raise c.WinError()
        Path(dest).write_bytes(struct.pack('<2sIII',b'BM',54+len(pixels),0,54)+header+pixels.raw)
    finally:
        g.DeleteObject(bmp)
        g.DeleteDC(mem)
        u.ReleaseDC(0,dc)

if __name__ == '__main__':
    if sys.argv[1] != '--child':
        sys.exit(private())
    _, _, desk, log, *sys.argv = sys.argv
    sys.stdout = sys.stderr = open(log, 'w', encoding='utf8', buffering=1)
    current = name(u.GetThreadDesktop(k.GetCurrentThreadId()))
    active = u.OpenInputDesktop(0, False, 1)
    if not active or current != desk or current == name(active):
        raise RuntimeError('Desktop isolation failed')
    u.CloseDesktop(c.c_void_p(active))
    print('Private non-input desktop verified')
    sys.dont_write_bytecode = True
    sys.modules['desktop'] = sys.modules[__name__]
    runpy.run_path(sys.argv[0], run_name='__main__')
