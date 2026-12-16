/**
 * 建筑主体框选编辑器（建筑推断模式）
 *
 * 建筑推断默认自动找“最高的那片琉璃瓦屋顶”的主楼。当画面里是一组建筑群
 * （主楼 + 配楼 + 亭子 + 游廊 + 喷泉），或只想推断其中某一栋时，用户可以
 * 在图上拖出一个矩形框，明确指定“这一栋就是要建模的正立面”。
 *
 * 框内区域会作为：
 *   1) 正立面贴图（cropFacade 按框裁剪，框外的其他建筑 / 背景不进入模型）；
 *   2) 立面浮雕采样窗口；
 *   3) 侧 / 背 / 顶参数化推断的面阔基准。
 *
 * 内部坐标统一使用“采样像素”（state.pixelW × state.pixelH，约 1024 系），
 * 与 detectHall / cropFacade / makeArchRelief 完全一致；显示时由 CSS 缩放，
 * 指针坐标按 getBoundingClientRect 换算回采样像素。
 *
 * 交互：空白处拖出新框；框内拖动移动；8 个手柄缩放；点“应用并重新推断”生效。
 * “恢复自动识别”把控制权交回 detectHall。
 */

export class RoiEditor {
  constructor(refs) {
    this.card = refs.card;
    this.view = refs.canvas;
    this.stage = refs.stage;
    this.applyBtn = refs.applyBtn;
    this.autoBtn = refs.autoBtn;
    this.statusEl = refs.statusEl;
    this.loadingEl = refs.loadingEl;

    this.img = null;
    this.W = 0;
    this.H = 0;
    this.rect = null;      // 当前框（采样坐标）
    this.autoRect = null;  // 自动检测给出的建议框
    this.dirty = false;    // 用户正在编辑、尚未应用
    this.applied = false;  // 已应用过手动框
    this.mode = 'idle';    // idle | draw | move | resize
    this.handle = null;
    this.start = null;
    this.startRect = null;
    this._raf = 0;

    this._bind();
  }

  _bind() {
    this.applyBtn.addEventListener('click', () => this.apply());
    this.autoBtn.addEventListener('click', () => this.auto());

    this.view.addEventListener('pointerdown', (e) => this._onDown(e));
    this.view.addEventListener('pointermove', (e) => this._onMove(e));
    window.addEventListener('pointerup', () => this._onUp());
    this.view.addEventListener('pointercancel', () => this._onUp());
    this.view.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  setVisible(on) {
    this.card.hidden = !on;
  }

  setLoading(on, text = '正在识别主体…') {
    if (!this.loadingEl) return;
    this.loadingEl.hidden = !on;
    if (text) this.loadingEl.textContent = text;
  }

  setStatus(text) {
    if (this.statusEl) this.statusEl.textContent = text || '';
  }

  /** 载入一张新图的底图（采样尺寸），清空所有框 */
  setImage(img, W, H) {
    this.img = img;
    this.W = W;
    this.H = H;
    this.view.width = W;
    this.view.height = H;
    this.rect = null;
    this.autoRect = null;
    this.dirty = false;
    this.applied = false;
    this.mode = 'idle';
    this._render();
  }

  /** 自动检测结果映射出的建议框（虚线；用户未手动操作时才显示） */
  setAutoRect(rect) {
    this.autoRect = rect;
    if (!this.dirty && !this.applied) {
      this.rect = rect;
      this._render();
    }
  }

  /** 外部应用后回显手动框 */
  setRoi(rect) {
    this.applied = true;
    this.dirty = false;
    this.rect = rect;
    this.autoRect = rect;
    this._render();
  }

  reset() {
    this.img = null;
    this.W = this.H = 0;
    this.rect = null;
    this.autoRect = null;
    this.dirty = false;
    this.applied = false;
    this.mode = 'idle';
    this.handle = null;
    this.setLoading(false);
    this.setVisible(false);
  }

  /* ---------------- 坐标 / 命中 ---------------- */

  _toPos(e) {
    const r = this.view.getBoundingClientRect();
    const x = ((e.clientX - r.left) / Math.max(1, r.width)) * this.W;
    const y = ((e.clientY - r.top) / Math.max(1, r.height)) * this.H;
    return {
      x: Math.max(0, Math.min(this.W, x)),
      y: Math.max(0, Math.min(this.H, y)),
    };
  }

  _dispScale() {
    const r = this.view.getBoundingClientRect();
    return this.W / Math.max(1, r.width);
  }

  _handles() {
    const r = this.rect;
    if (!r) return [];
    return [
      { name: 'nw', x: r.x, y: r.y },
      { name: 'n', x: r.x + r.w / 2, y: r.y },
      { name: 'ne', x: r.x + r.w, y: r.y },
      { name: 'e', x: r.x + r.w, y: r.y + r.h / 2 },
      { name: 'se', x: r.x + r.w, y: r.y + r.h },
      { name: 's', x: r.x + r.w / 2, y: r.y + r.h },
      { name: 'sw', x: r.x, y: r.y + r.h },
      { name: 'w', x: r.x, y: r.y + r.h / 2 },
    ];
  }

  _hitHandle(p) {
    if (!this.rect) return null;
    const tol = 13 * this._dispScale();
    for (const h of this._handles()) {
      if (Math.hypot(p.x - h.x, p.y - h.y) <= tol) return h.name;
    }
    return null;
  }

  _inside(p) {
    const r = this.rect;
    return !!r && p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
  }

  _norm(a, b) {
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.abs(a.x - b.x),
      h: Math.abs(a.y - b.y),
    };
  }

  /* ---------------- 指针交互 ---------------- */

