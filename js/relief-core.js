import * as THREE from '../vendor/three.module.js';

/* ------------------------------------------------------------------
 * 图片 → 浮雕网格 核心算法（纯计算，不依赖 DOM，可在浏览器里直接调用）
 * ------------------------------------------------------------------ */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-9));
  return t * t * (3 - 2 * t);
};

export const DEFAULTS = {
  mode: 'subject', // subject | relief
  source: 'ai', // luminance | invert | ai
  segments: 260,
  depth: 0.2,
  thickness: 0.06,
  detail: 0.35,
  blur: 1.4,
  contrast: 1.05,
  gamma: 1.0,
  feather: 0.08,
  textured: true,
  wireframe: false,
};

/** 按图片长宽比推算网格密度（长边 = maxSeg） */
export function gridFor(imgW, imgH, maxSeg) {
  const seg = Math.max(8, Math.round(maxSeg));
  let nx, ny;
  if (imgW >= imgH) {
    nx = seg;
    ny = Math.max(8, Math.round((seg * imgH) / imgW));
  } else {
    ny = seg;
    nx = Math.max(8, Math.round((seg * imgW) / imgH));
  }
  return { nx, ny };
}

/** RGBA 像素 → 亮度采样器，u/v ∈ [0,1] */
export function makeLuminanceSampler(pixels, w, h) {
  return (u, v) => {
    const x = Math.min(w - 1, Math.max(0, u * (w - 1)));
    const y = Math.min(h - 1, Math.max(0, v * (h - 1)));
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;
    const lum = (px, py) => {
      const i = (py * w + px) * 4;
      return (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255;
    };
    const a = lum(x0, y0), b = lum(x1, y0), c = lum(x0, y1), d = lum(x1, y1);
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  };
}

/** 浮点深度图（0..1）→ 采样器 */
export function makeDepthSampler(data, w, h) {
  return (u, v) => {
    const x = Math.min(w - 1, Math.max(0, u * (w - 1)));
    const y = Math.min(h - 1, Math.max(0, v * (h - 1)));
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;
    const at = (px, py) => data[py * w + px];
    const a = at(x0, y0), b = at(x1, y0), c = at(x0, y1), d = at(x1, y1);
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  };
}

function normalize(arr) {
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < arr.length; i++) {
    if (!isFinite(arr[i])) arr[i] = 0.5;
    const v = arr[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  if (!isFinite(span) || span < 1e-6) {
    arr.fill(0.5);
    return arr;
  }
  const inv = 1 / span;
  for (let i = 0; i < arr.length; i++) arr[i] = (arr[i] - min) * inv;
  return arr;
}

/** 可分离高斯模糊，sigma 以“格”为单位 */
function blurGrid(src, cols, rows, sigma) {
  if (sigma <= 0.02) return src;
  const r = Math.max(1, Math.ceil(sigma * 2.5));
  const kernel = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const w = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + r] = w;
    sum += w;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const tmp = new Float32Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    const row = y * cols;
    for (let x = 0; x < cols; x++) {
      let acc = 0;
      for (let t = -r; t <= r; t++) {
        let sx = x + t;
        if (sx < 0) sx = 0; else if (sx > cols - 1) sx = cols - 1;
        acc += src[row + sx] * kernel[t + r];
      }
      tmp[row + x] = acc;
    }
  }

  const out = new Float32Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let acc = 0;
      for (let t = -r; t <= r; t++) {
        let sy = y + t;
        if (sy < 0) sy = 0; else if (sy > rows - 1) sy = rows - 1;
        acc += tmp[sy * cols + x] * kernel[t + r];
      }
      out[y * cols + x] = acc;
    }
  }
  return out;
}

/** 3×3 中值滤波，压掉深度图里的孤立噪点（尖刺） */
function median3(src, cols, rows) {
  const out = new Float32Array(src.length);
  const buf = new Float32Array(9);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy < 0 ? 0 : y + dy > rows - 1 ? rows - 1 : y + dy;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx < 0 ? 0 : x + dx > cols - 1 ? cols - 1 : x + dx;
          buf[n++] = src[yy * cols + xx];
        }
      }
      for (let i = 1; i < 9; i++) {
        const v = buf[i];
        let j = i - 1;
        while (j >= 0 && buf[j] > v) {
          buf[j + 1] = buf[j];
          j--;
        }
        buf[j + 1] = v;
      }
      out[y * cols + x] = buf[4];
    }
  }
  return out;
}

/**
 * 生成高度场
 * @returns Float32Array 长度 (nx+1)*(ny+1)，取值 0..1
 */
