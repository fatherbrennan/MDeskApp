from desktop import *
import json
owner = u.CreateWindowExW(0, 'STATIC', 'owner', 0, 0, 0, 500, 500, 0, 0, 0, None)
assert owner
for kind,action,expected in [('script','Allow once',71),('upload','Remember this request',72),('script','Remember this source',73),('file','Deny',0),('file','Allow once',71),('image','escape',0),('style','close',0),('script','enter',0)]:
    case = dict(owner=owner,kind=kind,page='index.html?secret',origin='https://cdn.example.com',method='GET',path='/charts/v2/chart.js?secret')
    if kind=='file': case['origin']=''
    if kind=='upload': case.update(page='&<>\u202e'+'x'*180,origin='https://'+('a'*60+'.')*4+'com:12345',method='POST',path='/'+'a'*140+'?secret')
    process = subprocess.Popen([sys.argv[1]],stdin=subprocess.PIPE)
    try:
        process.stdin.write(json.dumps(case).encode())
        process.stdin.close()
        hwnd = wait_for(lambda: dialog() or (process.poll() is not None and -1))
        assert hwnd!=-1, process.returncode
        assert pid(hwnd)==process.pid
        labels = [text(h) for h in windows(hwnd)]
        deny = next(ch for ch in windows(hwnd) if text(ch)=='Deny')
        assert wait_for(lambda: focus(hwnd)) == deny
        print(kind, action)
        assert 'secret' not in ''.join(labels)
        assert any('Remember' in x for x in labels) == (kind!='file')
        if len(sys.argv)>2: snapshot(hwnd, sys.argv[2]+'/'+kind+'.bmp')
        if action=='close': u.PostMessageW(hwnd, 16, 0, 0)
        elif action in ['escape','enter']: key(deny, 27 if action=='escape' else 13)
        else: click(hwnd,action)
        wait_for(lambda: process.poll() is not None, 5)
        assert process.wait(5)==expected, process.returncode
    finally:
        if process.poll() is None: process.kill()
        process.wait()
u.DestroyWindow(owner)