  _onDown(e) {
    if (!this.img) return;
    e.preventDefault();
    try { this.view.setPointerCapture(e.pointerId); } catch (_) {}
    const p = this._toPos(e);
    const h = this._hitHandle(p);
    if (h) {
      this.mode = 'resize';
      this.handle = h;
      this.start = p;
      this.startRect = { ...this.rect };
    } else if (this._inside(p)) {
      this.mode = 'move';
      this.start = p;
      this.startRect = { ...this.rect };
    } else {
      this.mode = 'draw';
      this.start = p;
      this.rect = { x: p.x, y: p.y, w: 0, h: 0 };
      this.dirty = true;
      this.applied = false;
    }
    this._render();
  }

  _onMove(e) {
    if (this.mode === 'idle' || !this.img) return;
    e.preventDefault();
    const p = this._toPos(e);
    const s = this.start;
    const r0 = this.startRect;

    if (this.mode === 'draw') {
      this.rect = this._norm(s, p);
    } else if (this.mode === 'move') {
      let nx = r0.x + (p.x - s.x);
      let ny = r0.y + (p.y - s.y);
      nx = Math.max(0, Math.min(this.W - r0.w, nx));
      ny = Math.max(0, Math.min(this.H - r0.h, ny));
      this.rect = { ...r0, x: nx, y: ny };
    } else if (this.mode === 'resize') {
      let { x, y, w, h } = r0;
      const min = 24;
      if (this.handle.includes('w')) {
        const nx = Math.min(p.x, x + w - min);
        w = x + w - nx;
        x = nx;
      }
      if (this.handle.includes('e')) w = Math.max(min, Math.min(this.W - x, p.x - x));
      if (this.handle.includes('n')) {
        const ny = Math.min(p.y, y + h - min);
        h = y + h - ny;
        y = ny;
      }
      if (this.handle.includes('s')) h = Math.max(min, Math.min(this.H - y, p.y - y));
      this.rect = { x, y, w, h };
    }
    this.dirty = true;
    this._scheduleRender();
  }

  _onUp() {
    if (this.mode === 'draw' && this.rect && (this.rect.w < 24 || this.rect.h < 24)) {
      this.rect = this.autoRect ? { ...this.autoRect } : null;
      this.dirty = false;
    }
    this.mode = 'idle';
    this.handle = null;
    this.start = null;
    this.startRect = null;
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
    this._render();
  }

  _scheduleRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._render();
    });
  }

  /* ---------------- 应用 / 恢复 ---------------- */

  apply() {
    if (!this.rect || this.rect.w < 24 || this.rect.h < 24) {
      this.setStatus('请先在图上拖出一个完整的主体框');
      return;
    }
    const r = {
      x: Math.round(this.rect.x),
      y: Math.round(this.rect.y),
      w: Math.round(this.rect.w),
      h: Math.round(this.rect.h),
    };
    this.applied = true;
    this.dirty = false;
    this.rect = r;
    this.autoRect = r;
    this._render();
    this.setStatus(`已选主体 ${r.w}×${r.h}（采样像素），正在重新推断侧 / 背 / 顶…`);
    if (typeof this.onApply === 'function') this.onApply(r);
  }

  auto() {
    this.applied = false;
    this.dirty = false;
    if (this.autoRect) this.rect = { ...this.autoRect };
    this._render();
    this.setStatus('已恢复为自动识别最高屋顶的主楼');
    if (typeof this.onAuto === 'function') this.onAuto();
  }

  /* ---------------- 绘制 ---------------- */

  _render() {
    if (!this.img) return;
    const v = this.view.getContext('2d');
    const W = this.W;
    const H = this.H;
    v.clearRect(0, 0, W, H);
    v.drawImage(this.img, 0, 0, W, H);

    const r = this.rect;
    if (!r) return;
    const s = this._dispScale();

    // 框外压暗，突出“只建模框内这一栋”
    v.fillStyle = 'rgba(6,10,16,.46)';
    v.fillRect(0, 0, W, r.y);
    v.fillRect(0, r.y + r.h, W, H - (r.y + r.h));
    v.fillRect(0, r.y, r.x, r.h);
    v.fillRect(r.x + r.w, r.y, W - (r.x + r.w), r.h);

    // 自动建议 = 白色虚线；手动 / 待应用 = 青色实线
    const isAuto = !this.dirty && !this.applied;
    v.lineWidth = 2 * s;
    v.strokeStyle = isAuto ? 'rgba(255,255,255,.92)' : '#46d6ff';
    v.setLineDash(isAuto ? [7 * s, 5 * s] : []);
    v.strokeRect(r.x, r.y, r.w, r.h);
    v.setLineDash([]);

    // 8 个手柄
    const hs = 7 * s;
    for (const h of this._handles()) {
      v.fillStyle = '#ffffff';
      v.strokeStyle = '#1f8fb8';
      v.lineWidth = 1.5 * s;
      v.beginPath();
      v.rect(h.x - hs / 2, h.y - hs / 2, hs, hs);
      v.fill();
      v.stroke();
    }

    // 尺寸标签
    const label = `${Math.round(r.w)} × ${Math.round(r.h)}`;
    v.font = `${12 * s}px "PingFang SC","Microsoft YaHei",system-ui,sans-serif`;
    const tw = v.measureText(label).width;
    const ly = Math.max(15 * s, r.y - 7 * s);
    v.fillStyle = 'rgba(10,16,24,.85)';
    v.fillRect(r.x, ly - 11 * s, tw + 12 * s, 16 * s);
    v.fillStyle = '#dff6ff';
    v.textBaseline = 'middle';
    v.fillText(label, r.x + 6 * s, ly - 3 * s);
  }
}
