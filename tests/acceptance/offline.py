from desktop import *
import hashlib, json, mmap, struct

root = Path.cwd()
scratch = (root / '.probe' / 'verify').resolve()
temp = scratch / 'runtime-temp'
temp.mkdir(parents=True, exist_ok=True)
env = {**os.environ, 'TEMP': str(temp), 'TMP': str(temp)}
for key_name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'ELECTRON_RUN_AS_NODE'):
    env.pop(key_name, None)
import socket
with socket.socket() as probe:
    probe.settimeout(2)
    assert probe.connect_ex(('127.0.0.1',1)) != 0
switches = ['--proxy-server=http://127.0.0.1:1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE tauri.localhost']
env['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = subprocess.list2cmdline(switches)
initial_dirs = {p.name for p in temp.iterdir()}

def inventory(folder):
    return {p.relative_to(folder).as_posix(): (p.stat().st_size, hashlib.file_digest(p.open('rb'), 'sha256').hexdigest())
            for p in folder.rglob('*') if p.is_file()}

def check_binary(exe):
    icon = (root / 'tauri/icons/icon.ico').read_bytes()
    count = struct.unpack_from('<H', icon, 4)[0]
    frames = list(struct.iter_unpack('<BBBBHHII', icon[6:6+16*count]))
    assert [f[0] or 256 for f in frames] == [16,20,24,28,32,40,48,56,64,72,80,96,128,256]
    with exe.open('rb') as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as app:
        for folder in (Path.home(), root):
            for encoding in ('utf8', 'utf-16-le'):
                assert app.find(str(folder).encode(encoding)) == -1, 'Local build path in ' + exe.name
        for width, height, _, _, _, _, length, offset in frames:
            frame = icon[offset:offset+length]
            assert width == height and len(frame) == length and app.find(frame) >= 0, (exe, width or 256)
    print(exe.parent.name, 'all 14 icon frames embedded')

def check_page(hwnd, title, first_link):
    # The Tauri window keeps a fixed caption. Inspect the browser document itself.
    script = """
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]%d)
$root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
    ForEach-Object { $_.Current.ControlType.ProgrammaticName + ' ' + $_.Current.Name }
""" % hwnd
    def read():
        lines = subprocess.check_output(['powershell.exe','-NoProfile','-Command',script], encoding='utf8', timeout=8).splitlines()
        return ('ControlType.Document ' + title + ' | MDeskApp' in lines and
                next((s for s in lines if s.startswith('ControlType.Hyperlink ')), '') == 'ControlType.Hyperlink ' + first_link)
    wait_for(read)
    print('Document', title, 'first link', first_link)

def navigate_and_check(hwnd, stem, target, back):
    before = (scratch / (stem + '-before.bmp'))
    after = (scratch / (stem + '-after.bmp'))
    snapshot(hwnd, before)
    key(wait_for(lambda: focus(hwnd)), 9)
    time.sleep(.20)
    key(wait_for(lambda: focus(hwnd)), 13)
    check_page(hwnd, target, back)
    assert not dialog()
    snapshot(hwnd, after)
    assert before.read_bytes() != after.read_bytes()

bundle = root / 'release'
files = ['MDeskApp-electron-windows-x64.exe', 'MDeskApp-tauri-windows-x64.exe', 'THIRD-PARTY-NOTICES.txt']
assert {p.name for p in bundle.iterdir()} == {*files, 'SHA256SUMS.txt'}, 'Unexpected release layout'
contents = inventory(bundle)
sums = (bundle / 'SHA256SUMS.txt').read_text().splitlines()
assert sums == [contents[name][1] + '  ' + name for name in files]
assert (bundle / files[-1]).read_bytes() == (root / files[-1]).read_bytes()
version = json.loads((root / 'package.json').read_text())['version']
versions = subprocess.check_output(['powershell.exe', '-NoProfile', '-Command',
    "(Get-ChildItem -LiteralPath release -File -Filter *.exe).VersionInfo.ProductVersion"], text=True).splitlines()
assert versions == [version, version], (versions, version)

for engine in sys.argv[1:] or ['tauri','electron']:
    with tempfile.TemporaryDirectory(prefix='mdesk-release-', dir=None) as folder:
        from shutil import copyfile
        dest = Path(folder) / engine
        dest.mkdir()
        assert dest.parent.parent.resolve() != scratch
        exe = bundle / f'MDeskApp-{engine}-windows-x64.exe'
        copyfile(exe, dest / exe.name)
        check_binary(dest / exe.name)
        expected = {exe.name: contents[exe.name]}
        assert inventory(dest) == expected
        print(engine, exe.name, 'bytes', expected[exe.name][0], 'sha256', expected[exe.name][1])
        process = subprocess.Popen([str(dest / exe.name)] + (switches if engine=='electron' else []), cwd=dest, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        hwnd = None
        try:
            hwnd = app_window(process)
            if engine == 'electron':
                runtime, = temp.glob('mdesk-electron-*')
                assert pid(hwnd) != process.pid
                assert json.loads((runtime / 'resources/app/package.json').read_text())['version'] == version
                assert (runtime / 'resources/app/icon.ico').read_bytes() == (root / 'tauri/icons/icon.ico').read_bytes()
                for name in ['LICENSE', 'LICENSES.chromium.html', 'Permission.exe', 'MDeskApp.exe']:
                    assert (runtime / name).is_file(), name
                assert not (runtime / 'resources' / 'default_app.asar').exists()
                assert 'MDeskApp.exe' in {p.name for p in runtime.iterdir()}
                assert inventory(runtime / 'resources' / 'app' / 'site') == inventory(root / 'src')
                print(engine, 'verified extracted runtime and site hashes')
            else:
                assert pid(hwnd) == process.pid
                assert text(hwnd) == 'MDeskApp', text(hwnd)
                assert not list(temp.rglob('Permission.exe'))
            time.sleep(1.8)
            assert dialog() is None
            print(engine, 'entry title', text(hwnd))
            cmd = """@(
Get-CimInstance Win32_Process -Filter "Name='MDeskApp.exe' OR Name='msedgewebview2.exe'" |
    Where-Object { $_.ParentProcessId -eq %d -or $_.ProcessId -eq %d -or $_.CommandLine -like '*runtime-temp*MDeskApp-webview-%d-*' } |
    Where-Object {
        $_.CommandLine -like '*--proxy-server=http://127.0.0.1:1*' -and
        $_.CommandLine -like '*--host-resolver-rules=*MAP * ~NOTFOUND*'
    }
).Count""" % (process.pid, process.pid, process.pid)
            found = subprocess.check_output(['powershell.exe','-NoProfile','-Command',cmd], text=True).strip()
            assert found.isdigit() and int(found)>0, (engine,found)
            print(engine, 'closed proxy and resolver restrictions present on live browser command line')
            check_page(hwnd, 'Overview', 'Build your app')
            navigate_and_check(hwnd, engine+'-out', 'Build your app', 'Overview')
            navigate_and_check(hwnd, engine+'-back', 'Overview', 'Build your app')
            assert dialog() is None
            u.PostMessageW(hwnd, 16, 0, 0)
            out, err = process.communicate(timeout=12)
            assert not out.strip() and not err.strip(), (out, err)
            assert process.returncode==0, process.returncode
            assert inventory(dest) == expected
        finally:
            if process.poll() is None:
                if hwnd: u.PostMessageW(hwnd, 16, 0, 0)
                try: process.communicate(timeout=10)
                except subprocess.TimeoutExpired: process.kill()
            process.wait(5)
    assert {p.name for p in temp.iterdir()} == initial_dirs
    print(engine,'no additional temporary profile directories')
