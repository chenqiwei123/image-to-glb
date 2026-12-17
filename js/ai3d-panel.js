/* ai3d-panel.js —— 「AI 整体生成 · 即梦 Seed3D」面板
 * 网页选图 -> 本机 serve.py 桥接调用已登录的即梦 CLI -> 生成连贯 GLB
 * -> 隐藏 iframe 渲染四视图 -> 回传保存 -> 更新 README 并 git 推送。
 * 纯静态 GitHub Pages 上无 /api 桥接时，仅显示「需本机启动服务」提示。
 */

const $ = (id) => document.getElementById(id);

const TERMINAL = ['done', 'error', 'insufficient_credits'];

const state = {
  online: false,
  account: null,
  config: null,
  imageDataUrl: null,
  imageName: 'xieqiqu-ai',
  jobId: null,
  pollTimer: null,
  viewsDataUrl: null,
  viewsName: null,
  stats: null,
  credits: null,
  iframe: null,
  lastAutoRefresh: 0,
};

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function safeBase(name) {
  const n = String(name || 'ai-model').replace(/\.[^.]+$/, '');
  return (n.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/[^\w\u4e00-\u9fa5\-]/g, '').replace(/^_+|_+$/g, '') || 'ai-model').slice(0, 60);
}

function toast(msg, kind) {
  const t = $('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'toast show ' + (kind || '');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = 'toast'; }, 2800);
}

async function api(path, opts) {
  opts = opts || {};
  const init = Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts);
  // GET（任务轮询 / 查询）强制绕过缓存：浏览器若缓存了早期 uploading 响应，
  // 会让界面一直停在旧状态；加时间戳 + no-store 保证每次拿到最新任务状态。
  if ((opts.method || 'GET').toUpperCase() === 'GET') {
    init.cache = 'no-store';
    path += (path.indexOf('?') >= 0 ? '&' : '?') + '_t=' + Date.now();
  }
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch (e) { /* 非 JSON */ }
  if (!res.ok || (data && data.ok === false)) {
    throw new Error((data && data.error) || ('HTTP ' + res.status));
  }
  return data;
}

/* ---------------- 取图：独立选择 / 主界面当前图 ---------------- */
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function drawableToDataUrl(img, type, quality) {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) return null;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  if (type === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
  }
  ctx.drawImage(img, 0, 0, w, h);
  return c.toDataURL(type || 'image/png', quality);
}

async function extractCurrentImage() {
  const st = window.__debug && window.__debug.state;
  if (!st || !st.img) return null;
  const img = st.img;
  const name = st.imgName || 'current';

  if (img instanceof HTMLImageElement) {
    // 1) 原始 data URL：直接保留原格式（webp/jpg），不重编码
    if (img.src && img.src.startsWith('data:')) return { dataUrl: img.src, name };
    // 2) blob: URL：取回原始文件，避免把 355KB 的 webp 重编码成 3MB+ 的 PNG
    if (img.src && img.src.startsWith('blob:')) {
      try {
        const blob = await fetch(img.src).then((r) => r.blob());
        if (blob && blob.size) return { dataUrl: await blobToDataUrl(blob), name };
      } catch (e) { /* 落到 canvas 兜底 */ }
    }
    // 3) canvas 兜底：照片类用 JPEG 控制体积
    const url = drawableToDataUrl(img, 'image/jpeg', 0.92);
    return url ? { dataUrl: url, name } : null;
  }
  if (img instanceof HTMLCanvasElement) {
    return { dataUrl: img.toDataURL('image/png'), name };
  }
  if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) {
    const url = drawableToDataUrl(img, 'image/jpeg', 0.92);
    return url ? { dataUrl: url, name } : null;
  }
  if (img instanceof Blob) {
    return { dataUrl: await blobToDataUrl(img), name };
  }
  // 兜底：任何可绘制对象
  if (img && img.width && img.height) {
    const url = drawableToDataUrl(img, 'image/jpeg', 0.92);
    return url ? { dataUrl: url, name } : null;
  }
  return null;
}

function setImage(dataUrl, name) {
  state.imageDataUrl = dataUrl;
  state.imageName = safeBase(name);
  $('ai3dThumb').src = dataUrl;
  $('ai3dImgName').textContent = name || state.imageName;
  $('ai3dPreview').hidden = false;
  $('ai3dGenBtn').disabled = !state.online;
}

