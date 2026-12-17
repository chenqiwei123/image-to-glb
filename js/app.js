import * as THREE from '../vendor/three.module.js';
import { Viewer } from './viewer.js?v=28';
import { GLTFExporter } from '../vendor/exporters/GLTFExporter.js';
import {
  DEFAULTS,
  gridFor,
  makeLuminanceSampler,
  makeDepthSampler,
  buildHeightField,
  buildReliefGroup,
  buildSubjectGroup,
} from './relief-core.js?v=28';
import { estimateDepth } from './depth-ai.js';
import { segmentSubject, maskFromDepth, makeMaskSampler } from './subject.js?v=29';
import { MaskEditor } from './mask-editor.js?v=1';
import { RoiEditor } from './roi-editor.js?v=1';
import { detectHall, cropFacade, buildArchGroup } from './arch-core.js?v=35';
import { buildCourtyardGroup, detectCourtyardSubjects, courtyardSubjectsFromRects } from './courtyard-core.js?v=4';
import { MultiRoiEditor } from './multi-roi-editor.js?v=1';

/* ---------------- state ---------------- */
const params = {
  ...DEFAULTS,
  mode: 'arch',
  archType: 'auto',
  archRoof: 0.2,
  archEave: 0.06,
  archDepth: 0.55,
  archFlare: 0.028,
  archRelief: 0.014,
};

const state = {
  img: null,
  imgName: 'model',
  imgW: 0,
  imgH: 0,
  pixels: null,
  depthMap: null,
  mask: null,
  aiMask: null,
  det: null,
  facadeCanvas: null,
  archRoi: null, // 建筑推断手动框选的主体（采样像素坐标）；null=自动检测
  group: null,
  building: false,
};

const $ = (id) => document.getElementById(id);

const els = {
  host: $('canvasHost'),
  dropzone: $('dropzone'),
  thumb: $('thumb'),
  fileInput: $('fileInput'),
  fileName: $('fileName'),
  fileRes: $('fileRes'),
  pickBtn: $('pickBtn'),
  demoBtn: $('demoBtn'),
  exportBtn: $('exportBtn'),
  snapshotBtn: $('snapshotBtn'),
  viewsBtn: $('viewsBtn'),
  resetViewBtn: $('resetViewBtn'),
  previewCanvas: $('previewCanvas'),
  previewEmpty: $('previewEmpty'),
  exportInfo: $('exportInfo'),
  statVerts: $('statVerts'),
  statTris: $('statTris'),
  statSize: $('statSize'),
  statState: $('statState'),
  modelChip: $('modelChip'),
  busyChip: $('busyChip'),
  busyText: $('busyText'),
  stageDrop: $('stageDrop'),
  toast: $('toast'),
  sourceSeg: $('sourceSeg'),
  sourceHint: $('sourceHint'),
  modeSeg: $('modeSeg'),
  modeHint: $('modeHint'),
};

const viewer = new Viewer(els.host);

/* ---------------- 蒙版编辑器（主体 3D 手动修正） ---------------- */
const maskEditor = new MaskEditor({
  card: $('maskCard'),
  canvas: $('maskCanvas'),
  stage: $('maskStage'),
  toolSeg: $('maskToolSeg'),
  brush: $('maskBrush'),
  brushVal: $('maskBrushVal'),
  undoBtn: $('maskUndoBtn'),
  resetBtn: $('maskResetBtn'),
  applyBtn: $('maskApplyBtn'),
  statusEl: $('maskStatus'),
  loadingEl: $('maskLoading'),
});
maskEditor.onApply = (mask) => {
  state.mask = mask;
  toast('蒙版已应用，正在重新生成…');
  rebuild(false);
};

/* ---------------- 建筑主体框选编辑器（建筑推断模式） ---------------- */
const roiEditor = new RoiEditor({
  card: $('roiCard'),
  canvas: $('roiCanvas'),
  stage: $('roiStage'),
  applyBtn: $('roiApplyBtn'),
  autoBtn: $('roiAutoBtn'),
  statusEl: $('roiStatus'),
  loadingEl: $('roiLoading'),
});

