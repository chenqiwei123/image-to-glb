# -*- coding: utf-8 -*-
"""
ai3d_bridge.py —— 「图片转 GLB」项目的本地即梦 Seed3D 整体生成桥接。

把「上传参考图 -> 创建 image_to_3d 节点 -> 报价 / 积分确认 -> 运行 -> 等待 -> 下载 GLB」
封装成可被 serve.py 调用的函数，也可命令行直接运行：

    python ai3d_bridge.py --image samples/xieqiqu-full.webp --name xieqiqu-demo \
        --quality low --texture standard

设计原则：
- 复用本机已登录的 dreamina-canvas CLI（即梦账号积分），不把任何密钥写进前端或仓库。
- 生成是长任务：serve.py 用后台线程跑 prepare/resume，前端轮询 job 状态。
- 积分闸门：先 create + quote 展示报价；需要确认时 job 进入 awaiting_credit，
  前端经 /confirm 带 ceiling 续跑；绝不静默扣费。
- 发布：save_views() 保存前端回传的四视图 PNG；publish_readme() 更新 README 并 git push。
"""

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

ROOT = os.path.dirname(os.path.abspath(__file__))
OUTPUT_AI = os.path.join(ROOT, "output", "ai")
JOBS_DIR = os.path.join(OUTPUT_AI, "jobs")
os.makedirs(OUTPUT_AI, exist_ok=True)
os.makedirs(JOBS_DIR, exist_ok=True)

GITHUB_REPO = "git@github.com:chenqiwei123/image-to-glb.git"
GITHUB_PAGES = "https://chenqiwei123.github.io/image-to-glb"
GIT_USER_NAME = "RunWsh"
GIT_USER_EMAIL = "runcqw@163.com"
MODEL = "seed3d_3_0"
# 圆明园视觉升级-精模样板（当前绑定画布；可用 ai3d-config.json 的 projectId 覆盖）
DEFAULT_PROJECT_ID = "3cad5217-ef5f-4cae-938d-6e8de0c603bf"

# 单次请求体上限（四视图 PNG base64 约 5~8MB，留足余量）
MAX_BODY_BYTES = 96 * 1024 * 1024


# --------------------------------------------------------------------------- #
# 基础工具
# --------------------------------------------------------------------------- #
def find_cli():
    env = os.environ.get("DREAMINA_CLI")
    if env and os.path.exists(env):
        return env
    local_app = os.environ.get("LOCALAPPDATA", "")
    candidates = [
        os.path.join(local_app, "Doubao", "User Data", "Default",
                     "connector_runtime", "artifacts", "dreamina-canvas.exe") if local_app else "",
        r"C:\Users\35365\AppData\Local\Doubao\User Data\Default\connector_runtime\artifacts\dreamina-canvas.exe",
        "/usr/local/bin/dreamina-canvas",
    ]
    for c in candidates:
        if c and os.path.exists(c):
            return c
    found = shutil.which("dreamina-canvas") or shutil.which("dreamina-canvas.exe")
    return found or "dreamina-canvas"


CLI = find_cli()

_EMPTY_GITCONFIG = None


def _empty_gitconfig():
    """创建一个空 gitconfig，绕过全局配置里的失效代理与 insteadOf 改写。"""
    global _EMPTY_GITCONFIG
    if _EMPTY_GITCONFIG and os.path.exists(_EMPTY_GITCONFIG):
        return _EMPTY_GITCONFIG
    fd, path = tempfile.mkstemp(prefix="empty-gitconfig-", suffix=".txt")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("")
    _EMPTY_GITCONFIG = path
    return path


def _parse_json(text):
    if not text:
        return None
    t = text.strip()
    try:
        return json.loads(t)
    except Exception:
        pass
    i, j = t.find("{"), t.rfind("}")
    if i >= 0 and j > i:
        try:
            return json.loads(t[i:j + 1])
        except Exception:
            return None
    return None


def _dig(obj, *keys):
    """深度优先在 dict/list 中找第一个匹配 key 的非空值。"""
    if isinstance(obj, dict):
        for k in keys:
            if k in obj and obj[k] not in (None, "", [], {}):
                return obj[k]
        for v in obj.values():
            r = _dig(v, *keys)
            if r not in (None, "", [], {}):
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = _dig(v, *keys)
            if r not in (None, "", [], {}):
                return r
    return None


