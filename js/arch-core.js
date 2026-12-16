import * as THREE from '../vendor/three.module.js';

/* ==================================================================
 * 古建/建筑立面 → 三维体量推断
 *
 * 与"主体 3D"（把主体挤成一块泡状实体）不同，这里按建筑逻辑建模：
 *   台基 → 墙身（正/背/侧）→ 腰檐 → 大屋顶（庑殿式带举折与翼角）
 * 正立面用照片做浮雕，侧面按同一套开间/柱廊/腰线规律程序化生成，
 * 屋顶用真实的举折曲面（坡度≈30°）而不是把照片立起来。
 * ================================================================== */

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;

function canvasOf(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

function texFromCanvas(c, repeatX = 1, repeatY = 1) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  t.repeat.set(repeatX, repeatY);
  t.needsUpdate = true;
  return t;
}

function noise(g, w, h, amount = 0.05, step = 2) {
  const img = g.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (Math.random() - 0.5) * 255 * amount;
    d[i] = clamp(d[i] + n, 0, 255);
    d[i + 1] = clamp(d[i + 1] + n, 0, 255);
    d[i + 2] = clamp(d[i + 2] + n, 0, 255);
  }
  g.putImageData(img, 0, 0);
}

/* ---------------- 程序化材质 ---------------- */

/** 琉璃瓦：沿坡向下的瓦垄 + 横向瓦茬 */
export function makeTileCanvas() {
  const S = 256;
  const c = canvasOf(S, S);
  const g = c.getContext('2d');
  g.fillStyle = '#a83c26';
  g.fillRect(0, 0, S, S);
  const ridge = 16;
  for (let x = 0; x < S; x += ridge) {
    const lg = g.createLinearGradient(x, 0, x + ridge, 0);
    lg.addColorStop(0, '#7d2a19');
    lg.addColorStop(0.18, '#b2472f');
    lg.addColorStop(0.5, '#cf5f42');
    lg.addColorStop(0.82, '#b0432b');
    lg.addColorStop(1, '#7d2a19');
    g.fillStyle = lg;
    g.fillRect(x, 0, ridge, S);
  }
  g.strokeStyle = 'rgba(60,16,10,.30)';
  g.lineWidth = 1.4;
  for (let y = 0; y < S; y += 13) {
    g.beginPath();
    g.moveTo(0, y + 0.5);
    g.lineTo(S, y + 0.5);
    g.stroke();
  }
  noise(g, S, S, 0.06);
  return c;
}

/** 汉白玉/石作 */
export function makeStoneCanvas() {
  const S = 256;
  const c = canvasOf(S, S);
  const g = c.getContext('2d');
  g.fillStyle = '#e2dacb';
  g.fillRect(0, 0, S, S);
  g.strokeStyle = 'rgba(140,128,110,.22)';
  g.lineWidth = 1;
  for (let y = 32; y < S; y += 32) {
    g.beginPath();
    g.moveTo(0, y + 0.5);
    g.lineTo(S, y + 0.5);
    g.stroke();
  }
  for (let y = 0; y < S; y += 32) {
    const off = (y / 32) % 2 ? 32 : 0;
    for (let x = off; x < S; x += 64) {
      g.beginPath();
      g.moveTo(x + 0.5, y);
      g.lineTo(x + 0.5, y + 32);
      g.stroke();
    }
  }
  noise(g, S, S, 0.045);
  return c;
}

/**
 * 侧立面：与正立面同一套开间规律
 * 石台基 / 下层柱廊拱窗 / 栏杆 / 上层拱窗 / 阁楼直棂窗 / 檐口
 * 颜色从正立面贴图里取（石作、抹灰各取中位色），保证四面同源。
 */