/* 院落重建 · 多主体框选编辑器（与单框 RoiEditor 共用 #roiCard，仅院落模式显示） */
const multiRoiEditor = new MultiRoiEditor({
  canvas: $('multiRoiCanvas'),
  list: $('multiRoiList'),
  autoBtn: $('mroiAutoBtn'),
  addBtn: $('mroiAddBtn'),
  clearBtn: $('mroiClearBtn'),
  applyBtn: $('mroiApplyBtn'),
  statusEl: $('mroiStatus'),
  loadingEl: $('mroiLoading'),
});
/* 主体类型预设：切换形制时把进深 / 屋顶 / 出檐等滑块同步到该类建筑的合理比例 */
const ARCH_TYPE_PRESETS = {
  hall: { archDepth: 0.55, archRoof: 0.2, archEave: 0.06, archFlare: 0.028, archRelief: 0.014 },
  pavilion: { archDepth: 0.95, archRoof: 0.26, archEave: 0.075, archFlare: 0.04, archRelief: 0.01 },
  corridor: { archDepth: 0.2, archRoof: 0.12, archEave: 0.05, archFlare: 0.02, archRelief: 0.008 },
  // 场景 / 局部：浅进深、低浮雕、屋顶参数不参与（场景体块只做薄压顶收口）
  scene: { archDepth: 0.32, archRoof: 0.1, archEave: 0.03, archFlare: 0.01, archRelief: 0.006 },
  // 院落重建：多栋独立建筑拼装，滑块仅用于 UI 同步，各栋用形制默认参数
  courtyard: { archDepth: 0.55, archRoof: 0.2, archEave: 0.06, archFlare: 0.028, archRelief: 0.014 },
};
const ARCH_TYPE_NAME = { hall: '楼阁', pavilion: '攒尖亭', corridor: '游廊', scene: '场景/局部', courtyard: '院落重建' };
function inferArchKind(roi) {
  if (!roi) return 'hall';
  const pw = state.pixelW, ph = state.pixelH;
  // 框住整幅图 / 占画面绝大部分 → 场景 / 局部扩展：完整保留框内所有元素，
  // 不强套单栋楼阁屋顶（避免“只建主楼 + 莫名加屋顶边缘”）。
  if (pw && ph && roi.w >= pw * 0.82 && roi.h >= ph * 0.82) return 'scene';
  if (pw && ph && (roi.w * roi.h) / (pw * ph) >= 0.72) return 'scene';
  const r = roi.w / Math.max(1, roi.h);
  if (r >= 1.7) return 'corridor'; // 长条 → 游廊
  if (r >= 0.72 && r <= 1.45) return 'pavilion'; // 近方形 → 攒尖亭
  return 'hall';
}
function applyArchPreset(kind) {
  const preset = ARCH_TYPE_PRESETS[kind] || ARCH_TYPE_PRESETS.hall;
  for (const [key, val] of Object.entries(preset)) {
    params[key] = val;
    const input = $(key);
    const def = SLIDERS[key];
    if (input) {
      input.value = val;
      paintRange(input);
    }
    const label = def ? $(def.label) : null;
    if (label) label.textContent = Number(val).toFixed(def.digits);
  }
}

roiEditor.onApply = (roi) => {
  state.archRoi = roi;
  state.det = null;
  state.facadeCanvas = null;
  const kind = params.archType === 'auto' ? inferArchKind(roi) : params.archType;
  state.archKind = kind;
  applyArchPreset(kind);
  roiEditor.setStatus(`已选主体 ${roi.w}×${roi.h}，按「${ARCH_TYPE_NAME[kind]}」推断侧 / 背 / 顶…`);
  toast(`已按${ARCH_TYPE_NAME[kind]}形制重新推断…`);
  rebuild(false);
};
roiEditor.onAuto = () => {
  state.archRoi = null;
  state.det = null;
  state.facadeCanvas = null;
  state.archKind = 'hall';
  params.archType = 'auto';
  syncRoiTypeSeg();
  applyArchPreset('hall');
  toast('已恢复自动识别主楼');
  rebuild(false);
};

multiRoiEditor.onApply = (items) => {
  state.courtyardItems = items;
  state.det = null;
  state.facadeCanvas = null;
  const n = items.filter((it) => it.enabled).length;
  toast(`已应用 ${n} 个主体，正在重建院落…`);
  rebuild(false);
};
multiRoiEditor.onAuto = () => {
  if (!state.img) return;
  const items = detectCourtyardSubjects(state.img, state.pixels, state.pixelW, state.pixelH, state.imgW, state.imgH);
  state.courtyardItems = items;
  multiRoiEditor.setItems(items);
  toast('已按标准院落模板识别主体，可在彩框上微调后应用');
};

/* 院落模式显示多主体编辑器、隐藏单框；其余类型反之（幂等，渲染时同步） */
function syncRoiModeUI() {
  const isC = params.mode === 'arch' && params.archType === 'courtyard';
  const multi = $('multiRoiBox');
  if (multi) multi.hidden = !isC;
  const stage = $('roiStage');
  if (stage) stage.hidden = isC;
  const autoBtn = $('roiAutoBtn');
  if (autoBtn) autoBtn.hidden = isC;
  const applyBtn = $('roiApplyBtn');
  if (applyBtn) applyBtn.hidden = isC;
}

/* 主体类型分段控件（自动 / 楼阁 / 攒尖亭 / 游廊） */
const roiTypeSeg = $('roiTypeSeg');
function syncRoiTypeSeg() {
  if (!roiTypeSeg) return;
  [...roiTypeSeg.children].forEach((b) => b.classList.toggle('on', b.dataset.type === params.archType));
  syncRoiModeUI();
}
if (roiTypeSeg) {
  roiTypeSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const type = btn.dataset.type;
    if (type === params.archType) return;
    params.archType = type;
    syncRoiTypeSeg();
    if (type === 'auto') {
      const kind = state.archRoi ? inferArchKind(state.archRoi) : 'hall';
      state.archKind = kind;
      applyArchPreset(kind);
    } else {
      state.archKind = type;
      applyArchPreset(type);
    }
    state.det = null;
    state.facadeCanvas = null;
    toast(type === 'auto' ? '已切换为按框形自动判断主体类型' : `已指定为「${ARCH_TYPE_NAME[type]}」，参数按形制调整`);
    rebuild(false);
  });
}
syncRoiTypeSeg();

/* ---------------- helpers ---------------- */
let toastTimer = null;
function toast(msg, kind = '') {
  els.toast.textContent = msg;
  els.toast.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.className = 'toast ' + kind;
  }, 2800);
}