def run_cli(args, timeout=900, cwd=None):
    """执行 dreamina-canvas，返回 {ok, exit, data, error, raw, cmd}。"""
    cmd = [CLI] + [str(a) for a in args]
    try:
        p = subprocess.run(
            cmd, cwd=cwd or ROOT, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=timeout,
        )
    except subprocess.TimeoutExpired as e:
        return {"ok": False, "exit": -1, "data": None,
                "error": "CLI 超时（%ss）" % timeout,
                "raw": ((e.stdout or "") + (e.stderr or ""))[-4000:], "cmd": cmd}
    out = (p.stdout or "") + "\n" + (p.stderr or "")
    data = _parse_json(out)
    ok = (p.returncode == 0) and bool(data and data.get("ok", True))
    err = None
    if not ok:
        if isinstance(data, dict) and isinstance(data.get("error"), dict):
            err = data["error"].get("message") or json.dumps(data["error"], ensure_ascii=False)
        else:
            err = (p.stderr or p.stdout or "").strip()[-1200:] or ("exit %s" % p.returncode)
    return {"ok": ok, "exit": p.returncode, "data": data, "error": err,
            "raw": out[-6000:], "cmd": cmd}


def safe_name(name, default="ai-model"):
    name = (name or "").strip()
    # 先去掉常见图片扩展名，避免产物名变成 xxx.webp.glb / xxxpng
    name = re.sub(r"\.(webp|png|jpe?g|gif|bmp|avif)$", "", name, flags=re.IGNORECASE)
    name = re.sub(r"[\\/:*?\"<>|\s]+", "_", name)
    name = re.sub(r"[^\w\u4e00-\u9fa5\-]", "", name, flags=re.UNICODE)
    name = name.strip("_-")[:60]
    return name or default


def _decode_data_url(data_url, dest_no_ext):
    """把 dataURL（或纯 base64）解码到 dest_no_ext.<ext>，返回实际路径。"""
    mime = "image/png"
    b64 = data_url
    if isinstance(data_url, str) and data_url.startswith("data:"):
        m = re.match(r"data:([^;]+);base64,(.*)", data_url, re.S)
        if m:
            mime, b64 = m.group(1), m.group(2)
    ext = {"image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg",
           "image/webp": ".webp", "image/gif": ".gif"}.get(mime.lower(), ".png")
    path = dest_no_ext + ext
    with open(path, "wb") as f:
        f.write(base64.b64decode(b64))
    return path


# --------------------------------------------------------------------------- #
# 即梦 CLI 业务封装
# --------------------------------------------------------------------------- #
def account():
    r = run_cli(["auth", "account", "--format", "json", "--non-interactive"], timeout=60)
    env = r.get("data") or {}
    data = env.get("data", env) if isinstance(env, dict) else {}
    return {
        "ok": bool(r["ok"] and data),
        "displayName": data.get("displayName"),
        "availableCredits": data.get("availableCredits"),
        "isVip": data.get("isVip"),
        "vipLevel": data.get("vipLevel"),
        "error": r.get("error"),
        "cli": CLI,
    }


def resolve_project_id(project_id=None):
    if project_id:
        return project_id
    cfg_path = os.path.join(ROOT, "ai3d-config.json")
    if os.path.exists(cfg_path):
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            if cfg.get("projectId"):
                return cfg["projectId"]
        except Exception:
            pass
    r = run_cli(["canvas", "current", "--format", "json", "--non-interactive"], timeout=60)
    pid = _dig(r.get("data"), "projectId")
    return pid or DEFAULT_PROJECT_ID


def upload_image(project_id, image_path):
    r = run_cli(["resource", "upload", "--project-id", project_id,
                 "--file", image_path, "--format", "json", "--non-interactive"], timeout=300)
    rid = _dig(r.get("data"), "resourceId")
    if not r["ok"] or not rid:
        raise RuntimeError("上传参考图失败：" + (r.get("error") or "未知错误"))
    return rid


