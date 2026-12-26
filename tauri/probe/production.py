from desktop import *

import json
import shutil
import threading

ROOT = Path(__file__).resolve().parents[2]
EXE = ROOT / '.probe' / 'tauri' / 'target' / 'release' / 'MDeskApp.exe'
events = []
observer = subprocess.Popen(
    ['node', 'tests/probe.mjs', 'observe', 'tauri'], cwd=ROOT,
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    creationflags=subprocess.CREATE_NO_WINDOW
)
ready = threading.Event()

def collect():
    for line in observer.stdout:
        if line.startswith('ready '):
            ready.set()
        elif line.startswith('{'):
            events.append(json.loads(line))

thread = threading.Thread(target=collect)
thread.start()

def requests():
    return [(e['port'], e['method'], e['route']) for e in events if e['kind'] == 'http']

def blocked(count):
    time.sleep(.40)
    assert len(events) == count, events

def prompt(app, expected, file_step=False):
    hwnd = wait_for(lambda: dialog() or (-1 if app.poll() is not None else None))
    assert hwnd != -1, f'app exited with {app.returncode}'
    labels = [text(child) for child in windows(hwnd)]
    assert any(expected in label for label in labels), labels
    assert any('Remember this request' in label for label in labels) != file_step, labels
    deny = next(child for child in windows(hwnd) if text(child) == 'Deny')
    assert wait_for(lambda: focus(hwnd)) == deny
    return hwnd, deny

def close_app(process):
    owner = wait_for(lambda: next((h for h in windows() if pid(h) == process.pid), None))
    u.PostMessageW(owner, 16, 0, 0)
    wait_for(lambda: process.poll() is not None, 8)
    assert process.returncode == 0, process.returncode
    assert not list(Path(tempfile.gettempdir()).glob(f'MDeskApp-webview-{process.pid}-*'))

def launch():
    return subprocess.Popen([str(EXE)], cwd=EXE.parent)

def finish(process):
    if process.poll() is None:
        process.kill()
    process.wait(5)

try:
    assert ready.wait(5), 'listener startup'
    app = launch()
    try:
        hwnd, deny = prompt(app, 'index.html', file_step=True)
        blocked(0)
        key(deny, 27)
        wait_for(lambda: not u.IsWindow(hwnd))
        blocked(0)
        close_app(app)
        print('Initial file held, Escape denied, zero listener events')
    finally:
        finish(app)

    app = launch()
    try:
        hwnd, _ = prompt(app, 'index.html', file_step=True)
        blocked(0)
        click(hwnd, 'Allow once')
        hwnd, _ = prompt(app, 'http://127.0.0.1:45381')
        blocked(0)
        click(hwnd, 'Remember this request')

        hwnd, _ = prompt(app, 'http://127.0.0.1:45381')
        assert requests() == [(45381, 'GET', '/data')] * 2, events
        blocked(len(events))
        click(hwnd, 'Deny')
        print('Embedded scripts, CSS and image loaded, and a missing asset returned 404. Matching duplicate got two requests. Changed query prompted and was denied.')

        hwnd, _ = prompt(app, 'sub/next.html', file_step=True)
        blocked(len(events))
        click(hwnd, 'Allow once')
        hwnd, _ = prompt(app, 'Allow data to be sent?')
        assert requests() == [(45381, 'GET', '/data')] * 2, events
        blocked(len(events))
        click(hwnd, 'Remember this source')
        hwnd, _ = prompt(app, 'http://127.0.0.1:45382')
        assert requests() == [(45381, 'GET', '/data')] * 2 + [
            (45381, 'POST', '/beacon'), (45381, 'GET', '/xhr')
        ], events
        assert all(e['port'] == 45381 for e in events), events
        blocked(len(events))
        click(hwnd, 'Deny')
        print('Upload got an explicit decision. Origin grant included subsequent GET at the same port. Other port needed its own decision.')

        hwnd, _ = prompt(app, 'sub/collision.html', file_step=True)
        click(hwnd, 'Allow once')
        print('Directory collision prompted for the HTML file that WebView2 actually loaded')
        hwnd, deny = prompt(app, 'index.html', file_step=True)
        before = len(events)
        key(deny, 13)
        wait_for(lambda: not u.IsWindow(hwnd))
        blocked(before)
        close_app(app)
        print('Relative link back was held and Enter on the default Deny produced no contact')
    finally:
        finish(app)

    app = launch()
    try:
        before = len(events)
        hwnd, _ = prompt(app, 'index.html', file_step=True)
        blocked(before)
        click(hwnd, 'Allow once')
        hwnd, _ = prompt(app, 'http://127.0.0.1:45381')
        blocked(before)
        helper_pid = pid(hwnd)
        close_app(app)
        blocked(before)
        assert not any(pid(window) == helper_pid for window in windows())
        print('Fresh process had no grants. Closing with duplicate requests held canceled the dialog and emitted no listener events.')
    finally:
        finish(app)

    with tempfile.TemporaryDirectory(dir=EXE.parent.parent.parent) as isolated:
        binary = Path(isolated) / EXE.name
        shutil.copy2(EXE, binary)
        app = subprocess.Popen([str(binary)], cwd=isolated)
        try:
            wait_for(lambda: app.poll() is not None, 6)
            assert app.returncode != 0
            blocked(before)
            assert not list(Path(tempfile.gettempdir()).glob(f'MDeskApp-webview-{app.pid}-*'))
            print('Executable without Permission.exe failed closed with no listener events')
        finally:
            finish(app)
    print('Each exited process removed its own WebView2 profile')
finally:
    observer.stdin.write('stop\n')
    observer.stdin.flush()
    observer.stdin.close()
    observer.wait(5)
    thread.join(3)
    print(json.dumps(events))