function setBusy(on, text = '处理中…') {
  els.busyChip.hidden = !on;
  els.busyText.textContent = text;
  els.exportBtn.disabled = on;
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function safeBaseName(name) {
  const base = (name || 'model').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return base || 'model';
}

/* ---------------- image loading ---------------- */
const MAX_SAMPLE = 1024;

function extractPixels(img) {
  const scale = Math.min(1, MAX_SAMPLE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));

  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  return { pixels: ctx.getImageData(0, 0, w, h).data, w, h };
}

/** 取图片四周窄带的平均色，当侧面/背板的石材底色 */
function edgeColorOf(pixels, w, h) {
  const band = Math.max(2, Math.round(Math.max(w, h) * 0.03));
  let r = 0, g = 0, b = 0, n = 0;
  const add = (x, y) => {
    const i = (y * w + x) * 4;
    r += pixels[i]; g += pixels[i + 1]; b += pixels[i + 2]; n++;
  };
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < band; x++) { add(x, y); add(w - 1 - x, y); }
  }
  for (let x = 0; x < w; x += 2) {
    for (let y = 0; y < band; y++) { add(x, y); add(x, h - 1 - y); }
  }
  if (!n) return null;
  const c = new THREE.Color().setRGB(r / n / 255, g / n / 255, b / n / 255, THREE.SRGBColorSpace);
  return c.multiplyScalar(0.6);
}

async function useImage(img, name) {
  state.img = img;
  state.imgName = name || 'model';
  state.imgW = img.naturalWidth;
  state.imgH = img.naturalHeight;
  const data = extractPixels(img);
  state.pixels = data.pixels;
  state.pixelW = data.w;
  state.pixelH = data.h;
  state.edgeColor = edgeColorOf(data.pixels, data.w, data.h);

  els.thumb.src = img.src;
  els.dropzone.classList.add('has-image');
  els.fileName.textContent = state.imgName;
  els.fileRes.textContent = `${state.imgW} × ${state.imgH}`;
  els.modelChip.textContent = `${state.imgName} · 生成中…`;

  await rebuild(true);
}

async function loadFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    toast('请选择图片文件', 'error');
    return;
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.decoding = 'async';
  try {
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error('图片解码失败'));
      img.src = url;
    });
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  state.depthMap = null;
  state.mask = null;
  await useImage(img, file.name);
}

async function loadDemo() {
  // 优先用建筑示例（建筑推断是默认模式），没有时退回旧的主体示例
  const candidates = ['./samples/hall.webp', './samples/demo.jpg'];
  let lastErr = null;
  for (const url of candidates) {
    try {
      const res = await fetch(url, { cache: 'no-cache' });
      if (!res.ok) throw new Error('示例图缺失');
      const blob = await res.blob();
      const name = url.split('/').pop() || 'demo.jpg';
      await loadFile(new File([blob], name, { type: blob.type || 'image/jpeg' }));
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  toast('示例图加载失败：' + (lastErr ? lastErr.message : '未知错误'), 'error');
}

/* ---------------- 建筑立面浮雕场 ---------------- */

function sampleFloat(data, w, h, x, y) {
  const fx = Math.min(w - 1.001, Math.max(0, x));
  const fy = Math.min(h - 1.001, Math.max(0, y));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const a = data[y0 * w + x0], b = data[y0 * w + x0 + 1];
  const c = data[(y0 + 1) * w + x0], d = data[(y0 + 1) * w + x0 + 1];
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

function sampleLum(x, y) {
  const { pixels, pixelW: w, pixelH: h } = state;
  const fx = Math.min(w - 1.001, Math.max(0, x));
  const fy = Math.min(h - 1.001, Math.max(0, y));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const at = (px, py) => {
    const i = (py * w + px) * 4;
    return (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255;
  };
  const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

/** 可分离盒式模糊（radius 以格为单位，passes 次近似高斯） */
function boxBlur(src, w, h, radius, passes = 1) {
  let data = Float32Array.from(src);
  const r = Math.max(1, Math.round(radius));
  for (let p = 0; p < passes; p++) {
    const tmp = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let acc = 0, n = 0;
        for (let k = -r; k <= r; k++) {
          const xx = Math.min(w - 1, Math.max(0, x + k));
          acc += data[y * w + xx];
          n++;
        }
        tmp[y * w + x] = acc / n;
      }
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let acc = 0, n = 0;
        for (let k = -r; k <= r; k++) {
          const yy = Math.min(h - 1, Math.max(0, y + k));
          acc += tmp[yy * w + x];
          n++;
        }
        out[y * w + x] = acc / n;
      }
    }
    data = out;
  }
  return data;
}

/** 在主立面窗口内取值 → 归一化 → 平滑，得到 0..1 的浮雕高度 */
function makeArchRelief(det, useDepth) {
  const GW = 220;
  const aspect = (det.bodyBottom - det.eaveY) / det.bodyW;
  const GH = Math.max(24, Math.round(GW * aspect));
  const grid = new Float32Array(GW * GH);
  const depth = useDepth ? state.depthMap : null;

  for (let j = 0; j < GH; j++) {
    const v = j / (GH - 1);                       // 0 = 底
    const py = det.bodyBottom - v * (det.bodyBottom - det.eaveY);
    for (let i = 0; i < GW; i++) {
      const px = det.cx - det.bodyW / 2 + (i / (GW - 1)) * det.bodyW;
      grid[j * GW + i] = depth
        ? sampleFloat(depth.data, depth.width, depth.height,
            (px / state.pixelW) * depth.width, (py / state.pixelH) * depth.height)
        : sampleLum(px, py);
    }
  }

  let min = Infinity, max = -Infinity;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] < min) min = grid[i];
    if (grid[i] > max) max = grid[i];
  }
  const span = max - min || 1;
  for (let i = 0; i < grid.length; i++) grid[i] = (grid[i] - min) / span;

  // 高通：建筑立面是"平的墙 + 凸的柱、凹的门窗"，只留局部起伏，
  // 否则整面墙会被照片明暗鼓成丘陵。
  const wide = boxBlur(grid, GW, GH, Math.max(6, Math.round(GW * 0.045)), 2);
  for (let i = 0; i < grid.length; i++) {
    grid[i] = Math.min(1, Math.max(0, 0.5 + (grid[i] - wide[i]) * 2.8));
  }

  // 轻度平滑，压掉贴图噪点
  const soft = boxBlur(grid, GW, GH, 1, 1);
  grid.set(soft);

  return (u, v) => {
    const x = Math.min(GW - 1.001, Math.max(0, u * (GW - 1)));
    const y = Math.min(GH - 1.001, Math.max(0, v * (GH - 1)));
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const tx = x - x0, ty = y - y0;
    const a = grid[y0 * GW + x0], b = grid[y0 * GW + x0 + 1];
    const c = grid[(y0 + 1) * GW + x0], d = grid[(y0 + 1) * GW + x0 + 1];
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  };
}

