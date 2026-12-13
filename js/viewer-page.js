import * as THREE from '../vendor/three.module.js';
import { GLTFLoader } from '../vendor/loaders/GLTFLoader.js';
import { Viewer } from './viewer.js';

const $ = (id) => document.getElementById(id);

const viewer = new Viewer($('vhost'));
const loader = new GLTFLoader();

let wireframe = false;
let fileName = '';
let toastTimer = null;

function toast(msg, kind = '') {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast ' + kind; }, 2600);
}

function countTriangles(root) {
  let tris = 0;
  let verts = 0;
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const g = o.geometry;
    const count = g.index ? g.index.count : g.attributes.position?.count || 0;
    tris += count / 3;
    verts += g.attributes.position?.count || 0;
  });
  return { tris: Math.round(tris), verts };
}

function applyWireframe(on) {
  viewer.setWireframe(on);
}

function loadGLB(buffer, name) {
  $('vname').textContent = name ? `${name} · 解析中…` : '解析中…';
  loader.parse(
    buffer,
    './',
    (gltf) => {
      const root = gltf.scene;
      viewer.setModel(root);
      applyWireframe(wireframe);
      const box = new THREE.Box3().setFromObject(root);
      const size = box.getSize(new THREE.Vector3());
      const { tris, verts } = countTriangles(root);
      fileName = name || 'model.glb';
      $('vname').textContent = fileName;
      $('vempty').style.display = 'none';
      $('vinfo').innerHTML =
        `${verts.toLocaleString('en-US')} 顶点 · ${tris.toLocaleString('en-US')} 三角面<br>` +
        `尺寸 ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)}`;
      toast('已载入 ' + fileName);
    },
    (err) => {
      console.error(err);
      $('vname').textContent = '载入失败';
      toast('GLB 解析失败：' + (err?.message || err), 'error');
    }
  );
}

async function openFile(file) {
  if (!file) return;
  const buf = await file.arrayBuffer();
  loadGLB(buf, file.name);
}

async function loadUrl(url, name) {
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    loadGLB(buf, name || url.split('/').pop());
  } catch (err) {
    toast('载入失败：' + err.message, 'error');
  }
}

/* ---------- UI ---------- */
$('vopen').addEventListener('click', () => $('vinput').click());
$('vinput').addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  if (f) openFile(f);
  e.target.value = '';
});

$('vdemo').addEventListener('click', () => loadUrl('./output/demo.glb', 'demo.glb'));

$('vwire').addEventListener('click', (e) => {
  wireframe = !wireframe;
  applyWireframe(wireframe);
  e.currentTarget.style.color = wireframe ? '#9dc0ff' : '';
});

$('vshot').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = viewer.snapshot();
  a.download = `${(fileName || 'model').replace(/\.[^.]+$/, '')}-view.png`;
  a.click();
});

$('vfit').addEventListener('click', () => viewer.fit());

// 拖拽
const overlay = document.createElement('div');
overlay.className = 'dropzone-lg';
overlay.textContent = '松开以载入 GLB';
overlay.hidden = true;
$('vhost').appendChild(overlay);

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  overlay.hidden = false;
});
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget) return;
  overlay.hidden = true;
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  overlay.hidden = true;
  const file = [...(e.dataTransfer?.files || [])].find((f) => /\.(glb|gltf)$/i.test(f.name));
  if (file) openFile(file);
  else toast('请拖入 .glb 或 .gltf 文件', 'error');
});

// URL 参数自动载入：viewer.html?m=./output/demo.glb
const q = new URLSearchParams(location.search).get('m');
if (q) loadUrl(q);