def create_model3d_node(project_id, resource_id, name, quality, texture, smoothness="smooth"):
    args = ["node", "create", "model3d",
            "--project-id", project_id,
            "--title", name,
            "--mode", "image_to_3d",
            "--model", MODEL,
            "--ref", "res:" + resource_id,
            "--quality", quality,
            "--texture", texture,
            "--smoothness", smoothness,
            "--output-format", "glb",
            "--format", "json", "--non-interactive"]
    r = run_cli(args, timeout=180)
    nid = _dig(r.get("data"), "nodeId")
    if not r["ok"] or not nid:
        raise RuntimeError("创建 3D 节点失败：" + (r.get("error") or "未知错误"))
    return nid


def quote_node(project_id, node_id):
    r = run_cli(["node", "quote", "--node-id", node_id, "--project-id", project_id,
                 "--format", "json", "--non-interactive"], timeout=120)
    env = r.get("data") or {}
    payload = env.get("data", env) if isinstance(env, dict) else {}
    items = _dig(env, "items") or []
    total = _dig(env, "totalMaxCredits", "totalCredits", "creditAmount", "totalCredit")
    if total is None and isinstance(items, list):
        vals = [it.get("maxCredits") for it in items
                if isinstance(it, dict) and isinstance(it.get("maxCredits"), (int, float))]
        if vals:
            total = sum(vals)
    conf = _dig(env, "confirmationRequired")
    cc = _dig(env, "minimumCreditCeiling")  # quote 阶段通常不返回，run 闸门时才有
    return {
        "ok": r["ok"],
        "minimumCreditCeiling": cc,
        "totalCredits": total,
        "confirmationRequired": bool(conf) if conf is not None else False,
        "confirmable": _dig(env, "confirmable"),
        "items": items,
        "error": r.get("error"),
        "raw": payload if isinstance(payload, dict) else {},
    }


def confirm_credit(project_id, node_id, ceiling):
    r = run_cli(["node", "confirm", "--node-id", node_id, "--project-id", project_id,
                 "--credit-ceiling", str(int(ceiling)),
                 "--format", "json", "--non-interactive"], timeout=120)
    token = _dig(r.get("data"), "creditConfirmationToken", "token")
    if not r["ok"] or not token:
        raise RuntimeError("积分确认失败：" + (r.get("error") or "未取得 token"))
    return token


def run_node(project_id, node_id, ceiling=None, token=None, expected_credits=None):
    args = ["node", "run", "--node-id", node_id, "--project-id", project_id,
            "--format", "json", "--non-interactive"]
    if token:
        args += ["--credit-token", token]
    elif ceiling is not None:
        args += ["--credit-ceiling", str(int(ceiling))]
    r = run_cli(args, timeout=180)
    env = r.get("data") or {}
    cc = _dig(env, "minimumCreditCeiling")
    err_obj = env.get("error") if isinstance(env, dict) else None
    err_code = err_obj.get("code") if isinstance(err_obj, dict) else None
    err_msg = (err_obj.get("message") if isinstance(err_obj, dict) else "") or r.get("error") or ""
    pd = _dig(env, "partialData") or {}
    item0 = None
    if isinstance(pd.get("items"), list) and pd["items"]:
        item0 = pd["items"][0]

    # 积分不足：业务拒绝（exit 2 / code 20005），submitId 为 REJECTED，不扣费
    if err_code == 20005 or "insufficient credits" in err_msg.lower():
        need = cc or expected_credits
        need_txt = ("约 %s 积分" % need) if need else "对应规格的积分"
        return {"need_credit": False, "insufficient": True,
                "nodeId": (item0 or {}).get("nodeId") or node_id,
                "submitId": (item0 or {}).get("submitId"),
                "error": "即梦积分不足：本次生成%s，当前账号余额不足，请在即梦充值后点「我已充值，重试」。"
                         % need_txt,
                "raw": env}

    # 需要积分确认：exit 10 + minimumCreditCeiling
    if r["exit"] == 10 or (not r["ok"] and cc is not None):
        return {"need_credit": True,
                "minimumCreditCeiling": cc,
                "nodeId": (item0 or {}).get("nodeId") or _dig(pd, "nodeId") or node_id,
                "submitId": (item0 or {}).get("submitId") or _dig(pd, "submitId"),
                "error": err_msg or r.get("error"), "raw": env}

    sid = _dig(env, "submitId", "submissionId")
    if not r["ok"] or not sid:
        raise RuntimeError("运行节点失败：" + (err_msg or r.get("error") or "未取得 submitId"))
    return {"need_credit": False, "submitId": sid, "raw": env}


