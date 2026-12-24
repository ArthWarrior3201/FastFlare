"""A tiny stand-in for the mail server, only for the emulator test. No real mail is involved."""
import json, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer, SimpleHTTPRequestHandler
from functools import partial
from urllib.parse import urlparse, parse_qs

MAIL = [dict(id=i, folder='inbox', sender=s, recipient='nova@fastflare.org', subject=t, body=b, created=f'2026-12-2{i} 08:15:00', seen=0)
        for i, (s, t, b) in enumerate([
            ('Orbit Cafe <hello@orbitcafe.example>', 'Your table is booked', 'Hi Nova,\n\nYour table for two is booked for Saturday at 7:30 PM.\n\nSee you soon,\nOrbit Cafe'),
            ('Leo Marsh <leo@marsh.example>', 'Trek on Sunday?', 'Weather looks clear. Leaving at 6, back by lunch. In?'),
            ('Priya N <priya@studio.example>', 'Poster drafts, round two', 'Three new directions. The second one is my favourite.')], 1)]
SESSIONS = set()

class Mail(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def out(self, status, body, cookie=None):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        if cookie: self.send_header('Set-Cookie', f'__Host-ffmail={cookie}; HttpOnly; Path=/; SameSite=lax; Secure')
        self.end_headers()
        self.wfile.write(data)
    def user(self): return self.headers.get('Cookie', '').partition('__Host-ffmail=')[2] in SESSIONS
    def do_GET(self):
        u = urlparse(self.path)
        if u.path == '/_count': return self.out(200, dict(sent=sum(m['folder'] == 'sent' for m in MAIL), sessions=len(SESSIONS)))
        if u.path == '/_expire': SESSIONS.clear(); return self.out(200, {})
        if u.path == '/_new':
            MAIL.append(dict(id=len(MAIL) + 1, folder='inbox', sender='Astra Air <noreply@astra.example>', recipient='nova@fastflare.org', subject='Boarding at gate 14', body='Doors close soon.', created='2026-12-24 18:00:00', seen=0))
            return self.out(200, dict(id=len(MAIL)))
        if not self.user(): return self.out(401, dict(detail='Please sign in again.'))
        if u.path == '/api/me': return self.out(200, dict(uid=1, alias='nova', name='Nova Reyes', domain='fastflare.org'))
        if u.path == '/api/mail':
            f = parse_qs(u.query)['folder'][0]
            rows = [dict(m, preview=m['body'][:140], attached=0) for m in reversed(MAIL) if m['folder'] == f]
            return self.out(200, dict(rows=rows, more=False, counts=dict(inbox=sum(m['folder'] == 'inbox' and not m['seen'] for m in MAIL))))
        if u.path.startswith('/api/mail/'): return self.out(200, dict(MAIL[int(u.path.split('/')[-1]) - 1], files=[]))
        self.out(404, {})
    def do_POST(self):
        d = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.headers.get('X-Webmail') != '1': return self.out(403, {})
        if self.path == '/api/login':
            if (d['username'], d['password']) != ('nova', 'correct-horse-1'): return self.out(401, dict(detail='Incorrect username or password.'))
            c = f'session{len(SESSIONS)}.{threading.get_ident()}'
            SESSIONS.add(c)
            return self.out(200, {}, c)
        if not self.user(): return self.out(401, {})
        if self.path.startswith('/api/seen/'): MAIL[int(self.path.split('/')[-1]) - 1]['seen'] = 1
        if self.path == '/api/send':
            MAIL.append(dict(id=len(MAIL) + 1, folder='sent', sender='nova@fastflare.org', recipient=d['recipient'], subject=d['subject'], body=d['body'], created='2026-12-24 18:05:00', seen=1))
        self.out(200, dict(id=len(MAIL)))

class Server(ThreadingHTTPServer):
    def server_bind(self): # skips a name lookup that takes up to a minute on a Mac
        import socketserver
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = 'test', self.server_address[1]

threading.Thread(target=Server(('', 8026), partial(SimpleHTTPRequestHandler, directory=sys.argv[1])).serve_forever, daemon=True).start()
Server(('', 8025), Mail).serve_forever()