export function buildHeightField({ nx, ny, valueAt, params }) {
  const cols = nx + 1;
  const rows = ny + 1;
  const count = cols * rows;

  let h = new Float32Array(count);
  for (let y = 0; y < rows; y++) {
    const v = y / ny;
    for (let x = 0; x < cols; x++) {
      h[y * cols + x] = valueAt(x / nx, v);
    }
  }

  normalize(h);
  h = median3(h, cols, rows);

  // 平滑 + 反锐化掩模（细节增强）
  if (params.blur > 0.02) h = blurGrid(h, cols, rows, params.blur);
  if (params.detail > 0.01) {
    const hp = blurGrid(h, cols, rows, 1.1);
    for (let i = 0; i < count; i++) h[i] = h[i] + params.detail * (h[i] - hp[i]);
  }

  // 对比 / 伽马
  const c = params.contrast;
  const g = params.gamma;
  for (let i = 0; i < count; i++) {
    let v = (h[i] - 0.5) * c + 0.5;
    v = clamp01(v);
    if (g !== 1) v = Math.pow(v, g);
    h[i] = v;
  }

  normalize(h);

  if (params.source === 'invert') {
    for (let i = 0; i < count; i++) h[i] = 1 - h[i];
  }

  // 边缘羽化：让四周平滑落到 0，避免“悬崖”边
  const f = params.feather;
  if (f > 0.002) {
    const fx = Math.max(1, f * nx * 0.5);
    const fy = Math.max(1, f * ny * 0.5);
    for (let y = 0; y < rows; y++) {
      const ey = smoothstep(0, fy, Math.min(y, ny - y));
      for (let x = 0; x < cols; x++) {
        const ex = smoothstep(0, fx, Math.min(x, nx - x));
        const i = y * cols + x;
        h[i] = clamp01(h[i] * ex * ey);
      }
    }
  }

  return h;
}

/**
 * 高度场 → 三维网格（正面浮雕 + 背板 + 侧壁）
 */
