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
QUESTION = 'What was your childhood nickname?'
ACCOUNT = dict(password='correct-horse-1', answer=None, grant=None)  # no question yet: the app must ask for one

class Mail(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def out(self, status, body, cookie=None, reset=None):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        if cookie: self.send_header('Set-Cookie', f'__Host-ffmail={cookie}; HttpOnly; Path=/; SameSite=lax; Secure')
        if reset is not None: self.send_header('Set-Cookie', f'__Host-ffreset={reset}; HttpOnly; Path=/; SameSite=strict; Secure')
        self.end_headers()
        self.wfile.write(data)
    def user(self): return self.headers.get('Cookie', '').partition('__Host-ffmail=')[2].split(';')[0] in SESSIONS
    def do_GET(self):
        u = urlparse(self.path)
        if u.path == '/_count': return self.out(200, dict(sent=sum(m['folder'] == 'sent' for m in MAIL), sessions=len(SESSIONS)))
        if u.path == '/_expire': SESSIONS.clear(); return self.out(200, {})
        if u.path == '/_new':
            MAIL.append(dict(id=len(MAIL) + 1, folder='inbox', sender='Astra Air <noreply@astra.example>', recipient='nova@fastflare.org', subject='Boarding at gate 14', body='Doors close soon.', created='2026-12-24 18:00:00', seen=0))
            return self.out(200, dict(id=len(MAIL)))
        if u.path == '/api/recovery/questions': return self.out(200, ['What was the name of your first pet?', QUESTION])
        if not self.user(): return self.out(401, dict(detail='Please sign in again.'))
        if u.path == '/api/me':
            me = dict(uid=1, alias='nova', name='Nova Reyes', domain='fastflare.org')
            return self.out(200, me if ACCOUNT['answer'] else dict(me, required_action='ADD_SECURITY_QUESTION', needs_contact=True))
        if not ACCOUNT['answer']: return self.out(403, dict(detail='Set your security question and change your password first.'))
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
            if (d['username'], d['password']) != ('nova', ACCOUNT['password']): return self.out(401, dict(detail='Incorrect username or password.'))
            c = f'session{len(SESSIONS)}.{threading.get_ident()}'
            SESSIONS.add(c)
            return self.out(200, {}, c)
        if self.path == '/api/recovery/verify':
            if (d['question'], d['answer'].lower()) != (QUESTION, ACCOUNT['answer']): return self.out(400, dict(detail='The question, answer or account details are incorrect.'))
            ACCOUNT['grant'] = 'grant1'
            return self.out(200, {}, reset='grant1')
        if self.path == '/api/recovery/reset':
            if not ACCOUNT['grant'] or '__Host-ffreset=' + ACCOUNT['grant'] not in self.headers.get('Cookie', ''): return self.out(403, dict(detail='Your reset expired. Start again.'))
            ACCOUNT.update(password=d['password'], grant=None)
            SESSIONS.clear()
            return self.out(200, {}, reset='')
        if not self.user(): return self.out(401, {})
        if self.path == '/api/recovery/setup':
            if d['password'] != ACCOUNT['password']: return self.out(403, dict(detail='Incorrect current password.'))
            if not ACCOUNT['answer']:
                if '@' not in d.get('email', ''): return self.out(400, dict(detail='Enter a valid contact email.'))
                ACCOUNT['password'] = d['new_password']
                SESSIONS.clear(); SESSIONS.add('afterchange')
                ACCOUNT['answer'] = d['answer'].lower()
                return self.out(200, {}, 'afterchange')
            ACCOUNT['answer'] = d['answer'].lower()
            return self.out(200, {})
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