def wait_operation(project_id, submit_id, timeout=1500):
    r = run_cli(["operation", "wait", submit_id, "--project-id", project_id,
                 "--timeout", "15m", "--interval", "5s",
                 "--format", "json", "--non-interactive"], timeout=timeout)
    env = r.get("data") or {}
    rid = _dig(env, "resourceId")
    state = _dig(env, "state", "status")
    if not r["ok"] or not rid:
        raise RuntimeError("等待云端生成失败：" + (r.get("error") or ("state=%s" % state)))
    return {"resourceId": rid, "state": state, "raw": env}


def download_glb(project_id, resource_id, out_path):
    r = run_cli(["resource", "download", resource_id, "--project-id", project_id,
                 "--output", out_path, "--format", "json", "--non-interactive"], timeout=900)
    if not r["ok"] or not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
        raise RuntimeError("下载 GLB 失败：" + (r.get("error") or "文件未生成"))
    return os.path.getsize(out_path)


# --------------------------------------------------------------------------- #
# 任务管理（内存 + 持久化）
# --------------------------------------------------------------------------- #
JOBS = {}
JOBS_LOCK = threading.Lock()


def _persist(jid):
    try:
        with open(os.path.join(JOBS_DIR, jid + ".json"), "w", encoding="utf-8") as f:
            json.dump(JOBS.get(jid), f, ensure_ascii=False, indent=2)
    except Exception:
        pass


def get_job(jid):
    with JOBS_LOCK:
        return JOBS.get(jid)


def list_jobs(limit=20):
    with JOBS_LOCK:
        jobs = sorted(JOBS.values(), key=lambda j: j.get("createdAt", 0), reverse=True)
        return jobs[:limit]


def load_jobs_from_disk():
    """服务启动时从 jobs/*.json 恢复历史任务。

    进程重启后后台线程已不存在：仍在排队 / 上传 / 报价 / 生成中的任务无法继续，
    标记为 error（提示云端可能已受理、可去 output/ai 查看）；
    awaiting_credit / insufficient_credits / done / error 等终态或可续跑状态原样恢复，
    其中 awaiting_credit、insufficient_credits 保留 nodeId，重启后仍可确认 / 重试。
    """
    if not os.path.isdir(JOBS_DIR):
        return 0
    n = 0
    with JOBS_LOCK:
        for fn in os.listdir(JOBS_DIR):
            if not fn.endswith(".json"):
                continue
            jid = fn[:-5]
            try:
                with open(os.path.join(JOBS_DIR, fn), "r", encoding="utf-8") as f:
                    j = json.load(f)
            except Exception:
                continue
            if not isinstance(j, dict) or not j.get("id"):
                continue
            if j.get("status") in ("queued", "uploading", "quoting", "running"):
                j["status"] = "error"
                j["stage"] = "服务已重启，任务中断"
                j["error"] = ("本地服务重启导致后台生成中断；若云端已受理，可在 output/ai 查看产物，"
                               "或重新点「生成」。")
                try:
                    with open(os.path.join(JOBS_DIR, fn), "w", encoding="utf-8") as f:
                        json.dump(j, f, ensure_ascii=False, indent=2)
                except Exception:
                    pass
            JOBS[jid] = j
            n += 1
    return n


def _update(jid, **kw):
    with JOBS_LOCK:
        j = JOBS.get(jid)
        if not j:
            return
        j.update(kw)
        j["updatedAt"] = time.time()
        _persist(jid)


def _log(jid, msg):
    line = "[%s] %s" % (time.strftime("%H:%M:%S"), msg)
    with JOBS_LOCK:
        j = JOBS.get(jid)
        if not j:
            return
        j["logs"].append(line)
        j["logs"] = j["logs"][-400:]
        _persist(jid)