export function buildReliefGroup({ heightField, nx, ny, aspect, params, texture, shellColor }) {
  const W = 2;
  const H = W * Math.min(4, Math.max(0.25, aspect));
  const depthW = Math.max(0.001, params.depth * W);
  const thickW = Math.max(0, params.thickness * W);

  const cols = nx + 1;
  const rows = ny + 1;
  const count = cols * rows;

  // ---------- 正面 ----------
  const pos = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const h = heightField[i];
      pos[i * 3] = (x / nx - 0.5) * W;
      pos[i * 3 + 1] = (0.5 - y / ny) * H;
      pos[i * 3 + 2] = h * depthW;
      uv[i * 2] = x / nx;
      uv[i * 2 + 1] = 1 - y / ny;
    }
  }

  const idx = new Uint32Array(nx * ny * 6);
  let k = 0;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const a = y * cols + x;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      idx[k++] = a; idx[k++] = c; idx[k++] = b;
      idx[k++] = b; idx[k++] = c; idx[k++] = d;
    }
  }

  const frontGeo = new THREE.BufferGeometry();
  frontGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  frontGeo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  frontGeo.setIndex(new THREE.BufferAttribute(idx, 1));
  frontGeo.computeVertexNormals();
  frontGeo.computeBoundingBox();

  if (texture) {
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    texture.needsUpdate = true;
  }

  const frontMat = new THREE.MeshStandardMaterial({
    map: texture || null,
    color: texture ? 0xffffff : 0xc9d2e0,
    roughness: 0.74,
    metalness: 0.02,
    // 无厚度时是开口薄片，需要双面，否则从背后看是空洞
    side: thickW > 1e-4 ? THREE.FrontSide : THREE.DoubleSide,
  });
  frontMat.wireframe = !!params.wireframe;

  const front = new THREE.Mesh(frontGeo, frontMat);
  front.name = 'relief_surface';
  front.castShadow = false;

  const group = new THREE.Group();
  group.name = 'PhotoRelief';
  group.add(front);

  // ---------- 背板 + 侧壁 ----------
  // 背面：镜像贴图的整片底板；侧面：取图片边缘色的实色石材
  let shellTris = 0;
  if (thickW > 1e-4) {
    const zBack = -thickW;

    const backGeo = new THREE.BufferGeometry();
    backGeo.setAttribute('position', new THREE.Float32BufferAttribute([
      -W / 2, -H / 2, zBack,
      -W / 2, H / 2, zBack,
      W / 2, H / 2, zBack,
      -W / 2, -H / 2, zBack,
      W / 2, H / 2, zBack,
      W / 2, -H / 2, zBack,
    ], 3));
    backGeo.setAttribute('uv', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 1, 1,
      0, 0, 1, 1, 1, 0,
    ], 2));
    backGeo.computeVertexNormals();

    const backMat = new THREE.MeshStandardMaterial({
      map: texture || null,
      color: texture ? 0xd3cdc3 : 0xd9d4c8,
      roughness: 0.92,
      metalness: 0.0,
      side: THREE.FrontSide,
    });
    backMat.wireframe = !!params.wireframe;

    const back = new THREE.Mesh(backGeo, backMat);
    back.name = 'relief_back';
    group.add(back);
    shellTris += 2;

    // 四条侧壁：沿周长取正面边缘顶点，向下拉到背板高度
    const sideVerts = [];
    const triSide = (p0, p1, p2) => {
      sideVerts.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
      shellTris += 1;
    };
    const quadSide = (p0, p1, p2, p3) => {
      triSide(p0, p1, p2);
      triSide(p0, p2, p3);
    };

    const edges = [
      { from: [0, 0], to: [nx, 0] },     // 上
      { from: [nx, 0], to: [nx, ny] },   // 右
      { from: [nx, ny], to: [0, ny] },   // 下
      { from: [0, ny], to: [0, 0] },     // 左
    ];

    for (const seg of edges) {
      const [x0, y0] = seg.from;
      const [x1, y1] = seg.to;
      const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
      for (let s = 0; s < steps; s++) {
        const t0 = s / steps;
        const t1 = (s + 1) / steps;
        const ia = Math.round(x0 + (x1 - x0) * t0) + Math.round(y0 + (y1 - y0) * t0) * cols;
        const ib = Math.round(x0 + (x1 - x0) * t1) + Math.round(y0 + (y1 - y0) * t1) * cols;
        const pa = [pos[ia * 3], pos[ia * 3 + 1], pos[ia * 3 + 2]];
        const pb = [pos[ib * 3], pos[ib * 3 + 1], pos[ib * 3 + 2]];
        quadSide(pa, pb, [pb[0], pb[1], zBack], [pa[0], pa[1], zBack]);
      }
    }

    const sideGeo = new THREE.BufferGeometry();
    sideGeo.setAttribute('position', new THREE.Float32BufferAttribute(sideVerts, 3));
    sideGeo.computeVertexNormals();

    const sideMat = new THREE.MeshStandardMaterial({
      color: shellColor || 0xd9d4c8,
      roughness: 0.9,
      metalness: 0.0,
      side: THREE.FrontSide,
    });
    sideMat.wireframe = !!params.wireframe;

    const sides = new THREE.Mesh(sideGeo, sideMat);
    sides.name = 'relief_sides';
    group.add(sides);
  }

  group.userData = {
    vertices: count,
    triangles: nx * ny * 2 + shellTris,
    width: W,
    height: H,
    depth: depthW + thickW,
  };

  return group;
}

/**
 * 主体立体化：按蒙版把主体从图里"抽"出来，做成闭合的立体
 * 正面 = 深度起伏，背面 = 平滑外鼓（或平面），四周由蒙版边缘收口
 */
