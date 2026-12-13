/**
 * 主体抽离（前景分割）
 * 主路径：RMBG-1.4（约 42MB，量化 ONNX，浏览器本地推理）
 * 回退：用深度图做前后景分层（不需要额外模型）
 */

const CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1';
const MODEL = 'briaai/RMBG-1.4';

const PREPROCESSOR = {
  do_normalize: true,
  do_pad: false,
  do_rescale: true,
  do_resize: true,
  image_mean: [0.5, 0.5, 0.5],
  image_std: [1, 1, 1],
  feature_extractor_type: 'ImageFeatureExtractor',
  resample: 2,
  rescale_factor: 0.00392156862745098,
  size: { width: 1024, height: 1024 },
};

let enginePromise = null;

async function getEngine(onProgress) {
  if (!enginePromise) {
    enginePromise = (async () => {
      const mod = await import(/* @vite-ignore */ CDN);
      mod.env.allowLocalModels = false;

      let lastErr = null;
      for (const host of [null, 'https://hf-mirror.com']) {
        if (host) mod.env.remoteHost = host;
        try {
          const model = await mod.AutoModel.from_pretrained(MODEL, {
            config: { model_type: 'custom' },
            progress_callback: (p) => {
              if (p.status === 'progress' && typeof p.progress === 'number') {
                onProgress(`下载抠图模型 ${Math.round(p.progress)}%`);
              }
            },
          });
          const processor = await mod.AutoProcessor.from_pretrained(MODEL, { config: PREPROCESSOR });
          return { mod, model, processor };
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('抠图模型加载失败');
    })();
  }
  try {
    return await enginePromise;
  } catch (err) {
    enginePromise = null;
    throw err;
  }
}

function toDataURL(source, maxSide = 1024) {
  if (typeof source === 'string') return source;
  const w0 = source.naturalWidth || source.width;
  const h0 = source.naturalHeight || source.height;
  const s = Math.min(1, maxSide / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * s));
  const h = Math.max(1, Math.round(h0 * s));
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  return cv.toDataURL('image/jpeg', 0.94);
}

/** 只保留最大的连通域 */
function largestComponent(bin, w, h) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let bestStart = -1;
  let bestSize = 0;
  for (let i = 0; i < bin.length; i++) {
    if (!bin[i] || seen[i]) continue;
    let sp = 0;
    stack[sp++] = i;
    seen[i] = 1;
    let size = 0;
    while (sp) {
      const p = stack[--sp];
      size++;
      const x = p % w;
      const y = (p - x) / w;
      if (x > 0 && bin[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < w - 1 && bin[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && bin[p - w] && !seen[p - w]) { seen[p - w] = 1; stack[sp++] = p - w; }
      if (y < h - 1 && bin[p + w] && !seen[p + w]) { seen[p + w] = 1; stack[sp++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; bestStart = i; }
  }
  const out = new Uint8Array(w * h);
  if (bestStart < 0) return out;

  const mark = new Uint8Array(w * h);
  let sp = 0;
  stack[sp++] = bestStart;
  mark[bestStart] = 1;
  while (sp) {
    const p = stack[--sp];
    out[p] = 1;
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0 && bin[p - 1] && !mark[p - 1]) { mark[p - 1] = 1; stack[sp++] = p - 1; }
    if (x < w - 1 && bin[p + 1] && !mark[p + 1]) { mark[p + 1] = 1; stack[sp++] = p + 1; }
    if (y > 0 && bin[p - w] && !mark[p - w]) { mark[p - w] = 1; stack[sp++] = p - w; }
    if (y < h - 1 && bin[p + w] && !mark[p + w]) { mark[p + w] = 1; stack[sp++] = p + w; }
  }
  return out;
}

/** 把内部空洞补满：从边界泛洪，没泛到的封闭区域就是洞 */
function fillHoles(bin, w, h) {
  const outside = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let sp = 0;
  const push = (p) => { if (!bin[p] && !outside[p]) { outside[p] = 1; stack[sp++] = p; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (sp) {
    const p = stack[--sp];
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (y > 0) push(p - w);
    if (y < h - 1) push(p + w);
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) out[i] = bin[i] || !outside[i] ? 1 : 0;
  return out;
}

/** 可分离方框模糊，用来羽化蒙版边缘 */
function boxBlur(src, w, h, r) {
  if (r < 1) return src;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const inv = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let t = -r; t <= r; t++) {
        const xx = x + t < 0 ? 0 : x + t > w - 1 ? w - 1 : x + t;
        acc += src[row + xx];
      }
      tmp[row + x] = acc * inv;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let t = -r; t <= r; t++) {
        const yy = y + t < 0 ? 0 : y + t > h - 1 ? h - 1 : y + t;
        acc += tmp[yy * w + x];
      }
      out[y * w + x] = acc * inv;
    }
  }
  return out;
}

function otsu(values) {
  const bins = 256;
  const hist = new Float64Array(bins);
  let min = Infinity, max = -Infinity;
  for (const v of values) { if (v < min) min = v; if (v > max) max = v; }
  if (!(max > min)) return (min + max) / 2;
  const inv = (bins - 1) / (max - min);
  for (const v of values) hist[Math.round((v - min) * inv)]++;
  const total = values.length;
  let sum = 0;
  for (let i = 0; i < bins; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, bestVar = -1;
  for (let i = 0; i < bins; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) { bestVar = between; best = i; }
  }
  return min + (best + 0.5) / inv;
}

/** 3×3 腐蚀，把蒙版往里收 1px，避免边缘带上背景像素 */
function erode(bin, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!bin[i]) continue;
      const l = x > 0 ? bin[i - 1] : 0;
      const r = x < w - 1 ? bin[i + 1] : 0;
      const u = y > 0 ? bin[i - w] : 0;
      const d = y < h - 1 ? bin[i + w] : 0;
      out[i] = l && r && u && d ? 1 : 0;
    }
  }
  return out;
}

