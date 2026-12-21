/* =========================================================================
 * RapidOCR 本地识别 Worker（多源容错，跨设备/跨网络稳定加载）
 * -------------------------------------------------------------------------
 * 开源组件与许可证：
 *   - ONNX Runtime Web 1.19.2            MIT        https://github.com/microsoft/onnxruntime
 *   - RapidOCR / PaddleOCR PP-OCRv4 模型 Apache-2.0 https://github.com/RapidAI/RapidOCR
 * 运行时与模型优先从本站点 vendor/ 本地加载（完全离线可用、不依赖外部 CDN），
 * 仅当本地文件缺失时才回退到多个公开镜像。识别全程在本设备完成，文件不上传。
 * ========================================================================= */
const BASE = new URL('./', self.location.href).href; // vendor/ 目录
const ORT_CDNS = [
  BASE + 'ort/ort.min.js',
  'https://unpkg.com/onnxruntime-web@1.19.2/dist/ort.min.js',
  'https://registry.npmmirror.com/onnxruntime-web/1.19.2/files/dist/ort.min.js',
  'https://fastly.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort.min.js',
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort.min.js'
];
let ortLoaded = false, ortErr = null;
for (const src of ORT_CDNS) {
  try { importScripts(src); ortLoaded = !!self.ort; if (ortLoaded) break; }
  catch (e) { ortErr = e; }
}
if (!ortLoaded) throw new Error('无法加载开源推理运行时：' + (ortErr && ortErr.message || '所有镜像均不可用'));

// 优先本地 WASM；本地资源随站点一起部署，换设备无需重复拉取外部 CDN
const ORT_VER = '1.19.2';
ort.env.wasm.wasmPaths = BASE + 'ort/';
ort.env.wasm.numThreads = 1; // GitHub Pages 无法设置 COOP/COEP，禁用多线程避免 SharedArrayBuffer 依赖

const MODEL_BASE = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master/onnx/PP-OCRv4/';
const URLS = {
  det: [
    BASE + 'models/ch_PP-OCRv4_det_mobile.onnx',
    MODEL_BASE + 'det/ch_PP-OCRv4_det_mobile.onnx'
  ],
  rec: [
    BASE + 'models/ch_PP-OCRv4_rec_mobile.onnx',
    MODEL_BASE + 'rec/ch_PP-OCRv4_rec_mobile.onnx'
  ]
};
// 老设备（如部分 iOS Safari）Worker 内没有 OffscreenCanvas，交由上层回退 Tesseract.js
if (typeof OffscreenCanvas === 'undefined') {
  throw new Error('当前设备的浏览器不支持 Worker 离屏画布，将使用备用开源引擎');
}

let detSession = null, recSession = null, DICT = null;
let cache = {}; // 简单内存缓存，避免同一会话重复下载

function report(stage, pct, extra) {
  self.postMessage({ type: 'progress', stage, pct, extra: extra || '' });
}

async function fetchOne(url, label, base, span) {
  const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  let buf;
  if (res.body && total > 0) {
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      if (got % 524288 < 65536) report(label, base + Math.round(span * Math.min(1, got / total)));
    }
    buf = new Uint8Array(got);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
  } else {
    buf = new Uint8Array(await res.arrayBuffer());
  }
  return buf;
}

async function fetchBuffer(sources, label, base, span) {
  const urls = Array.isArray(sources) ? sources : [sources];
  for (const url of urls) {
    if (cache[url]) return cache[url];
  }
  report(label, base);
  let lastErr = null;
  for (const url of urls) {
    try {
      const buf = await fetchOne(url, label, base, span);
      report(label, base + span);
      cache[url] = buf;
      return buf;
    } catch (e) { lastErr = e; }
  }
  throw new Error(`${label}失败（已尝试 ${urls.length} 个来源：${lastErr ? lastErr.message : '未知'}）`);
}


