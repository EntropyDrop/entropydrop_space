#!/usr/bin/env python3
"""Launch the local Astra 63 Ring world on the loopback interface."""

import argparse
import errno
import functools
import http.server
import subprocess
import sys
import webbrowser
from pathlib import Path

HOST = '127.0.0.1'
PORT = 48464


class StaticFiles(http.server.SimpleHTTPRequestHandler):
    extensions_map = dict(http.server.SimpleHTTPRequestHandler.extensions_map,
                          **{'.js': 'text/javascript', '.wasm': 'application/wasm',
                             '.webmanifest': 'application/manifest+json'})

    def log_message(self, *args):
        pass

    def end_headers(self):
        # New local builds may replace the entry HTML without changing its URL.
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--no-open', action='store_true', help='print the game URL without opening a browser')
    parser.add_argument('--orchard', action='store_true', help='open the original lakeside viewpoint')
    args = parser.parse_args()
    here = Path(__file__).resolve().parent
    root = here / 'app'
    if not (root / 'index.html').is_file():
        raise SystemExit("This launcher requires the separate map package. Keep its app folder beside the launcher.")
    handler = functools.partial(StaticFiles, directory=str(root))
    try:
        httpd = http.server.ThreadingHTTPServer((HOST, PORT), handler)
    except OSError as error:
        if error.errno != errno.EADDRINUSE:
            raise
        print('Another app is using the usual port. This session has separate browser saves.')
        httpd = http.server.ThreadingHTTPServer((HOST, 0), handler)
    with httpd:
        url = f'http://{HOST}:{httpd.server_port}/?world=astra-63'
        url += '&site=orchard' if args.orchard else '&ring=1'
        print('Astra 63 Ring | Space offline', url, sep='\n', flush=True)
        print('Keep this terminal open while playing. Press Ctrl+C to stop.', flush=True)
        if not args.no_open:
            opened = sys.platform == 'darwin' and subprocess.run(
                ['open', '-a', 'Google Chrome', url], check=False, stderr=subprocess.DEVNULL
            ).returncode == 0
            if not opened:
                webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
