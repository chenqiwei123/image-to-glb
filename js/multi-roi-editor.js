/**
 * multi-roi-editor.js —— 院落重建 · 多主体框选编辑器
 * ------------------------------------------------------------------
 * 与单框 RoiEditor（一栋建筑）不同，这里在同一张全景图上管理【多个主体框】：
 *   - 自动识别 / 标准模板一次填入主楼、双亭、双廊、喷泉等多个框；
 *   - 空白处按住拖框 = 新增一个主体（按框形自动猜类型，可在列表改）；
 *   - 点框选中后可拖动移动、拖 8 个手柄缩放；
 *   - 列表里可改类型（楼阁 / 攒尖亭 / 游廊 / 喷泉）、勾选保留、删除；
 *   - 「应用并重建院落」把当前主体（采样像素框 + 类型 + 保留状态）交给
 *     courtyard-core 转成裁剪框与 3D 布局，再重建多栋独立院落。
 *
 * 坐标统一用“采样像素”（state.pixelW × state.pixelH，约 1024 系），
 * 与 RoiEditor / detectHall / cropFacade 完全一致；显示由 CSS 缩放，
 * 指针坐标按 getBoundingClientRect 换算回采样像素。
 */

export const COURTYARD_TYPE_META = {
  hall: { label: '楼阁/主楼', color: '#ff5a4e' },
  pavilion: { label: '攒尖亭', color: '#ffc53d' },
  corridor: { label: '游廊', color: '#ff9f2e' },
  fountain: { label: '喷泉', color: '#46d6ff' },
};

let _seq = 1;
const nextId = () => `m${_seq++}`;

/** 按拖出框的宽高比猜主体类型（长条→游廊，近方→攒尖亭，其余→楼阁） */
function inferTypeByRect(r) {
  if (!r) return 'hall';
  const ar = r.w / Math.max(1, r.h);
  if (ar >= 1.7) return 'corridor';
  if (ar >= 0.72 && ar <= 1.45) return 'pavilion';
  return 'hall';
}

export class MultiRoiEditor {
  constructor(refs) {
    this.canvas = refs.canvas;
    this.listEl = refs.list;
    this.autoBtn = refs.autoBtn;
    this.addBtn = refs.addBtn;
    this.clearBtn = refs.clearBtn;
    this.applyBtn = refs.applyBtn;
    this.statusEl = refs.statusEl;
    this.loadingEl = refs.loadingEl;

    this.img = null;
    this.W = 0;
    this.H = 0;
    this.items = []; // {id,type,name,rect:{x,y,w,h},enabled,facade?}
    this.selectedId = null;
    this.mode = 'idle'; // idle | draw | move | resize
    this.handle = null;
    this.start = null;
    this.startRect = null;
    this.startId = null;
    this._raf = 0;

    this._bind();
  }

  _bind() {
    this.canvas.addEventListener('pointerdown', (e) => this._onDown(e));
    this.canvas.addEventListener('pointermove', (e) => this._onMove(e));
    window.addEventListener('pointerup', () => this._onUp());
    this.canvas.addEventListener('pointercancel', () => this._onUp());
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    if (this.autoBtn) this.autoBtn.addEventListener('click', () => this.auto());
    if (this.clearBtn) this.clearBtn.addEventListener('click', () => this.clearAll());
    if (this.applyBtn) this.applyBtn.addEventListener('click', () => this.apply());
    if (this.addBtn) {
      this.addBtn.addEventListener('click', () => {
        this.setStatus('在图上空白处按住拖出一个新主体框，松手后在下方列表选类型');
        this.canvas.style.cursor = 'crosshair';
      });
    }

    if (this.listEl) {
      this.listEl.addEventListener('change', (e) => {
        const row = e.target.closest('.mroi-item');
        if (!row) return;
        const item = this.items.find((it) => it.id === row.dataset.id);
        if (!item) return;
        if (e.target.classList.contains('mroi-type')) {
          item.type = e.target.value;
          item.name = COURTYARD_TYPE_META[item.type].label;
          this._render();
        } else if (e.target.classList.contains('mroi-keep-input')) {
          item.enabled = e.target.checked;
          this._render();
        }
      });
      this.listEl.addEventListener('click', (e) => {
        const del = e.target.closest('.mroi-del');
        if (del) {
          this._remove(del.closest('.mroi-item').dataset.id);
          return;
        }
        const row = e.target.closest('.mroi-item');
        if (row) {
          this.selectedId = row.dataset.id;
          this._render();
        }
      });
    }
  }

  setVisible(on) {
    const box = this.canvas && this.canvas.closest('#multiRoiBox');
    if (box) box.hidden = !on;
  }

  setLoading(on, text) {
    if (!this.loadingEl) return;
    this.loadingEl.hidden = !on;
    if (text) this.loadingEl.textContent = text;
  }