export function makeSideCanvas(bodyH, depth, skirtAt = 0.55, palette = null, bays = 5) {
  const W = 800;
  const H = Math.round((W * bodyH) / Math.max(0.001, depth));
  const c = canvasOf(W, H);
  const g = c.getContext('2d');
  const Y = (v) => H * (1 - v); // v: 0 底 → 1 顶

  const stone = (palette && palette.stone) || '#e8e0d1';
  const stoneDark = (palette && palette.stoneDark) || '#cdc4b2';
  const plaster = (palette && palette.plaster) || '#e7b7ac';
  const plasterDark = (palette && palette.plasterDark) || '#cf9d93';

  // 墙身：抹灰底。照片里墙是匀净的粉色，只在贴地一段略暗
  const bg = g.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, plaster);
  bg.addColorStop(0.7, plaster);
  bg.addColorStop(1, plasterDark);
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);

  // bays 由 buildArchGroup 按“正面柱距模数 × 进深”推算，不再写死
  const colW = W * 0.032;
  const margin = W * 0.035;

  const archWindow = (cx, cy, w, h, inset, glass) => {
    // 石券框
    g.fillStyle = stone;
    g.beginPath();
    g.moveTo(cx - w / 2, cy + h / 2);
    g.lineTo(cx - w / 2, cy - h / 2 + w / 2);
    g.arc(cx, cy - h / 2 + w / 2, w / 2, Math.PI, 0);
    g.lineTo(cx + w / 2, cy + h / 2);
    g.closePath();
    g.fill();
    // 洞口
    const iw = w - inset * 2;
    g.fillStyle = glass;
    g.beginPath();
    g.moveTo(cx - iw / 2, cy + h / 2 - inset);
    g.lineTo(cx - iw / 2, cy - h / 2 + w / 2);
    g.arc(cx, cy - h / 2 + w / 2, iw / 2, Math.PI, 0);
    g.lineTo(cx + iw / 2, cy + h / 2 - inset);
    g.closePath();
    g.fill();
    // 窗棂
    g.strokeStyle = 'rgba(90,40,30,.6)';
    g.lineWidth = Math.max(1, W / 420);
    g.beginPath();
    g.moveTo(cx, cy - h / 2 + iw / 2);
    g.lineTo(cx, cy + h / 2 - inset);
    g.stroke();
    g.beginPath();
    g.moveTo(cx - iw / 2, cy + h * 0.06);
    g.lineTo(cx + iw / 2, cy + h * 0.06);
    g.stroke();
  };

  const column = (x, y0, y1) => {
    const lg = g.createLinearGradient(x - colW / 2, 0, x + colW / 2, 0);
    lg.addColorStop(0, stoneDark);
    lg.addColorStop(0.35, '#ffffff');
    lg.addColorStop(0.7, stone);
    lg.addColorStop(1, stoneDark);
    g.fillStyle = lg;
    g.fillRect(x - colW / 2, Y(y1), colW, Y(y0) - Y(y1));
    // 柱头
    g.fillStyle = stone;
    g.fillRect(x - colW * 0.9, Y(y1), colW * 1.8, H * 0.012);
    g.fillRect(x - colW * 0.8, Y(y0 + 0.012), colW * 1.6, H * 0.012);
  };

  // 台基
  g.fillStyle = stone;
  g.fillRect(0, Y(0.055), W, H - Y(0.055));
  g.fillStyle = 'rgba(120,110,95,.28)';
  g.fillRect(0, Y(0.062), W, 2);

  // 下层柱廊（0.075 → 0.375）
  const lowTop = 0.375;
  const bayW = (W - margin * 2) / bays;
  for (let i = 0; i < bays; i++) {
    const cx = margin + bayW * (i + 0.5);
    archWindow(cx, Y(0.235), bayW * 0.62, H * 0.245, W * 0.012, '#4b2b25');
  }
  for (let i = 0; i <= bays; i++) {
    const x = margin + bayW * i;
    column(x, 0.083, lowTop);
  }
  // 下层檐部
  g.fillStyle = '#e8e0d1';
  g.fillRect(0, Y(lowTop), W, H * 0.018);
  g.fillStyle = 'rgba(90,80,70,.22)';
  g.fillRect(0, Y(lowTop - 0.018), W, H * 0.006);

  // 栏杆（lowTop → +0.05）
  const balTop = lowTop + 0.05;
  g.fillStyle = '#e6ddcd';
  g.fillRect(margin * 0.4, Y(balTop), W - margin * 0.8, H * 0.028);
  g.fillStyle = '#d8cfbe';
  const balN = 26;
  for (let i = 0; i < balN; i++) {
    const x = margin * 0.4 + ((W - margin * 0.8) / balN) * (i + 0.5);
    g.fillRect(x - W * 0.006, Y(balTop) + H * 0.006, W * 0.012, H * 0.05);
  }
  g.fillStyle = '#efe7d8';
  g.fillRect(margin * 0.4, Y(balTop + 0.05), W - margin * 0.8, H * 0.012);

  // 上层柱廊（balTop+0.05 → skirtAt）：与下层同开间，拱窗更高
  const upTop = skirtAt;
  const upBot = balTop + 0.05;
  const upMid = (upTop + upBot) / 2;
  for (let i = 0; i < bays; i++) {
    const cx = margin + bayW * (i + 0.5);
    archWindow(cx, Y(upMid), bayW * 0.58, H * (upTop - upBot) * 0.62, W * 0.011, '#5a3229');
  }
  for (let i = 0; i <= bays; i++) {
    const x = margin + bayW * i;
    column(x, upBot, upTop);
  }
  // 腰檐位置（3D 腰檐会盖住这里，画深色阴影带避免缝隙发白）
  g.fillStyle = '#7a3a2a';
  g.fillRect(0, Y(upTop + 0.045), W, H * 0.06);

  // 阁楼层（腰檐上方 → 檐口）：外廊栏杆 + 直棂窗 + 转角石柱
  const atticBot = upTop + 0.05;
  const atticTop = 0.935;
  // 阁楼层外廊：一条浅色栏板 + 压顶
  g.fillStyle = '#e9e0d0';
  g.fillRect(margin * 0.5, Y(atticBot + 0.05), W - margin, H * 0.012);
  for (let k = 0; k < 22; k++) {
    const x = margin * 0.5 + ((W - margin) / 22) * (k + 0.5);
    g.fillStyle = 'rgba(228,218,200,.95)';
    g.fillRect(x - W * 0.005, Y(atticBot + 0.05), W * 0.010, H * 0.042);
  }
  g.fillStyle = '#f2ebdc';
  g.fillRect(margin * 0.5, Y(atticBot + 0.05), W - margin, H * 0.010);
  for (let i = 0; i < 3; i++) {
    const cx = W * (0.25 + i * 0.25);
    const w = W * 0.155;
    const y0 = Y(atticBot + 0.085);
    const y1 = Y(atticTop - 0.025);
    g.fillStyle = '#7d4033';
    g.fillRect(cx - w / 2, y1, w, y0 - y1);
    g.strokeStyle = 'rgba(240,225,205,.7)';
    g.lineWidth = Math.max(1, W / 500);
    for (let k = 1; k < 9; k++) {
      const x = cx - w / 2 + (w / 9) * k;
      g.beginPath();
      g.moveTo(x, y1);
      g.lineTo(x, y0);
      g.stroke();
    }
    g.strokeStyle = 'rgba(235,220,200,.9)';
    g.lineWidth = Math.max(1.5, W / 240);
    g.strokeRect(cx - w / 2, y1, w, y0 - y1);
  }

  // 转角石柱：与正立面两端的石柱呼应，避免侧墙"素面"
  for (const x of [0, W]) {
    g.fillStyle = stone;
    g.fillRect(x - W * 0.028, Y(atticTop), W * 0.056, H - Y(atticTop));
    g.fillStyle = 'rgba(255,255,255,.35)';
    g.fillRect(x - W * 0.028, Y(atticTop), W * 0.012, H - Y(atticTop));
    g.fillStyle = 'rgba(90,80,70,.18)';
    g.fillRect(x + W * 0.016, Y(atticTop), W * 0.012, H - Y(atticTop));
  }

  // 檐口
  g.fillStyle = '#ece5d6';
  g.fillRect(0, Y(1), W, H * 0.065);
  g.fillStyle = 'rgba(100,90,78,.28)';
  g.fillRect(0, Y(atticTop), W, H * 0.008);

  noise(g, W, H, 0.03);
  return c;
}

