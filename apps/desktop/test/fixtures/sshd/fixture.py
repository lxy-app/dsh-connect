from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

ROOT_BODY = b'''<!doctype html>
<html><head><meta charset="utf-8"><script defer src="./pairing/client.js"></script></head>
<body><dsh-device-pairing></dsh-device-pairing>
<form id="token-form" action="./" method="get"><input id="token" type="password" name="token"></form>
</body></html>'''
PAIRING_BODY = b'/* anonymous pairing fixture */\nfunction startPairing() { return "pairing"; }\n'
CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'"
ACCEPT_CH = 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List'


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, _format, *_args):
        return

    def log_request(self, _code='-', _size='-'):
        return

    def respond(self, status, content_type, body, extra_headers=None):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if extra_headers:
            for name, value in extra_headers.items():
                self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/':
            self.respond(401, 'text/html; charset=utf-8', ROOT_BODY, {
                'Accept-CH': ACCEPT_CH,
                'Content-Security-Policy': CSP,
            })
            return
        if path == '/pairing/client.js':
            self.respond(200, 'text/javascript; charset=utf-8', PAIRING_BODY)
            return
        self.respond(404, 'text/plain; charset=utf-8', b'not found\n')


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', 3080), Handler).serve_forever()