/* ---------------- 桥接检测 ---------------- */
async function detectBridge() {
  const env = $('ai3dEnv');
  try {
    const [acc, cfg] = await Promise.all([
      api('./api/ai3d/account'),
      api('./api/ai3d/config'),
    ]);
    state.online = true;
    state.account = acc.account;
    state.config = cfg.config;
    const a = acc.account || {};
    const credits = Number(a.availableCredits);
    env.className = 'ai3d-env ok';
    env.innerHTML =
      '<div>已连接本机即梦账号：<b>' + escapeHtml(a.displayName || '已登录') + '</b> · ' +
      '可用积分 <b>' + escapeHtml(a.availableCredits) + '</b> · ' + escapeHtml(a.vipLevel || '') + ' VIP</div>' +
      (credits < 46 ? '<div class="ai3d-warn">当前积分低于 low 规格约 46 积分，直接生成会被拒；可先在即梦充值，或换有积分的账号 / 电脑。</div>' : '');
    $('ai3dOffline').hidden = true;
    $('ai3dGenBtn').disabled = !state.imageDataUrl;
  } catch (e) {
    state.online = false;
    env.className = 'ai3d-env off';
    env.textContent = '未检测到本机 AI 桥接（需用 python serve.py 启动本地服务）。';
    $('ai3dOffline').hidden = false;
    $('ai3dGenBtn').disabled = true;
  }
}

/* ---------------- 任务轮询（setTimeout 递归，兼容后台标签节流） ---------------- */
function setStage(text, isErr) {
  const el = $('ai3dStage');
  el.textContent = text;
  el.className = 'ai3d-stage' + (isErr ? ' err' : '');
}

function renderJob(j) {
  $('ai3dBar').style.width = Math.max(2, Math.min(100, j.progress || 0)) + '%';
  setStage(j.stage || j.status, j.status === 'error');

  const logEl = $('ai3dLog');
  logEl.textContent = (j.logs || []).join('\n');
  logEl.scrollTop = logEl.scrollHeight;

  // 积分确认（exit10 闸门）
  const creditBox = $('ai3dCredit');
  if (j.status === 'awaiting_credit') {
    creditBox.hidden = false;
    const ceiling = j.ceiling || (j.quote && j.quote.totalCredits) || 46;
    const bal = state.account ? state.account.availableCredits : '?';
    $('ai3dCreditText').innerHTML =
      '服务端要求确认本次积分上限：<b>' + escapeHtml(ceiling) + '</b> 积分（当前余额 ' +
      escapeHtml(bal) + '）。确认后才会提交生成，不会超额。';
  } else {
    creditBox.hidden = true;
  }

  // 积分不足（code 20005，充值后可复用节点重试）
  const insBox = $('ai3dInsufficient');
  if (j.status === 'insufficient_credits') {
    insBox.hidden = false;
    $('ai3dInsufficientText').textContent = j.error || '即梦积分不足，请充值后重试。';
  } else {
    insBox.hidden = true;
  }

  if (j.status === 'done') showResult(j);
}

function stopPolling() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

// 单次拉取并渲染；终态时停止轮询、恢复按钮。返回 job（失败返回 null）。
async function pollOnce(jobId) {
  const jid = jobId || state.jobId;
  if (!jid) return null;
  try {
    const r = await api('./api/ai3d/jobs/' + jid);
    const j = r.job;
    state.jobId = jid;
    renderJob(j);
    if (TERMINAL.includes(j.status)) {
      stopPolling();
      $('ai3dGenBtn').disabled = !state.imageDataUrl;
      $('ai3dCancelBtn').hidden = true;
      const rb = $('ai3dRefreshBtn');
      if (rb) rb.hidden = true;
    }
    return j;
  } catch (e) {
    return null; // 单次失败忽略，下一次继续
  }
}

function schedulePoll() {
  stopPolling();
  state.pollTimer = setTimeout(async () => {
    const j = await pollOnce();
    // 非终态才继续递归；终态已在 pollOnce 内 stopPolling
    if (j && !TERMINAL.includes(j.status) && state.jobId) schedulePoll();
  }, 1800);
}

// 立即拉一次（页面重新可见 / 聚焦 / 手动刷新时调用），非终态则恢复递归轮询
async function refreshNow(jobId) {
  if (jobId) state.jobId = jobId;
  if (!state.jobId) return null;
  stopPolling();
  const j = await pollOnce();
  if (j && !TERMINAL.includes(j.status)) schedulePoll();
  return j;
}

function onVisibleOrFocus() {
  if (!state.jobId) return;
  const now = Date.now();
  if (now - state.lastAutoRefresh < 1500) return;
  state.lastAutoRefresh = now;
  refreshNow();
}