/* ---------------- 立面检测 ---------------- */

/**
 * 从照片里找建筑：先找"最高的那片琉璃瓦屋顶"定屋檐线，
 * 再在屋檐下方量墙身（白色石作 + 粉色抹灰）的实际宽度。
 * 只看颜色与连通性，不依赖特定建筑类型。
 */
export function detectHall(pixels, w, h, roi = null) {
  // roi（采样坐标 {x,y,w,h}）：用户框选的主体范围；只在该范围内找屋顶 / 量墙身。
  // 不传 roi 时在全图自动找“最高的那片琉璃瓦屋顶”。
  const rx0 = roi ? Math.max(0, Math.floor(roi.x)) : 0;
  const ry0 = roi ? Math.max(0, Math.floor(roi.y)) : 0;
  const rx1 = roi ? Math.min(w, Math.ceil(roi.x + roi.w)) : w;
  const ry1 = roi ? Math.min(h, Math.ceil(roi.y + roi.h)) : Math.floor(h * 0.62);

  const red = new Uint8Array(w * h);
  const wall = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const r = pixels[p], g = pixels[p + 1], b = pixels[p + 2];
    if (r > 92 && r - g > 28 && r - b > 42 && g - b > -22) red[i] = 1;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const isPink = r > 140 && r - g > 14 && r - g < 78 && Math.abs(g - b) < 40 && g > 95;
    const isStone = lum > 175 && Math.abs(r - b) < 45 && r >= g - 8;
    if (isPink || isStone) wall[i] = 1;
  }

  const fallback = () => {
    if (roi) {
      const rw = rx1 - rx0, rh = ry1 - ry0;
      return {
        ok: false,
        cx: rx0 + rw / 2,
        bodyW: rw * 0.8,
        eaveY: ry0 + rh * 0.26,
        bodyBottom: ry1,
        roofW: rw * 0.8,
        roofTop: ry0,
      };
    }
    return {
      ok: false,
      cx: w * 0.5,
      bodyW: w * 0.5,
      eaveY: h * 0.19,
      bodyBottom: h * 0.62,
      roofW: w * 0.54,
    };
  };

  // 连通域：取“顶边最高”的红色块（最高的屋顶 = 主体建筑）；框选时只在 roi 内找
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let best = null;
  for (let y = ry0; y < ry1; y++) {
    for (let x = rx0; x < rx1; x++) {
      const s = y * w + x;
      if (!red[s] || seen[s]) continue;
      let sp = 0;
      stack[sp++] = s;
      seen[s] = 1;
      let minX = x, maxX = x, minY = y, maxY = y, n = 0;
      while (sp > 0) {
        const cur = stack[--sp];
        const cy = (cur / w) | 0;
        const cx2 = cur - cy * w;
        n++;
        if (cx2 < minX) minX = cx2;
        if (cx2 > maxX) maxX = cx2;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        for (let k = 0; k < 4; k++) {
          const nx2 = cx2 + (k === 0 ? 1 : k === 1 ? -1 : 0);
          const ny2 = cy + (k === 2 ? 1 : k === 3 ? -1 : 0);
          if (nx2 < rx0 || nx2 >= rx1 || ny2 < ry0 || ny2 >= ry1) continue;
          const j = ny2 * w + nx2;
          if (red[j] && !seen[j]) {
            seen[j] = 1;
            stack[sp++] = j;
          }
        }
      }
      if (n < 400) continue;
      if (!best || minY < best.minY || (minY === best.minY && n > best.n)) {
        best = { n, minX, maxX, minY, maxY };
      }
    }
  }
  if (!best) return fallback();

  const eaveY = best.maxY;
  const roofW = best.maxX - best.minX;
  let cx = (best.minX + best.maxX) / 2;

  // 墙身实测宽度：屋檐下方取若干行，找石作/抹灰的水平范围（框选时限制在 roi 内）
  const wallYMax = roi ? Math.min(ry1 - 1, h - 2) : h - 2;
  const wallXMax = roi ? rx1 - 1 : w - 1;
  const widths = [];
  const centers = [];
  const y0 = Math.max(ry0, Math.min(wallYMax, Math.round(eaveY + roofW * 0.1)));
  const y1 = Math.max(y0, Math.min(wallYMax, Math.round(eaveY + roofW * 0.42)));
  for (let y = y0; y <= y1; y++) {
    let lo = -1, hi = -1;
    const xa = Math.max(rx0, Math.round(cx - roofW * 0.82));
    const xb = Math.min(wallXMax, Math.round(cx + roofW * 0.82));
    for (let x = xa; x <= xb; x++) {
      if (wall[y * w + x]) {
        if (lo < 0) lo = x;
        hi = x;
      }
    }
    if (lo >= 0 && hi - lo > roofW * 0.45) {
      widths.push(hi - lo);
      centers.push((lo + hi) / 2);
    }
  }

  let bodyW = roofW * 0.97;
  if (widths.length > 3) {
    widths.sort((a, b) => a - b);
    centers.sort((a, b) => a - b);
    const med = widths[widths.length >> 1];
    if (med > roofW * 0.5 && med < roofW * 1.6) bodyW = med;
    cx = centers[centers.length >> 1];
  }

  // 三层楼阁的立面高宽比经验值 ≈ 0.70
  // 略微内缩 2.5%：避免把墙外的天空/树影裁进贴图边缘
  bodyW *= 0.975;
  const bodyBottom = Math.min(roi ? ry1 - 1 : h - 2, eaveY + bodyW * 0.7);

  return { ok: true, cx, bodyW, eaveY, bodyBottom, roofW, roofTop: best.minY };
}

