/**
 * 可选：AI 单目深度估计（Depth Anything v2 small）
 * 首次使用会从网络下载约 30MB 模型，之后由浏览器缓存。
 * 若网络不可用，调用方需要自行回退到亮度模式。
 */

const CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1';
const MODELS = [
  'onnx-community/depth-anything-v2-small',
  'Xenova/depth-anything-small-hf',
];

let enginePromise = null;
let cachedModelId = null;

async function getPipeline(onProgress) {
  if (!enginePromise) {
    enginePromise = (async () => {
      const mod = await import(/* @vite-ignore */ CDN);
      mod.env.allowLocalModels = false;

      let lastErr = null;
      // 先走官方源，失败再试国内镜像
      for (const host of [null, 'https://hf-mirror.com']) {
        if (host) mod.env.remoteHost = host;
        for (const id of MODELS) {
          try {
            const pipe = await mod.pipeline('depth-estimation', id, {
              dtype: 'q8',
              progress_callback: (p) => {
                if (p.status === 'progress' && p.file) {
                  const pct = typeof p.progress === 'number' ? Math.round(p.progress) : null;
                  onProgress(pct === null ? '下载模型…' : `下载深度模型 ${pct}%`);
                }
              },
            });
            cachedModelId = id;
            return pipe;
          } catch (err) {
            lastErr = err;
          }
        }
      }
      throw lastErr || new Error('深度模型加载失败');
    })();
  }
  try {
    return await enginePromise;
  } catch (err) {
    enginePromise = null;
    throw err;
  }
}

function normalizeToUnit(arr) {
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  if (!isFinite(span) || span < 1e-8) return arr.fill(0.5);
  const inv = 1 / span;
  for (let i = 0; i < arr.length; i++) arr[i] = (arr[i] - min) * inv;
  return arr;
}

function toFloatMap(out) {
  // 情况一：pipeline 返回的 RawImage（0-255，白=近）
  const img = out?.depth;
  if (img && img.data) {
    const w = img.width;
    const h = img.height;
    const ch = img.channels || (img.data.length / (w * h)) || 1;
    const src = img.data;
    const scale = src instanceof Float32Array ? 1 : 1 / 255;
    const arr = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) arr[i] = src[i * ch] * scale;
    return { data: normalizeToUnit(arr), width: w, height: h };
  }

  // 情况二：直接返回 Tensor（predicted_depth）
  const t = out?.predicted_depth;
  if (t && t.data && t.dims) {
    const dims = t.dims;
    const h = dims[dims.length - 2];
    const w = dims[dims.length - 1];
    const arr = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) arr[i] = t.data[i];
    return { data: normalizeToUnit(arr), width: w, height: h };
  }

  throw new Error('模型输出格式无法识别');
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
  return cv.toDataURL('image/jpeg', 0.92);
}

export async function estimateDepth(imageSource, onProgress = () => {}) {
  onProgress('准备深度模型…');
  const pipe = await getPipeline(onProgress);
  onProgress('推理中…');
  const out = await pipe(toDataURL(imageSource));
  return toFloatMap(out);
}

export function isDepthEngineReady() {
  return !!cachedModelId;
}