async function startGenerate() {
  if (!state.online) { toast('请先用 python serve.py 启动本地服务'); return; }
  if (!state.imageDataUrl) { toast('请先选择或载入一张图片'); return; }
  const quality = $('ai3dQuality').value;
  const texture = $('ai3dTexture').value;

  $('ai3dGenBtn').disabled = true;
  $('ai3dCancelBtn').hidden = false;
  const rb0 = $('ai3dRefreshBtn');
  if (rb0) rb0.hidden = false;
  $('ai3dResult').hidden = true;
  $('ai3dProgress').hidden = false;
  $('ai3dCredit').hidden = true;
  $('ai3dInsufficient').hidden = true;
  $('ai3dLog').textContent = '';
  $('ai3dBar').style.width = '4%';
  setStage('创建任务…');

  try {
    const r = await api('./api/ai3d/jobs', {
      method: 'POST',
      body: JSON.stringify({
        imageDataUrl: state.imageDataUrl,
        name: state.imageName,
        quality, texture,
      }),
    });
    state.jobId = r.jobId;
    schedulePoll();
  } catch (e) {
    setStage('创建任务失败：' + e.message, true);
    $('ai3dGenBtn').disabled = !state.imageDataUrl;
    $('ai3dCancelBtn').hidden = true;
    if (rb0) rb0.hidden = true;
  }
}

async function confirmCredit() {
  if (!state.jobId) return;
  const j = (await api('./api/ai3d/jobs/' + state.jobId)).job;
  const ceiling = j.ceiling || (j.quote && j.quote.totalCredits) || 46;
  $('ai3dCredit').hidden = true;
  setStage('已确认，提交生成…');
  await api('./api/ai3d/jobs/' + state.jobId + '/confirm', {
    method: 'POST', body: JSON.stringify({ ceiling }),
  });
  schedulePoll();
}

async function retryAfterRecharge() {
  if (!state.jobId) return;
  $('ai3dInsufficient').hidden = true;
  setStage('重新提交…');
  $('ai3dGenBtn').disabled = true;
  await api('./api/ai3d/jobs/' + state.jobId + '/retry', { method: 'POST', body: '{}' });
  schedulePoll();
}

function cancelPolling() {
  stopPolling();
  state.jobId = null;
  $('ai3dGenBtn').disabled = !state.imageDataUrl;
  $('ai3dCancelBtn').hidden = true;
  const rb = $('ai3dRefreshBtn');
  if (rb) rb.hidden = true;
  setStage('已停止刷新（后台任务可能仍在云端生成，完成后可在 output/ai 查看）');
}

/* ---------------- 完成态：查看 / 四视图 / 发布 ---------------- */
function showResult(j) {
  $('ai3dResult').hidden = false;
  const sizeMB = j.sizeBytes ? (j.sizeBytes / 1048576).toFixed(1) : '';
  $('ai3dResultText').textContent =
    '已生成 ' + j.name + '.glb' + (sizeMB ? '（' + sizeMB + ' MB）' : '') +
    '，可在查看器旋转检查，或一键渲染四视图并发布到 README。';
  const glbUrl = j.glbUrl || ('./output/ai/' + j.name + '.glb');
  $('ai3dViewerLink').href = './viewer.html?m=' + encodeURIComponent(glbUrl);
  $('ai3dDownloadLink').href = glbUrl;
  $('ai3dDownloadLink').setAttribute('download', j.name + '.glb');
  state.viewsName = j.name;
  state.viewsDataUrl = null;
  state.stats = null;
  state.credits = (j.quote && j.quote.totalCredits) || '';
  $('ai3dViewsWrap').hidden = true;
  $('ai3dPublishStatus').textContent = '';
}

function ensureIframe() {
  if (state.iframe) return state.iframe;
  const f = document.createElement('iframe');
  f.id = 'ai3dRenderFrame';
  f.style.cssText = 'position:fixed;left:-10000px;top:0;width:1280px;height:960px;border:0;';
  document.body.appendChild(f);
  state.iframe = f;
  return f;
}

function waitForIframeReady(iframe, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      let win = null;
      try { win = iframe.contentWindow; } catch (e) { win = null; }
      if (win && win.__render && win.__render.ready) {
        clearInterval(timer);
        resolve(win);
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        reject(new Error('四视图渲染超时'));
      }
    }, 500);
  });
}

