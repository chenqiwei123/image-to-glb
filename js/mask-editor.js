/**
 * 蒙版编辑器（主体 3D 模式）
 *
 * AI 自动抠图后，允许人工修正蒙版：
 *   - 「保留 / 新增」画笔：把误删的主体区域补回来（蒙版置白）
 *   - 「删除 / 擦除」画笔：把误留的背景区域去掉（蒙版置黑）
 *   - 撤销、重置为 AI 结果、应用并重新生成
 *
 * 蒙版内部以 maskW × maskH 的灰度画布为唯一数据源（白=保留，黑=删除），
 * 显示时把“将被删除”的区域叠一层红色半透明，原色区域即保留主体。
 * 应用时读回 Float32Array(0..1)，交给 buildSubjectGroup 的 alphaAt 采样。
 */

export class MaskEditor {
  constructor(refs) {
    this.card = refs.card;
    this.view = refs.canvas;
    this.stage = refs.stage;
    this.toolSeg = refs.toolSeg;
    this.brush = refs.brush;
    this.brushVal = refs.brushVal;
    this.undoBtn = refs.undoBtn;
    this.resetBtn = refs.resetBtn;
    this.applyBtn = refs.applyBtn;
    this.statusEl = refs.statusEl;
    this.loadingEl = refs.loadingEl;

    this.img = null;
    this.W = 0;
    this.H = 0;
    this.base = null;      // AI 原始蒙版（重置用）
    this.undo = [];
    this.tool = 'keep';
    this.brushCss = parseFloat(this.brush.value) || 26;
    this.painting = false;
    this.last = null;
    this._raf = 0;

    this._bind();
  }