def _new_job(name, quality, texture, project_id):
    jid = uuid.uuid4().hex[:12]
    now = time.time()
    JOBS[jid] = {
        "id": jid, "name": name, "status": "queued", "stage": "排队中…",
        "progress": 2, "logs": [], "quality": quality, "texture": texture,
        "projectId": project_id, "nodeId": None, "submitId": None, "resourceId": None,
        "quote": None, "ceiling": None, "glbPath": None, "glbUrl": None,
        "sizeBytes": None, "error": None, "createdAt": now, "updatedAt": now,
    }
    _persist(jid)
    return jid


def _resolve_input(image_data_url, image_path, jid):
    if image_data_url:
        return _decode_data_url(image_data_url, os.path.join(JOBS_DIR, jid + "-input"))
    if image_path:
        p = image_path if os.path.isabs(image_path) else os.path.join(ROOT, image_path)
        if not os.path.exists(p):
            raise FileNotFoundError("找不到图片：" + image_path)
        return p
    raise ValueError("必须提供 imageDataUrl 或 imagePath")


def _worker_prepare(jid, image_data_url, image_path, name, quality, texture, project_id):
    j = get_job(jid)
    try:
        _update(jid, status="uploading", stage="检查即梦账号…", progress=8)
        acc = account()
        if not acc["ok"]:
            raise RuntimeError("即梦 CLI 未登录或不可用：" + (acc.get("error") or "请先在本机登录即梦"))
        _log(jid, "账号：%s，可用积分 %s（VIP %s）" % (
            acc.get("displayName"), acc.get("availableCredits"), acc.get("vipLevel")))

        pid = resolve_project_id(project_id)
        _update(jid, projectId=pid)

        img_path = _resolve_input(image_data_url, image_path, jid)
        _log(jid, "参考图：%s" % img_path)

        _update(jid, status="uploading", stage="上传参考图到即梦…", progress=20)
        rid = upload_image(pid, img_path)
        _log(jid, "已上传资源 %s" % rid)

        _update(jid, status="quoting", stage="创建 3D 节点并报价…", progress=38)
        nid = create_model3d_node(pid, rid, name, quality, texture)
        _update(jid, nodeId=nid)
        _log(jid, "已创建 3D 节点 %s（%s / %s）" % (nid, quality, texture))

        q = quote_node(pid, nid)
        _update(jid, quote=q)
        quote_total = q.get("totalCredits")
        _log(jid, "报价：%s 积分（需确认=%s）" % (quote_total if quote_total is not None else "未知",
                                              q.get("confirmationRequired")))

        # 先尝试裸 run：免确认规格会直接受理；积分不足转 insufficient；exit10 转 awaiting_credit
        _update(jid, status="quoting", stage="提交生成…", progress=48)
        r = run_node(pid, nid, expected_credits=quote_total)
        if r.get("insufficient"):
            _update(jid, status="insufficient_credits", stage="即梦积分不足",
                    progress=50, nodeId=nid, submitId=r.get("submitId"),
                    error=r.get("error"), quote=q)
            _log(jid, r.get("error"))
            return
        if r.get("need_credit"):
            ceiling = r.get("minimumCreditCeiling") or cc
            _update(jid, status="awaiting_credit", stage="需要积分确认",
                    progress=50, ceiling=ceiling,
                    submitId=r.get("submitId"),
                    error=None)
            _log(jid, "服务端要求确认积分上限：%s" % ceiling)
            return

        sid = r["submitId"]
        _update(jid, submitId=sid, status="running", stage="云端生成中（通常 1–5 分钟）…",
                progress=60)
        _log(jid, "已受理 submitId=%s，等待云端生成…" % sid)
        _finish_wait(jid, pid, sid, name)
    except Exception as e:
        _update(jid, status="error", stage="失败", error=str(e), progress=100)
        _log(jid, "错误：%s" % e)