// RapidOCR v3 的 ONNX 模型把识别字典写在 metadata_props["character"] 中，
// 直接从模型字节里提取，保证字典与模型版本严格一致。
function extractDict(buf) {
  const key = new Uint8Array([0x0a, 0x09, 99, 104, 97, 114, 97, 99, 116, 101, 114]);
  let idx = -1;
  outer: for (let i = 0; i < buf.length - key.length; i++) {
    for (let j = 0; j < key.length; j++) if (buf[i + j] !== key[j]) continue outer;
    idx = i; break;
  }
  if (idx < 0 || buf[idx + key.length] !== 0x12) return null;
  let p = idx + key.length + 1, len = 0, shift = 0, b;
  do { b = buf[p++]; len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
  const str = new TextDecoder().decode(buf.subarray(p, p + len));
  const lines = str.replace(/\r/g, '').split('\n').filter((x) => x.length > 0);
  return lines.length > 100 ? lines : null;
}

async function init() {
  if (detSession && recSession && DICT) return;
  const detBuf = await fetchBuffer(URLS.det, '正在加载开源检测模型', 2, 18);
  const recBuf = await fetchBuffer(URLS.rec, '正在加载开源识别模型', 20, 28);
  report('正在解析模型内嵌字典', 50);
  DICT = extractDict(recBuf);
  if (!DICT) throw new Error('无法从开源模型中读取识别字典');
  report('正在初始化推理引擎', 54);
  const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  detSession = await ort.InferenceSession.create(detBuf, opts);
  report('正在初始化推理引擎', 72);
  recSession = await ort.InferenceSession.create(recBuf, opts);
  report('开源 OCR 引擎就绪', 100);
}

/* --------------------------- 检测：DB --------------------------- */
function makeSourceCanvas(imgData) {
  const c = new OffscreenCanvas(imgData.width, imgData.height);
  c.getContext('2d', { willReadFrequently: true }).putImageData(imgData, 0, 0);
  return c;
}

function detPre(src, W, H) {
  const limit = 960;
  const ratio = Math.min(1, limit / Math.max(W, H));
  const nw = Math.max(32, Math.round(W * ratio / 32) * 32);
  const nh = Math.max(32, Math.round(H * ratio / 32) * 32);
  const oc = new OffscreenCanvas(nw, nh);
  const c = oc.getContext('2d', { willReadFrequently: true });
  c.fillStyle = '#fff'; c.fillRect(0, 0, nw, nh);
  c.drawImage(src, 0, 0, W, H, 0, 0, nw, nh);
  const d = c.getImageData(0, 0, nw, nh).data;
  const plane = nw * nh;
  const out = new Float32Array(3 * plane);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    out[i] = (d[p] / 255 - mean[0]) / std[0];
    out[plane + i] = (d[p + 1] / 255 - mean[1]) / std[1];
    out[2 * plane + i] = (d[p + 2] / 255 - mean[2]) / std[2];
  }
  return { tensor: new ort.Tensor('float32', out, [1, 3, nh, nw]), nw, nh, sx: W / nw, sy: H / nh };
}

function dbPost(prob, p) {
  const { nw, nh, sx, sy } = p;
  const n = nw * nh;
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = prob[i] > 0.3 ? 1 : 0;

  // 3x3 膨胀，连接同一行文字的相邻笔画
  const dil = new Uint8Array(n);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      let hit = 0;
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= nh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= nw) continue;
          if (mask[yy * nw + xx]) { hit = 1; break; }
        }
      }
      dil[y * nw + x] = hit;
    }
  }

  const seen = new Uint8Array(n);
  const boxes = [];
  const stack = new Int32Array(n);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const start = y * nw + x;
      if (!dil[start] || seen[start]) continue;
      let sp = 0; stack[sp++] = start; seen[start] = 1;
      let minX = x, maxX = x, minY = y, maxY = y, sum = 0, cnt = 0;
      while (sp > 0) {
        const q = stack[--sp];
        const py = (q / nw) | 0, px = q - py * nw;
        cnt++; sum += prob[q];
        if (px < minX) minX = px; if (px > maxX) maxX = px;
        if (py < minY) minY = py; if (py > maxY) maxY = py;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = py + dy; if (yy < 0 || yy >= nh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = px + dx; if (xx < 0 || xx >= nw) continue;
            const k = yy * nw + xx;
            if (dil[k] && !seen[k]) { seen[k] = 1; stack[sp++] = k; }
          }
        }
      }
      if (cnt < 20 || sum / cnt < 0.5) continue;
      let bw = maxX - minX + 1, bh = maxY - minY + 1;
      if (bw < 4 || bh < 4) continue;
      const area = bw * bh, per = 2 * (bw + bh);
      const d = area * 1.6 / per; // unclip
      const x0 = clamp((minX - d) * sx, 0, W_GLOBAL), y0 = clamp((minY - d) * sy, 0, H_GLOBAL);
      const x1 = clamp((maxX + 1 + d) * sx, 0, W_GLOBAL), y1 = clamp((maxY + 1 + d) * sy, 0, H_GLOBAL);
      if (x1 - x0 < 3 || y1 - y0 < 3) continue;
      boxes.push({ x0, y0, x1, y1, score: sum / cnt });
    }
  }
  boxes.sort((a, b) => (Math.abs(a.y0 - b.y0) > 8 ? a.y0 - b.y0 : a.x0 - b.x0));
  return boxes;
}