export function buildSubjectGroup({ heightField, nx, ny, aspect, params, texture, alphaAt }) {
  const W = 2;
  const H = W * Math.min(4, Math.max(0.25, aspect));
  const cols = nx + 1;
  const rows = ny + 1;
  const count = cols * rows;

  const alpha = new Float32Array(count);
  for (let y = 0; y < rows; y++) {
    const v = y / ny;
    for (let x = 0; x < cols; x++) alpha[y * cols + x] = alphaAt(x / nx, v);
  }

  const inside = new Uint8Array(count);
  let inCount = 0;
  for (let i = 0; i < count; i++) {
    inside[i] = alpha[i] > 0.45 ? 1 : 0;
    inCount += inside[i];
  }
  if (inCount < 12) throw new Error('没识别到主体，试试换成主体更清晰的图片');

  // 高度在主体范围内重新拉伸，让起伏更明显
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < count; i++) {
    if (!inside[i]) continue;
    const h = heightField[i];
    if (h < mn) mn = h;
    if (h > mx) mx = h;
  }
  const span = mx - mn > 1e-6 ? mx - mn : 1;

  // 距离变换：每个顶点到主体外部的距离（单位=格），用来做边缘收口
  const INF = 1e9;
  const dist = new Float32Array(count);
  for (let i = 0; i < count; i++) dist[i] = inside[i] ? INF : 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      if (!inside[i]) continue;
      let d = dist[i];
      if (x > 0) d = Math.min(d, dist[i - 1] + 1);
      if (y > 0) {
        d = Math.min(d, dist[i - cols] + 1);
        if (x > 0) d = Math.min(d, dist[i - cols - 1] + 1.4142);
        if (x < cols - 1) d = Math.min(d, dist[i - cols + 1] + 1.4142);
      }
      dist[i] = d;
    }
  }
  for (let y = rows - 1; y >= 0; y--) {
    for (let x = cols - 1; x >= 0; x--) {
      const i = y * cols + x;
      if (!inside[i]) continue;
      let d = dist[i];
      if (x < cols - 1) d = Math.min(d, dist[i + 1] + 1);
      if (y < rows - 1) {
        d = Math.min(d, dist[i + cols] + 1);
        if (x < cols - 1) d = Math.min(d, dist[i + cols + 1] + 1.4142);
        if (x > 0) d = Math.min(d, dist[i + cols - 1] + 1.4142);
      }
      dist[i] = d;
    }
  }
  let maxD = 0;
  for (let i = 0; i < count; i++) if (inside[i] && dist[i] > maxD) maxD = dist[i];
  const radius = Math.max(1, maxD * 0.82);

  // 平滑距离场：倒角距离是台阶式的，直接用会在边缘出现锯齿小牙
  const smoothDist = new Float32Array(count);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      if (!inside[i]) { smoothDist[i] = 0; continue; }
      let acc = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= cols) continue;
          const j = yy * cols + xx;
          acc += inside[j] ? dist[j] : 0;
          n++;
        }
      }
      smoothDist[i] = n ? acc / n : dist[i];
    }
  }

  const A = Math.max(0.02, params.depth) * W * 0.62;
  const B = Math.max(0, params.thickness) * W * 2.0;

  const zFront = new Float32Array(count);
  const zBack = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    if (!inside[i]) continue;
    const t = Math.min(1, Math.max(0, (smoothDist[i] - 1.4) / radius));
    const s = Math.sqrt(t * (2 - t)); // 0（边缘）→ 1（深处）
    const prof = Math.pow(s, 0.55);   // 靠边时不要衰减太快，保住起伏
    const hn = (heightField[i] - mn) / span;
    zFront[i] = A * (0.12 + 0.88 * hn) * prof;
    zBack[i] = -B * s;
  }

  // ---------- 网格：正面 + 背面（UV 共用同一张图） ----------
  const pos = new Float32Array(count * 2 * 3);
  const uv = new Float32Array(count * 2 * 2);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const px = (x / nx - 0.5) * W;
      const py = (0.5 - y / ny) * H;
      pos[i * 3] = px; pos[i * 3 + 1] = py; pos[i * 3 + 2] = zFront[i];
      pos[(i + count) * 3] = px; pos[(i + count) * 3 + 1] = py; pos[(i + count) * 3 + 2] = zBack[i];
      uv[i * 2] = x / nx; uv[i * 2 + 1] = 1 - y / ny;
      uv[(i + count) * 2] = x / nx; uv[(i + count) * 2 + 1] = 1 - y / ny;
    }
  }

  const index = [];
  let tris = 0;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const a = y * cols + x;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      if (!(inside[a] && inside[b] && inside[c] && inside[d])) continue;
      index.push(a, c, b, b, c, d);                       // 正面，法线朝 +Z
      index.push(a + count, b + count, c + count, b + count, d + count, c + count); // 背面
      tris += 4;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(index);
  geo.computeVertexNormals();

  if (texture) {
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    texture.needsUpdate = true;
  }
  const mat = new THREE.MeshStandardMaterial({
    map: texture || null,
    color: texture ? 0xffffff : 0xc9d2e0,
    roughness: 0.78,
    metalness: 0.02,
    side: THREE.FrontSide,
  });
  mat.wireframe = !!params.wireframe;

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'subject_mesh';

  const group = new THREE.Group();
  group.name = 'Subject';
  group.add(mesh);

  // 统一缩放：长边 = 2 个单位，居中到原点
  const box = new THREE.Box3().setFromObject(group);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const k = 2 / Math.max(size.x, size.y, 1e-3);
  group.scale.setScalar(k);
  group.position.set(-center.x * k, -center.y * k, -center.z * k);

  group.userData = {
    vertices: count * 2,
    triangles: tris,
    width: size.x * k,
    height: size.y * k,
    depth: size.z * k,
  };

  return group;
}

export function disposeObject(obj) {
  obj.traverse((child) => {
    if (child.geometry) child.geometry.dispose();
    if (child.material) {
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      for (const m of mats) {
        if (m.map) m.map.dispose();
        m.dispose();
      }
    }
  });
}