/** 把主立面裁成独立贴图，并修掉挡在建筑前面的水柱等遮挡物 */
export function cropFacade(img, det, outW = 1400) {
  const sx = det.cx - det.bodyW / 2;
  const sy = det.eaveY;
  const sw = det.bodyW;
  const sh = det.bodyBottom - det.eaveY;

  const scale = outW / Math.max(1, sw);
  const c = canvasOf(outW, sh * scale);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);

  deSky(g, c.width, c.height);
  patchOccluder(g, c.width, c.height);
  return c;
}

/**
 * 裁切框是矩形的，但建筑轮廓不是：屋顶出檐以外、阁楼墙身以外的天空会被一起裁进来，
 * 贴到墙上就是一条淡蓝色竖带。这里把"从左右边缘连进来的天空"用墙身镜像补掉。
 */
function deSky(g, W, H) {
  const data = g.getImageData(0, 0, W, H);
  const d = data.data;
  const isSky = (i) => {
    const r = d[i], gg = d[i + 1], b = d[i + 2];
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
    const lum = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
    // 放宽到淡蓝 / 灰蓝天空（含树影前的亮天空）；白柱、粉墙 b-r 为负，不会被误判
    return b - r > 4 && b > 118 && mx - mn < 74 && lum > 112 && gg > r - 36;
  };
  const yMax = Math.round(H * 0.82);
  for (let y = 0; y < yMax; y++) {
    const row = y * W;
    let xl = 0;
    while (xl < W && isSky((row + xl) * 4)) xl++;
    if (xl > 1 && xl < W * 0.42) {
      for (let x = 0; x < xl; x++) {
        const si = (row + Math.min(W - 1, 2 * xl - x)) * 4;
        const di = (row + x) * 4;
        d[di] = d[si]; d[di + 1] = d[si + 1]; d[di + 2] = d[si + 2];
      }
    }
    let xr = W - 1;
    while (xr >= 0 && isSky((row + xr) * 4)) xr--;
    if (xr < W - 2 && xr > W * 0.58) {
      for (let x = xr + 1; x < W; x++) {
        const si = (row + Math.max(0, 2 * xr - x)) * 4;
        const di = (row + x) * 4;
        d[di] = d[si]; d[di + 1] = d[si + 1]; d[di + 2] = d[si + 2];
      }
    }
  }
  g.putImageData(data, 0, 0);
}

/**
 * 立面正中常被喷泉/雕像挡住。水柱取"冷白"（汉白玉柱是暖白，靠色温能分开），
 * 检出后按"开间模数"平移到相邻的干净开间取样补回：同一栋楼的柱距、窗宽是重复的，
 * 平移一个开间比拉伸/模糊更符合建筑本身。
 */
