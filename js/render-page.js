import * as THREE from '../vendor/three.module.js';
import { GLTFLoader } from '../vendor/loaders/GLTFLoader.js';
import { Viewer } from './viewer.js';

/* 通用 GLB 效果图渲染页：?m=./output/xxx.glb&name=xxx&auto=four|preview
 * 暴露 window.__render 供自动化调用：ready / info / fourDataURL / previewDataURL / downloadFour / downloadPreview
 */

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const infoEl = $('info');

const q = new URLSearchParams(location.search);
const modelUrl = q.get('m') || './output/demo.glb';
const baseName = (q.get('name') || modelUrl.split('/').pop() || 'model').replace(/\.[^.]+$/, '');
const auto = q.get('auto') || '';

const viewer = new Viewer($('vhost'));
const loader = new GLTFLoader();

const VIEW_ANGLES = [
  { label: '正面 FRONT', dir: [0.5, 0.28, 1] },
  { label: '侧面 SIDE', dir: [1, 0.22, 0.62] },
  { label: '背面 BACK', dir: [-0.32, 0.3, -1] },
  { label: '俯视 TOP', dir: [0.16, 1, 0.42] },
];

function setStatus(msg, kind = '') {
  statusEl.textContent = msg;
  statusEl.className = kind;
}

function countTriangles(root) {
  let tris = 0, verts = 0;
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const g = o.geometry;
    const count = g.index ? g.index.count : (g.attributes.position?.count || 0);
    tris += count / 3;
    verts += g.attributes.position?.count || 0;
  });
  return { tris: Math.round(tris), verts };
}

/* 模型在当前相机下的屏幕包围盒（与 app.js 一致） */
function modelScreenRect(W, H) {
  const box = new THREE.Box3().setFromObject(viewer.model);
  if (box.isEmpty()) return { x: 0, y: 0, w: W, h: H };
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
  const x = Math.max(0, minX - padX);
  const y = Math.max(0, minY - padY);
  const w = Math.min(W - x, maxX - minX + padX * 2);
  const h = Math.min(H - y, maxY - minY + padY * 2);
  return { x, y, w, h };
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = reject;
    i.src = dataUrl;
  });
}

async function captureView(dir, scale = 1.6) {
  const cv = viewer.renderer.domElement;
  const shot = viewer.withView(dir, () => ({
    rect: modelScreenRect(cv.width, cv.height),
    url: viewer.snapshot(scale),
  }));
  const img = await loadImage(shot.url);
  return { img, rect: shot.rect, k: img.width / Math.max(1, cv.width) };
}

async function fourDataURL() {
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

  return out.toDataURL('image/png');
}

async function previewDataURL() {
  const cv = viewer.renderer.domElement;
  const rect = modelScreenRect(cv.width, cv.height);
  const dataUrl = viewer.snapshot(2);
  const img = await loadImage(dataUrl);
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
  return out.toDataURL('image/png');
}

function downloadDataURL(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function downloadFour() {
  setStatus('正在渲染四视图…');
  const url = await fourDataURL();
  downloadDataURL(url, `${baseName}-views.png`);
  setStatus('四视图已导出', 'ok');
  return url;
}

async function downloadPreview() {
  setStatus('正在渲染预览图…');
  const url = await previewDataURL();
  downloadDataURL(url, `${baseName}-preview.png`);
  setStatus('预览图已导出', 'ok');
  return url;
}

$('bFour').addEventListener('click', () => downloadFour().catch((e) => setStatus('失败：' + e.message, 'err')));
$('bPrev').addEventListener('click', () => downloadPreview().catch((e) => setStatus('失败：' + e.message, 'err')));

window.__render = {
  ready: false,
  info: null,
  fourDataURL,
  previewDataURL,
  downloadFour,
  downloadPreview,
};

async function boot() {
  try {
    setStatus(`加载 ${modelUrl} …`);
    const res = await fetch(modelUrl, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    loader.parse(buf, './', (gltf) => {
      const root = gltf.scene;
      viewer.setModel(root);
      const box = new THREE.Box3().setFromObject(root);
      const size = box.getSize(new THREE.Vector3());
      const { tris, verts } = countTriangles(root);
      window.__render.info = {
        verts, tris,
        size: { x: +size.x.toFixed(3), y: +size.y.toFixed(3), z: +size.z.toFixed(3) },
      };
      infoEl.textContent = `${verts.toLocaleString('en-US')} 顶点 · ${tris.toLocaleString('en-US')} 三角面 · 尺寸 ${size.x.toFixed(2)}×${size.y.toFixed(2)}×${size.z.toFixed(2)}`;
      // 等贴图上传与首帧
      setTimeout(() => {
        viewer.renderOnce();
        window.__render.ready = true;
        setStatus('就绪，可导出效果图', 'ok');
        if (auto === 'four') downloadFour().catch((e) => setStatus('自动导出失败：' + e.message, 'err'));
        if (auto === 'preview') downloadPreview().catch((e) => setStatus('自动导出失败：' + e.message, 'err'));
      }, 1200);
    }, (err) => {
      console.error(err);
      setStatus('GLB 解析失败：' + (err?.message || err), 'err');
    });
  } catch (e) {
    setStatus('加载失败：' + e.message, 'err');
  }
}

boot();
