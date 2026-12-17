"""本地服务：为「图片转 GLB」提供 127.0.0.1 静态访问（禁用缓存），
并内置 /api/ai3d/* 本地桥接，让网页按钮可以一键调用本机已登录的即梦 Seed3D
完成「整幅图 -> 连贯 GLB -> 四视图 -> README -> git 推送」。

用法：python serve.py --port 8123 [--open]
"""

import argparse
import functools
import http.server
import json
import os
import socketserver
import sys
import threading
import webbrowser
from urllib.parse import urlparse

import ai3d_bridge as bridge


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, fmt, *args):
        # 静态资源日志静默；API 调用在路由内自行 print
        pass

    # ---------------- JSON 辅助 ---------------- #
    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        # Cache-Control 由 end_headers() 统一发送（no-store, must-revalidate），避免重复响应头
        self.end_headers()
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    def _read_json(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            return {}
        if length > bridge.MAX_BODY_BYTES:
            raise ValueError("请求体过大（%d 字节），上限 %d" % (length, bridge.MAX_BODY_BYTES))
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    # ---------------- 路由 ---------------- #
    def do_GET(self):
        path = urlparse(self.path).path
        if path.startswith("/api/ai3d/"):
            return self._handle_ai3d_get(path)
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path.startswith("/api/ai3d/"):
            return self._handle_ai3d_post(path)
        self._json({"ok": False, "error": "未知接口"}, 404)

    def _handle_ai3d_get(self, path):
        try:
            if path == "/api/ai3d/account":
                return self._json({"ok": True, "account": bridge.account()})
            if path == "/api/ai3d/config":
                return self._json({"ok": True, "config": {
                    "cli": bridge.CLI,
                    "projectId": bridge.resolve_project_id(),
                    "model": bridge.MODEL,
                    "pages": bridge.GITHUB_PAGES,
                    "qualities": ["low", "medium", "high"],
                    "textures": ["none", "standard", "detailed"],
                }})
            if path == "/api/ai3d/jobs":
                return self._json({"ok": True, "jobs": bridge.list_jobs()})
            if path.startswith("/api/ai3d/jobs/"):
                jid = path.rsplit("/", 1)[-1]
                job = bridge.get_job(jid)
                if not job:
                    return self._json({"ok": False, "error": "任务不存在"}, 404)
                return self._json({"ok": True, "job": job})
            return self._json({"ok": False, "error": "未知接口"}, 404)
        except Exception as e:
            print("[ai3d GET error]", e, file=sys.stderr)
            return self._json({"ok": False, "error": str(e)}, 500)

    def _handle_ai3d_post(self, path):
        try:
            payload = self._read_json()
        except Exception as e:
            return self._json({"ok": False, "error": "请求体解析失败：%s" % e}, 400)

        try:
            # 创建生成任务
            if path == "/api/ai3d/jobs":
                jid = bridge.create_job(
                    image_data_url=payload.get("imageDataUrl"),
                    image_path=payload.get("imagePath"),
                    name=payload.get("name"),
                    quality=payload.get("quality", "low"),
                    texture=payload.get("texture", "standard"),
                    project_id=payload.get("projectId"),
                )
                return self._json({"ok": True, "jobId": jid})

            # 积分确认后续跑
            if path.endswith("/confirm") and path.startswith("/api/ai3d/jobs/"):
                jid = path.split("/")[4]
                bridge.confirm_job(jid, payload.get("ceiling"))
                return self._json({"ok": True, "jobId": jid})

            # 充值后复用节点重试
            if path.endswith("/retry") and path.startswith("/api/ai3d/jobs/"):
                jid = path.split("/")[4]
                bridge.retry_job(jid)
                return self._json({"ok": True, "jobId": jid})

            # 保存前端回传的四视图 PNG
            if path == "/api/ai3d/views":
                saved = bridge.save_views(payload.get("name"), payload.get("dataUrl"))
                return self._json({"ok": True, "saved": saved})

            # 更新 README 并 git 推送
            if path == "/api/ai3d/publish":
                result = bridge.publish_readme(
                    name=payload.get("name"),
                    title=payload.get("title"),
                    description=payload.get("description"),
                    glb_rel=payload.get("glbRel"),
                    views_rel=payload.get("viewsRel"),
                    stats=payload.get("stats"),
                    credits=payload.get("credits", "46"),
                    date_str=payload.get("dateStr"),
                    do_push=payload.get("doPush", True),
                )
                return self._json({"ok": True, "result": result})

            return self._json({"ok": False, "error": "未知接口"}, 404)
        except Exception as e:
            print("[ai3d POST error]", e, file=sys.stderr)
            return self._json({"ok": False, "error": str(e)}, 500)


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
    print(f"AI 整体生成桥接 CLI：{bridge.CLI}")
    try:
        restored = bridge.load_jobs_from_disk()
        if restored:
            print(f"已从本地恢复 {restored} 个历史任务（中断中的任务已标记为失败）")
    except Exception as e:
        print("[ai3d] 恢复历史任务失败：", e, file=sys.stderr)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