function patchOccluder(g, W, H) {
  const data = g.getImageData(0, 0, W, H);
  const d = data.data;
  const x0 = Math.floor(W * 0.3), x1 = Math.ceil(W * 0.7);
  const at = (x, y) => (y * W + x) * 4;

  const coolWhite = (i, strong) => {
    const r = d[i], gg = d[i + 1], b = d[i + 2];
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
    return strong
      ? b - r >= 4 && mx > 175 && mx - mn < 28
      : b - r >= 0 && mx > 150 && mx - mn < 38;
  };

  // 逐列统计水花占比，找出水柱所在的横向范围
  const strict = new Uint8Array(W * H);
  for (let x = x0; x < x1; x++) {
    for (let y = 0; y < H; y++) {
      if (coolWhite(at(x, y), true)) strict[y * W + x] = 1;
    }
  }
  let left = -1, right = -1;
  for (let x = x0; x < x1; x++) {
    let n = 0;
    for (let y = 0; y < H; y++) if (strict[y * W + x]) n++;
    if (n > H * 0.14) {
      if (left < 0) left = x;
      right = x;
    }
  }
  if (left < 0) return;
  const minW = Math.round(W * 0.05);
  if (right - left + 1 < minW) {
    const pad = Math.ceil((minW - (right - left + 1)) / 2);
    left -= pad;
    right += pad;
  }
  left = Math.max(2, left);
  right = Math.min(W - 3, right);
  if (right - left < 6) return;

  // 掩膜：水花核心 + 横向外扩，外扩圈里再按"弱冷白"补齐水雾
  const pad = 7;
  const mask = new Uint8Array(W * H);
  const lo = Math.max(0, left - pad), hi = Math.min(W - 1, right + pad);
  for (let x = lo; x <= hi; x++) {
    for (let y = 0; y < H; y++) {
      if (!strict[y * W + x]) continue;
      for (let k = -pad; k <= pad; k++) {
        const xx = x + k;
        if (xx < 0 || xx >= W) continue;
        mask[y * W + xx] = 1;
      }
    }
  }
  for (let x = lo; x <= hi; x++) {
    for (let y = 0; y < H; y++) {
      if (mask[y * W + x] && !coolWhite(at(x, y), false)) mask[y * W + x] = 0;
    }
  }

  // 在无水扰动的下段找"开间周期"：把右侧干净带按 s 平移到左侧，取最相似的那个 s
  const yr = [];
  for (let y = Math.floor(H * 0.8); y < H * 0.96; y += 2) yr.push(y);
  let bestS = Math.round(W * 0.2), bestScore = Infinity;
  const sMin = Math.max(12, Math.round(W * 0.08));
  const sMax = Math.round(W * 0.3);
  for (let s = sMin; s <= sMax; s += 2) {
    let tot = 0, n = 0;
    for (let x = right + 8; x < Math.min(W - 1, right + 200); x += 3) {
      const sx = x - s;
      if (sx < 1) continue;
      for (const y of yr) {
        const a = at(x, y), b = at(sx, y);
        tot += Math.abs(d[a] - d[b]) + Math.abs(d[a + 1] - d[b + 1]) + Math.abs(d[a + 2] - d[b + 2]);
        n++;
      }
    }
    if (n && tot / n < bestScore) { bestScore = tot / n; bestS = s; }
  }

  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      if (!mask[y * W + x]) continue;
      const src = Math.max(0, x - bestS);
      const si = at(src, y), di = at(x, y);
      d[di] = d[si]; d[di + 1] = d[si + 1]; d[di + 2] = d[si + 2];
    }
  }
  g.putImageData(data, 0, 0);
}

/* ---------------- 几何 ---------------- */

function countTris(geo) {
  const idx = geo.index;
  return idx ? idx.count / 3 : geo.attributes.position.count / 3;
}

/**
 * 庑殿式屋顶曲面：四条坡面各一张网格。
 * insetMax = 深度一半 + 出檐 时收成一条正脊；= 出檐 时收成贴着墙身的腰檐。
 */