def _finish_wait(jid, pid, sid, name):
    _update(jid, status="running", stage="云端生成中（通常 1–5 分钟）…", progress=66)
    w = wait_operation(pid, sid)
    rid = w["resourceId"]
    _update(jid, resourceId=rid, progress=84, stage="生成完成，下载 GLB…")
    _log(jid, "生成完成 resourceId=%s，开始下载" % rid)

    out_path = os.path.join(OUTPUT_AI, name + ".glb")
    size = download_glb(pid, rid, out_path)
    rel = "output/ai/" + name + ".glb"
    _update(jid, status="done", stage="完成", progress=100,
            glbPath=out_path, glbUrl="./" + rel, sizeBytes=size)
    _log(jid, "GLB 已保存：%s（%.1f MB）" % (out_path, size / 1048576.0))


def create_job(image_data_url=None, image_path=None, name=None,
               quality="low", texture="standard", project_id=None):
    name = safe_name(name)
    pid = resolve_project_id(project_id)
    jid = _new_job(name, quality, texture, pid)
    t = threading.Thread(target=_worker_prepare,
                         args=(jid, image_data_url, image_path, name, quality, texture, pid),
                         daemon=True)
    t.start()
    return jid


def confirm_job(jid, ceiling):
    """用户在前端确认积分上限后，续跑 awaiting_credit 的任务。"""
    j = get_job(jid)
    if not j:
        raise KeyError("任务不存在：" + jid)
    if j.get("status") != "awaiting_credit":
        raise RuntimeError("当前任务状态不是等待积分确认：%s" % j.get("status"))
    pid, nid = j["projectId"], j["nodeId"]
    ceiling = int(ceiling or j.get("ceiling") or 0)

    def worker():
        try:
            _update(jid, status="running", stage="确认积分并提交…", progress=52)
            token = confirm_credit(pid, nid, ceiling)
            _log(jid, "已取得积分确认 token，提交运行")
            r = run_node(pid, nid, token=token)
            if r.get("need_credit"):
                _update(jid, status="awaiting_credit",
                        ceiling=r.get("minimumCreditCeiling") or ceiling,
                        error="最新报价超过已确认上限，请重新确认")
                return
            sid = r["submitId"]
            _update(jid, submitId=sid, progress=60)
            _finish_wait(jid, pid, sid, j["name"])
        except Exception as e:
            _update(jid, status="error", stage="失败", error=str(e), progress=100)
            _log(jid, "错误：%s" % e)

    threading.Thread(target=worker, daemon=True).start()
    return jid


def retry_job(jid):
    """积分充值 / 确认后，复用已有节点重新提交运行（不重新上传、不重建节点）。"""
    j = get_job(jid)
    if not j:
        raise KeyError("任务不存在：" + jid)
    if j.get("status") not in ("insufficient_credits", "awaiting_credit", "error"):
        raise RuntimeError("当前状态不可重试：%s" % j.get("status"))
    pid, nid = j.get("projectId"), j.get("nodeId")
    if not nid:
        raise RuntimeError("缺少 nodeId，无法复用节点，请重新点「生成」")

    def worker():
        try:
            cur = get_job(jid) or {}
            _update(jid, status="running", stage="重新提交生成…", progress=55, error=None)
            token = None
            if cur.get("status") == "awaiting_credit" and cur.get("ceiling"):
                token = confirm_credit(pid, nid, cur["ceiling"])
                _log(jid, "已取得积分确认 token")
            exp_credits = ((cur.get("quote") or {}).get("totalCredits")
                           if isinstance(cur.get("quote"), dict) else None)
            r = run_node(pid, nid, token=token, expected_credits=exp_credits)
            if r.get("insufficient"):
                _update(jid, status="insufficient_credits", stage="即梦积分不足",
                        error=r.get("error"))
                _log(jid, r.get("error"))
                return
            if r.get("need_credit"):
                _update(jid, status="awaiting_credit",
                        ceiling=r.get("minimumCreditCeiling") or cur.get("ceiling"),
                        error="最新报价超过已确认上限，请重新确认")
                return
            _finish_wait(jid, pid, r["submitId"], cur.get("name") or j["name"])
        except Exception as e:
            _update(jid, status="error", stage="失败", error=str(e), progress=100)
            _log(jid, "错误：%s" % e)

    threading.Thread(target=worker, daemon=True).start()
    return jid