/** 自动检测结果 → 框选编辑器的建议矩形（采样坐标，含出檐 / 鸱吻 / 台基余量） */
function detToRoi(d) {
  const bodyW = d.bodyW || 1;
  const roofTop = d.roofTop != null ? d.roofTop : d.eaveY - bodyW * 0.12;
  const padX = bodyW * 0.07;
  const padTop = bodyW * 0.03;
  const padBot = bodyW * 0.05;
  let x = d.cx - bodyW / 2 - padX;
  let y = roofTop - padTop;
  let w = bodyW + padX * 2;
  let h = d.bodyBottom - roofTop + padTop + padBot;
  x = Math.max(0, x);
  y = Math.max(0, y);
  w = Math.min(state.pixelW - x, w);
  h = Math.min(state.pixelH - y, h);
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/** 场景 / 局部模式：直接裁出整个 ROI，完整保留框内元素（不做主楼裁剪、不做喷泉修补） */
function cropRoiFacade(img, roi, outW = 1400) {
  const kx = state.imgW / state.pixelW;
  const ky = state.imgH / state.pixelH;
  const sx = roi.x * kx, sy = roi.y * ky;
  const sw = roi.w * kx, sh = roi.h * ky;
  const scale = outW / Math.max(1, sw);
  const c = document.createElement('canvas');
  c.width = Math.round(outW);
  c.height = Math.max(1, Math.round(sh * scale));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}

function buildArchModel(p, sourceOverride) {
  // 院落重建：整幅全景 → 多栋独立建筑（主楼/亭/廊/喷泉）+ 院落布局，不依赖单框选
  if (params.archType === 'courtyard') {
    roiEditor.setVisible(true);
    syncRoiModeUI();
    if (multiRoiEditor.img !== state.img) {
      multiRoiEditor.setImage(state.img, state.pixelW, state.pixelH);
      if (!state.courtyardItems) {
        state.courtyardItems = detectCourtyardSubjects(
          state.img, state.pixels, state.pixelW, state.pixelH, state.imgW, state.imgH
        );
      }
      multiRoiEditor.setItems(state.courtyardItems);
    }
    const subjects = courtyardSubjectsFromRects(
      state.courtyardItems || [], state.imgW, state.imgH, state.pixelW, state.pixelH
    );
    return buildCourtyardGroup({
      img: state.img,
      imgW: state.imgW,
      imgH: state.imgH,
      subjects,
      params: p,
    });
  }

  // 主体类型：有框选时按“手动指定 / 框形自动推断”，无框选（全图主楼）固定为楼阁
  const kind = state.archRoi
    ? (params.archType === 'auto' ? inferArchKind(state.archRoi) : params.archType)
    : 'hall';
  state.archKind = kind;

  // 框选编辑器底图（手动框由编辑器自身保持，不被自动框覆盖）
  roiEditor.setVisible(true);
  syncRoiModeUI();
  if (roiEditor.img !== state.img) {
    roiEditor.setImage(state.img, state.pixelW, state.pixelH);
  }

  // 场景 / 局部扩展：完整保留 ROI 画面，不做主楼检测裁剪，也不强套单栋屋顶
  if (kind === 'scene') {
    const roi = state.archRoi;
    if (!state.facadeCanvas) {
      state.facadeCanvas = cropRoiFacade(state.img, roi, Math.min(1400, Math.round(state.imgW)));
    }
    // 用 ROI 等价 det 驱动整幅浮雕采样（cx/bodyW/eaveY/bodyBottom 均为采样坐标）
    const roiDet = { cx: roi.x + roi.w / 2, bodyW: roi.w, eaveY: roi.y, bodyBottom: roi.y + roi.h };
    const aspect = roi.h / roi.w;
    const reliefAt = makeArchRelief(roiDet, sourceOverride === 'ai' && !!state.depthMap);
    return buildArchGroup({
      facadeCanvas: state.facadeCanvas,
      reliefAt,
      aspect,
      params: {
        archType: 'scene',
        segments: Math.round(p.segments * 0.85),
        depthRatio: p.archDepth,
        roofH: p.archRoof,
        eave: p.archEave,
        flare: p.archFlare,
        reliefAmp: p.archRelief,
      },
    });
  }

  // 单栋（楼 / 亭 / 廊）：只在框内检测屋顶 / 墙身，再裁正立面
  if (!state.det) {
    state.det = detectHall(state.pixels, state.pixelW, state.pixelH, state.archRoi, kind);
  }
  const det = state.det;

  if (!state.archRoi && kind === 'hall') {
    roiEditor.setAutoRect(detToRoi(det));
  }

  if (!state.facadeCanvas) {
    const kx = state.imgW / state.pixelW;
    const ky = state.imgH / state.pixelH;
    state.facadeCanvas = cropFacade(
      state.img,
      {
        cx: det.cx * kx,
        bodyW: det.bodyW * kx,
        eaveY: det.eaveY * ky,
        bodyBottom: det.bodyBottom * ky,
      },
      Math.min(1400, Math.round(state.imgW))
    );
  }

  const aspect = (det.bodyBottom - det.eaveY) / det.bodyW;
  const reliefAt = makeArchRelief(det, sourceOverride === 'ai' && !!state.depthMap);

  return buildArchGroup({
    facadeCanvas: state.facadeCanvas,
    reliefAt,
    aspect,
    params: {
      archType: kind,
      segments: Math.round(p.segments * 0.85),
      depthRatio: p.archDepth,
      roofH: p.archRoof,
      eave: p.archEave,
      flare: p.archFlare,
      reliefAmp: p.archRelief,
    },
  });
}

/* ---------------- build ---------------- */
let buildToken = 0;
let rebuildTimer = null;

function scheduleRebuild(delay = 90) {
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => rebuild(false), delay);
}

