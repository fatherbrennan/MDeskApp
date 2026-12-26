from desktop import *
import http.server
import json
import socket
import threading
from urllib.parse import urlsplit

scratch = Path('.probe/verify').resolve()
build = scratch / 'build'
ports = (45431, 45432)
events = []
temp = scratch / 'matrix-temp'
temp.mkdir(exist_ok=True)
env = {**os.environ, 'TEMP': str(temp), 'TMP': str(temp)}
env.pop('ELECTRON_RUN_AS_NODE', None)

def record(kind, port, method=None, route=None):
    events.append({'kind': kind,'port': port,'method': method,'route': route,'time': time.time_ns()//1_000_000})

class Request(http.server.BaseHTTPRequestHandler):
    def handle_request(self):
        path = urlsplit(self.path).path
        route = 'hostile' if path.startswith('/hostile/') else path[1:]
        record('HTTP', self.server.server_port, self.command, route)
        body = b'ok'
        status = 200
        self.rfile.read(int(self.headers.get('Content-Length', 0)))
        if route == 'script':
            body = b'fetch("http://127.0.0.1:45432/follow").catch(()=>{})'
        if route == 'redirect':
            status = 302
        self.send_response(status)
        self.send_header('Content-Type', 'text/javascript' if route=='script' else 'text/plain')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        if route=='redirect':
            self.send_header('Location', 'http://127.0.0.1:45432/target')
        self.end_headers()
        self.wfile.write(body)
    do_GET = do_POST = handle_request
    def log_message(self, *_): pass

class Server(http.server.ThreadingHTTPServer):
    def get_request(self):
        sock, addr = super().get_request()
        record('TCP', self.server_port)
        sock.settimeout(3)
        return sock, addr
    def handle_error(self, request, client_address): pass

class Server6(Server):
    address_family = socket.AF_INET6

def receive_udp(udp):
    while True:
        try:
            udp.recvfrom(65536)
        except OSError:
            return
        record('UDP', udp.getsockname()[1])

def listing():
    return [(e['port'], e['method'], e['route']) for e in events if e['kind']=='HTTP']

def count(tcp, http):
    observed = (sum(e['kind']=='TCP' for e in events),len(listing()))
    assert observed==(tcp,http), (observed,events)

def labels_for(hwnd):
    labels = [text(ch) for ch in windows(hwnd)]
    if 'Allow once' not in labels:
        return labels
    # Windows TaskDialog exposes its body through UI Automation.
    script = """
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]%d)
$root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
    ForEach-Object { $_.Current.Name } | ConvertTo-Json -Compress
""" % hwnd
    return json.loads(subprocess.check_output(['powershell.exe','-NoProfile','-Command',script]))

def prompt(expected, origin='', kind='request'):
    hwnd = wait_for(dialog, 30)
    labels = labels_for(hwnd)
    deny = next(ch for ch in windows(hwnd) if text(ch)=='Deny')
    assert wait_for(lambda: focus(hwnd)) == deny
    assert any(expected in label for label in labels), (expected,labels)
    if origin:
        assert any(origin in label.splitlines() for label in labels), (origin,labels)
    assert not any('VERIFY_PRIVATE_QUERY' in label or '\u202e' in label for label in labels), labels
    titles = [label.split('\n')[0] for label in labels if label]
    grant_titles = ['Allow once'] + (['Remember this request','Remember this source'] if kind=='request' else [])
    assert [t for t in titles if t in grant_titles]==grant_titles, labels
    if kind=='file':
        assert all('Remember' not in label for label in labels)
        assert any('without another prompt' in label for label in labels)
    return hwnd, deny

def close_prompt(hwnd):
    u.PostMessageW(hwnd, 16, 0, 0)
    wait_for(lambda: not u.IsWindow(hwnd))

def startup(engine):
    exe = build / 'release' / f'MDeskApp-{engine}-windows-x64.exe'
    return subprocess.Popen([str(exe)], cwd=exe.parent, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

def close_app(process):
    u.PostMessageW(app_window(process),16,0,0)
    out, err = process.communicate(timeout=16)
    assert process.returncode==0, process.returncode
    assert b'VERIFY_PRIVATE_QUERY' not in out + err, (len(out),len(err))
    assert not dialog()
    assert not list(temp.glob('mdesk-electron-*'))

def pause_zero():
    time.sleep(.5)
    assert not events, events

def deny_by_key(engine, hwnd, deny, code):
    owner = pid(hwnd)
    if engine == 'electron':
        # WinForms can focus Deny before its message pump is ready.
        helper = k.OpenProcess(0x100000 | 0x400, False, owner)
        assert helper
        try:
            assert u.WaitForInputIdle(helper, 5000) == 0
        finally:
            k.CloseHandle(helper)
    assert focus(hwnd) == deny
    key(deny, code)
    wait_for(lambda: pid(hwnd) != owner or not u.IsWindow(hwnd))

def deny_entry(engine, entry):
    events.clear()
    process = startup(engine)
    try:
        hwnd, deny = prompt(entry,kind='file')
        assert (pid(hwnd) == process.pid) == (engine == 'tauri')
        pause_zero()
        deny_by_key(engine, hwnd, deny, 27)
        pause_zero()
        close_app(process)
        print(engine,entry,'Escape, zero TCP HTTP UDP')
    finally:
        if process.poll() is None:
            close_app(process)

def exercise(engine, stress=False):
    a, b = ('http://127.0.0.1:'+str(x) for x in ports)
    deny_entry(engine, 'index.html')
    process = startup(engine)
    try:
        hwnd, _ = prompt('index.html',kind='file')
        pause_zero()
        click(hwnd,'Allow once')
        hwnd, _ = prompt('GET /duplicate',a)
        time.sleep(.5)
        count(0,0)
        wait_for(lambda: any(e['kind']=='UDP' for e in events),5)
        click(hwnd,'Allow once')
        hwnd, _ = prompt('GET /duplicate',a)
        wait_for(lambda: len(listing())==1)
        count(1,1)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /request',a)
        count(1,1)
        click(hwnd,'Remember this request')
        hwnd, _ = prompt('GET /request',a)
        count(3,3)
        click(hwnd,'Deny')
        hwnd, _ = prompt('POST /request',a)
        count(3,3)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /request',a)
        count(3,3)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /request','http://localhost:45431')
        count(3,3)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /request','https://127.0.0.1:45431')
        count(3,3)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /request',b)
        count(3,3)
        click(hwnd,'Deny')
        print(engine,'duplicate one allowed; remember matched exact repeat; changed query/method/type/host/scheme/port each required consent')
        hwnd, _ = prompt('GET /redirect',a)
        count(3,3)
        click(hwnd,'Allow once')
        hwnd, _ = prompt('GET /target',b)
        count(4,4)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /script',a)
        count(4,4)
        snapshot(hwnd, scratch / (engine+'-script.bmp'))
        click(hwnd,'Allow once')
        hwnd, _ = prompt('GET /follow',b)
        count(5,5)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /source',a)
        count(5,5)
        click(hwnd,'Remember this source')
        hwnd, _ = prompt('GET /other',b)
        count(8,8)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /hostile/',b)
        count(8,8)
        snapshot(hwnd, scratch / (engine+'-hostile.bmp'))
        close_prompt(hwnd)
        hwnd, _ = prompt('GET /unavailable','http://127.0.0.1:45433')
        count(8,8)
        click(hwnd,'Allow once')
        hwnd, _ = prompt('nested.html',kind='file')
        count(8,8)
        snapshot(hwnd,scratch / (engine+'-nested-file.bmp'))
        click(hwnd,'Allow once' if stress else 'Deny')
        if stress:
            hwnd = wait_for(dialog,16)
            labels = labels_for(hwnd)
            assert any('GET /worker-' in label for label in labels), labels
            assert any(b in label.splitlines() for label in labels), labels
            count(8,8)
        close_app(process)
        time.sleep(.6)
        if stress:
            print(engine, 'worker held while app closed', json.dumps(events))
        count(8,8)
        assert listing() == [(45431, 'GET', name) for name in ['duplicate','request','request','redirect','script','source']] + [(45431,'POST','upload'),(45431,'GET','image')], events
        print(engine,'redirect + script follow-on blocked at second origin. Exact source allowed upload + image. Unavailable endpoint returned to local work. Nested required approval. Counts',json.dumps(events))
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(3)
    fresh(engine,a)

def fresh(engine, a='http://127.0.0.1:45431'):
    events.clear()
    process = startup(engine)
    try:
        hwnd, _ = prompt('index.html',kind='file')
        pause_zero()
        click(hwnd,'Allow once')
        hwnd, deny = prompt('GET /duplicate',a)
        deny_by_key(engine, hwnd, deny, 13)
        hwnd, deny = prompt('GET /duplicate',a)
        click(hwnd,'Deny')
        hwnd, _ = prompt('GET /request',a)
        count(0,0)
        print(engine,'fresh process forgot remembered request and origin, Enter denied')
        close_app(process)
        time.sleep(.6)
        print(engine, 'closed with GET still pending', json.dumps(events))
        count(0,0)
    finally:
        if process.poll() is None:
            try:
                close_app(process)
            except (TimeoutError, subprocess.TimeoutExpired):
                process.kill()
                process.wait(3)
    time.sleep(.8)
    assert not list(temp.glob('MDeskApp-webview-*')), list(temp.iterdir())

servers = []
sockets = []
try:
    for port in (*ports,45434):
        for host, server_type in [('127.0.0.1',Server),('::1',Server6)]:
            server = server_type((host,port),Request)
            servers.append(server)
            threading.Thread(target=server.serve_forever,daemon=True).start()
    udp = socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
    sockets.append(udp)
    udp.bind(('127.0.0.1',45434))
    threading.Thread(target=receive_udp,args=(udp,),daemon=True).start()
    args = sys.argv[1:]
    if args and args[0]=='fresh':
        failures=[]
        for attempt in range(int(args[2]) if len(args)>2 else 3):
            try:
                fresh(args[1])
            except AssertionError as error:
                print('Fresh iteration failed',attempt+1,repr(error),flush=True)
                failures.append(attempt+1)
        assert not failures, failures
    elif args and args[0]=='docs-deny':
        deny_entry(args[1], 'docs/index.html')
    elif args and args[0]=='initial-close':
        process=startup(args[1])
        try:
            prompt('index.html',kind='file')
            pause_zero()
            close_app(process)
            pause_zero()
            assert not list(temp.glob('MDeskApp-webview-*'))
            print(args[1],'closed with initial file held, zero TCP HTTP UDP')
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(3)
    elif args and args[0]=='stress':
        exercise(args[1],stress=True)
    else:
        for engine in args or ('tauri','electron'):
            exercise(engine)
finally:
    for sock in sockets:
        sock.close()
    for server in servers:
        server.shutdown()
        server.server_close()