  setStatus(t) {
    if (this.statusEl) this.statusEl.textContent = t || '';
  }

  setImage(img, W, H) {
    this.img = img;
    this.W = W;
    this.H = H;
    this.canvas.width = W;
    this.canvas.height = H;
    this._render();
  }

  /** 外部（自动识别 / 标准模板）载入主体 */
  setItems(items) {
    this.items = (items || []).map((it) => ({
      id: it.id || nextId(),
      type: it.type || 'hall',
      name: it.name || '',
      rect: { ...it.rect },
      enabled: it.enabled !== false,
      facade: it.facade ? { ...it.facade } : undefined,
    }));
    this.selectedId = this.items[0] ? this.items[0].id : null;
    this._renderList();
    this._render();
  }

  getItems() {
    return this.items.map((it) => ({
      id: it.id,
      type: it.type,
      name: it.name,
      rect: { ...it.rect },
      enabled: it.enabled,
      facade: it.facade ? { ...it.facade } : undefined,
    }));
  }

  clearAll() {
    this.items = [];
    this.selectedId = null;
    this._renderList();
    this._render();
    this.setStatus('已清空，可在图上拖框新增主体');
  }

  reset() {
    this.img = null;
    this.W = this.H = 0;
    this.items = [];
    this.selectedId = null;
    this.mode = 'idle';
    this._renderList();
    this.setVisible(false);
  }

  auto() {
    if (typeof this.onAuto === 'function') this.onAuto();
  }

  apply() {
    const enabled = this.items.filter(
      (it) => it.enabled && it.rect && it.rect.w >= 12 && it.rect.h >= 12
    );
    if (!enabled.length) {
      this.setStatus('请至少保留一个有效主体（点「自动识别」，或在图上拖框新增）');
      return;
    }
    this.setStatus(`已应用 ${enabled.length} 个主体，正在重建院落…`);
    if (typeof this.onApply === 'function') this.onApply(this.getItems());
  }

  /* ---------------- 坐标 / 命中 ---------------- */