async function rebuild(resetCache = false) {
  if (!state.img) return;
  const token = ++buildToken;

  if (resetCache) {
    state.depthMap = null;
    state.mask = null;
    state.aiMask = null;
    state.det = null;
    state.facadeCanvas = null;
    state.archRoi = null;
    state.archKind = 'hall';
    state.courtyardItems = null;
    params.archType = 'auto';
    syncRoiTypeSeg();
    applyArchPreset('hall');
    maskEditor.reset();
    roiEditor.reset();
    multiRoiEditor.reset();
  }

  const wantsSubject = params.mode === 'subject';
  const wantsAI = params.source === 'ai';
  // 院落重建用各栋照片墙身 + 程序化推演，不依赖 AI 深度，跳过模型下载/失败阻断
  const isCourtyard = params.mode === 'arch' && params.archType === 'courtyard';
  const needDepth = wantsAI && !state.depthMap && !isCourtyard;
  const needMask = wantsSubject && !state.mask;

  // 先把现成的东西渲染出来（低起伏占位），避免长时间白屏
  if (needDepth || needMask) {
    renderModel('luminance', { depth: Math.min(params.depth, 0.06), detail: 0.1 });
  }

  if (needDepth) {
    setBusy(true, '加载深度模型…');
    try {
      const result = await estimateDepth(state.img, (msg) => setBusy(true, msg));
      if (token !== buildToken) return;
      state.depthMap = result;
    } catch (err) {
      if (token !== buildToken) return;
      params.source = 'luminance';
      syncSourceUI();
      setBusy(false);
      toast('AI 深度不可用（' + (err.message || '网络受限') + '），已回退到亮度模式', 'error');
      return;
    }
  }

  if (needMask) {
    maskEditor.setVisible(true);
    maskEditor.setLoading(true, 'AI 正在识别主体，首次需下载抠图模型…');
    setBusy(true, '加载抠图模型…');
    try {
      const mask = await segmentSubject(state.img, (msg) => setBusy(true, msg));
      if (token !== buildToken) return;
      state.mask = mask;
      state.aiMask = mask;
      maskEditor.setMask(state.img, mask);
      maskEditor.setVisible(params.mode === 'subject');
    } catch (err) {
      if (token !== buildToken) return;
      // 抠图模型不可用时，用深度图分前后景兜底
      if (state.depthMap) {
        state.mask = maskFromDepth(state.depthMap);
        state.aiMask = state.mask;
        maskEditor.setMask(state.img, state.mask);
        maskEditor.setVisible(params.mode === 'subject');
        toast('抠图模型不可用（' + (err.message || '网络受限') + '），已按深度分层抽主体，可手动修蒙版', 'error');
      } else {
        params.mode = 'relief';
        syncModeUI();
        maskEditor.setLoading(false);
        setBusy(false);
        toast('主体抽离不可用，已切回浮雕板模式', 'error');
        return;
      }
    }
  }

  renderModel(wantsAI && state.depthMap ? 'ai' : params.source);
  if (token === buildToken) setBusy(false);
}