async function generateViews() {
  const name = state.viewsName || state.imageName;
  const glbUrl = './output/ai/' + name + '.glb';
  $('ai3dPublishStatus').textContent = '正在渲染四视图（约 10–40 秒）…';
  const iframe = ensureIframe();
  iframe.src = './render.html?m=' + encodeURIComponent(glbUrl) + '&name=' + encodeURIComponent(name);
  const win = await waitForIframeReady(iframe, 150000);
  const dataUrl = await win.__render.fourDataURL();
  state.viewsDataUrl = dataUrl;
  if (win.__render && win.__render.info) {
    const info = win.__render.info;
    state.stats = info.verts.toLocaleString('en-US') + ' 顶点 / ' +
      info.tris.toLocaleString('en-US') + ' 三角面';
  }
  $('ai3dViewsImg').src = dataUrl;
  $('ai3dViewsWrap').hidden = false;
  $('ai3dPublishStatus').textContent = '四视图已生成，可发布到 README。';
  return dataUrl;
}

async function publishToReadme() {
  const name = state.viewsName || state.imageName;
  $('ai3dPublishBtn').disabled = true;
  try {
    if (!state.viewsDataUrl) {
      await generateViews();
    }
    $('ai3dPublishStatus').textContent = '正在保存四视图、更新 README 并推送 GitHub…';
    const saved = await api('./api/ai3d/views', {
      method: 'POST',
      body: JSON.stringify({ name, dataUrl: state.viewsDataUrl }),
    });
    const viewsRel = saved.saved.rel;
    const r = await api('./api/ai3d/publish', {
      method: 'POST',
      body: JSON.stringify({
        name,
        title: name + ' · 云端 AI 整体生成（Seed3D）',
        glbRel: 'output/ai/' + name + '.glb',
        viewsRel,
        stats: state.stats || '',
        credits: state.credits || '',
        doPush: true,
      }),
    });
    const res = r.result || {};
    $('ai3dPublishStatus').innerHTML =
      '已更新 README 并推送提交 <b>' + escapeHtml(res.commit || '') + '</b>。' +
      '<a href="' + escapeHtml(res.pages || 'https://chenqiwei123.github.io/image-to-glb') +
      '" target="_blank" rel="noopener">打开 GitHub Pages</a>';
    toast('已推送 README 与效果图');
  } catch (e) {
    $('ai3dPublishStatus').textContent = '发布失败：' + e.message;
    toast('发布失败：' + e.message, 'error');
  } finally {
    $('ai3dPublishBtn').disabled = false;
  }
}

/* ---------------- 事件绑定 ---------------- */
function bindEvents() {
  $('ai3dPickBtn').addEventListener('click', () => $('ai3dFile').click());
  $('ai3dFile').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const dataUrl = await readFileAsDataUrl(file);
    setImage(dataUrl, file.name);
  });
  $('ai3dUseCurrentBtn').addEventListener('click', async () => {
    try {
      const cur = await extractCurrentImage();
      if (!cur) { toast('主界面还没有可提取的图片，请先在 01 区载入'); return; }
      setImage(cur.dataUrl, cur.name);
      toast('已取主界面当前图');
    } catch (e) {
      toast('提取当前图失败：' + e.message, 'error');
    }
  });
  $('ai3dGenBtn').addEventListener('click', startGenerate);
  $('ai3dCancelBtn').addEventListener('click', cancelPolling);
  const rb = $('ai3dRefreshBtn');
  if (rb) rb.addEventListener('click', () => refreshNow());
  $('ai3dConfirmBtn').addEventListener('click', confirmCredit);
  $('ai3dRejectBtn').addEventListener('click', cancelPolling);
  $('ai3dRetryBtn').addEventListener('click', retryAfterRecharge);
  $('ai3dViewsBtn').addEventListener('click', () => {
    generateViews().catch((e) => {
      $('ai3dPublishStatus').textContent = '四视图渲染失败：' + e.message;
    });
  });
  $('ai3dPublishBtn').addEventListener('click', publishToReadme);

  // 切回标签 / 窗口重新聚焦时立即刷新一次，避免后台定时器被节流后界面不更新
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onVisibleOrFocus();
  });
  window.addEventListener('focus', onVisibleOrFocus);
}

function init() {
  if (!$('ai3dCard')) return;
  bindEvents();
  detectBridge();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

// 调试 / 自动化钩子：主世界可调用 window.__ai3d.refresh(jobId?) 立即拉取并渲染
window.__ai3d = {
  refresh: (jid) => refreshNow(jid),
  getJobId: () => state.jobId,
  getState: () => ({ jobId: state.jobId, online: state.online, imageName: state.imageName }),
};