  _bind() {
    // 工具切换
    this.toolSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tool]');
      if (!btn) return;
      this.tool = btn.dataset.tool;
      [...this.toolSeg.children].forEach((b) => b.classList.toggle('on', b === btn));
    });

    // 笔刷大小（单位：显示像素半径，绘制时按画布缩放换算成蒙版像素）
    this.brush.addEventListener('input', () => {
      this.brushCss = parseFloat(this.brush.value);
      this.brushVal.textContent = String(Math.round(this.brushCss));
    });
    this.brushVal.textContent = String(Math.round(this.brushCss));

    this.undoBtn.addEventListener('click', () => this.undo());
    this.resetBtn.addEventListener('click', () => this.resetToAI());
    this.applyBtn.addEventListener('click', () => this.apply());

    // 指针绘制（Pointer Events 同时覆盖鼠标 / 触屏 / 手写笔）
    this.view.addEventListener('pointerdown', (e) => this._onDown(e));
    this.view.addEventListener('pointermove', (e) => this._onMove(e));
    window.addEventListener('pointerup', () => this._onUp());
    this.view.addEventListener('pointercancel', () => this._onUp());
    this.view.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  setVisible(on) {
    this.card.hidden = !on;
  }

  setLoading(on, text = '正在生成蒙版…') {
    this.loadingEl.hidden = !on;
    if (text) this.loadingEl.textContent = text;
  }

  setStatus(text) {
    if (this.statusEl) this.statusEl.textContent = text || '';
  }

  /** 载入一张图和它的 AI 蒙版，初始化编辑画布 */
  setMask(img, mask) {
    this.img = img;
    this.W = mask.width;
    this.H = mask.height;
    this.base = Float32Array.from(mask.data);
    this.undo = [];

    this.view.width = this.W;
    this.view.height = this.H;

    this.dataCv = document.createElement('canvas');
    this.dataCv.width = this.W;
    this.dataCv.height = this.H;
    this.dctx = this.dataCv.getContext('2d', { willReadFrequently: true });

    this.overlayCv = document.createElement('canvas');
    this.overlayCv.width = this.W;
    this.overlayCv.height = this.H;
    this.octx = this.overlayCv.getContext('2d');

    this._loadArray(this.base);
    this.setLoading(false);
    this._render();
    this.setStatus('');
  }

  /** 新图片 / 切换图片时清空 */
  reset() {
    this.img = null;
    this.W = this.H = 0;
    this.base = null;
    this.undo = [];
    this.painting = false;
    this.setLoading(false);
    this.setVisible(false);
  }

  _loadArray(arr) {
    const imgData = this.dctx.createImageData(this.W, this.H);
    const d = imgData.data;
    for (let i = 0; i < this.W * this.H; i++) {
      const v = Math.max(0, Math.min(255, Math.round(arr[i] * 255)));
      const j = i * 4;
      d[j] = v; d[j + 1] = v; d[j + 2] = v; d[j + 3] = 255;
    }
    this.dctx.putImageData(imgData, 0, 0);
  }

  _pushUndo() {
    if (!this.dctx) return;
    this.undo.push(this.dctx.getImageData(0, 0, this.W, this.H));
    if (this.undo.length > 20) this.undo.shift();
  }

  undo() {
    if (!this.undo.length) {
      this.setStatus('没有可撤销的操作');
      return;
    }
    const snap = this.undo.pop();
    this.dctx.putImageData(snap, 0, 0);
    this._render();
    this.setStatus('已撤销上一步');
  }

  resetToAI() {
    if (!this.base) return;
    this._pushUndo();
    this._loadArray(this.base);
    this._render();
    this.setStatus('已恢复为 AI 自动蒙版（可继续涂抹）');
  }

  /** 读回当前蒙版，交给外部重新生成 */
  apply() {
    if (!this.dctx) {
      this.setStatus('蒙版还没准备好');
      return;
    }
    const imgData = this.dctx.getImageData(0, 0, this.W, this.H);
    const d = imgData.data;
    const data = new Float32Array(this.W * this.H);
    for (let i = 0; i < this.W * this.H; i++) data[i] = d[i * 4] / 255;
    const mask = { data, width: this.W, height: this.H };
    this.setStatus('蒙版已应用，正在重新生成…');
    if (typeof this.onApply === 'function') this.onApply(mask);
  }

  /* ---------------- 指针绘制 ---------------- */

  _toMaskPos(e) {
    const rect = this.view.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * this.W;
    const y = ((e.clientY - rect.top) / rect.height) * this.H;
    const scale = this.W / Math.max(1, rect.width);
    return { x, y, r: Math.max(2, this.brushCss * scale) };
  }

  _onDown(e) {
    if (!this.dctx) return;
    e.preventDefault();
    try { this.view.setPointerCapture(e.pointerId); } catch (_) {}
    this._pushUndo();
    this.painting = true;
    const p = this._toMaskPos(e);
    this.last = { x: p.x, y: p.y };
    this._stamp(p.x, p.y, p.r);
    this._scheduleRender();
  }

  _onMove(e) {
    if (!this.painting || !this.dctx) return;
    e.preventDefault();
    const p = this._toMaskPos(e);
    const x0 = this.last.x, y0 = this.last.y;
    const dx = p.x - x0, dy = p.y - y0;
    const dist = Math.hypot(dx, dy);
    const step = Math.max(1, p.r * 0.22);
    const n = Math.max(1, Math.ceil(dist / step));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      this._stamp(x0 + dx * t, y0 + dy * t, p.r);
    }
    this.last = { x: p.x, y: p.y };
    this._scheduleRender();
  }

  _onUp() {
    if (!this.painting) return;
    this.painting = false;
    this.last = null;
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
    this._render();
  }

  _stamp(x, y, r) {
    const c = this.dctx;
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    if (this.tool === 'keep') {
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.65, 'rgba(255,255,255,0.95)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
    } else {
      g.addColorStop(0, 'rgba(0,0,0,1)');
      g.addColorStop(0.65, 'rgba(0,0,0,0.95)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
    }
    c.fillStyle = g;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  }

  _scheduleRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._render();
    });
  }

  /* ---------------- 显示合成 ---------------- */

  _render() {
    if (!this.img || !this.dctx) return;
    const v = this.view.getContext('2d');
    v.clearRect(0, 0, this.W, this.H);
    v.drawImage(this.img, 0, 0, this.W, this.H);

    // 由灰度蒙版生成“删除区”红色叠层
    const src = this.dctx.getImageData(0, 0, this.W, this.H).data;
    const ov = this.octx.createImageData(this.W, this.H);
    const od = ov.data;
    for (let i = 0; i < this.W * this.H; i++) {
      const keep = src[i * 4] / 255;          // 1=保留 0=删除
      const alpha = Math.round((1 - keep) * 150);
      const j = i * 4;
      od[j] = 255; od[j + 1] = 74; od[j + 2] = 74; od[j + 3] = alpha;
    }
    this.octx.putImageData(ov, 0, 0);
    v.drawImage(this.overlayCv, 0, 0);
  }
}
