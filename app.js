/* 隐迹 Mask Studio — 本地 PDF / 图片智能打码工作台 */
(function () {
  'use strict';

  // ==================== 工具函数 ====================
  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const escapeHTML = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
  let _uid = 0;
  const uid = () => 'r' + (++_uid) + Date.now().toString(36).slice(-4);

  const TYPE_LABEL = { mosaic: '马赛克', blur: '高斯模糊', solid: '纯色遮挡' };
  const TYPE_ICON = { mosaic: 'i-grid', blur: 'i-sparkle', solid: 'i-draw' };

  function toast(msg) {
    const t = $('toast');
    $('toastText').textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 2600);
  }

  function download(url, filename) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function setRangeFill(input) {
    const min = Number(input.min), max = Number(input.max);
    input.style.setProperty('--pct', ((Number(input.value) - min) / (max - min) * 100) + '%');
  }

  // ==================== 全局状态 ====================
  // docs：已上传的文档集合；其余文档级状态通过访问器委托给当前活动文档，
  // 使每个文档的高亮、打码、历史与搜索结果彼此隔离。
  const state = {
    docs: [],
    activeDocId: null,
    tool: 'draw',
    maskType: 'mosaic',
    intensity: 12,
    solidColor: '#111827',
    zoom: 1,
    view: 'after',
    showOcr: true,
    ocrLang: 'chi_sim+eng',
    ocrEngine: 'rapid',
    sensitiveWords: ['身份证号', '手机号', '银行卡号', '密码', '机密'],
    drag: null,
    comparePos: 50,
    ocrBusy: false,
    // 空格键临时平移：按住时切换为 pan，松开恢复原工具
    spaceHeld: false,
    spacePrevTool: null,
    // PDF 文字编辑
    textSelectedId: null,
    textAdding: false,
    textStyle: null
  };

  Object.defineProperties(state, {
    doc: {
      get() { return state.docs.find((d) => d.id === state.activeDocId) || null; },
      set(v) {
        if (!v) { state.activeDocId = null; return; }
        if (!state.docs.includes(v)) state.docs.push(v);
        state.activeDocId = v.id;
      }
    },
    currentPage: {
      get() { return state.doc ? state.doc.currentPage : 0; },
      set(v) { if (state.doc) state.doc.currentPage = v; }
    },
    matches: {
      get() { return state.doc ? state.doc.matches : []; },
      set(v) { if (state.doc) state.doc.matches = v; }
    },
    activeMatch: {
      get() { return state.doc ? state.doc.activeMatch : -1; },
      set(v) { if (state.doc) state.doc.activeMatch = v; }
    },
    selectedRegionId: {
      get() { return state.doc ? state.doc.selectedRegionId : null; },
      set(v) { if (state.doc) state.doc.selectedRegionId = v; }
    },
    history: {
      get() { return state.doc ? state.doc.history : []; },
      set(v) { if (state.doc) state.doc.history = v; }
    },
    historyIndex: {
      get() { return state.doc ? state.doc.historyIndex : -1; },
      set(v) { if (state.doc) state.doc.historyIndex = v; }
    },
    // 选中的 OCR 候选（用于逐条查看与批量选择打码），键为 lineIndex:pos
    selectedMatches: {
      get() { return state.doc ? state.doc.selectedMatches : []; },
      set(v) { if (state.doc) state.doc.selectedMatches = v; }
    },
    // 规则智能检测候选（按类别分组的建议，需人工确认后才打码）
    patternMatches: {
      get() { return state.doc ? state.doc.patternMatches : []; },
      set(v) { if (state.doc) state.doc.patternMatches = v; }
    }
  });

  const activeDoc = () => state.doc;

  const dom = {
    viewer: $('viewer'), stack: $('canvasStack'), main: $('mainCanvas'), before: $('beforeCanvas'),
    compareLine: $('compareLine'), dropzone: $('dropzone'), fileInput: $('fileInput')
  };
  const activePointers = new Map();
  let pinch = null;

  // ==================== 文档加载 ====================
  function makePage(canvas) {
    return {
      canvas, width: canvas.width, height: canvas.height,
      regions: [], ocr: [], lines: [], ocrDone: false,
      textItems: [], textEdits: []
    };
  }

  async function loadPDFFile(file) {
    if (!window.pdfjsLib) throw new Error('PDF 解析组件未加载，请检查网络后刷新');
    const buf = await file.arrayBuffer();
    const task = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
    const pdf = await task.promise;
    const pages = [];
    const SCALE = 2;
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const vp = page.getViewport({ scale: SCALE });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const p = makePage(canvas);
      if (window.PdfTextTools) {
        try { p.textItems = await PdfTextTools.extractPageText(page, SCALE); }
        catch (e) { console.warn('PDF 文字层解析失败：', e); }
      }
      pages.push(p);
    }
    return pages;
  }

  function loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const maxSide = 4200;
          const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
          const w = Math.max(1, Math.round(img.naturalWidth * s));
          const h = Math.max(1, Math.round(img.naturalHeight * s));
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          URL.revokeObjectURL(url);
          resolve([makePage(canvas)]);
        } catch (e) { URL.revokeObjectURL(url); reject(e); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片解码失败')); };
      img.src = url;
    });
  }

  function makeDoc(name, type, pages) {
    return {
      id: uid(), name, type, pages,
      currentPage: 0, selectedRegionId: null,
      matches: [], activeMatch: -1, selectedMatches: [], patternMatches: [],
      history: [], historyIndex: -1
    };
  }

  async function loadFiles(files) {
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return;
    const valid = list.filter((f) => {
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      return ['pdf', 'jpg', 'jpeg', 'png'].includes(ext);
    });
    if (!valid.length) { toast('仅支持 PDF、JPG、PNG 文件'); return; }
    toast(`正在解析 ${valid.length} 个文档…`);
    const loaded = [];
    for (const file of valid) {
      try {
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        const pages = ext === 'pdf' ? await loadPDFFile(file) : await loadImageFile(file);
        if (!pages.length) throw new Error('文档中没有页面');
        const doc = makeDoc(file.name, ext === 'pdf' ? 'pdf' : 'image', pages);
        state.docs.push(doc);
        snapshot(doc);
        loaded.push(doc);
      } catch (e) {
        console.error(e);
        toast(`「${file.name}」打开失败：${(e.message || '未知错误')}`);
      }
    }
    if (!loaded.length) return;
    // 激活最后载入的文档
    state.activeDocId = loaded[loaded.length - 1].id;
    state.currentPage = 0;
    state.selectedRegionId = null;
    state.matches = [];
    state.activeMatch = -1;
    state.history = [];
    state.historyIndex = -1;
    snapshot();
    dom.dropzone.hidden = true;
    fitZoom();
    renderAll();
    toast(`已载入 ${loaded.length} 个文档，共 ${state.docs.length} 个`);
  }

  // 切换活动文档（各文档状态保留在自身对象上，互不干扰）
  function switchDoc(id) {
    if (id === state.activeDocId) { closeDrawers(); return; }
    if (!state.docs.some((d) => d.id === id)) return;
    state.activeDocId = id;
    state.drag = null;
    activePointers.clear();
    pinch = null;
    if (state.spaceHeld) setSpacePan(false);
    $('searchInput').value = '';
    closeDrawers();
    fitZoom();
    renderAll();
    const d = activeDoc();
    toast(`已切换到「${d ? d.name : '文档'}」`);
  }

  // 关闭单个文档；关闭当前文档时自动切换到相邻文档
  function closeDoc(id) {
    const idx = state.docs.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const name = state.docs[idx].name;
    state.docs.splice(idx, 1);
    if (state.activeDocId === id) {
      const next = state.docs[Math.min(idx, state.docs.length - 1)];
      state.activeDocId = next ? next.id : null;
      state.drag = null;
      activePointers.clear();
      pinch = null;
      if (state.spaceHeld) setSpacePan(false);
      $('searchInput').value = '';
    }
    if (!state.docs.length) dom.dropzone.hidden = false;
    fitZoom();
    renderAll();
    toast(`已关闭「${name}」`);
  }

  // ==================== 历史记录 ====================
  function snapshot(doc) {
    const d = doc || state.doc;
    if (!d) return;
    const snap = JSON.stringify(d.pages.map((p) => ({ regions: p.regions, textEdits: p.textEdits || [] })));
    d.history = d.history.slice(0, d.historyIndex + 1);
    d.history.push(snap);
    if (d.history.length > 120) d.history.shift();
    d.historyIndex = d.history.length - 1;
    updateHistoryButtons();
  }

  function restoreHistory(index) {
    const d = state.doc;
    if (!d || index < 0 || index >= d.history.length) return;
    const data = JSON.parse(d.history[index]);
    d.pages.forEach((p, i) => {
      const entry = Array.isArray(data[i]) ? { regions: data[i], textEdits: [] } : (data[i] || { regions: [], textEdits: [] });
      p.regions = entry.regions || [];
      p.textEdits = entry.textEdits || [];
    });
    d.historyIndex = index;
    if (!currentPage().regions.some((r) => r.id === state.selectedRegionId)) state.selectedRegionId = null;
    render(); renderRegionList(); renderTextEditUI(); updateHistoryButtons(); updateStatus();
  }

  function undo() { if (state.historyIndex > 0) restoreHistory(state.historyIndex - 1); }
  function redo() { if (state.historyIndex < state.history.length - 1) restoreHistory(state.historyIndex + 1); }

  function updateHistoryButtons() {
    $('undoBtn').disabled = state.historyIndex <= 0;
    $('redoBtn').disabled = state.historyIndex >= state.history.length - 1;
  }

  const currentPage = () => state.doc ? state.doc.pages[state.currentPage] : null;

  // ==================== 画布渲染 ====================
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  function applyMasks(ctx, page) {
    for (const r of page.regions) {
      if (r.w < 2 || r.h < 2) continue;
      ctx.save();
      ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); ctx.clip();

      if (r.type === 'solid') {
        ctx.fillStyle = r.color || '#111827';
        ctx.fillRect(r.x, r.y, r.w, r.h);
      } else if (r.type === 'mosaic') {
        const block = Math.max(2, r.intensity || 12);
        const tw = Math.max(1, Math.round(r.w / block));
        const th = Math.max(1, Math.round(r.h / block));
        const tmp = document.createElement('canvas');
        tmp.width = tw; tmp.height = th;
        const tc = tmp.getContext('2d');
        tc.imageSmoothingEnabled = true;
        tc.drawImage(page.canvas, r.x, r.y, r.w, r.h, 0, 0, tw, th);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(tmp, 0, 0, tw, th, r.x, r.y, r.w, r.h);
        ctx.imageSmoothingEnabled = true;
      } else if (r.type === 'blur') {
        // 旧实现只按强度做 0.45x 像素的 ctx.filter 模糊，半径过小、且源矩形越界时会被裁剪，
        // 实际几乎遮不住文字。改为「降采样 + 回放大 + 卷积模糊」两级处理：
        // 即使浏览器不支持 Canvas filter，降采样本身也能可靠地抹掉文字细节。
        const k = clamp(Math.round(2 + (r.intensity || 12) * 0.9), 3, 40);
        const pad = Math.ceil(k * 1.6) + 8;
        const tw = Math.round(r.w) + pad * 2;
        const th = Math.round(r.h) + pad * 2;
        const src = document.createElement('canvas');
        src.width = tw; src.height = th;
        const sc = src.getContext('2d');
        sc.fillStyle = '#fff'; sc.fillRect(0, 0, tw, th);
        // 整页按偏移绘制，天然处理区域贴近页面边缘的情况，避免负源矩形被裁剪
        sc.drawImage(page.canvas, pad - r.x, pad - r.y);
        const small = document.createElement('canvas');
        small.width = Math.max(1, Math.ceil(tw / k));
        small.height = Math.max(1, Math.ceil(th / k));
        const tc = small.getContext('2d');
        tc.imageSmoothingEnabled = true;
        tc.drawImage(src, 0, 0, small.width, small.height);
        ctx.save();
        ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); ctx.clip();
        if (typeof ctx.filter === 'string') ctx.filter = `blur(${Math.max(2, k * 0.7)}px)`;
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(small, 0, 0, small.width, small.height, r.x - pad, r.y - pad, tw, th);
        ctx.restore();
      }
      ctx.restore();
    }
  }

  function strokeRect(ctx, x, y, w, h, lw) {
    ctx.lineWidth = lw;
    ctx.strokeRect(x + lw / 2, y + lw / 2, Math.max(0, w - lw), Math.max(0, h - lw));
  }

  function drawOverlays(ctx, page) {
    const lw = Math.max(1, 1.4 / state.zoom);

    // 关键词高亮：严格限定为搜索/敏感词命中的 OCR 关键词，未命中内容一律不高亮
    if (state.showOcr && state.matches.length) {
      ctx.save();
      state.matches.forEach((m, i) => {
        const b = m.bbox;
        const active = i === state.activeMatch;
        ctx.fillStyle = active ? 'rgba(22,169,122,.16)' : 'rgba(22,169,122,.07)';
        ctx.fillRect(b.x0 - 2, b.y0 - 2, b.x1 - b.x0 + 4, b.y1 - b.y0 + 4);
        ctx.strokeStyle = active ? 'rgba(22,169,122,1)' : 'rgba(22,169,122,.65)';
        ctx.setLineDash(active ? [] : [6 / state.zoom, 4 / state.zoom]);
        strokeRect(ctx, b.x0 - 2, b.y0 - 2, b.x1 - b.x0 + 4, b.y1 - b.y0 + 4, lw * (active ? 2.2 : 1.5));
      });
      ctx.restore();
    }

    // 打码区域
    for (const r of page.regions) {
      const selected = r.id === state.selectedRegionId;
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,.92)';
      strokeRect(ctx, r.x, r.y, r.w, r.h, lw * 2.6);
      ctx.strokeStyle = selected ? 'rgba(90,91,229,1)' : 'rgba(90,91,229,.72)';
      ctx.setLineDash(selected ? [] : [7 / state.zoom, 4 / state.zoom]);
      strokeRect(ctx, r.x, r.y, r.w, r.h, lw * (selected ? 2 : 1.3));
      ctx.restore();
    }

    // 选中区域缩放手柄
    const sel = page.regions.find((r) => r.id === state.selectedRegionId);
    if (sel && state.tool === 'select') {
      const s = 8 / state.zoom;
      const pts = [[sel.x, sel.y], [sel.x + sel.w, sel.y], [sel.x + sel.w, sel.y + sel.h], [sel.x, sel.y + sel.h]];
      ctx.save();
      for (const [px, py] of pts) {
        ctx.fillStyle = '#fff';
        ctx.strokeStyle = '#5A5BE5';
        ctx.lineWidth = 1.6 / state.zoom;
        ctx.fillRect(px - s / 2, py - s / 2, s, s);
        ctx.strokeRect(px - s / 2, py - s / 2, s, s);
      }
      ctx.restore();
    }

    // 正在框选的临时区域
    if (state.drag && state.drag.mode === 'create' && state.drag.temp) {
      const r = state.drag.temp;
      ctx.save();
      ctx.fillStyle = 'rgba(90,91,229,.12)';
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.strokeStyle = '#5A5BE5';
      ctx.setLineDash([6 / state.zoom, 4 / state.zoom]);
      strokeRect(ctx, r.x, r.y, r.w, r.h, lw * 1.8);
      ctx.restore();
    }

    // PDF 文字编辑：显示可编辑文字框与当前选中项
    if (state.tool === 'text' && page.textItems && page.textItems.length) {
      const deleted = new Set((page.textEdits || []).filter((e) => e.op === 'delete').map((e) => e.itemId));
      ctx.save();
      page.textItems.forEach((t) => {
        if (deleted.has(t.id)) return;
        const sel = t.id === state.textSelectedId;
        ctx.strokeStyle = sel ? 'rgba(22,169,122,.95)' : 'rgba(90,91,229,.45)';
        ctx.fillStyle = sel ? 'rgba(22,169,122,.13)' : 'rgba(90,91,229,.04)';
        ctx.setLineDash(sel ? [] : [4 / state.zoom, 3 / state.zoom]);
        ctx.fillRect(t.x - 1, t.y - 1, t.width + 2, t.height + 2);
        ctx.lineWidth = lw * (sel ? 2 : 1);
        ctx.strokeRect(t.x - 1, t.y - 1, t.width + 2, t.height + 2);
      });
      ctx.restore();
    }
  }

  function render() {
    const page = currentPage();
    if (!page) {
      dom.main.width = dom.main.height = 1;
      dom.before.width = dom.before.height = 1;
      dom.stack.style.width = dom.stack.style.height = '0px';
      return;
    }

    if (dom.main.width !== page.width) dom.main.width = page.width;
    if (dom.main.height !== page.height) dom.main.height = page.height;
    const ctx = dom.main.getContext('2d');
    ctx.clearRect(0, 0, page.width, page.height);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, page.width, page.height);
    ctx.drawImage(page.canvas, 0, 0);
    if (state.view !== 'before') { applyTextEdits(ctx, page); applyMasks(ctx, page); }
    drawOverlays(ctx, page);

    if (state.view === 'compare') {
      if (dom.before.width !== page.width) dom.before.width = page.width;
      if (dom.before.height !== page.height) dom.before.height = page.height;
      const bctx = dom.before.getContext('2d');
      bctx.clearRect(0, 0, page.width, page.height);
      bctx.fillStyle = '#fff';
      bctx.fillRect(0, 0, page.width, page.height);
      bctx.drawImage(page.canvas, 0, 0);
      dom.before.style.clipPath = `inset(0 ${100 - state.comparePos}% 0 0)`;
      dom.compareLine.style.left = state.comparePos + '%';
    }

    const dw = Math.max(1, Math.round(page.width * state.zoom));
    const dh = Math.max(1, Math.round(page.height * state.zoom));
    dom.main.style.width = dw + 'px'; dom.main.style.height = dh + 'px';
    dom.before.style.width = dw + 'px'; dom.before.style.height = dh + 'px';
    dom.stack.style.width = dw + 'px'; dom.stack.style.height = dh + 'px';
    dom.stack.classList.toggle('compare', state.view === 'compare');
    dom.stack.classList.toggle('tool-select', state.tool === 'select');
    dom.stack.classList.toggle('tool-pan', state.tool === 'pan');
  }

  // ==================== 缩放 ====================
  // 以屏幕坐标 (clientX, clientY) 为锚点缩放，缩放后该点下的文档内容保持不动。
  const MIN_ZOOM = 0.1, MAX_ZOOM = 6;
  function zoomAtPoint(nextZoom, clientX, clientY, quantize) {
    const page = currentPage();
    if (!page) return;
    const next = clamp(quantize ? Math.round(nextZoom * 100) / 100 : nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(next - state.zoom) < 0.0001) return;
    const mr = dom.main.getBoundingClientRect();
    const px = (clientX - mr.left) / state.zoom;
    const py = (clientY - mr.top) / state.zoom;
    state.zoom = next;
    render();
    const nr = dom.main.getBoundingClientRect();
    dom.viewer.scrollLeft += (nr.left + px * state.zoom) - clientX;
    dom.viewer.scrollTop += (nr.top + py * state.zoom) - clientY;
    $('zoomValue').textContent = Math.round(state.zoom * 100) + '%';
  }

  // 按钮/重置缩放：以视口中心为锚点
  function setZoom(z) {
    const page = currentPage();
    if (!page) return;
    const vr = dom.viewer.getBoundingClientRect();
    zoomAtPoint(z, vr.left + vr.width / 2, vr.top + vr.height / 2, true);
  }

  function fitZoom() {
    const page = currentPage();
    if (!page) return;
    const vw = dom.viewer.clientWidth - 84;
    const vh = dom.viewer.clientHeight - 84;
    state.zoom = clamp(Math.min(vw / page.width, vh / page.height), 0.1, 3);
    state.zoom = Math.round(state.zoom * 100) / 100;
    $('zoomValue').textContent = Math.round(state.zoom * 100) + '%';
    dom.viewer.scrollLeft = 0; dom.viewer.scrollTop = 0;
    render();
  }

  // ==================== 工具切换 ====================
  function applyTool(tool) {
    if (tool === 'text' && (!state.doc || state.doc.type !== 'pdf')) {
      toast('文字编辑仅适用于 PDF 文档');
      return;
    }
    if (state.tool === 'text' && tool !== 'text') {
      closeInlineText(false);
      state.textAdding = false;
      state.textSelectedId = null;
    }
    state.tool = tool;
    document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
    dom.stack.classList.toggle('tool-select', tool === 'select');
    dom.stack.classList.toggle('tool-pan', tool === 'pan');
    $('textEditPanel').hidden = tool !== 'text';
    renderTextEditUI();
    render();
    if (tool === 'text') setTimeout(() => $('textEditPanel').scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  }

  // 空格键临时平移：按住切到 pan，松开恢复原工具
  function setSpacePan(active) {
    if (state.spaceHeld === active) return;
    if (active) {
      if (state.tool === 'pan') { state.spacePrevTool = 'pan'; state.spaceHeld = true; dom.stack.classList.add('space-panning'); return; }
      state.spacePrevTool = state.tool;
      state.spaceHeld = true;
      applyTool('pan');
      dom.stack.classList.add('space-panning');
    } else {
      state.spaceHeld = false;
      dom.stack.classList.remove('space-panning');
      const prev = state.spacePrevTool || 'draw';
      state.spacePrevTool = null;
      applyTool(prev);
    }
  }

  // ==================== 区域操作 ====================
  function addRegion(rect, type) {
    const page = currentPage();
    if (!page) return null;
    const r = {
      id: uid(),
      x: Math.round(rect.x), y: Math.round(rect.y),
      w: Math.max(4, Math.round(rect.w)), h: Math.max(4, Math.round(rect.h)),
      type: type || state.maskType,
      intensity: state.intensity,
      color: state.solidColor
    };
    page.regions.push(r);
    state.selectedRegionId = r.id;
    return r;
  }

  function removeRegion(id) {
    const page = currentPage();
    if (!page) return;
    const i = page.regions.findIndex((r) => r.id === id);
    if (i < 0) return;
    page.regions.splice(i, 1);
    if (state.selectedRegionId === id) state.selectedRegionId = null;
    snapshot(); renderAll();
  }

  function clearRegions() {
    const page = currentPage();
    if (!page || !page.regions.length) return;
    page.regions = [];
    state.selectedRegionId = null;
    snapshot(); renderAll();
    toast('已清空当前页打码区域');
  }

  function pointFromEvent(e) {
    const rect = dom.main.getBoundingClientRect();
    const page = currentPage();
    return {
      x: clamp((e.clientX - rect.left) / state.zoom, 0, page.width),
      y: clamp((e.clientY - rect.top) / state.zoom, 0, page.height)
    };
  }

  function hitTest(p) {
    const page = currentPage();
    const tol = 10 / state.zoom;
    const sel = page.regions.find((r) => r.id === state.selectedRegionId);
    if (sel && state.tool === 'select') {
      const corners = [
        ['nw', sel.x, sel.y], ['ne', sel.x + sel.w, sel.y],
        ['se', sel.x + sel.w, sel.y + sel.h], ['sw', sel.x, sel.y + sel.h]
      ];
      for (const [h, cx, cy] of corners) {
        if (Math.abs(p.x - cx) <= tol && Math.abs(p.y - cy) <= tol) return { mode: 'resize', region: sel, handle: h };
      }
    }
    for (let i = page.regions.length - 1; i >= 0; i--) {
      const r = page.regions[i];
      if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return { mode: 'move', region: r };
    }
    return null;
  }

  function onPointerDown(e) {
    if (!state.doc) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.size === 2) {
      const pts = [...activePointers.values()];
      pinch = { dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1, zoom: state.zoom };
      state.drag = null;
      dom.stack.classList.remove('panning');
      return;
    }
    if (pinch || e.button !== 0) return;
    if (e.target.closest && e.target.closest('#compareLine')) return;

    if (state.tool === 'pan') {
      state.drag = {
        mode: 'pan', sx: e.clientX, sy: e.clientY,
        left: dom.viewer.scrollLeft, top: dom.viewer.scrollTop
      };
      dom.stack.classList.add('panning');
      dom.stack.setPointerCapture(e.pointerId);
      return;
    }

    const p = pointFromEvent(e);
    if (state.tool === 'text') { onTextPointerDown(e, p); return; }
    const page = currentPage();
    const hit = hitTest(p);

    if (hit) {
      state.selectedRegionId = hit.region.id;
      state.drag = {
        mode: hit.mode, handle: hit.handle, id: hit.region.id,
        sx: p.x, sy: p.y,
        orig: { x: hit.region.x, y: hit.region.y, w: hit.region.w, h: hit.region.h },
        changed: false
      };
      dom.stack.setPointerCapture(e.pointerId);
      render(); renderRegionList();
      return;
    }

    if (state.tool === 'draw') {
      state.selectedRegionId = null;
      state.drag = { mode: 'create', sx: p.x, sy: p.y, temp: { x: p.x, y: p.y, w: 0, h: 0 }, changed: false };
      dom.stack.setPointerCapture(e.pointerId);
      render(); renderRegionList();
    } else {
      state.selectedRegionId = null;
      render(); renderRegionList();
    }
  }

  function onPointerMove(e) {
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && activePointers.size >= 2) {
      const pts = [...activePointers.values()].slice(0, 2);
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      // 以双指中点为锚点，连续缩放（不量化），手势更自然可控
      const mx = (pts[0].x + pts[1].x) / 2;
      const my = (pts[0].y + pts[1].y) / 2;
      zoomAtPoint(pinch.zoom * d / pinch.dist, mx, my, false);
      return;
    }
    if (!state.drag || !state.doc) return;
    if (state.drag.mode === 'pan') {
      dom.viewer.scrollLeft = state.drag.left - (e.clientX - state.drag.sx);
      dom.viewer.scrollTop = state.drag.top - (e.clientY - state.drag.sy);
      return;
    }
    const p = pointFromEvent(e);
    const d = state.drag;
    const page = currentPage();
    const dx = p.x - d.sx, dy = p.y - d.sy;

    if (d.mode === 'create') {
      d.temp = {
        x: Math.min(d.sx, p.x), y: Math.min(d.sy, p.y),
        w: Math.abs(dx), h: Math.abs(dy)
      };
      d.changed = Math.hypot(dx, dy) > 5 / state.zoom;
      scheduleRender();
    } else {
      const r = page.regions.find((x) => x.id === d.id);
      if (!r) return;
      const min = 10 / state.zoom;
      if (d.mode === 'move') {
        r.x = Math.round(clamp(d.orig.x + dx, 0, page.width - r.w));
        r.y = Math.round(clamp(d.orig.y + dy, 0, page.height - r.h));
      } else {
        let { x, y, w, h } = d.orig;
        if (d.handle.includes('w')) { const nx = clamp(d.orig.x + dx, 0, d.orig.x + d.orig.w - min); w = d.orig.w + (d.orig.x - nx); x = nx; }
        if (d.handle.includes('e')) { w = clamp(d.orig.w + dx, min, page.width - d.orig.x); }
        if (d.handle.includes('n')) { const ny = clamp(d.orig.y + dy, 0, d.orig.y + d.orig.h - min); h = d.orig.h + (d.orig.y - ny); y = ny; }
        if (d.handle.includes('s')) { h = clamp(d.orig.h + dy, min, page.height - d.orig.y); }
        r.x = Math.round(x); r.y = Math.round(y); r.w = Math.round(w); r.h = Math.round(h);
      }
      d.changed = Math.abs(dx) + Math.abs(dy) > 1;
      scheduleRender();
    }
  }

  function onPointerUp(e) {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) pinch = null;
    dom.stack.classList.remove('panning');
    if (!state.drag) return;
    const d = state.drag;
    state.drag = null;
    try { dom.stack.releasePointerCapture(e.pointerId); } catch (_) {}
    if (d.mode === 'pan') return;

    let added = false;
    // 仅当真实拖拽形成框选时才创建打码区域；单击不生成任何区域
    if (d.mode === 'create' && state.doc && d.changed) {
      const rect = d.temp;
      if (rect.w >= 3 && rect.h >= 3) {
        addRegion(rect);
        added = true;
      }
    }
    if (added && state.view === 'before') {
      state.view = 'after';
      document.querySelectorAll('#viewSegment button').forEach((x) => x.classList.toggle('active', x.dataset.view === 'after'));
    }
    if (d.changed || added) snapshot();
    renderAll();
  }

  // ==================== OCR ====================
  function statusText(s) {
    return ({
      'loading tesseract core': '正在加载识别核心',
      'initializing tesseract': '正在初始化识别引擎',
      'loading language traineddata': '正在加载语言模型',
      'initializing api': '正在准备识别接口',
      'recognizing text': '正在识别文字'
    })[s] || '处理中';
  }

  function makeLine(words) {
    words.sort((a, b) => a.bbox.x0 - b.bbox.x0);
    const joined = words.map((w) => w.text).join('');
    const isAscii = /^[\x20-\x7E]+$/.test(joined);
    const sep = isAscii && words.length > 1 ? ' ' : '';
    let text = '';
    const spans = [];
    words.forEach((w, i) => {
      if (i && sep) text += sep;
      const start = text.length;
      text += w.text;
      spans.push({ start, end: text.length, bbox: w.bbox });
    });
    return {
      text, spans,
      bbox: {
        x0: Math.min(...words.map((w) => w.bbox.x0)),
        y0: Math.min(...words.map((w) => w.bbox.y0)),
        x1: Math.max(...words.map((w) => w.bbox.x1)),
        y1: Math.max(...words.map((w) => w.bbox.y1))
      },
      words: words.map((w) => ({ text: w.text, bbox: w.bbox })),
      conf: words.reduce((a, w) => a + (w.conf || 0), 0) / words.length
    };
  }

  // 估算每个字符的相对宽度，用于把 OCR 词框按字符区间切分到关键词本身。
  // 中英文混排时汉字约为 1em、拉丁字母/数字约 0.5~0.6em，用 canvas 实测比固定系数更准。
  let _measureCtx = null;
  function charWidths(text) {
    if (!_measureCtx) _measureCtx = document.createElement('canvas').getContext('2d');
    _measureCtx.font = '100px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", Arial, sans-serif';
    const out = [];
    for (let i = 0; i < text.length; i++) {
      out.push(Math.max(0.15, _measureCtx.measureText(text[i]).width / 100));
    }
    return out;
  }

  // 仅根据命中的关键词字符区间，计算其精确边界框（不使用整行框）。
  // RapidOCR 的每个识别结果是一整行一个框，因此必须在词框内部按字符位置插值，
  // 否则搜索「手机号」会把「手机号13800138000」整行一起打码。
  function keywordBBox(line, pos, len) {
    const end = pos + len;
    const text = line.text || '';
    const parts = [];
    (line.spans || []).forEach((s) => {
      const a = Math.max(pos, s.start), b = Math.min(end, s.end);
      if (b <= a) return;
      const seg = text.slice(s.start, s.end);
      const ws = charWidths(seg);
      const total = ws.reduce((x, y) => x + y, 0) || 1;
      let before = 0, inside = 0;
      for (let i = 0; i < ws.length; i++) {
        const idx = s.start + i;
        if (idx < a) before += ws[i];
        else if (idx < b) inside += ws[i];
      }
      const w = s.bbox.x1 - s.bbox.x0;
      parts.push({
        x0: s.bbox.x0 + w * before / total,
        x1: s.bbox.x0 + w * (before + inside) / total,
        y0: s.bbox.y0, y1: s.bbox.y1
      });
    });
    if (!parts.length) return line.bbox;
    return {
      x0: Math.min(...parts.map((p) => p.x0)),
      y0: Math.min(...parts.map((p) => p.y0)),
      x1: Math.max(...parts.map((p) => p.x1)),
      y1: Math.max(...parts.map((p) => p.y1))
    };
  }

  function groupLines(words) {
    const valid = words.filter((w) => w.text && w.text.trim() && w.bbox);
    if (!valid.length) return [];
    valid.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
    const lines = [];
    let cur = [valid[0]];
    let box = { ...valid[0].bbox };
    for (let i = 1; i < valid.length; i++) {
      const b = valid[i].bbox;
      const h1 = Math.max(6, box.y1 - box.y0);
      const h2 = Math.max(6, b.y1 - b.y0);
      const overlap = Math.min(box.y1, b.y1) - Math.max(box.y0, b.y0);
      const centerDelta = Math.abs((b.y0 + b.y1) / 2 - (box.y0 + box.y1) / 2);
      const minH = Math.min(h1, h2);
      if (overlap > minH * 0.35 || centerDelta <= minH * 0.5) {
        cur.push(valid[i]);
        box = {
          x0: Math.min(box.x0, b.x0), y0: Math.min(box.y0, b.y0),
          x1: Math.max(box.x1, b.x1), y1: Math.max(box.y1, b.y1)
        };
      } else {
        lines.push(makeLine(cur));
        cur = [valid[i]];
        box = { ...b };
      }
    }
    lines.push(makeLine(cur));
    return lines;
  }

  // ---- 开源引擎：RapidOCR（ONNX Runtime Web / PP-OCRv4）----------
  let rapidWorker = null, rapidSeq = 0;
  const rapidPending = new Map();

  function setOcrProgress(text, pct) {
    $('ocrStatus').textContent = text;
    $('ocrProgress').style.width = clamp(pct, 0, 100) + '%';
  }

  function ensureRapidWorker() {
    if (rapidWorker) return rapidWorker;
    rapidWorker = new Worker(new URL('vendor/rapidocr-worker.js', location.href));
    rapidWorker.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'progress') { setOcrProgress(m.stage, m.pct); return; }
      const p = rapidPending.get(m.id);
      if (!p) return;
      rapidPending.delete(m.id);
      if (m.type === 'error') p.reject(new Error(m.message));
      else if (m.type === 'result') p.resolve(m.words || []);
    };
    rapidWorker.onerror = (e) => {
      const err = new Error(e.message || '开源识别 Worker 异常');
      rapidPending.forEach((p) => p.reject(err));
      rapidPending.clear();
      rapidWorker.terminate(); rapidWorker = null;
    };
    return rapidWorker;
  }

  function runRapidOcr(page) {
    const w = ensureRapidWorker();
    const id = ++rapidSeq;
    const ctx = page.canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, page.width, page.height);
    const buf = img.data.buffer;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rapidPending.delete(id);
        reject(new Error('开源模型加载超时，请检查网络后重试'));
      }, 180000);
      rapidPending.set(id, {
        resolve: (words) => { clearTimeout(timer); resolve(words); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
      w.postMessage({ type: 'recognize', id, buffer: buf, width: page.width, height: page.height }, [buf]);
    });
  }

  // ---- 开源引擎：Tesseract.js（Apache-2.0，作为兜底）----------
  // 优先使用站点自带的 core/lang 本地资源（离线可用、换设备不依赖外部 CDN）；
  // 若本地资源被服务器策略拦截，再回退到官方 jsDelivr 镜像。
  async function runTesseractOcr(page) {
    if (!window.Tesseract) throw new Error('Tesseract.js 组件未加载，请检查网络后刷新');
    const asset = (p) => new URL(p, location.href).href;
    const logger = (m) => {
      const pct = Math.round((m.progress || 0) * 100);
      setOcrProgress(statusText(m.status) +
        (m.status === 'recognizing text' || m.status === 'loading language traineddata' ? ' ' + pct + '%' : ''), pct);
    };
    const baseOpts = {
      workerPath: asset('vendor/tesseract-worker.min.js'),
      workerBlobURL: false, logger
    };
    const toWords = ({ data }) => (data.words || []).map((w) => ({
      text: w.text,
      bbox: { x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 },
      conf: (w.confidence || 0) / 100
    }));
    const runs = [
      { ...baseOpts, corePath: asset('vendor/core'), langPath: asset('vendor/lang'), gzip: true, cacheMethod: 'none' },
      { ...baseOpts } // 默认走官方 CDN
    ];
    let lastErr = null;
    for (const opts of runs) {
      try {
        return await Promise.race([
          Tesseract.recognize(page.canvas, state.ocrLang, opts).then(toWords),
          new Promise((_, reject) => setTimeout(() => reject(new Error('识别超时')), 120000))
        ]);
      } catch (e) { lastErr = e; setOcrProgress('正在尝试备用识别资源', 8); }
    }
    throw lastErr || new Error('备用开源引擎加载失败');
  }

  function applyOcrWords(page, words) {
    page.ocr = (words || []).map((w) => ({
      text: w.text,
      bbox: { x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 },
      conf: w.conf
    }));
    page.lines = groupLines(page.ocr);
    page.ocrDone = true;
    runSearch();
    renderOcrUI();
    detectPatterns();
    toast(`识别完成：${page.lines.length} 个文本框（${state.ocrEngine === 'rapid' ? 'RapidOCR' : 'Tesseract.js'}）`);
  }

  async function runOcr() {
    const page = currentPage();
    if (!page || state.ocrBusy) return;
    state.ocrBusy = true;
    $('ocrOverlay').hidden = false;
    $('ocrBtn').disabled = true;
    setOcrProgress('准备中', 0);
    try {
      let words;
      if (state.ocrEngine === 'rapid') {
        try {
          words = await runRapidOcr(page);
        } catch (e) {
          console.warn('RapidOCR 失败，自动回退 Tesseract.js：', e);
          toast('RapidOCR 加载失败，已自动回退到 Tesseract.js');
          state.ocrEngine = 'tesseract';
          $('ocrEngineSelect').value = 'tesseract';
          setOcrProgress('正在加载备用开源引擎', 5);
          words = await runTesseractOcr(page);
        }
      } else {
        words = await runTesseractOcr(page);
      }
      applyOcrWords(page, words);
    } catch (e) {
      console.error(e);
      toast('识别失败：' + (e.message || '未知错误'));
    } finally {
      state.ocrBusy = false;
      $('ocrOverlay').hidden = true;
      $('ocrBtn').disabled = false;
      render(); updateStatus(); updateToolbar();
    }
  }

  // ==================== 搜索与批量打码 ====================
  function runSearch() {
    const page = currentPage();
    const q = $('searchInput').value.trim();
    if (!page || !page.lines.length || !q) {
      state.matches = []; state.activeMatch = -1; state.selectedMatches = [];
    } else {
      const lower = q.toLowerCase();
      const matches = [];
      // 一行内关键词可能出现多次：逐一记录为独立候选，不遗漏任何一个结果
      page.lines.forEach((line, i) => {
        const text = line.text.toLowerCase();
        let from = 0, pos;
        while ((pos = text.indexOf(lower, from)) >= 0) {
          matches.push({
            key: i + ':' + pos,
            lineIndex: i, pos,
            text: line.text,
            bbox: keywordBBox(line, pos, q.length),
            conf: line.conf
          });
          from = pos + Math.max(1, q.length);
        }
      });
      state.matches = matches;
      state.activeMatch = matches.length ? 0 : -1;
      // 保留仍有效的选中项，新候选默认不选中
      const valid = new Set(matches.map((m) => m.key));
      state.selectedMatches = state.selectedMatches.filter((k) => valid.has(k));
    }
    renderOcrUI(); render(); updateSearchUI();
    if (q && state.matches.length) toast(`找到 ${state.matches.length} 处匹配`);
  }

  // 命中的关键词原文（用于区域标注与提示，明确「只打码关键词、不打码整句」）
  function keywordOf(m) {
    const q = $('searchInput').value.trim();
    return q || (m.text || '').slice(m.pos, m.pos + 1);
  }

  function rectForMatch(m) {
    const page = currentPage();
    // 只留极小的安全边距，避免遮到关键词两侧的非命中文字
    const pad = clamp((m.bbox.y1 - m.bbox.y0) * 0.05, 1.5, 3);
    return {
      x: clamp(m.bbox.x0 - pad, 0, page.width),
      y: clamp(m.bbox.y0 - pad, 0, page.height),
      w: clamp(m.bbox.x1 - m.bbox.x0 + pad * 2, 4, page.width),
      h: clamp(m.bbox.y1 - m.bbox.y0 + pad * 2, 4, page.height)
    };
  }

  function addKeywordRegion(m) {
    const r = addRegion(rectForMatch(m));
    if (r) r.keyword = keywordOf(m);
    return r;
  }

  function maskMatch(index) {
    const m = state.matches[index];
    if (!m) return;
    addKeywordRegion(m);
    snapshot(); renderAll();
    toast(`已仅打码关键词「${keywordOf(m)}」`);
  }

  function maskAllMatches() {
    if (!state.matches.length) return;
    const n = state.matches.length, kw = keywordOf(state.matches[0]);
    state.matches.forEach((m) => addKeywordRegion(m));
    snapshot(); renderAll();
    toast(`已仅打码关键词「${kw}」共 ${n} 处`);
  }

  function maskSelectedMatches() {
    if (!state.selectedMatches.length) return;
    const sel = new Set(state.selectedMatches);
    const targets = state.matches.filter((m) => sel.has(m.key));
    if (!targets.length) return;
    targets.forEach((m) => addKeywordRegion(m));
    snapshot(); renderAll();
    toast(`已仅打码关键词「${keywordOf(targets[0])}」共 ${targets.length} 处`);
  }

  function focusMatch(index) {
    state.activeMatch = index;
    const m = state.matches[index];
    if (!m) return;
    const v = dom.viewer;
    const cx = (m.bbox.x0 + m.bbox.x1) / 2 * state.zoom;
    const cy = (m.bbox.y0 + m.bbox.y1) / 2 * state.zoom;
    v.scrollTo({ left: Math.max(0, cx - v.clientWidth / 2), top: Math.max(0, cy - v.clientHeight / 2), behavior: 'smooth' });
    renderOcrUI(); render();
  }

  function highlightText(text, q) {
    if (!q) return escapeHTML(text);
    const lower = text.toLowerCase(), needle = q.toLowerCase();
    let out = '', from = 0, i;
    while ((i = lower.indexOf(needle, from)) >= 0) {
      out += escapeHTML(text.slice(from, i)) + '<mark>' + escapeHTML(text.slice(i, i + q.length)) + '</mark>';
      from = i + q.length;
    }
    return out + escapeHTML(text.slice(from));
  }

  function applySensitiveWord(word, mask) {
    $('searchInput').value = word;
    runSearch();
    if (mask && state.matches.length) {
      maskAllMatches();
    } else if (!state.matches.length) {
      toast(`当前页未识别到「${word}」`);
    }
  }

  // ==================== 规则智能检测（参照 Acrobat / Foxit / Offline Redact） ====================
  // 只给出建议、不自动执行；带内置校验规则（身份证校验码、银行卡 Luhn）降低误报。
  const PATTERN_RULES = [
    { key: 'id', label: '身份证号', re: /\d{17}[\dXx]/g, validate: validIdCard, note: '18 位校验码通过' },
    { key: 'phone', label: '手机号', re: /1[3-9]\d{9}/g, validate: null, note: '11 位手机号格式' },
    { key: 'bank', label: '银行卡号', re: /\d{16,19}/g, validate: luhnValid, note: 'Luhn 校验通过' },
    { key: 'email', label: '邮箱', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, note: '邮箱格式' },
    { key: 'date', label: '日期', re: /(?:19|20)\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}/g, note: '日期格式' }
  ];
  let selectedPatterns = new Set();

  function validIdCard(s) {
    if (!/^\d{17}[\dXx]$/.test(s)) return false;
    const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const codes = '10X98765432';
    let sum = 0;
    for (let i = 0; i < 17; i++) sum += Number(s[i]) * w[i];
    return codes[sum % 11] === s[17].toUpperCase();
  }

  function luhnValid(s) {
    let sum = 0, alt = false;
    for (let i = s.length - 1; i >= 0; i--) {
      let n = Number(s[i]);
      if (alt) { n *= 2; if (n > 9) n -= 9; }
      sum += n; alt = !alt;
    }
    return sum % 10 === 0;
  }

  function detectPatterns() {
    const page = currentPage();
    const out = [];
    if (page && page.lines.length) {
      page.lines.forEach((line, li) => {
        const text = line.text;
        PATTERN_RULES.forEach((rule) => {
          rule.re.lastIndex = 0;
          let m;
          while ((m = rule.re.exec(text)) !== null) {
            const s = m[0], st = m.index, en = st + s.length;
            // 数字类规则要求两侧不再是数字，避免把更长的号码截成片段
            if (rule.key !== 'email' && rule.key !== 'date') {
              if (/\d/.test(text[st - 1] || '') || /\d/.test(text[en] || '')) continue;
            }
            if (rule.validate && !rule.validate(s)) continue;
            const bb = keywordBBox(line, st, s.length);
            out.push({
              id: rule.key + ':' + li + ':' + st,
              category: rule.key, label: rule.label, text: s,
              lineIndex: li, pos: st, bbox: bb, conf: line.conf, note: rule.note
            });
          }
        });
      });
    }
    // 去重（同一位置可能被不同规则命中，保留优先级更高的）
    const seen = new Set();
    state.patternMatches = out.filter((x) => {
      const k = x.lineIndex + ':' + x.pos + ':' + x.text;
      if (seen.has(k)) return false;
      seen.add(k); return true;
    });
    selectedPatterns = new Set();
    renderPatternUI();
  }

  function renderPatternUI() {
    const list = $('patternList'), sum = $('patternSummary');
    const items = state.patternMatches;
    $('detectBtn').disabled = !state.doc;
    $('detectRunBtn').disabled = !state.doc;
    if (!items.length) { list.hidden = true; sum.hidden = true; return; }
    sum.hidden = false; list.hidden = false;
    const groups = {};
    items.forEach((x) => { (groups[x.category] = groups[x.category] || []).push(x); });
    sum.innerHTML = PATTERN_RULES.filter((r) => groups[r.key]).map((r) =>
      `<span class="pattern-chip${r.key === 'id' || r.key === 'bank' ? ' danger' : ''}">${r.label} ${groups[r.key].length}</span>`
    ).join('');
    list.innerHTML = '';
    PATTERN_RULES.filter((r) => groups[r.key]).forEach((r) => {
      const head = document.createElement('div');
      head.className = 'pattern-group-head';
      head.innerHTML = `<span>${r.label}</span><span>${groups[r.key].length} 处</span>`;
      list.appendChild(head);
      groups[r.key].forEach((x) => {
        const row = document.createElement('div');
        row.className = 'pattern-item';
        row.innerHTML =
          `<input type="checkbox" ${selectedPatterns.has(x.id) ? 'checked' : ''} aria-label="选择 ${escapeHTML(x.text)}">` +
          `<span class="pattern-body"><strong>${escapeHTML(x.text)}</strong><small>第 ${x.lineIndex + 1} 行 · ${escapeHTML(x.note)} · 置信度 ${Math.round((x.conf || 0) * 100)}%</small></span>` +
          `<button class="pattern-mark" title="为该候选打码">+</button>`;
        row.querySelector('input').addEventListener('change', (e) => {
          if (e.target.checked) selectedPatterns.add(x.id); else selectedPatterns.delete(x.id);
          updatePatternFoot();
        });
        row.querySelector('.pattern-mark').addEventListener('click', () => maskPattern(x));
        list.appendChild(row);
      });
    });
    const foot = document.createElement('div');
    foot.className = 'pattern-foot';
    foot.innerHTML = `<button class="btn btn-primary" id="patternMarkBtn">标记选中项以打码</button>`;
    list.appendChild(foot);
    foot.querySelector('button').addEventListener('click', maskSelectedPatterns);
    updatePatternFoot();
  }

  function updatePatternFoot() {
    const b = $('patternMarkBtn');
    if (b) b.disabled = selectedPatterns.size === 0;
    if (b) b.textContent = selectedPatterns.size ? `标记选中 ${selectedPatterns.size} 项以打码` : '标记选中项以打码';
  }

  function rectForPattern(x) {
    const page = currentPage();
    const pad = clamp((x.bbox.y1 - x.bbox.y0) * 0.05, 1.5, 3);
    return {
      x: clamp(x.bbox.x0 - pad, 0, page.width),
      y: clamp(x.bbox.y0 - pad, 0, page.height),
      w: clamp(x.bbox.x1 - x.bbox.x0 + pad * 2, 4, page.width),
      h: clamp(x.bbox.y1 - x.bbox.y0 + pad * 2, 4, page.height)
    };
  }

  function maskPattern(x) {
    addRegion(rectForPattern(x));
    snapshot(); renderAll();
    toast(`已对「${x.text}」打码`);
  }

  function maskSelectedPatterns() {
    const targets = state.patternMatches.filter((x) => selectedPatterns.has(x.id));
    if (!targets.length) return;
    targets.forEach((x) => addRegion(rectForPattern(x)));
    snapshot(); renderAll();
    toast(`已按规则标记 ${targets.length} 处敏感信息`);
  }

  // ==================== 界面刷新 ====================
  function renderDocList() {
    const box = $('docList');
    $('docCount').textContent = String(state.docs.length);
    box.innerHTML = '';
    if (!state.docs.length) {
      box.innerHTML = '<div class="empty-mini empty-mini-sm"><svg class="ico"><use href="#i-files"/></svg><p>尚未上传文档<br>可一次选择多个文件</p></div>';
      return;
    }
    state.docs.forEach((d) => {
      const item = document.createElement('div');
      item.className = 'doc-item' + (d.id === state.activeDocId ? ' active' : '');
      const regionCount = d.pages.reduce((sum, p) => sum + p.regions.length, 0);
      item.innerHTML =
        `<svg class="ico"><use href="#${d.type === 'pdf' ? 'i-pdf' : 'i-image'}"/></svg>` +
        `<span class="doc-meta"><strong>${escapeHTML(d.name)}</strong>` +
        `<small>${d.pages.length} 页 · ${regionCount} 处打码${d.id === state.activeDocId ? ' · 当前' : ''}</small></span>` +
        `<button class="doc-close" title="关闭此文档"><svg class="ico ico-sm"><use href="#i-close"/></svg></button>`;
      item.querySelector('.doc-meta').addEventListener('click', () => switchDoc(d.id));
      item.querySelector('.doc-close').addEventListener('click', (e) => { e.stopPropagation(); closeDoc(d.id); });
      box.appendChild(item);
    });
  }

  function renderPageList() {
    const box = $('pageList');
    if (!state.doc) {
      box.innerHTML = '<div class="empty-mini"><svg class="ico"><use href="#i-grid"/></svg><p>上传文件后<br>页面缩略图将显示在这里</p></div>';
      $('pageCount').textContent = '0';
      return;
    }
    box.innerHTML = '';
    state.doc.pages.forEach((p, i) => {
      const item = document.createElement('div');
      item.className = 'page-item' + (i === state.currentPage ? ' active' : '');
      const thumb = document.createElement('div');
      thumb.className = 'page-thumb';
      const c = document.createElement('canvas');
      const s = Math.min(62 / p.width, 80 / p.height);
      c.width = Math.max(1, Math.round(p.width * s));
      c.height = Math.max(1, Math.round(p.height * s));
      c.getContext('2d').drawImage(p.canvas, 0, 0, c.width, c.height);
      thumb.appendChild(c);
      const info = document.createElement('div');
      info.className = 'page-info';
      info.innerHTML = `<strong>第 ${i + 1} 页</strong><small>${p.width} × ${p.height}</small>` +
        (p.regions.length ? `<span class="page-flag"><svg class="ico"><use href="#i-check"/></svg>${p.regions.length} 处打码</span>` : '');
      item.append(thumb, info);
      item.addEventListener('click', () => {
        closeDrawers();
        state.currentPage = i;
        state.selectedRegionId = null;
        state.matches = []; state.activeMatch = -1; state.selectedMatches = [];
        $('searchInput').value = '';
        renderAll();
      });
      box.appendChild(item);
    });
    $('pageCount').textContent = String(state.doc.pages.length);
  }

  function renderOcrUI() {
    const page = currentPage();
    $('ocrBoxCount').textContent = page ? String(page.lines.length) : '0';
    $('matchCount').textContent = String(state.matches.length);
    $('maskAllBtn').disabled = state.matches.length === 0;

    // ---------- 匹配候选：完整列出每一个命中（含同一行多次出现）----------
    const mPanel = $('matchPanel');
    const mList = $('matchList');
    const q = $('searchInput').value.trim();
    mPanel.hidden = state.matches.length === 0;
    mList.innerHTML = '';
    const selSet = new Set(state.selectedMatches);
    const onlySuspect = $('onlySuspect').checked;
    state.matches.forEach((m, i) => {
      const suspect = (m.conf || 0) < 0.8;
      if (onlySuspect && !suspect) return;
      const row = document.createElement('div');
      row.className = 'match-item' + (i === state.activeMatch ? ' active' : '') + (selSet.has(m.key) ? ' selected' : '');
      const ctx = matchContext(m, q);
      row.innerHTML =
        `<input type="checkbox" class="match-check" ${selSet.has(m.key) ? 'checked' : ''} aria-label="选择候选 ${i + 1}">` +
        `<span class="match-idx">${i + 1}</span>` +
        `<span class="match-body"><strong>${highlightText(m.text, q)}</strong>` +
        `<small>第 ${m.lineIndex + 1} 行 · 置信度 ${Math.round((m.conf || 0) * 100)}%${suspect ? '<span class="match-suspect">存疑</span>' : ''}${ctx ? ' · ' + ctx : ''}</small></span>` +
        `<span class="match-ops">` +
        `<button class="match-locate" title="定位到画布"><svg class="ico"><use href="#i-eye"/></svg></button>` +
        `<button class="match-mask" title="为该候选打码">+</button></span>`;
      row.querySelector('.match-check').addEventListener('change', (e) => {
        if (e.target.checked) {
          if (!state.selectedMatches.includes(m.key)) state.selectedMatches.push(m.key);
        } else {
          state.selectedMatches = state.selectedMatches.filter((k) => k !== m.key);
        }
        row.classList.toggle('selected', e.target.checked);
        updateSearchUI();
      });
      row.querySelector('.match-locate').addEventListener('click', (e) => { e.stopPropagation(); focusMatch(i); });
      row.querySelector('.match-mask').addEventListener('click', (e) => { e.stopPropagation(); maskMatch(i); });
      row.addEventListener('click', (e) => {
        if (e.target.closest('input,button')) return;
        focusMatch(i);
      });
      mList.appendChild(row);
    });
    $('matchSelectAll').checked = state.matches.length > 0 && selSet.size === state.matches.length;
    $('matchSelectAll').indeterminate = selSet.size > 0 && selSet.size < state.matches.length;

    // ---------- 全部识别文本框 ----------
    const box = $('ocrLines');
    if (!page || !page.lines.length) {
      box.innerHTML = '<div class="empty-mini empty-mini-sm"><svg class="ico"><use href="#i-scan"/></svg><p>点击工具栏「识别当前页文字」<br>开始 OCR 识别</p></div>';
      return;
    }
    box.innerHTML = '';
    page.lines.forEach((line, i) => {
      const matchIndices = state.matches.map((m, mi) => (m.lineIndex === i ? mi : -1)).filter((x) => x >= 0);
      const matched = matchIndices.length > 0;
      const row = document.createElement('div');
      row.className = 'ocr-line' + (matched ? ' match' : '');
      row.innerHTML =
        `<span class="ln-idx">${i + 1}</span>` +
        `<span class="ln-text">${highlightText(line.text, q)}</span>` +
        (matched ? `<span class="ln-hits">${matchIndices.length} 处</span>` : '');
      row.addEventListener('click', () => {
        if (matched) focusMatch(matchIndices[0]);
        else toast('该行未匹配关键词，无法打码');
      });
      box.appendChild(row);
    });
  }

  // 候选的上下文摘要（命中词前后的内容），便于在多条结果中辨认
  function matchContext(m, q) {
    const text = m.text || '';
    const pos = m.pos || 0;
    const len = q.length;
    const before = text.slice(Math.max(0, pos - 14), pos).trim();
    const after = text.slice(pos + len, pos + len + 14).trim();
    const parts = [];
    if (before) parts.push('…' + before);
    if (after) parts.push(after + '…');
    return parts.join(' ');
  }

  function renderRegionList() {
    const page = currentPage();
    const box = $('regionList');
    $('clearRegionsBtn').disabled = !page || !page.regions.length;
    if (!page || !page.regions.length) {
      box.innerHTML = '<div class="empty-mini empty-mini-sm"><svg class="ico"><use href="#i-draw"/></svg><p>暂无打码区域<br>在画布上拖拽框选即可添加</p></div>';
      return;
    }
    box.innerHTML = '';
    page.regions.forEach((r, i) => {
      const item = document.createElement('div');
      item.className = 'region-item' + (r.id === state.selectedRegionId ? ' active' : '');
      item.dataset.type = r.type;
      item.innerHTML =
        `<span class="region-dot"><svg class="ico"><use href="#${TYPE_ICON[r.type]}"/></svg></span>` +
        `<span class="region-meta"><strong>${i + 1}. ${TYPE_LABEL[r.type]}</strong><small>${r.w} × ${r.h} · 强度 ${r.intensity}${r.keyword ? ' · 仅关键词「' + escapeHTML(r.keyword) + '」' : ''}</small></span>` +
        `<button class="region-del" title="删除区域"><svg class="ico ico-sm"><use href="#i-trash"/></svg></button>`;
      item.addEventListener('click', () => { state.selectedRegionId = r.id; render(); renderRegionList(); });
      item.querySelector('.region-del').addEventListener('click', (e) => { e.stopPropagation(); removeRegion(r.id); });
      box.appendChild(item);
    });
  }

  function renderWordList() {
    const box = $('wordList');
    box.innerHTML = '';
    state.sensitiveWords.forEach((w) => {
      const chip = document.createElement('button');
      chip.className = 'word-chip';
      chip.innerHTML = `<span>${escapeHTML(w)}</span><span class="x" title="移除">×</span>`;
      chip.addEventListener('click', () => { closeDrawers(); applySensitiveWord(w, true); });
      chip.querySelector('.x').addEventListener('click', (e) => {
        e.stopPropagation();
        state.sensitiveWords = state.sensitiveWords.filter((x) => x !== w);
        renderWordList();
      });
      box.appendChild(chip);
    });
    $('wordCount').textContent = String(state.sensitiveWords.length);
  }

  function updateSearchUI() {
    const q = $('searchInput').value.trim();
    $('searchCount').textContent = q ? `${state.matches.length} 处` : '';
    $('searchClear').hidden = !q;
    $('maskAllBtn').disabled = state.matches.length === 0;
    $('matchCount').textContent = String(state.matches.length);
    $('selectedCount').textContent = String(state.selectedMatches.length);
    $('maskSelectedBtn').disabled = state.selectedMatches.length === 0;
    $('matchSelectAll').checked = state.matches.length > 0 && state.selectedMatches.length === state.matches.length;
    $('matchSelectAll').indeterminate = state.selectedMatches.length > 0 && state.selectedMatches.length < state.matches.length;
  }

  function updateStatus() {
    const page = currentPage();
    $('statusFile').textContent = state.doc ? state.doc.name : '未打开文件';
    $('statusPage').textContent = state.doc
      ? `文档 ${state.docs.findIndex((d) => d.id === state.activeDocId) + 1}/${state.docs.length} · 第 ${state.currentPage + 1}/${state.doc.pages.length} 页`
      : '—';
    $('statusSize').textContent = page ? `${page.width} × ${page.height} px` : '—';
    $('statusRegion').textContent = `${page ? page.regions.length : 0} 个打码区域`;
    $('statusOcr').textContent = page ? (page.ocrDone ? `OCR ${page.lines.length} 框` : 'OCR 未运行') : 'OCR 未运行';
    $('fileMeta').textContent = state.doc ? (state.doc.type === 'pdf' ? `${state.doc.pages.length} 页 PDF` : '图片') : '—';
    $('filePillIcon').setAttribute('href', state.doc && state.doc.type === 'pdf' ? '#i-pdf' : '#i-image');
    $('fileName').textContent = state.doc ? state.doc.name : '未选择文件';
  }

  function updateToolbar() {
    const has = !!state.doc;
    $('filePill').hidden = !has;
    $('ocrBtn').disabled = !has || state.ocrBusy;
    $('searchInput').disabled = !has;
    $('exportBtn').disabled = !has;
    $('pdfEditBtn').disabled = !has || state.doc.type !== 'pdf';
    $('textToolBtn').disabled = !has || state.doc.type !== 'pdf';
  }

  function renderAll() {
    render(); renderDocList(); renderPageList(); renderOcrUI(); renderRegionList(); renderPatternUI(); renderTextEditUI();
    updateStatus(); updateToolbar(); updateHistoryButtons(); updateSearchUI();
  }

  // ==================== 导出 ====================
  function maskedCanvas(page) {
    const c = document.createElement('canvas');
    c.width = page.width; c.height = page.height;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(page.canvas, 0, 0);
    applyTextEdits(ctx, page);
    applyMasks(ctx, page);
    return c;
  }

  // 导出后自检：逐区域采样比对原图与导出画布，确认遮挡确实生效（参照 PDF24 自证脱敏设计）
  function verifyMasks() {
    const d = state.doc;
    let checked = 0; const failed = [];
    d.pages.forEach((page, pi) => {
      if (!page.regions.length) return;
      const c = maskedCanvas(page);
      const a = page.canvas.getContext('2d'), b = c.getContext('2d');
      page.regions.forEach((r) => {
        checked++;
        const pts = [
          [r.x + r.w * 0.25, r.y + r.h * 0.5], [r.x + r.w * 0.5, r.y + r.h * 0.5],
          [r.x + r.w * 0.75, r.y + r.h * 0.5], [r.x + r.w * 0.5, r.y + r.h * 0.25],
          [r.x + r.w * 0.5, r.y + r.h * 0.75]
        ];
        let diff = 0;
        pts.forEach(([x, y]) => {
          if (x < 0 || y < 0 || x >= page.width || y >= page.height) return;
          const pa = a.getImageData(Math.round(x), Math.round(y), 1, 1).data;
          const pb = b.getImageData(Math.round(x), Math.round(y), 1, 1).data;
          if (Math.abs(pa[0] - pb[0]) + Math.abs(pa[1] - pb[1]) + Math.abs(pa[2] - pb[2]) > 12) diff++;
        });
        if (!diff) failed.push({ page: pi + 1, id: r.id });
      });
    });
    return { checked, failed };
  }

  function showSelfCheck() {
    const box = $('exportSelfCheck');
    const r = verifyMasks();
    box.hidden = false;
    if (r.checked === 0) {
      box.className = 'self-check warn';
      box.textContent = '自检：当前文档还没有打码区域，导出的将是原图。';
    } else if (r.failed.length) {
      box.className = 'self-check warn';
      box.textContent = `自检发现 ${r.failed.length}/${r.checked} 个区域未产生可见遮挡（第 ${[...new Set(r.failed.map((x) => x.page))].join('、')} 页），建议改用「纯色」或提高遮挡强度后再导出。`;
    } else {
      box.className = 'self-check';
      box.textContent = `自检通过：${r.checked} 个打码区域均已生效，导出页为栅格化图像，不含可提取的原文文字层。`;
    }
  }

  function openExportModal() {
    const d = state.doc;
    if (!d) return;
    const regions = d.pages.reduce((s, p) => s + p.regions.length, 0);
    const lines = d.pages.reduce((s, p) => s + p.lines.length, 0);
    $('exportStat').innerHTML =
      `<span><b>${d.pages.length}</b><span>页面</span></span>` +
      `<span><b>${regions}</b><span>打码区域</span></span>` +
      `<span><b>${lines}</b><span>OCR 文本框</span></span>`;
    $('exportSelfCheck').hidden = true;
    if ($('exportVerify').checked) showSelfCheck();
    $('exportModal').hidden = false;
  }

  async function exportFile() {
    if (!state.doc) return;
    const base = state.doc.name.replace(/\.[^.]+$/, '') + '_已打码';
    try {
      if (state.doc.type === 'pdf') {
        if (!window.jspdf) { toast('PDF 导出组件未加载，请检查网络'); return; }
        toast('正在生成 PDF…');
        await new Promise((r) => setTimeout(r, 30));
        const { jsPDF } = jspdf;
        const first = state.doc.pages[0];
        const pdf = new jsPDF({
          orientation: first.width >= first.height ? 'landscape' : 'portrait',
          unit: 'px', format: [first.width, first.height], compress: true
        });
        state.doc.pages.forEach((page, i) => {
          if (i > 0) pdf.addPage([page.width, page.height], page.width >= page.height ? 'landscape' : 'portrait');
          const c = maskedCanvas(page);
          pdf.addImage(c.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, page.width, page.height, undefined, 'FAST');
        });
        pdf.save(base + '.pdf');
      } else {
        const c = maskedCanvas(state.doc.pages[0]);
        download(c.toDataURL('image/png'), base + '.png');
      }
      toast('成品已导出');
    } catch (e) {
      console.error(e);
      toast('导出失败：' + (e.message || '未知错误'));
    }
  }

  // ==================== 多端抽屉 ====================
  function closeDrawers() {
    $('sidebarLeft').classList.remove('open');
    $('sidebarRight').classList.remove('open');
    $('drawerBackdrop').classList.remove('show');
  }
  function toggleDrawer(side) {
    const el = side === 'left' ? $('sidebarLeft') : $('sidebarRight');
    const other = side === 'left' ? $('sidebarRight') : $('sidebarLeft');
    other.classList.remove('open');
    const willOpen = !el.classList.contains('open');
    el.classList.toggle('open', willOpen);
    $('drawerBackdrop').classList.toggle('show', willOpen);
  }

  // ==================== 文字校对工作台 ====================
  let proofIssues = [], proofIgnored = new Set();

  function openProofModal() {
    $('proofModal').hidden = false;
    $('proofText').focus();
  }

  function proofPreviewText() {
    const base = $('proofText').value;
    return window.MaskProofread
      ? MaskProofread.apply(base, proofIssues, proofIssues.filter((x) => x.suggestion !== undefined && !proofIgnored.has(x.id)).map((x) => x.id))
      : base;
  }

  function runProofread() {
    if (!window.MaskProofread) { toast('校对引擎未加载'); return; }
    const text = $('proofText').value;
    const r = MaskProofread.check(text, { sensitiveWords: state.sensitiveWords });
    proofIssues = r.issues;
    proofIgnored = new Set();
    renderProofIssues();
    toast(r.issues.length ? `校对完成：发现 ${r.issues.length} 处待确认问题` : '校对完成：未发现问题');
  }

  function renderProofIssues() {
    const box = $('proofIssues');
    const text = $('proofText').value;
    const visible = proofIssues.filter((x) => !proofIgnored.has(x.id));
    $('proofChars').textContent = text.length + ' 字';
    $('proofIssueCount').textContent = String(visible.length);
    $('proofStats').textContent = `${text.length} 字 · ${visible.length} 处待确认`;
    $('proofApplyBtn').disabled = !proofIssues.some((x) => x.suggestion !== undefined && x.end > x.start && !proofIgnored.has(x.id));
    const preview = $('proofPreview');
    const pv = proofPreviewText();
    preview.innerHTML = pv ? escapeHTML(pv) : '<span class="proof-empty">校对后文本会显示在这里</span>';
    if (!visible.length) {
      box.innerHTML = '<div class="empty-mini empty-mini-sm"><svg class="ico"><use href="#i-check"/></svg><p>没有待确认的问题<br>可以复制或导出校对后文本</p></div>';
      return;
    }
    box.innerHTML = '';
    visible.forEach((x) => {
      const row = document.createElement('div');
      row.className = 'proof-issue' + (x.suggestion === '' || x.end <= x.start ? ' info' : '');
      const orig = x.end > x.start
        ? escapeHTML(text.slice(Math.max(0, x.start - 12), x.start)) +
          '<mark>' + escapeHTML(text.slice(x.start, x.end)) + '</mark>' +
          escapeHTML(text.slice(x.end, x.end + 12))
        : escapeHTML(x.note);
      row.innerHTML =
        `<div class="proof-issue-head"><span class="proof-issue-type${x.severity === 'danger' ? ' danger' : x.severity === 'info' ? ' info' : ''}">${escapeHTML(x.label)}</span>` +
        `<span class="proof-issue-idx">位置 ${x.start + 1}</span></div>` +
        `<div class="proof-orig">${orig}</div>` +
        (x.suggestion !== undefined && x.end > x.start ? `<div class="proof-sug">建议：${escapeHTML(x.suggestion) || '（删除）'}</div>` : '') +
        (x.note && x.end > x.start ? `<div class="proof-note-small">${escapeHTML(x.note)}</div>` : '') +
        `<div class="proof-ops">` +
        (x.suggestion !== undefined && x.end > x.start ? `<button data-act="adopt">采纳建议</button>` : '') +
        `<button data-act="ignore">忽略</button></div>`;
      row.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
        if (b.dataset.act === 'ignore') { proofIgnored.add(x.id); renderProofIssues(); return; }
        $('proofText').value = MaskProofread.apply(text, [x], [x.id]);
        runProofread();
      }));
      box.appendChild(row);
    });
  }

  function adoptAllProof() {
    const t = $('proofText').value;
    const ids = proofIssues.filter((x) => x.suggestion !== undefined && x.end > x.start && !proofIgnored.has(x.id)).map((x) => x.id);
    if (!ids.length) return;
    $('proofText').value = MaskProofread.apply(t, proofIssues, ids);
    runProofread();
    toast(`已采纳 ${ids.length} 条建议`);
  }

  function importProofFromOcr() {
    const page = currentPage();
    if (!page || !page.lines.length) { toast('当前页还没有 OCR 识别结果'); return; }
    $('proofText').value = page.lines.map((l) => l.text).join('\n');
    runProofread();
    toast(`已导入 ${page.lines.length} 行识别文本`);
  }

  async function copyProofText() {
    const t = proofPreviewText() || $('proofText').value;
    try {
      await navigator.clipboard.writeText(t);
      toast('校对后文本已复制');
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = t; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
      toast('校对后文本已复制');
    }
  }

  function exportProofText() {
    const t = proofPreviewText() || $('proofText').value;
    if (!t) { toast('没有可导出的文本'); return; }
    const url = URL.createObjectURL(new Blob([t], { type: 'text/plain;charset=utf-8' }));
    download(url, '校对后文本.txt');
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // ==================== PDF 文字编辑 ====================
  const FONT_FAMILIES = {
    sans: '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",Helvetica,Arial,sans-serif',
    serif: '"Songti SC","SimSun","Noto Serif CJK SC",Georgia,"Times New Roman",serif',
    mono: '"SFMono-Regular",Menlo,Consolas,"Courier New",monospace'
  };
  function fontKeyOf(family) {
    const f = String(family || '').toLowerCase();
    if (/mono|courier|consolas|menlo/.test(f)) return 'mono';
    if (/sans-serif|pingfang|yahei|heiti|helvetica|arial/.test(f)) return 'sans';
    if (/song|serif|times|georgia|ming|simsun/.test(f)) return 'serif';
    return 'sans';
  }
  function styleOfItem(t) {
    return {
      fontSize: t.fontSize, fontFamily: t.fontFamily, fontKey: fontKeyOf(t.fontFamily),
      fontWeight: t.fontWeight || '400', fontStyle: t.fontStyle || 'normal', color: t.color || '#000000'
    };
  }
  function fontCss(st) {
    return `${st.fontStyle || 'normal'} ${st.fontWeight || '400'} ${st.fontSize}px ${FONT_FAMILIES[st.fontKey] || st.fontFamily || FONT_FAMILIES.sans}`;
  }
  // 从文字框四周采样背景色（中位数抗噪），用于无痕擦除原文字
  function sampleBg(page, x, y, w, h) {
    const ctx = page.canvas.getContext('2d');
    const pad = 7, vals = [];
    for (let i = 0; i <= 4; i++) {
      const fx = x - pad + (w + pad * 2) * i / 4;
      [[fx, y - pad - 2], [fx, y + h + pad + 2]].forEach(([px, py]) => {
        const cx = clamp(Math.round(px), 0, page.width - 1), cy = clamp(Math.round(py), 0, page.height - 1);
        vals.push(ctx.getImageData(cx, cy, 1, 1).data);
      });
    }
    for (let i = 0; i <= 2; i++) {
      const fy = y - pad + (h + pad * 2) * i / 2;
      [[x - pad - 2, fy], [x + w + pad + 2, fy]].forEach(([px, py]) => {
        const cx = clamp(Math.round(px), 0, page.width - 1), cy = clamp(Math.round(py), 0, page.height - 1);
        vals.push(ctx.getImageData(cx, cy, 1, 1).data);
      });
    }
    const med = (k) => vals.map((v) => v[k]).sort((a, b) => a - b)[Math.floor(vals.length / 2)];
    return `rgb(${med(0)},${med(1)},${med(2)})`;
  }

  function applyTextEdits(ctx, page) {
    const edits = page.textEdits || [];
    if (!edits.length) return;
    const items = new Map((page.textItems || []).map((t) => [t.id, t]));
    // 先擦除被删除/替换的原文字，保持背景（白底/色块）与排版不变
    edits.forEach((e) => {
      if (e.op !== 'delete' && e.op !== 'replace') return;
      const t = items.get(e.itemId);
      if (!t) return;
      ctx.save();
      ctx.fillStyle = sampleBg(page, t.x, t.y, t.width, t.height);
      ctx.fillRect(t.x - 2.5, t.y - 2.5, t.width + 5, t.height + 5);
      ctx.restore();
    });
    // 再按原基线、字号、字体、颜色绘制新文字
    edits.forEach((e) => {
      if (e.op !== 'add' && e.op !== 'replace') return;
      const t = e.op === 'replace' ? items.get(e.itemId) : null;
      if (e.op === 'replace' && !t) return;
      const x = e.op === 'add' ? e.x : t.x;
      const y = e.op === 'add' ? e.y : t.y;
      const st = e.style || (t ? styleOfItem(t) : { fontSize: 24, fontKey: 'sans', fontWeight: '400', fontStyle: 'normal', color: '#000000' });
      ctx.save();
      ctx.fillStyle = st.color;
      ctx.font = fontCss(st);
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(e.text, x, y + st.fontSize * 0.88);
      ctx.restore();
    });
  }

  function nearestTextStyle(page, x, y) {
    let best = null, dist = Infinity;
    (page.textItems || []).forEach((t) => {
      const cx = t.x + t.width / 2, cy = t.y + t.height / 2;
      const d = Math.hypot(cx - x, cy - y);
      if (d < dist) { dist = d; best = t; }
    });
    return best ? styleOfItem(best) : { fontSize: 24, fontKey: 'sans', fontWeight: '400', fontStyle: 'normal', color: '#000000' };
  }

  function findTextItem(p) {
    const page = currentPage();
    if (!page || !page.textItems) return null;
    const deleted = new Set((page.textEdits || []).filter((e) => e.op === 'delete').map((e) => e.itemId));
    const pad = 4 / state.zoom;
    for (let i = page.textItems.length - 1; i >= 0; i--) {
      const t = page.textItems[i];
      if (deleted.has(t.id)) continue;
      if (p.x >= t.x - pad && p.x <= t.x + t.width + pad && p.y >= t.y - pad && p.y <= t.y + t.height + pad) return t;
    }
    return null;
  }

  function selectTextItem(id) {
    state.textSelectedId = id;
    state.textAdding = false;
    closeInlineText(false);
    renderTextEditUI();
    render();
  }

  // 画布上的内联编辑框：字体/字号/颜色与原文字保持一致
  let inlineCommit = null;
  function openInlineText(x, y, w, h, text, st, commit) {
    const el = $('inlineTextEditor');
    inlineCommit = commit;
    el.value = text;
    el.hidden = false;
    el.style.left = (x * state.zoom) + 'px';
    el.style.top = (y * state.zoom) + 'px';
    el.style.width = Math.max(90, w * state.zoom + 28) + 'px';
    el.style.height = Math.max(h * state.zoom + 8, st.fontSize * state.zoom * 1.4) + 'px';
    el.style.fontFamily = FONT_FAMILIES[st.fontKey] || st.fontFamily || FONT_FAMILIES.sans;
    el.style.fontSize = (st.fontSize * state.zoom) + 'px';
    el.style.fontWeight = st.fontWeight || '400';
    el.style.fontStyle = st.fontStyle || 'normal';
    el.style.color = st.color || '#000000';
    el.focus(); el.select();
  }
  function closeInlineText(commit) {
    const el = $('inlineTextEditor');
    if (el.hidden) return;
    const val = el.value;
    const fn = inlineCommit;
    el.hidden = true; inlineCommit = null;
    if (commit && fn) fn(val);
  }

  function onTextPointerDown(e, p) {
    closeInlineText(true);
    const page = currentPage();
    if (!page) return;
    if (state.textAdding) {
      state.textAdding = false;
      const st = nearestTextStyle(page, p.x, p.y);
      const edit = { id: uid(), op: 'add', x: Math.round(p.x), y: Math.round(p.y), text: '新文字', style: st };
      page.textEdits.push(edit);
      state.textSelectedId = edit.id;
      snapshot(); renderTextEditUI(); render();
      openInlineText(edit.x, edit.y, Math.max(60, st.fontSize * 4), st.fontSize * 1.2, edit.text, st, (val) => {
        edit.text = val.trim() || '新文字';
        snapshot(); renderTextEditUI(); render();
      });
      return;
    }
    const t = findTextItem(p);
    if (t) {
      selectTextItem(t.id);
      // 双击直接内联编辑
      if (e.detail >= 2) startInlineEdit(t.id);
    } else {
      selectTextItem(null);
    }
  }

  function startInlineEdit(id) {
    const page = currentPage();
    if (!page) return;
    const t = (page.textItems || []).find((x) => x.id === id);
    const edit = (page.textEdits || []).find((x) => x.id === id);
    if (t) {
      const st = styleOfItem(t);
      openInlineText(t.x, t.y, t.width, t.height, edit && edit.op === 'replace' ? edit.text : t.text, st, (val) => {
        applyTextChange(id, val, st);
      });
    } else if (edit && edit.op === 'add') {
      openInlineText(edit.x, edit.y, Math.max(60, edit.style.fontSize * 4), edit.style.fontSize * 1.2, edit.text, edit.style, (val) => {
        edit.text = val.trim() || '新文字';
        snapshot(); renderTextEditUI(); render();
      });
    }
  }

  function applyTextChange(id, text, style) {
    const page = currentPage();
    if (!page) return;
    const items = new Map((page.textItems || []).map((t) => [t.id, t]));
    const existing = (page.textEdits || []).find((e) => e.id === id || e.itemId === id);
    if (items.has(id)) {
      // 若内容与样式都与原文字一致，则移除该编辑记录
      const t = items.get(id);
      const same = text === t.text && style.fontSize === t.fontSize && style.fontKey === fontKeyOf(t.fontFamily) &&
        style.fontWeight === t.fontWeight && style.fontStyle === t.fontStyle && style.color === t.color;
      if (same) {
        if (existing) page.textEdits = page.textEdits.filter((e) => e !== existing);
      } else if (existing) {
        existing.op = 'replace'; existing.text = text; existing.style = style;
      } else {
        page.textEdits.push({ id: uid(), op: 'replace', itemId: id, text, style });
      }
    } else if (existing && existing.op === 'add') {
      existing.text = text; existing.style = style;
    }
    snapshot(); renderTextEditUI(); render();
  }

  function deleteTextById(id) {
    const page = currentPage();
    if (!page) return;
    const items = new Map((page.textItems || []).map((t) => [t.id, t]));
    const existing = (page.textEdits || []).find((e) => e.id === id || e.itemId === id);
    if (items.has(id)) {
      if (existing) existing.op = 'delete';
      else page.textEdits.push({ id: uid(), op: 'delete', itemId: id });
    } else if (existing) {
      page.textEdits = page.textEdits.filter((e) => e !== existing);
    }
    state.textSelectedId = null;
    closeInlineText(false);
    snapshot(); renderTextEditUI(); render();
    toast('已删除文字（可在打码区域旁撤销）');
  }

  function currentEditText() {
    const page = currentPage();
    if (!page || !state.textSelectedId) return null;
    const t = (page.textItems || []).find((x) => x.id === state.textSelectedId);
    const e = (page.textEdits || []).find((x) => x.id === state.textSelectedId || x.itemId === state.textSelectedId);
    if (t) return { item: t, edit: e, text: e && e.op === 'replace' ? e.text : t.text, style: e && e.style ? e.style : styleOfItem(t) };
    if (e && e.op === 'add') return { item: null, edit: e, text: e.text, style: e.style };
    return null;
  }

  function syncTextForm() {
    const cur = currentEditText();
    const form = $('textEditForm');
    $('textDeleteBtn').disabled = !cur;
    if (!cur) { form.hidden = true; return; }
    form.hidden = false;
    $('textEditText').value = cur.text;
    $('textEditSize').value = cur.style.fontSize;
    $('textEditColor').value = /^#[0-9a-f]{6}$/i.test(cur.style.color) ? cur.style.color : '#000000';
    $('textEditFont').value = cur.style.fontKey || 'sans';
    $('textEditBold').classList.toggle('active', cur.style.fontWeight === '700' || cur.style.fontWeight === 'bold');
    $('textEditItalic').classList.toggle('active', cur.style.fontStyle === 'italic');
    $('textEditStyleInfo').textContent = `${Math.round(cur.style.fontSize)}px · ${cur.style.color.toUpperCase()}`;
  }

  function readTextForm() {
    const cur = currentEditText();
    if (!cur) return null;
    return {
      text: $('textEditText').value,
      style: {
        fontSize: clamp(Number($('textEditSize').value) || cur.style.fontSize, 4, 240),
        fontKey: $('textEditFont').value,
        fontFamily: FONT_FAMILIES[$('textEditFont').value],
        fontWeight: $('textEditBold').classList.contains('active') ? '700' : '400',
        fontStyle: $('textEditItalic').classList.contains('active') ? 'italic' : 'normal',
        color: $('textEditColor').value
      }
    };
  }

  function renderTextEditUI() {
    const page = currentPage();
    const isPdf = state.doc && state.doc.type === 'pdf';
    $('pdfEditBtn').disabled = !isPdf;
    $('textToolBtn').disabled = !isPdf;
    $('textEditPanel').hidden = state.tool !== 'text';
    if (!isPdf) return;
    $('textAddBtn').classList.toggle('active', state.textAdding);
    $('textAddBtn').textContent = state.textAdding ? '点击页面插入文字…' : '新增文字';
    syncTextForm();
    const box = $('textEditList');
    const edits = page.textEdits || [];
    if (!edits.length) {
      box.innerHTML = `<div class="empty-mini empty-mini-sm"><svg class="ico"><use href="#i-text"/></svg><p>识别到 ${(page.textItems || []).length} 个文字片段<br>点击文字即可修改或删除</p></div>`;
      return;
    }
    box.innerHTML = '';
    edits.forEach((e) => {
      const row = document.createElement('div');
      row.className = 'text-edit-item';
      const tag = e.op === 'delete' ? '删除' : e.op === 'add' ? '新增' : '修改';
      row.innerHTML = `<span class="te-tag ${e.op === 'delete' ? 'del' : e.op === 'add' ? 'add' : ''}">${tag}</span>` +
        `<span class="te-text">${escapeHTML(e.op === 'delete' ? ((page.textItems || []).find((t) => t.id === e.itemId) || {}).text || '' : e.text)}</span>` +
        `<button class="te-del" title="撤销该条编辑">×</button>`;
      row.addEventListener('click', (ev) => {
        if (ev.target.classList.contains('te-del')) {
          page.textEdits = page.textEdits.filter((x) => x !== e);
          if (state.textSelectedId === e.id || state.textSelectedId === e.itemId) state.textSelectedId = null;
          snapshot(); renderTextEditUI(); render(); return;
        }
        selectTextItem(e.op === 'add' ? e.id : e.itemId);
      });
      box.appendChild(row);
    });
  }

  // ==================== 事件绑定 ====================
  function bindEvents() {
    // 移动端抽屉
    $('mobileLeftBtn').addEventListener('click', () => toggleDrawer('left'));
    $('mobileRightBtn').addEventListener('click', () => toggleDrawer('right'));
    $('drawerBackdrop').addEventListener('click', closeDrawers);

    // 文件
    $('uploadBtn').addEventListener('click', () => dom.fileInput.click());
    $('dropzoneBtn').addEventListener('click', (e) => { e.stopPropagation(); dom.fileInput.click(); });
    dom.dropzone.addEventListener('click', () => dom.fileInput.click());
    dom.fileInput.addEventListener('change', (e) => {
      if (e.target.files.length) loadFiles(e.target.files);
      e.target.value = '';
    });
    ['dragenter', 'dragover'].forEach((t) => dom.viewer.addEventListener(t, (e) => {
      e.preventDefault(); dom.dropzone.classList.add('dragover');
    }));
    ['dragleave', 'drop'].forEach((t) => dom.viewer.addEventListener(t, (e) => {
      e.preventDefault(); dom.dropzone.classList.remove('dragover');
    }));
    dom.viewer.addEventListener('drop', (e) => {
      if (e.dataTransfer.files.length) loadFiles(e.dataTransfer.files);
    });

    // 画布交互
    dom.stack.addEventListener('pointerdown', onPointerDown);
    dom.stack.addEventListener('pointermove', onPointerMove);
    dom.stack.addEventListener('pointerup', onPointerUp);
    dom.stack.addEventListener('pointercancel', onPointerUp);
    // 触控板/滚轮手势：
    //  - 捏合（浏览器映射为 ctrlKey）或 Ctrl+滚轮 → 以指针为锚点平滑缩放
    //  - 双指滚动 / 普通滚轮 → 平移画布（Shift 交换为水平）
    //  deltaMode 归一化 + rAF 合并，避免高频小位移造成抖动与大幅跳变
    const wheelAccum = { dx: 0, dy: 0, ctrl: false, x: 0, y: 0 };
    let wheelRAF = 0;
    const normalizeWheel = (e) => {
      let dx = e.deltaX, dy = e.deltaY;
      if (e.deltaMode === 1) { dx *= 16; dy *= 16; }
      else if (e.deltaMode === 2) { dx *= dom.viewer.clientWidth; dy *= dom.viewer.clientHeight; }
      return { dx, dy };
    };
    const flushWheel = () => {
      wheelRAF = 0;
      const a = wheelAccum;
      if (!state.doc) { a.dx = a.dy = 0; a.ctrl = false; return; }
      if (a.ctrl) {
        const dy = clamp(a.dy, -180, 180);
        if (Math.abs(dy) > 0.4) {
          const factor = Math.exp(-dy * 0.0014);
          zoomAtPoint(state.zoom * factor, a.x, a.y, false);
        }
      } else {
        dom.viewer.scrollLeft += a.dx;
        dom.viewer.scrollTop += a.dy;
      }
      a.dx = a.dy = 0; a.ctrl = false;
    };
    dom.stack.addEventListener('wheel', (e) => {
      if (!state.doc) return;
      e.preventDefault();
      let { dx, dy } = normalizeWheel(e);
      // Mac 用 ⌘(metaKey) + 滚轮、Windows 用 Ctrl(ctrlKey) + 滚轮缩放；
      // 触控板捏合在 Chrome/Safari 中同样映射为 ctrlKey，因此一并处理。
      const modifierZoom = !!(e.ctrlKey || e.metaKey);
      if (e.shiftKey && !modifierZoom) { const t = dx; dx = dy; dy = t; }
      const a = wheelAccum;
      if (a.ctrl !== modifierZoom) flushWheel(); // 缩放/平移模式切换，先冲刷避免混用锚点
      a.ctrl = modifierZoom;
      a.x = e.clientX; a.y = e.clientY;
      a.dx += dx; a.dy += dy;
      if (!wheelRAF) wheelRAF = requestAnimationFrame(flushWheel);
    }, { passive: false });

    // 对比分割线
    let cmpDrag = false;
    const moveCompare = (e) => {
      if (!cmpDrag) return;
      const r = dom.stack.getBoundingClientRect();
      state.comparePos = clamp((e.clientX - r.left) / r.width * 100, 0, 100);
      dom.compareLine.style.left = state.comparePos + '%';
      dom.before.style.clipPath = `inset(0 ${100 - state.comparePos}% 0 0)`;
    };
    dom.compareLine.addEventListener('pointerdown', (e) => {
      e.stopPropagation(); cmpDrag = true;
      dom.compareLine.setPointerCapture(e.pointerId);
    });
    dom.compareLine.addEventListener('pointermove', moveCompare);
    dom.compareLine.addEventListener('pointerup', () => { cmpDrag = false; });

    // 工具栏
    document.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', () => {
      // 空格按住期间切换工具：更新恢复目标，保持平移状态
      if (state.spaceHeld) {
        state.spacePrevTool = b.dataset.tool;
        document.querySelectorAll('[data-tool]').forEach((x) => x.classList.toggle('active', x === b));
        return;
      }
      applyTool(b.dataset.tool);
    }));
    $('zoomOutBtn').addEventListener('click', () => setZoom(state.zoom - 0.1));
    $('zoomInBtn').addEventListener('click', () => setZoom(state.zoom + 0.1));
    $('zoomValue').addEventListener('click', () => setZoom(1));
    $('zoomFitBtn').addEventListener('click', fitZoom);
    $('ocrBtn').addEventListener('click', runOcr);
    // 竞品式两阶段导出：标记打码区域 → 确认应用并导出（不可逆操作前给出复核清单）
    $('exportBtn').addEventListener('click', openExportModal);
    $('undoBtn').addEventListener('click', undo);
    $('redoBtn').addEventListener('click', redo);
    $('proofreadBtn').addEventListener('click', openProofModal);

    document.querySelectorAll('#viewSegment button').forEach((b) => b.addEventListener('click', () => {
      state.view = b.dataset.view;
      document.querySelectorAll('#viewSegment button').forEach((x) => x.classList.toggle('active', x === b));
      render();
    }));

    // 搜索
    let searchTimer;
    $('searchInput').addEventListener('input', () => {
      updateSearchUI();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runSearch, 180);
    });
    $('searchInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(searchTimer);
        runSearch();
        if (state.matches.length) focusMatch(0);
      }
    });
    $('searchClear').addEventListener('click', () => {
      $('searchInput').value = ''; runSearch(); $('searchInput').focus();
    });
    $('maskAllBtn').addEventListener('click', maskAllMatches);
    $('maskSelectedBtn').addEventListener('click', maskSelectedMatches);
    $('matchSelectAll').addEventListener('change', (e) => {
      state.selectedMatches = e.target.checked ? state.matches.map((m) => m.key) : [];
      renderOcrUI(); updateSearchUI();
    });
    $('onlySuspect').addEventListener('change', () => renderOcrUI());

    // 右侧设置
    document.querySelectorAll('#typeSegment button').forEach((b) => b.addEventListener('click', () => {
      state.maskType = b.dataset.type;
      document.querySelectorAll('#typeSegment button').forEach((x) => x.classList.toggle('active', x === b));
      $('colorField').hidden = state.maskType !== 'solid';
      $('intensityField').hidden = state.maskType === 'solid';
    }));
    $('intensityRange').addEventListener('input', (e) => {
      state.intensity = Number(e.target.value);
      $('intensityValue').textContent = String(state.intensity);
      setRangeFill(e.target);
    });
    $('colorInput').addEventListener('input', (e) => {
      state.solidColor = e.target.value;
      $('colorHex').textContent = e.target.value.toUpperCase();
    });
    document.querySelectorAll('#colorPresets i').forEach((i) => i.addEventListener('click', () => {
      state.solidColor = i.dataset.color;
      $('colorInput').value = state.solidColor;
      $('colorHex').textContent = state.solidColor.toUpperCase();
    }));
    $('langSelect').addEventListener('change', (e) => { state.ocrLang = e.target.value; });
    $('ocrEngineSelect').addEventListener('change', (e) => {
      state.ocrEngine = e.target.value;
      toast(state.ocrEngine === 'rapid' ? '已切换 RapidOCR · PP-OCRv4' : '已切换 Tesseract.js');
    });
    $('highlightToggle').addEventListener('change', (e) => { state.showOcr = e.target.checked; render(); });
    $('clearRegionsBtn').addEventListener('click', clearRegions);

    // 敏感词
    const addWord = () => {
      const v = $('wordInput').value.trim();
      if (!v) return;
      if (state.sensitiveWords.includes(v)) { toast('该敏感词已存在'); return; }
      state.sensitiveWords.push(v);
      $('wordInput').value = '';
      renderWordList();
      toast('已添加敏感词');
    };
    $('wordAddBtn').addEventListener('click', addWord);
    $('wordInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addWord(); });

    // 规则智能检测（只给建议，人工确认后才打码）
    $('detectBtn').addEventListener('click', () => {
      if (!state.doc) return;
      detectPatterns();
      toast(state.patternMatches.length ? `检测到 ${state.patternMatches.length} 处疑似敏感信息` : '未检测到规则匹配的敏感信息');
    });
    $('detectRunBtn').addEventListener('click', () => {
      if (!state.doc) return;
      const page = currentPage();
      if (page && !page.ocrDone) { toast('请先识别当前页文字，再运行规则检测'); return; }
      detectPatterns();
      toast(state.patternMatches.length ? `检测到 ${state.patternMatches.length} 处疑似敏感信息，请逐项确认` : '未检测到规则匹配的敏感信息');
    });

    // 弹窗通用关闭（背景遮罩、右上角 ×、取消）
    document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => {
      $(b.dataset.close).hidden = true;
    }));
    $('exportConfirmBtn').addEventListener('click', () => {
      $('exportModal').hidden = true;
      exportFile();
    });
    $('exportVerify').addEventListener('change', () => {
      if ($('exportVerify').checked) showSelfCheck();
      else $('exportSelfCheck').hidden = true;
    });

    // 文字校对工作台
    $('proofRunBtn').addEventListener('click', runProofread);
    $('proofImportBtn').addEventListener('click', importProofFromOcr);
    $('proofApplyBtn').addEventListener('click', adoptAllProof);
    $('proofCopyBtn').addEventListener('click', copyProofText);
    $('proofExportBtn').addEventListener('click', exportProofText);
    let proofTimer;
    $('proofText').addEventListener('input', () => {
      clearTimeout(proofTimer);
      proofTimer = setTimeout(() => {
        if (!window.MaskProofread) return;
        proofIssues = [];
        proofIgnored = new Set();
        const t = $('proofText').value;
        $('proofChars').textContent = t.length + ' 字';
        $('proofStats').textContent = `${t.length} 字 · 点击「开始校对」检查`;
        $('proofPreview').innerHTML = '<span class="proof-empty">校对后文本会显示在这里</span>';
        $('proofApplyBtn').disabled = true;
      }, 250);
    });

    // PDF 文字编辑
    $('pdfEditBtn').addEventListener('click', () => applyTool('text'));
    $('textAddBtn').addEventListener('click', () => {
      if (state.tool !== 'text') applyTool('text');
      state.textAdding = !state.textAdding;
      closeInlineText(false);
      renderTextEditUI();
      if (state.textAdding) toast('在 PDF 页面上点击要插入文字的位置');
    });
    $('textDeleteBtn').addEventListener('click', () => {
      if (state.textSelectedId) deleteTextById(state.textSelectedId);
    });
    $('textEditApplyBtn').addEventListener('click', () => {
      const v = readTextForm();
      if (v) applyTextChange(state.textSelectedId, v.text, v.style);
    });
    $('textEditBold').addEventListener('click', () => {
      $('textEditBold').classList.toggle('active');
    });
    $('textEditItalic').addEventListener('click', () => {
      $('textEditItalic').classList.toggle('active');
    });
    $('textEditResetBtn').addEventListener('click', () => {
      const page = currentPage();
      if (!page || !(page.textEdits || []).length) return;
      page.textEdits = [];
      state.textSelectedId = null;
      closeInlineText(false);
      snapshot(); renderTextEditUI(); render();
      toast('已还原本页全部文字修改');
    });
    const inline = $('inlineTextEditor');
    inline.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeInlineText(false); render(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); closeInlineText(true); }
    });
    inline.addEventListener('blur', () => closeInlineText(true));

    // 快捷键
    document.addEventListener('keydown', (e) => {
      const inField = /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
      const openModal = ['exportModal', 'proofModal'].find((id) => !$(id).hidden);
      if (e.key === 'Escape' && openModal) { $(openModal).hidden = true; return; }
      if (openModal) return; // 弹窗打开时不响应画布快捷键
      // 空格：按住临时切换为移动画布（输入框内不触发）
      if ((e.code === 'Space' || e.key === ' ') && !inField && !state.ocrBusy) {
        e.preventDefault();
        if (!e.repeat) setSpacePan(true);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault(); e.shiftKey ? redo() : undo(); return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); dom.fileInput.click(); return; }
      if (inField) return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (state.tool === 'text' && state.textSelectedId) { e.preventDefault(); deleteTextById(state.textSelectedId); return; }
        if (state.selectedRegionId) { e.preventDefault(); removeRegion(state.selectedRegionId); }
      }
      if (e.key === 'Escape') {
        if (state.tool === 'text') { state.textAdding = false; state.textSelectedId = null; closeInlineText(false); renderTextEditUI(); }
        state.selectedRegionId = null; render(); renderRegionList();
      }
    });

    // 松开空格恢复原工具；窗口失焦时同样恢复，避免“卡在”平移模式
    document.addEventListener('keyup', (e) => {
      if (e.code === 'Space' || e.key === ' ') {
        if (state.spaceHeld) { e.preventDefault(); setSpacePan(false); }
      }
    });
    window.addEventListener('blur', () => { if (state.spaceHeld) setSpacePan(false); });

    window.addEventListener('resize', () => {
      if (window.innerWidth > 1060) closeDrawers();
      if (state.doc) render();
    });
  }

  // ==================== 初始化 ====================
  function init() {
    if (window.pdfjsLib) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.min.js', location.href).href;
    }
    setRangeFill($('intensityRange'));
    $('ocrEngineSelect').value = state.ocrEngine;
    renderWordList();
    renderDocList();
    renderOcrUI();
    renderPatternUI();
    renderRegionList();
    updateToolbar();
    updateHistoryButtons();
    updateSearchUI();
    bindEvents();
  }

  init();
})();