/** 蒙版后处理：二值化 → 最大连通域 → 补洞 → 腐蚀 → 羽化 */
function refineMask(prob, w, h) {
  const bin = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) bin[i] = prob[i] > 0.45 ? 1 : 0;
  let solid = largestComponent(bin, w, h);
  solid = fillHoles(solid, w, h);
  const inset = Math.max(1, Math.round(Math.max(w, h) / 450));
  for (let k = 0; k < inset; k++) solid = erode(solid, w, h);

  const alpha = new Float32Array(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = solid[i];
  const r = Math.max(1, Math.round(Math.max(w, h) / 400));
  return { data: boxBlur(alpha, w, h, r), width: w, height: h };
}

export async function segmentSubject(imageSource, onProgress = () => {}) {
  onProgress('准备抠图模型…');
  const { mod, model, processor } = await getEngine(onProgress);
  onProgress('识别主体…');

  const { RawImage } = mod;
  const image = await RawImage.fromURL(toDataURL(imageSource));
  const { pixel_values } = await processor(image);
  const out = await model({ input: pixel_values });
  const pred = out.output || out.logits || Object.values(out)[0];

  // 有的导出版本已带 sigmoid（输出 0..1），有的还是 logits，按取值范围判断
  let lo = Infinity, hi = -Infinity;
  const raw = pred.data;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const prob = lo < -0.001 || hi > 1.001 ? pred.sigmoid() : pred;
  const maskImg = await RawImage.fromTensor(prob[0].mul(255).to('uint8')).resize(image.width, image.height);

  const w = image.width;
  const h = image.height;
  const src = maskImg.data;
  const ch = maskImg.channels || 1;
  const probArr = new Float32Array(w * h);
  for (let i = 0; i < probArr.length; i++) probArr[i] = src[i * ch] / 255;
  return refineMask(probArr, w, h);
}

/** 回退方案：用深度图分前后景（越近越像主体） */
export function maskFromDepth(depth, bias = 0) {
  const { data, width: w, height: h } = depth;
  const values = new Float32Array(w * h);
  for (let i = 0; i < values.length; i++) values[i] = data[i];
  let thr = otsu(values);
  thr = Math.min(0.98, Math.max(0.02, thr + bias));
  const bin = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) bin[i] = values[i] > thr ? 1 : 0;
  const solid = fillHoles(largestComponent(bin, w, h), w, h);
  const alpha = new Float32Array(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = solid[i];
  return { data: boxBlur(alpha, w, h, Math.max(1, Math.round(Math.max(w, h) / 300))), width: w, height: h };
}

/** 蒙版 → 双线性采样器 */
export function makeMaskSampler(mask) {
  const { data, width: w, height: h } = mask;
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

export function isSubjectEngineReady() {
  return !!enginePromise;
}