function renderModel(sourceOverride, paramOverride = null) {
  const p = { ...params, ...(paramOverride || {}), source: sourceOverride };
  try {
    if (p.mode === 'arch' && state.img && state.pixels) {
      const group = buildArchModel(p, sourceOverride);
      applyModel(group, `${Math.round(p.segments * 0.85)}×立面网格`);
      return;
    }

    const { nx, ny } = gridFor(state.imgW, state.imgH, p.segments);

    const valueAt =
      sourceOverride === 'ai' && state.depthMap
        ? makeDepthSampler(state.depthMap.data, state.depthMap.width, state.depthMap.height)
        : makeLuminanceSampler(state.pixels, state.pixelW, state.pixelH);

    const field = buildHeightField({ nx, ny, valueAt, params: p });

    const texture = new THREE.Texture(state.img);
    texture.needsUpdate = true;

    const useSubject = p.mode === 'subject' && state.mask;
    const group = useSubject
      ? buildSubjectGroup({
          heightField: field,
          nx,
          ny,
          aspect: state.imgH / state.imgW,
          params: p,
          texture,
          alphaAt: makeMaskSampler(state.mask),
        })
      : buildReliefGroup({
          heightField: field,
          nx,
          ny,
          aspect: state.imgH / state.imgW,
          params: p,
          texture,
          shellColor: state.edgeColor || null,
        });

    state.group = group;
    applyModel(group, `${nx}×${ny} 网格`);
    return;
  } catch (err) {
    console.error(err);
    els.statState.textContent = '生成失败';
    toast('生成失败：' + err.message, 'error');
  }
}

function applyModel(group, chip) {
  const p = params;
  state.group = group;
  viewer.setModel(group);
  viewer.setWireframe(p.wireframe);
  viewer.setTexture(p.textured);

  const ud = group.userData;
  els.statVerts.textContent = ud.vertices.toLocaleString('en-US');
  els.statTris.textContent = ud.triangles.toLocaleString('en-US');
  els.statSize.textContent = `${ud.width.toFixed(2)} × ${ud.height.toFixed(2)} × ${ud.depth.toFixed(2)}`;
  els.statState.textContent = '已生成';
  els.modelChip.textContent = `${state.imgName} · ${chip}`;

  drawPreviewThumb();
  setTimeout(drawPreviewThumb, 120);
}

/* ---------------- preview ---------------- */
function modelScreenRect(W, H) {
  if (!viewer.model) return { x: 0, y: 0, w: W, h: H };
  const box = new THREE.Box3().setFromObject(viewer.model);
  const cam = viewer.camera;
  const v = new THREE.Vector3();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const x of [box.min.x, box.max.x]) {
    for (const y of [box.min.y, box.max.y]) {
      for (const z of [box.min.z, box.max.z]) {
        v.set(x, y, z).project(cam);
        const sx = (v.x * 0.5 + 0.5) * W;
        const sy = (-v.y * 0.5 + 0.5) * H;
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
      }
    }
  }
  if (!isFinite(minX) || maxX <= minX) return { x: 0, y: 0, w: W, h: H };

  const padX = (maxX - minX) * 0.06;
  const padY = (maxY - minY) * 0.06;
  let x = Math.max(0, minX - padX);
  let y = Math.max(0, minY - padY);
  let w = Math.min(W - x, maxX - minX + padX * 2);
  let h = Math.min(H - y, maxY - minY + padY * 2);
  return { x, y, w, h };
}

function drawPreviewThumb() {
  const src = viewer.renderer.domElement;
  if (!src.width) return;
  const r = modelScreenRect(src.width, src.height);
  const c = els.previewCanvas;
  c.width = 520;
  c.height = 390;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  const scale = Math.min(c.width / r.w, c.height / r.h);
  const dw = r.w * scale;
  const dh = r.h * scale;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, r.x, r.y, r.w, r.h, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
  els.previewEmpty.style.display = 'none';
}

async function saveSnapshot() {
  if (!state.group) {
    toast('请先载入图片', 'error');
    return;
  }
  const cv = viewer.renderer.domElement;
  const rect = modelScreenRect(cv.width, cv.height);
  const dataUrl = viewer.snapshot(2);

  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = dataUrl;
  });

  const k = img.width / cv.width;
  const sx = Math.round(rect.x * k);
  const sy = Math.round(rect.y * k);
  const sw = Math.max(1, Math.round(rect.w * k));
  const sh = Math.max(1, Math.round(rect.h * k));

  const out = document.createElement('canvas');
  out.width = sw;
  out.height = sh;
  const ctx = out.getContext('2d');
  const g = ctx.createRadialGradient(sw / 2, sh * 0.4, sw * 0.05, sw / 2, sh / 2, Math.max(sw, sh) * 0.78);
  g.addColorStop(0, '#1a2230');
  g.addColorStop(0.6, '#0c1016');
  g.addColorStop(1, '#07090d');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

  const url = out.toDataURL('image/png');
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeBaseName(state.imgName)}-preview.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast(`预览图已保存（${sw}×${sh}）`);
}

/* ---------------- 四视图 ---------------- */
const VIEW_ANGLES = [
  { label: '正面 FRONT', dir: [0.5, 0.28, 1] },
  { label: '侧面 SIDE', dir: [1, 0.22, 0.62] },
  { label: '背面 BACK', dir: [-0.32, 0.3, -1] },
  { label: '俯视 TOP', dir: [0.16, 1, 0.42] },
];

async function captureView(dir, scale = 1.6) {
  const cv = viewer.renderer.domElement;
  const shot = viewer.withView(dir, () => ({
    rect: modelScreenRect(cv.width, cv.height),
    url: viewer.snapshot(scale),
  }));
  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = shot.url;
  });
  return { img, rect: shot.rect, k: img.width / Math.max(1, cv.width) };
}