# --------------------------------------------------------------------------- #
# 四视图回传 + README 发布
# --------------------------------------------------------------------------- #
def save_views(name, data_url):
    name = safe_name(name)
    path = _decode_data_url(data_url, os.path.join(OUTPUT_AI, name + "-views"))
    rel = "output/ai/" + os.path.basename(path)
    return {"path": path, "rel": rel}


def _readme_block(name, title, description, glb_rel, views_rel, stats, credits, date_str):
    stats = (stats or "").strip()
    stats_cell = ("，" + stats) if stats else ""
    desc = description or "由项目内「AI 整体生成」面板把整张图作为一个整体交给 Seed3D 推理，模型把画面主体（建筑 / 院落 / 物体）一次生成成一个连贯 GLB，侧 / 背 / 顶由模型按建筑风格与真实物理逻辑补全。"
    credit_txt = ("约 %s 积分" % credits) if str(credits or "").strip() else "积分以即梦实际报价为准"
    return f"""<!-- AI3D-BLOCK:{name}:start -->
**{title}**（即梦 Seed3D 3.0 整体生成 · {date_str}）

{desc}

| 整体生成四视图（正 / 侧 / 背 / 俯：一个连贯 GLB{stats_cell}） |
| --- |
| ![{title}四视图]({views_rel}) |

> 在线打开 3D：[viewer.html 查看模型]({GITHUB_PAGES}/viewer.html?m=./{glb_rel})；本地路径 `{glb_rel}`。由项目内「AI 整体生成」面板一键调用即梦 Seed3D 3.0 生成（{credit_txt}），GLB 随仓库发布以便在线查看 / 双机同步。
<!-- AI3D-BLOCK:{name}:end -->
"""


