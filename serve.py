"""本地静态服务：为「图片转 GLB」提供 127.0.0.1 访问，并禁用缓存，避免改动后看到旧页面。"""

import argparse
import functools
import http.server
import os
import socketserver
import sys
import threading
import webbrowser


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8123)
    parser.add_argument("--open", action="store_true")
    args = parser.parse_args()

    root = os.path.dirname(os.path.abspath(__file__))
    handler = functools.partial(Handler, directory=root)
    url = f"http://127.0.0.1:{args.port}/"

    socketserver.ThreadingTCPServer.daemon_threads = True
    if os.name != "nt":
        # Windows 上 SO_REUSEADDR 会允许两个进程绑同一端口，反而掩盖"已在运行"
        socketserver.ThreadingTCPServer.allow_reuse_address = True
    try:
        httpd = socketserver.ThreadingTCPServer(("127.0.0.1", args.port), handler)
    except OSError:
        print(f"端口 {args.port} 已被占用，服务可能已经在运行：{url}")
        if args.open:
            webbrowser.open(url)
        return

    if args.open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()

    print(f"图片转 GLB 已启动：{url}    (Ctrl+C 停止)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()