async function saveViews() {
  if (!state.group) {
    toast('请先载入图片', 'error');
    return;
  }
  toast('正在渲染四视图…');
  const shots = [];
  for (const v of VIEW_ANGLES) shots.push({ ...(await captureView(v.dir)), label: v.label });

  const cols = 2, rows = 2;
  const cellW = 880, cellH = 680, gap = 16, pad = 24;
  const out = document.createElement('canvas');
  out.width = pad * 2 + cellW * cols + gap * (cols - 1);
  out.height = pad * 2 + cellH * rows + gap * (rows - 1);
  const ctx = out.getContext('2d');

  const bg = ctx.createRadialGradient(out.width / 2, out.height * 0.36, 60, out.width / 2, out.height / 2, out.width * 0.72);
  bg.addColorStop(0, '#18202c');
  bg.addColorStop(0.62, '#0b0f15');
  bg.addColorStop(1, '#06080b');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, out.width, out.height);

  shots.forEach((s, i) => {
    const cx = pad + (i % cols) * (cellW + gap);
    const cy = pad + Math.floor(i / cols) * (cellH + gap);

    const cell = ctx.createRadialGradient(cx + cellW / 2, cy + cellH * 0.4, 40, cx + cellW / 2, cy + cellH / 2, cellW * 0.7);
    cell.addColorStop(0, '#1b2433');
    cell.addColorStop(0.7, '#0c1118');
    cell.addColorStop(1, '#080b10');
    ctx.fillStyle = cell;
    ctx.beginPath();
    ctx.roundRect(cx, cy, cellW, cellH, 16);
    ctx.fill();

    const inner = 34;
    const boxW = cellW - inner * 2;
    const boxH = cellH - inner * 2 - 34;
    const { img, rect, k } = s;
    const sx = Math.max(0, rect.x * k);
    const sy = Math.max(0, rect.y * k);
    const sw = Math.min(img.width - sx, Math.max(1, rect.w * k));
    const sh = Math.min(img.height - sy, Math.max(1, rect.h * k));
    const sc = Math.min(boxW / sw, boxH / sh);
    const dw = sw * sc, dh = sh * sc;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, cx + (cellW - dw) / 2, cy + inner + (boxH - dh) / 2, dw, dh);

    ctx.font = '600 24px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
    ctx.fillStyle = 'rgba(190, 208, 232, .62)';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(s.label, cx + inner, cy + cellH - 30);
  });

  const url = out.toDataURL('image/png');
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeBaseName(state.imgName)}-views.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast(`四视图已保存（${out.width}×${out.height}）`);
}

/* ---------------- export ---------------- */
async function exportGLB() {
  if (!state.group) {
    toast('请先载入图片', 'error');
    return;
  }
  setBusy(true, '打包 GLB…');
  const started = performance.now();
  try {
    const exporter = new GLTFExporter();
    const buffer = await new Promise((resolve, reject) => {
      exporter.parse(state.group, resolve, reject, {
        binary: true,
        onlyVisible: true,
        embedImages: true,
        maxTextureSize: 2048,
      });
    });

    const blob = new Blob([buffer], { type: 'model/gltf-binary' });
    const name = `${safeBaseName(state.imgName)}.glb`;
    download(blob, name);

    const ms = Math.round(performance.now() - started);
    els.exportInfo.textContent = `已导出 ${name} · ${(blob.size / 1024 / 1024).toFixed(2)} MB · ${ms} ms`;
    toast(`GLB 已导出（${(blob.size / 1024 / 1024).toFixed(2)} MB）`);
  } catch (err) {
    console.error(err);
    toast('导出失败：' + err.message, 'error');
  } finally {
    setBusy(false);
  }
}

/* ---------------- UI wiring ---------------- */
const SLIDERS = {
  segments: { key: 'segments', digits: 0, label: 'segmentsVal' },
  depth: { key: 'depth', digits: 2, label: 'depthVal' },
  thickness: { key: 'thickness', digits: 2, label: 'thicknessVal' },
  detail: { key: 'detail', digits: 2, label: 'detailVal' },
  blur: { key: 'blur', digits: 1, label: 'blurVal' },
  contrast: { key: 'contrast', digits: 2, label: 'contrastVal' },
  gamma: { key: 'gamma', digits: 2, label: 'gammaVal' },
  feather: { key: 'feather', digits: 2, label: 'featherVal' },
  archRoof: { key: 'archRoof', digits: 2, label: 'archRoofVal' },
  archEave: { key: 'archEave', digits: 3, label: 'archEaveVal' },
  archDepth: { key: 'archDepth', digits: 2, label: 'archDepthVal' },
  archFlare: { key: 'archFlare', digits: 3, label: 'archFlareVal' },
  archRelief: { key: 'archRelief', digits: 3, label: 'archReliefVal' },
};

function paintRange(input) {
  const min = parseFloat(input.min);
  const max = parseFloat(input.max);
  const v = parseFloat(input.value);
  const p = ((v - min) / (max - min)) * 100;
  input.style.setProperty('--p', p + '%');
}

function bindSliders() {
  for (const [id, def] of Object.entries(SLIDERS)) {
    const input = $(id);
    const label = $(def.label);
    const apply = () => {
      const v = parseFloat(input.value);
      params[def.key] = v;
      if (label) label.textContent = v.toFixed(def.digits);
      paintRange(input);
    };
    apply();
    input.addEventListener('input', () => {
      apply();
      scheduleRebuild(id === 'segments' ? 140 : 80);
    });
  }
}