def _upsert_readme(name, block):
    readme = os.path.join(ROOT, "README.md")
    # newline="" 保留原始换行符：仓库 README 为 LF，若用默认文本模式在 Windows 写入，
    # 会把整文件翻成 CRLF，造成数百行无意义 diff 并影响双机同步。
    with open(readme, "r", encoding="utf-8", newline="") as f:
        text = f.read()

    # 块内换行统一成文件主导换行，避免插入/替换的块与全文换行不一致；块后固定留一个空行
    nl = "\r\n" if "\r\n" in text else "\n"
    block = block.replace("\r\n", "\n").replace("\n", nl).rstrip("\r\n") + nl + nl

    pattern = re.compile(r"<!-- AI3D-BLOCK:" + re.escape(name) + r":start -->.*?<!-- AI3D-BLOCK:"
                         + re.escape(name) + r":end -->\s*", re.S)
    if pattern.search(text):
        # 用函数替换，避免 block 中的反斜杠被 re.sub 当作转义序列
        text = pattern.sub(lambda _m: block, text, count=1)
    else:
        # 优先放在「另一栋建筑」（如海晏堂）段落之前，让主推的整幅院落块靠前
        sea = re.search(r"\r?\n\*\*另一栋[^\n]*?海晏堂[^\n]*?\*\*", text)
        if sea:
            insert_at = sea.start()
            text = text[:insert_at] + nl + block + text[insert_at:]
        else:
            anchor = "### ② 云端大模型图生 3D"
            idx = text.find(anchor)
            insert_at = -1
            if idx >= 0:
                rest = text[idx + len(anchor):]
                m = re.search(r"\r?\n#{2,3}\s+", rest)
                if m:
                    insert_at = idx + len(anchor) + m.start()
            if insert_at >= 0:
                text = text[:insert_at] + nl + block + text[insert_at:]
            else:
                text = text.rstrip("\r\n") + nl + nl + block
    with open(readme, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    return readme


def _git(args, timeout=300):
    env = dict(os.environ)
    env["GIT_CONFIG_GLOBAL"] = _empty_gitconfig()
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_SSH_COMMAND"] = "ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes"
    p = subprocess.run(["git"] + args, cwd=ROOT, capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=timeout, env=env)
    return p.returncode, (p.stdout or "") + (p.stderr or "")


def publish_readme(name, title=None, description=None, glb_rel=None, views_rel=None,
                   stats=None, credits="46", date_str=None, do_push=True):
    name = safe_name(name)
    date_str = date_str or time.strftime("%Y-%m-%d")
    glb_rel = glb_rel or ("output/ai/" + name + ".glb")
    views_rel = views_rel or ("output/ai/" + name + "-views.png")

    glb_abs = os.path.join(ROOT, glb_rel.replace("/", os.sep))
    views_abs = os.path.join(ROOT, views_rel.replace("/", os.sep))
    if not os.path.exists(glb_abs):
        raise FileNotFoundError("GLB 不存在：" + glb_rel)
    if not os.path.exists(views_abs):
        raise FileNotFoundError("四视图不存在：" + views_rel)

    block = _readme_block(name, title or name, description, glb_rel, views_rel,
                          stats, credits, date_str)
    readme = _upsert_readme(name, block)

    # GLB 被 .gitignore 忽略时用 -f 强制纳入本次发布；四视图与 README 正常 add
    _git(["add", "-f", glb_rel])
    _git(["add", views_rel, "README.md"])

    rc, status = _git(["status", "--porcelain"])
    if not status.strip():
        return {"commit": None, "pushed": False, "output": "无变更需要提交", "readme": readme}

    msg = "feat(ai3d): 一键生成 %s 云端整体 GLB 与四视图" % name
    rc, out = _git(["-c", "user.name=" + GIT_USER_NAME,
                    "-c", "user.email=" + GIT_USER_EMAIL,
                    "commit", "-m", msg])
    if rc != 0 and "nothing to commit" not in out:
        raise RuntimeError("git commit 失败：" + out[-1200:])

    commit = None
    rc, out = _git(["rev-parse", "--short", "HEAD"])
    if rc == 0:
        commit = out.strip().splitlines()[-1]

    pushed = False
    push_out = ""
    if do_push:
        rc, push_out = _git(["push", GITHUB_REPO, "main"], timeout=600)
        pushed = (rc == 0)
        if not pushed:
            raise RuntimeError("git push 失败：" + push_out[-1500:])

    return {"commit": commit, "pushed": pushed, "output": push_out[-800:],
            "readme": readme, "pages": GITHUB_PAGES}


# --------------------------------------------------------------------------- #
# 命令行入口（双机 / 自动化复用）
# --------------------------------------------------------------------------- #
def _main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description="即梦 Seed3D 整体生成桥接")
    ap.add_argument("--image", required=True, help="本地参考图路径")
    ap.add_argument("--name", default="ai-model", help="产物名（output/ai/<name>.glb）")
    ap.add_argument("--quality", default="low", choices=["low", "medium", "high"])
    ap.add_argument("--texture", default="standard", choices=["none", "standard", "detailed"])
    ap.add_argument("--project-id", default=None)
    ap.add_argument("--ceiling", type=int, default=None, help="积分确认上限（需要时）")
    ap.add_argument("--publish", action="store_true", help="完成后更新 README 并推送")
    args = ap.parse_args(argv)

    jid = create_job(image_path=args.image, name=args.name, quality=args.quality,
                     texture=args.texture, project_id=args.project_id)
    print("job:", jid)
    last_status = None
    while True:
        j = get_job(jid)
        if not j:
            print("job 丢失"); sys.exit(1)
        if j["status"] != last_status:
            print("[%s] %s" % (j["status"], j["stage"]))
            last_status = j["status"]
        if j["status"] == "awaiting_credit":
            if args.ceiling:
                confirm_job(jid, args.ceiling)
            else:
                print("需要积分确认，报价上限：%s；加 --ceiling N 续跑" % j.get("ceiling"))
                sys.exit(10)
        if j["status"] in ("done", "error"):
            break
        time.sleep(3)

    j = get_job(jid)
    print(json.dumps({k: j.get(k) for k in
                      ("status", "glbUrl", "sizeBytes", "error", "quote")},
                     ensure_ascii=False, indent=2))
    if j["status"] != "done":
        sys.exit(1)

    if args.publish:
        # 命令行模式下四视图需另行用 render.html 导出后再 publish；这里仅提示
        print("GLB 已生成。四视图请用 render.html?m=%s&name=%s&auto=four 导出，"
              "再调用 publish_readme() 发布。" % (j["glbUrl"], args.name))


if __name__ == "__main__":
    _main()