function hipSurface({ halfW, halfD, insetMax, h, yBase, curve = 1.35, flare = 0.05, rings = 16, segs = 40, tMax = 1 }) {
  const faces = [];
  const py = (t) => yBase + h * Math.pow(t, curve);
  const lift = (t, x, z) => {
    const c = Math.min(Math.abs(x) / halfW, Math.abs(z) / halfD);
    return flare * Math.pow(1 - t, 2) * Math.pow(clamp(c, 0, 1), 6);
  };

  const inset = (t) => insetMax * t;

  for (let f = 0; f < 4; f++) {
    const pos = [];
    const uv = [];
    const idx = [];
    for (let j = 0; j <= rings; j++) {
      const t = (j / rings) * tMax;
      const ins = inset(t);
      const hw = Math.max(0.0005, halfW - ins);
      const hd = Math.max(0.0005, halfD - ins);
      const y = py(t);
      for (let i = 0; i <= segs; i++) {
        const u = i / segs;
        let x, z;
        if (f === 0) { x = lerp(-hw, hw, u); z = hd; }          // 前坡
        else if (f === 1) { x = lerp(hw, -hw, u); z = -hd; }     // 后坡
        else if (f === 2) { x = -hw; z = lerp(-hd, hd, u); }     // 左坡
        else { x = hw; z = lerp(hd, -hd, u); }                   // 右坡
        pos.push(x, y + lift(t, x, z), z);
        uv.push(u * 2.6, t * 4.5);
      }
    }
    const rowLen = segs + 1;
    for (let j = 0; j < rings; j++) {
      for (let i = 0; i < segs; i++) {
        const a = j * rowLen + i;
        const b = a + 1;
        const c = a + rowLen;
        const e = c + 1;
        idx.push(a, b, e, a, e, c);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    faces.push(geo);
  }
  return faces;
}

/** 檐下平顶（把出檐和墙身之间的空隙封住，避免从下往上看是空的） */
function soffitGeometry(halfW, halfD, out, y) {
  const iw = halfW, id = halfD;
  const ow = halfW + out, od = halfD + out;
  const pos = [], idx = [];
  const inner = [[-iw, id], [iw, id], [iw, -id], [-iw, -id]];
  const outer = [[-ow, od], [ow, od], [ow, -od], [-ow, -od]];
  for (let s = 0; s < 4; s++) {
    const a = inner[s], b = inner[(s + 1) % 4];
    const c = outer[(s + 1) % 4], d = outer[s];
    const base = pos.length / 3;
    // 逆时针（法线朝下）
    pos.push(a[0], y, a[1], b[0], y, b[1], c[0], y, c[1], d[0], y, d[1]);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** 檐口竖带（瓦口），绕四周一圈 */
function fasciaGeometry(halfW, halfD, out, yTop, hgt) {
  const ow = halfW + out, od = halfD + out;
  const pts = [[-ow, od], [ow, od], [ow, -od], [-ow, -od]];
  const pos = [], idx = [];
  for (let s = 0; s < 4; s++) {
    const a = pts[s], b = pts[(s + 1) % 4];
    const base = pos.length / 3;
    pos.push(a[0], yTop, a[1], b[0], yTop, b[1], b[0], yTop - hgt, b[1], a[0], yTop - hgt, a[1]);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

const DEFAULT_ARCH = {
  depthRatio: 0.55,
  roofH: 0.2,
  eave: 0.06,
  flare: 0.028,
  reliefAmp: 0.014,
  skirtAt: 0.635,
  plinthH: 0.042,
  plinthOut: 0.035,
  sideBays: 0, // 0 = 按正面柱距模数与进深自动推算
};

/** 从正立面贴图取石作/抹灰的代表色，侧墙沿用同一套配色 */
function paletteOf(canvas) {
  const w = Math.min(160, canvas.width);
  const h = Math.max(1, Math.round((canvas.height / canvas.width) * w));
  const c = canvasOf(w, h);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(canvas, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;

  const stoneBag = [];
  const plasterBag = [];
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], gg = d[i + 1], b = d[i + 2];
    const lum = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
    if (lum > 168 && Math.abs(r - b) < 40) stoneBag.push([r, gg, b]);
    // 墙身取"亮而偏红"的样本：木作、阴影也是暖色，但暗得多，靠亮度把它们排掉
    else if (lum > 140 && r > 150 && r - gg > 16 && r - gg < 90 && Math.abs(gg - b) < 34) plasterBag.push([r, gg, b]);
  }
  const median = (bag, fallback) => {
    if (!bag.length) return fallback;
    const pick = (k) => {
      const arr = bag.map((v) => v[k]).sort((a, b) => a - b);
      return arr[arr.length >> 1];
    };
    return `rgb(${pick(0)},${pick(1)},${pick(2)})`;
  };
  const scale = (css, f) => {
    const m = css.match(/rgb\((\d+),(\d+),(\d+)\)/);
    if (!m) return css;
    const cl = (v) => Math.max(0, Math.min(255, Math.round(v * f)));
    return `rgb(${cl(+m[1])},${cl(+m[2])},${cl(+m[3])})`;
  };

  const stone = median(stoneBag, '#e8e0d1');
  // 抹灰取"较亮的那一档"：受光面才代表这栋楼的墙色，暗部是被屋檐压住的阴影
  const plaster = plasterBag.length > 24
    ? (() => {
        const lumOf = (v) => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
        plasterBag.sort((a, b) => lumOf(a) - lumOf(b));
        const pick = plasterBag[Math.floor(plasterBag.length * 0.6)];
        return `rgb(${pick[0]},${pick[1]},${pick[2]})`;
      })()
    : median(plasterBag, '#e0b0a6');
  return {
    stone,
    stoneDark: scale(stone, 0.82),
    plaster,
    plasterDark: scale(plaster, 0.88),
  };
}

/**
 * 用主立面贴图 + 建筑比例生成一栋完整的三维建筑
 */
export function buildArchGroup({ facadeCanvas, reliefAt, aspect, params = {} }) {
  const P = { ...DEFAULT_ARCH, ...params };
  const W = 2;
  const bodyH = clamp(aspect, 0.25, 1.6) * W;
  const D = P.depthRatio * W;
  const halfW = W / 2;
  const halfD = D / 2;
  const plinthH = P.plinthH * W;
  const plinthOut = P.plinthOut * W;
  const roofH = P.roofH * W;
  const eave = P.eave * W;
  const skirtAt = clamp(P.skirtAt, 0.3, 0.85);
  const yTop = plinthH + bodyH;
  const ySkirt = plinthH + bodyH * skirtAt;

  const group = new THREE.Group();
  group.name = 'Architecture';

  const tileTex = texFromCanvas(makeTileCanvas(), 1, 1);
  const stoneTex = texFromCanvas(makeStoneCanvas(), 1, 1);

  const matTile = new THREE.MeshStandardMaterial({ map: tileTex, roughness: 0.93, metalness: 0.0 });
  const matStone = new THREE.MeshStandardMaterial({ map: stoneTex, roughness: 0.86, metalness: 0.0 });
  const matTrim = new THREE.MeshStandardMaterial({ color: 0x2f3f63, roughness: 0.7, metalness: 0.05 });
  const matFacade = new THREE.MeshStandardMaterial({ map: texFromCanvas(facadeCanvas), roughness: 0.85, metalness: 0 });
  matFacade.map.wrapS = matFacade.map.wrapT = THREE.ClampToEdgeWrapping;
  // 侧面开间数按“与正面同一柱距模数”推算：正面约 6.2 个开间/面阔，
  // 侧面进深 D 方向按同一柱距排开间，得到 3~7 间。单张正立面无法实测进深，
  // 因此这是符合“开间模数统一”的合理推断，而非测量值。
  const sideBays = P.sideBays > 0 ? P.sideBays : clamp(Math.round(D / (W / 6.2)), 3, 7);
  const sideCanvas = makeSideCanvas(bodyH, D, skirtAt, paletteOf(facadeCanvas), sideBays);
  const matSide = new THREE.MeshStandardMaterial({ map: texFromCanvas(sideCanvas), roughness: 0.82, metalness: 0 });
  matSide.map.wrapS = matSide.map.wrapT = THREE.ClampToEdgeWrapping;

  /* --- 台基 --- */
  const plinth = new THREE.Mesh(
    new THREE.BoxGeometry(W + plinthOut * 2, plinthH, D + plinthOut * 2),
    matStone
  );
  plinth.position.set(0, plinthH / 2, 0);
  plinth.name = 'plinth';
  plinth.material.map.repeat.set(3, 0.4);
  group.add(plinth);

  /* --- 正立面（照片 + 浮雕起伏） --- */
  const nx = Math.max(40, Math.round(params.segments || 180));
  const ny = Math.max(20, Math.round((nx * bodyH) / W));
  const frontPos = [], frontUv = [], frontIdx = [];
  const backPos = [], backUv = [], backIdx = [];
  const amp = P.reliefAmp * W;
  for (let j = 0; j <= ny; j++) {
    const v = j / ny;               // 0 底 → 1 顶
    for (let i = 0; i <= nx; i++) {
      const u = i / nx;
      const x = -halfW + u * W;
      const y = plinthH + v * bodyH;
      const r = clamp(reliefAt ? reliefAt(u, v) : 0.5, 0, 1);
      frontPos.push(x, y, halfD + amp * r);
      frontUv.push(i / nx, j / ny);
      backPos.push(x, y, -halfD - amp * r);
      backUv.push(i / nx, j / ny);
    }
  }
  const rowLen = nx + 1;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const a = j * rowLen + i, b = a + 1, c = a + rowLen, e = c + 1;
      frontIdx.push(a, b, e, a, e, c);
      backIdx.push(a, e, b, a, c, e); // 反向绕序，法线朝后
    }
  }
  const gFront = new THREE.BufferGeometry();
  gFront.setAttribute('position', new THREE.Float32BufferAttribute(frontPos, 3));
  gFront.setAttribute('uv', new THREE.Float32BufferAttribute(frontUv, 2));
  gFront.setIndex(frontIdx);
  gFront.computeVertexNormals();
  const front = new THREE.Mesh(gFront, matFacade);
  front.name = 'facade_front';
  group.add(front);

  const gBack = new THREE.BufferGeometry();
  gBack.setAttribute('position', new THREE.Float32BufferAttribute(backPos, 3));
  gBack.setAttribute('uv', new THREE.Float32BufferAttribute(backUv, 2));
  gBack.setIndex(backIdx);
  // 背面是同一栋建筑的另一面：左右镜像，开间规律一致
  const backUvMirror = [];
  for (let k = 0; k < backUv.length; k += 2) backUvMirror.push(1 - backUv[k], backUv[k + 1]);
  gBack.setAttribute('uv', new THREE.Float32BufferAttribute(backUvMirror, 2));
  gBack.computeVertexNormals();
  const back = new THREE.Mesh(gBack, matFacade);
  back.name = 'facade_back';
  group.add(back);

  /* --- 侧墙 --- */
  for (const s of [-1, 1]) {
    const g = new THREE.PlaneGeometry(D, bodyH, 1, 1);
    const m = new THREE.Mesh(g, matSide);
    m.position.set(s * halfW, plinthH + bodyH / 2, 0);
    m.rotation.y = (s > 0 ? 1 : -1) * Math.PI / 2;
    m.name = s > 0 ? 'wall_right' : 'wall_left';
    group.add(m);
  }

  /* --- 墙顶盖板（屋顶内侧的收口） --- */
  const cap = new THREE.Mesh(new THREE.PlaneGeometry(W, D), matStone.clone());
  cap.material.map = stoneTex.clone();
  cap.material.map.repeat.set(4, 2.6);
  cap.material.map.needsUpdate = true;
  cap.rotation.x = -Math.PI / 2;
  cap.position.set(0, yTop - 0.001, 0);
  cap.name = 'cap';
  group.add(cap);

  /* --- 腰檐 --- */
  const skirtOut = eave * 0.92;
  const skirtH = 0.05 * W;
  const skirtFaces = hipSurface({
    halfW: halfW + skirtOut,
    halfD: halfD + skirtOut,
    insetMax: skirtOut,
    h: skirtH,
    yBase: ySkirt - 0.012,
    curve: 0.85,
    flare: 0.012,
    rings: 6,
    segs: 36,
  });
  const skirt = new THREE.Group();
  skirt.name = 'skirt_roof';
  skirtFaces.forEach((geo, i) => {
    const m = new THREE.Mesh(geo, matTile);
    m.name = 'skirt_' + i;
    skirt.add(m);
  });
  const skirtSoffit = new THREE.Mesh(soffitGeometry(halfW, halfD, skirtOut, ySkirt - 0.012), matStone);
  skirtSoffit.name = 'skirt_soffit';
  skirt.add(skirtSoffit);
  const skirtFascia = new THREE.Mesh(
    fasciaGeometry(halfW, halfD, skirtOut, ySkirt - 0.012, 0.022),
    matTrim
  );
  skirtFascia.name = 'skirt_fascia';
  skirt.add(skirtFascia);
  group.add(skirt);

  /* --- 大屋顶（庑殿式，带举折与翼角） --- */
  const roofFaces = hipSurface({
    halfW: halfW + eave,
    halfD: halfD + eave,
    insetMax: halfD + eave,   // 收到一条正脊
    h: roofH,
    yBase: yTop - 0.018,
    curve: 1.42,
    flare: P.flare * W,
    rings: 22,
    segs: 54,
  });
  const roof = new THREE.Group();
  roof.name = 'main_roof';
  roofFaces.forEach((geo, i) => {
    const m = new THREE.Mesh(geo, matTile);
    m.name = 'roof_face_' + i;
    roof.add(m);
  });

  const roofSoffit = new THREE.Mesh(soffitGeometry(halfW, halfD, eave, yTop - 0.018), matStone);
  roofSoffit.name = 'roof_soffit';
  roof.add(roofSoffit);

  const roofFascia = new THREE.Mesh(
    fasciaGeometry(halfW, halfD, eave, yTop - 0.018, 0.028),
    matTrim
  );
  roofFascia.name = 'roof_fascia';
  roof.add(roofFascia);

  // 正脊 + 鸱吻 + 宝顶
  const ridgeLen = Math.max(0.12, W - D) + eave * 0.4;
  const ridgeY = yTop - 0.018 + roofH;
  const ridge = new THREE.Mesh(new THREE.BoxGeometry(ridgeLen, 0.032 * W, 0.05 * W), matTrim);
  ridge.position.set(0, ridgeY + 0.012 * W, 0);
  ridge.name = 'ridge';
  roof.add(ridge);

  for (const s of [-1, 1]) {
    const chiwen = new THREE.Mesh(new THREE.BoxGeometry(0.06 * W, 0.075 * W, 0.045 * W), matTrim);
    chiwen.position.set(s * (ridgeLen / 2 - 0.01), ridgeY + 0.04 * W, 0);
    chiwen.rotation.z = s * 0.22;
    chiwen.name = 'chiwen';
    roof.add(chiwen);
  }

  const baoding = new THREE.Group();
  baoding.name = 'baoding';
  const bdBase = new THREE.Mesh(new THREE.CylinderGeometry(0.016 * W, 0.022 * W, 0.03 * W, 10), matTrim);
  bdBase.position.y = ridgeY + 0.036 * W;
  const bdBall = new THREE.Mesh(new THREE.SphereGeometry(0.019 * W, 14, 10), matTrim);
  bdBall.position.y = ridgeY + 0.058 * W;
  baoding.add(bdBase, bdBall);
  roof.add(baoding);

  // 垂脊：四条戗脊（檐角 → 正脊端），每角一条
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const pts = [];
      for (let k = 0; k <= 8; k++) {
        const t = k / 8;
        const ins = (halfD + eave) * t;
        const hw = halfW + eave - ins;
        const hd = halfD + eave - ins;
        const px = sx * hw;
        const pz = sz * hd;
        const liftK = P.flare * W * Math.pow(1 - t, 2) *
          Math.pow(clamp(Math.min(Math.abs(px) / (halfW + eave), Math.abs(pz) / (halfD + eave)), 0, 1), 6);
        const y = yTop - 0.018 + roofH * Math.pow(t, 1.42) + liftK;
        pts.push(new THREE.Vector3(px, y + 0.006, pz));
      }
      const curve3 = new THREE.CatmullRomCurve3(pts);
      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve3, 22, 0.0075 * W, 5, false), matTrim);
      tube.name = 'hip_ridge';
      roof.add(tube);
    }
  }

  group.add(roof);

  /* --- 统计 --- */
  let verts = 0, tris = 0;
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    verts += o.geometry.attributes.position.count;
    tris += countTris(o.geometry);
  });

  group.userData = {
    vertices: verts,
    triangles: Math.round(tris),
    width: W,
    height: yTop - 0.018 + roofH,
    depth: D,
    arch: { bodyH, depth: D, roofH, eave, plinthH },
  };
  return group;
}

export { DEFAULT_ARCH };