function syncModeUI() {
  [...els.modeSeg.children].forEach((b) => {
    b.classList.toggle('on', b.dataset.value === params.mode);
  });
  const hints = {
    subject:
      '自动抠出画面主体，用深度推断正面起伏 + 背面弧度，侧面、背面、俯视都有实体。首次需下载深度与抠图模型（约 75MB）。',
    arch:
      '识别建筑主体的屋顶与墙身：正立面用照片，侧面按开间柱廊生成，大屋顶按举折、翼角、正脊推理出真实的三维曲面。单体建筑、亭榭、楼阁最合适。',
    relief: '整张图做成一块浮雕板，四周补齐背板与侧壁。',
  };
  els.modeHint.textContent = hints[params.mode] || '';
  els.modeHint.classList.toggle('warn', params.mode !== 'relief');

  const archBox = $('archBox');
  if (archBox) archBox.hidden = params.mode !== 'arch';

  // 蒙版编辑器只在主体 3D 模式显示（蒙版未生成时显示加载态）
  maskEditor.setVisible(params.mode === 'subject');
  // 主体框选编辑器只在建筑推断模式显示
  roiEditor.setVisible(params.mode === 'arch');

  const lbl = $('thicknessLabel');
  if (lbl && lbl.firstChild) {
    lbl.firstChild.nodeValue = params.mode === 'subject' ? '背面弧度' : '底板厚度';
  }
}

function syncSourceUI() {
  [...els.sourceSeg.children].forEach((b) => {
    b.classList.toggle('on', b.dataset.value === params.source);
  });
  const hints = {
    luminance: '浅色抬升、深色下压，适合线稿、拓片、石雕照片。',
    invert: '深色抬升，适合浅底深纹的线描、剪影或拓片。',
    ai: '由 AI 估计远近关系，适合实景照片。首次使用需联网下载约 30MB 模型。',
  };
  els.sourceHint.textContent = hints[params.source] || '';
  els.sourceHint.classList.toggle('warn', params.source === 'ai');
}

function bindUI() {
  bindSliders();

  els.modeSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || params.mode === btn.dataset.value) return;
    params.mode = btn.dataset.value;
    syncModeUI();
    rebuild(false);
  });
  syncModeUI();

  els.sourceSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (params.source === btn.dataset.value) return;
    params.source = btn.dataset.value;
    syncSourceUI();
    rebuild(false);
  });
  syncSourceUI();

  // 显示开关
  $('textured').addEventListener('change', (e) => {
    params.textured = e.target.checked;
    viewer.setTexture(params.textured);
    drawPreviewThumb();
  });
  $('wireframe').addEventListener('change', (e) => {
    params.wireframe = e.target.checked;
    viewer.setWireframe(params.wireframe);
    drawPreviewThumb();
  });
  $('autoRotate').addEventListener('change', (e) => {
    viewer.setAutoRotate(e.target.checked);
  });

  // 图像入口
  els.pickBtn.addEventListener('click', () => els.fileInput.click());
  els.dropzone.addEventListener('click', () => els.fileInput.click());
  els.demoBtn.addEventListener('click', loadDemo);
  els.fileInput.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) loadFile(f);
    e.target.value = '';
  });

  els.resetViewBtn.addEventListener('click', () => viewer.fit());
  els.snapshotBtn.addEventListener('click', saveSnapshot);
  els.viewsBtn.addEventListener('click', saveViews);
  els.exportBtn.addEventListener('click', exportGLB);

  // 拖拽
  const stage = document.getElementById('stage');
  let dragDepth = 0;
  const showDrop = (on) => { els.stageDrop.hidden = !on; };

  ['dragenter', 'dragover'].forEach((evt) => {
    window.addEventListener(evt, (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      if (evt === 'dragenter') dragDepth++;
      showDrop(true);
    });
  });
  window.addEventListener('dragleave', (e) => {
    if (e.relatedTarget) return;
    dragDepth = 0;
    showDrop(false);
  });
  window.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    dragDepth = 0;
    showDrop(false);
    const file = [...e.dataTransfer.files].find((f) => f.type.startsWith('image/'));
    if (file) loadFile(file);
    else toast('只支持图片文件', 'error');
  });
  stage.addEventListener('contextmenu', (e) => e.preventDefault());

  // 粘贴
  window.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const item = items.find((i) => i.type.startsWith('image/'));
    if (!item) return;
    const file = item.getAsFile();
    if (file) {
      state.depthMap = null;
      state.mask = null;
      loadFile(new File([file], file.name || 'clipboard.png', { type: file.type }));
    }
  });
}

/* ---------------- boot ---------------- */
bindUI();
setBusy(false);
els.previewEmpty.style.display = 'grid';

// 自动尝试载入示例图，方便第一次打开就能看到效果；?img=xxx 可指定要打开的图
const bootImg = new URLSearchParams(location.search).get('img');
if (bootImg) {
  fetch(bootImg, { cache: 'no-cache' })
    .then((r) => (r.ok ? r.blob() : Promise.reject(new Error('图片缺失'))))
    .then((blob) => {
      const name = bootImg.split('/').pop() || 'model';
      return loadFile(new File([blob], name, { type: blob.type || 'image/jpeg' }));
    })
    .catch(() => loadDemo().catch(() => {}));
} else {
  loadDemo().catch(() => {});
}

// 调试入口：控制台可访问 __debug.viewer / __debug.state / __debug.maskEditor
window.__debug = { viewer, state, params, maskEditor, roiEditor, multiRoiEditor };