  _toPos(e) {
    const r = this.canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(this.W, ((e.clientX - r.left) / Math.max(1, r.width)) * this.W)),
      y: Math.max(0, Math.min(this.H, ((e.clientY - r.top) / Math.max(1, r.height)) * this.H)),
    };
  }

  _dispScale() {
    const r = this.canvas.getBoundingClientRect();
    return this.W / Math.max(1, r.width);
  }

  _handles(item) {
    const r = item.rect;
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
    const item = this.items.find((it) => it.id === this.selectedId);
    if (!item || !item.enabled) return null;
    const tol = 13 * this._dispScale();
    for (const h of this._handles(item)) {
      if (Math.hypot(p.x - h.x, p.y - h.y) <= tol) return h.name;
    }
    return null;
  }

  _hitItem(p) {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      const r = it.rect;
      if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return it;
    }
    return null;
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
    try { this.canvas.setPointerCapture(e.pointerId); } catch (_) {}
    const p = this._toPos(e);

    const h = this._hitHandle(p);
    if (h) {
      this.mode = 'resize';
      this.handle = h;
      this.start = p;
      const it = this.items.find((x) => x.id === this.selectedId);
      this.startRect = { ...it.rect };
      this.startId = it.id;
      return;
    }

    const hit = this._hitItem(p);
    if (hit) {
      this.selectedId = hit.id;
      this.mode = 'move';
      this.start = p;
      this.startRect = { ...hit.rect };
      this.startId = hit.id;
      this._renderList();
      this._render();
      return;
    }

    // 空白处：开始拖新框
    this.mode = 'draw';
    this.start = p;
    this.startRect = { x: p.x, y: p.y, w: 0, h: 0 };
    this.startId = null;
    this._render();
  }

  _onMove(e) {
    if (this.mode === 'idle' || !this.img) return;
    e.preventDefault();
    const p = this._toPos(e);
    const s = this.start;
    const r0 = this.startRect;

    if (this.mode === 'draw') {
      this.startRect = this._norm(s, p);
    } else if (this.mode === 'move') {
      const it = this.items.find((x) => x.id === this.startId);
      if (!it) return;
      let nx = r0.x + (p.x - s.x);
      let ny = r0.y + (p.y - s.y);
      nx = Math.max(0, Math.min(this.W - r0.w, nx));
      ny = Math.max(0, Math.min(this.H - r0.h, ny));
      it.rect = { ...r0, x: nx, y: ny };
    } else if (this.mode === 'resize') {
      const it = this.items.find((x) => x.id === this.startId);
      if (!it) return;
      let { x, y, w, h } = r0;
      const min = 20;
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
      it.rect = { x, y, w, h };
    }
    this._scheduleRender();
  }

  _onUp() {
    if (this.mode === 'draw' && this.startRect && this.startRect.w >= 24 && this.startRect.h >= 24) {
      const rect = { ...this.startRect };
      const type = inferTypeByRect(rect);
      const item = {
        id: nextId(),
        type,
        name: COURTYARD_TYPE_META[type].label,
        rect,
        enabled: true,
      };
      this.items.push(item);
      this.selectedId = item.id;
      this._renderList();
      this.setStatus(`已新增「${COURTYARD_TYPE_META[type].label}」，可在下方列表改类型 / 保留 / 删除`);
    }
    this.mode = 'idle';
    this.handle = null;
    this.start = null;
    this.startRect = null;
    this.startId = null;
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

  _remove(id) {
    this.items = this.items.filter((it) => it.id !== id);
    if (this.selectedId === id) {
      this.selectedId = this.items[0] ? this.items[0].id : null;
    }
    this._renderList();
    this._render();
  }

  /* ---------------- 绘制 ---------------- */

  _render() {
    if (!this.img) return;
    const v = this.canvas.getContext('2d');
    const W = this.W;
    const H = this.H;
    const s = this._dispScale();
    v.clearRect(0, 0, W, H);
    v.drawImage(this.img, 0, 0, W, H);

    // 被删除（取消保留）的框压暗
    for (const it of this.items) {
      if (it.enabled) continue;
      const r = it.rect;
      v.fillStyle = 'rgba(6,10,16,.52)';
      v.fillRect(r.x, r.y, r.w, r.h);
    }

    for (const it of this.items) {
      const r = it.rect;
      const meta = COURTYARD_TYPE_META[it.type] || COURTYARD_TYPE_META.hall;
      const selected = it.id === this.selectedId;
      v.lineWidth = (selected ? 2.6 : 2) * s;
      v.strokeStyle = it.enabled ? meta.color : 'rgba(150,160,175,.7)';
      v.setLineDash(it.enabled ? [] : [6 * s, 5 * s]);
      v.strokeRect(r.x, r.y, r.w, r.h);
      v.setLineDash([]);

      const label = `${this.items.indexOf(it) + 1}·${meta.label}${it.enabled ? '' : '（已删）'}`;
      v.font = `${12 * s}px "PingFang SC","Microsoft YaHei",system-ui,sans-serif`;
      const tw = v.measureText(label).width;
      const ly = Math.max(15 * s, r.y - 7 * s);
      v.fillStyle = it.enabled ? meta.color : 'rgba(90,100,115,.9)';
      v.fillRect(r.x, ly - 11 * s, tw + 12 * s, 16 * s);
      v.fillStyle = '#0b0f16';
      v.textBaseline = 'middle';
      v.fillText(label, r.x + 6 * s, ly - 3 * s);

      if (selected && it.enabled) {
        const hs = 7 * s;
        for (const h of this._handles(it)) {
          v.fillStyle = '#ffffff';
          v.strokeStyle = meta.color;
          v.lineWidth = 1.5 * s;
          v.beginPath();
          v.rect(h.x - hs / 2, h.y - hs / 2, hs, hs);
          v.fill();
          v.stroke();
        }
      }
    }

    if (this.mode === 'draw' && this.startRect) {
      const r = this.startRect;
      v.lineWidth = 2 * s;
      v.strokeStyle = '#46d6ff';
      v.setLineDash([7 * s, 5 * s]);
      v.strokeRect(r.x, r.y, r.w, r.h);
      v.setLineDash([]);
    }
  }

  _renderList() {
    if (!this.listEl) return;
    if (!this.items.length) {
      this.listEl.innerHTML =
        '<p class="mroi-empty">还没有主体：点「自动识别主体」，或在图上空白处拖框新增。</p>';
      return;
    }
    this.listEl.innerHTML = this.items
      .map((it, idx) => {
        const meta = COURTYARD_TYPE_META[it.type] || COURTYARD_TYPE_META.hall;
        const sel = it.id === this.selectedId ? ' selected' : '';
        return `<div class="mroi-item${sel}" data-id="${it.id}">
          <span class="mroi-dot" style="background:${meta.color}"></span>
          <span class="mroi-idx">${idx + 1}</span>
          <select class="mroi-type" aria-label="主体类型">
            <option value="hall"${it.type === 'hall' ? ' selected' : ''}>楼阁/主楼</option>
            <option value="pavilion"${it.type === 'pavilion' ? ' selected' : ''}>攒尖亭</option>
            <option value="corridor"${it.type === 'corridor' ? ' selected' : ''}>游廊</option>
            <option value="fountain"${it.type === 'fountain' ? ' selected' : ''}>喷泉</option>
          </select>
          <label class="mroi-keep"><input type="checkbox" class="mroi-keep-input"${it.enabled ? ' checked' : ''}>保留</label>
          <button type="button" class="mroi-del" title="删除该主体">×</button>
        </div>`;
      })
      .join('');
  }
}