let W_GLOBAL = 0, H_GLOBAL = 0;
function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

/* --------------------------- 识别：CTC --------------------------- */
function recPre(src, box, W, H) {
  const x0 = clamp(Math.floor(box.x0), 0, W - 1), y0 = clamp(Math.floor(box.y0), 0, H - 1);
  const x1 = clamp(Math.ceil(box.x1), x0 + 1, W), y1 = clamp(Math.ceil(box.y1), y0 + 1, H);
  const bw = x1 - x0, bh = y1 - y0;
  if (bw < 2 || bh < 2) return null;
  const imgH = 48, imgW = clamp(Math.round(imgH * bw / bh), 8, 1024);
  const oc = new OffscreenCanvas(imgW, imgH);
  const c = oc.getContext('2d', { willReadFrequently: true });
  c.fillStyle = '#fff'; c.fillRect(0, 0, imgW, imgH);
  c.drawImage(src, x0, y0, bw, bh, 0, 0, imgW, imgH);
  const d = c.getImageData(0, 0, imgW, imgH).data;
  const plane = imgW * imgH;
  const out = new Float32Array(3 * plane);
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    out[i] = (d[p] / 255 - 0.5) / 0.5;
    out[plane + i] = (d[p + 1] / 255 - 0.5) / 0.5;
    out[2 * plane + i] = (d[p + 2] / 255 - 0.5) / 0.5;
  }
  return new ort.Tensor('float32', out, [1, 3, imgH, imgW]);
}

function ctcDecode(logits, dims) {
  const T = dims[1], C = dims[2];
  let text = '', prev = -1, confSum = 0, count = 0;
  if (!DICT || C < 2) return { text: '', conf: 0 };
  for (let t = 0; t < T; t++) {
    const off = t * C;
    let mx = -Infinity, mi = 0;
    for (let c = 0; c < C; c++) { const v = logits[off + c]; if (v > mx) { mx = v; mi = c; } }
    // PP-OCRv4 ONNX 输出已做 softmax，直接取最大概率作为该帧置信度
    const p = logits[off + mi];
    confSum += p; count++;
    if (mi !== 0 && mi !== prev) {
      const ch = DICT[mi - 1];
      if (ch) text += ch;
    }
    prev = mi;
  }
  return { text: text.trim(), conf: count ? confSum / count : 0 };
}

/* --------------------------- 主流程 --------------------------- */
async function recognize(payload) {
  await init();
  const imgData = new ImageData(new Uint8ClampedArray(payload.buffer), payload.width, payload.height);
  W_GLOBAL = payload.width; H_GLOBAL = payload.height;
  const src = makeSourceCanvas(imgData);

  report('正在检测文字区域', 60);
  const dpre = detPre(src, W_GLOBAL, H_GLOBAL);
  const dout = await detSession.run({ [detSession.inputNames[0]]: dpre.tensor });
  const prob = dout[detSession.outputNames[0]].data;
  const boxes = dbPost(prob, dpre);
  if (!boxes.length) return [];

  const out = [];
  const total = boxes.length;
  for (let i = 0; i < total; i++) {
    const b = boxes[i];
    const tensor = recPre(src, b, W_GLOBAL, H_GLOBAL);
    if (!tensor) continue;
    const rout = await recSession.run({ [recSession.inputNames[0]]: tensor });
    const od = rout[recSession.outputNames[0]];
    const r = ctcDecode(od.data, od.dims);
    if (r.text) out.push({ text: r.text, bbox: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }, conf: r.conf });
    if (i % 3 === 0 || i === total - 1) report(`正在识别文字 ${i + 1}/${total}`, 60 + Math.round(38 * (i + 1) / total));
  }
  return out;
}

self.onmessage = async (e) => {
  const m = e.data || {};
  try {
    if (m.type === 'init') { await init(); self.postMessage({ type: 'ready' }); return; }
    if (m.type === 'recognize') {
      const words = await recognize(m);
      self.postMessage({ type: 'result', id: m.id, words });
      return;
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: (err && err.message) || String(err) });
  }
};
