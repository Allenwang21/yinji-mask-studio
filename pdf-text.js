/* =========================================================================
 * PDF 文字样式提取（基于 pdf.js）
 * -------------------------------------------------------------------------
 * 从 PDF 文本层与内容流算子中提取每个文字片段的：
 *   位置、字号、字体族、粗体/斜体、颜色、旋转角度
 * 供「文字编辑」工作台匹配原样式使用。全程本地解析，不上传文件。
 * ========================================================================= */
(function (global) {
  'use strict';

  const state = {
    fillColor: '#000000',
    fontName: null,
    fontSize: 12
  };

  // pdf.js 的 setFillRGBColor 参数可能是 0..1 浮点，也可能是 0..255 整数（取决于 PDF 版本）
  function rgbToHex(r, g, b) {
    const scale = Math.max(r, g, b) > 1.001 ? 1 : 255;
    const c = (v) => Math.max(0, Math.min(255, Math.round(v * scale))).toString(16).padStart(2, '0');
    return '#' + c(r) + c(g) + c(b);
  }

  function cmykToHex(c, m, y, k) {
    const r = (1 - c) * (1 - k), g = (1 - m) * (1 - k), b = (1 - y) * (1 - k);
    return rgbToHex(r, g, b);
  }

  // 从 pdf.js 的字体字典推断 CSS 字体族与字重/斜体
  function cssFont(fontObj, fontName) {
    const raw = ((fontObj && (fontObj.name || fontObj.loadedName)) || fontName || '').toString();
    const lower = raw.toLowerCase();
    const bold = !!(fontObj && (fontObj.bold || fontObj.black)) || /bold|black|heavy|semibold/i.test(raw);
    const italic = !!(fontObj && fontObj.italic) || /italic|oblique/i.test(raw);
    const serif = !!(fontObj && fontObj.serif) || /times|song|ming|serif|georgia|cambria/i.test(raw);
    const mono = /mono|courier|consolas|code/i.test(raw);
    let family;
    if (mono) family = '"SFMono-Regular", Menlo, Consolas, "Courier New", monospace';
    else if (serif) family = '"Songti SC", "SimSun", "Noto Serif CJK SC", Georgia, "Times New Roman", serif';
    else family = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", Helvetica, Arial, sans-serif';
    return {
      fontFamily: family,
      fontWeight: bold ? '700' : '400',
      fontStyle: italic ? 'italic' : 'normal',
      pdfFont: raw
    };
  }

  // 遍历内容流算子，得到按顺序排列的 (字符, 颜色, 字号, 字体名) 序列
  async function collectStreamStyles(page, OPS) {
    const seq = [];
    const stack = [];
    const cur = { color: '#000000', fontName: '', fontSize: 12 };
    const ops = await page.getOperatorList();
    const fn = ops.fnArray, args = ops.argsArray;
    for (let i = 0; i < fn.length; i++) {
      const op = fn[i], a = args[i];
      switch (op) {
        case OPS.save: stack.push({ ...cur }); break;
        case OPS.restore: if (stack.length) Object.assign(cur, stack.pop()); break;
        case OPS.setFillRGBColor: cur.color = rgbToHex(a[0], a[1], a[2]); break;
        case OPS.setFillGray: cur.color = rgbToHex(a[0], a[0], a[0]); break;
        case OPS.setFillCMYKColor: cur.color = cmykToHex(a[0], a[1], a[2], a[3]); break;
        case OPS.setFont: cur.fontName = String(a[0]); cur.fontSize = Number(a[1]) || 12; break;
        case OPS.showText:
        case OPS.showSpacedText: {
          const glyphs = a[0] || [];
          for (let j = 0; j < glyphs.length; j++) {
            const g = glyphs[j];
            const ch = g && typeof g.unicode === 'string' ? g.unicode : '';
            if (ch) seq.push({ ch, color: cur.color, fontSize: cur.fontSize, fontName: cur.fontName });
          }
          break;
        }
        default: break;
      }
    }
    return seq;
  }

  async function extractPageText(page, scale) {
    const OPS = global.pdfjsLib.OPS;
    const viewport = page.getViewport({ scale });
    let tc;
    try { tc = await page.getTextContent({ includeMarkedContent: true }); }
    catch (_) { tc = await page.getTextContent(); }
    let stream = [];
    try { stream = await collectStreamStyles(page, OPS); } catch (_) {}

    // 建立「纯文本 → 样式」的对齐游标，处理内容流与 textContent 的字符对应
    let si = 0;
    function peekStyle(len) {
      if (!stream.length) return null;
      let c = null, size = null, font = null, n = 0;
      while (si < stream.length && n < len) {
        if (!c) c = stream[si].color;
        if (!size) size = stream[si].fontSize;
        if (!font) font = stream[si].fontName;
        si++; n++;
      }
      return { color: c, fontSize: size, fontName: font };
    }
    const out = [];
    const items = tc.items || [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const str = it && typeof it.str === 'string' ? it.str : '';
      // 即使纯空格项也要推进样式游标，保证内容流与文本层逐字符对齐
      const st = peekStyle(str.length);
      if (!str.trim()) continue;
      const m = it.transform || [1, 0, 0, 1, 0, 0];
      const angle = Math.atan2(m[1], m[0]) * 180 / Math.PI;
      const [px, py] = viewport.convertToViewportPoint(m[4], m[5]);
      // 字号：水平变换模长（PDF 用户单位 → 画布像素）
      const fontSize = Math.max(5, Math.hypot(m[0], m[1]) * scale);
      const width = Math.max(2, (it.width || 0) * scale);
      const height = Math.max(fontSize * 1.05, (it.height || 0) * scale);
      const fontName = (st && st.fontName) || it.fontName || '';
      let fontObj = null;
      try { fontObj = page.commonObjs.get(fontName); } catch (_) {}
      const css = cssFont(fontObj, fontName);
      // 优先使用内容流中的字号（PDF setFont 更准确），回退到 transform 推算
      const finalSize = (st && st.fontSize > 0) ? Math.max(5, st.fontSize * scale) : fontSize;
      out.push({
        id: 'pt' + i,
        text: it.str,
        x: px,
        y: py - finalSize * 0.88,  // 基线 → 近似上沿
        baseline: py,
        width,
        height: Math.max(height, finalSize * 1.15),
        fontSize: Math.round(finalSize * 10) / 10,
        color: (st && st.color) || '#000000',
        angle: Math.round(angle * 10) / 10,
        ...css
      });
    }
    // 合并同一行、同字号/颜色/字体且紧邻的片段（部分 PDF 会把每个汉字拆成独立项）
    const merged = [];
    for (const it of out) {
      const prev = merged[merged.length - 1];
      const gap = prev ? it.x - (prev.x + prev.width) : Infinity;
      const same = prev &&
        Math.abs(prev.baseline - it.baseline) <= 2.5 &&
        Math.abs(prev.fontSize - it.fontSize) <= 0.6 &&
        prev.color === it.color && prev.fontWeight === it.fontWeight &&
        prev.fontStyle === it.fontStyle && prev.pdfFont === it.pdfFont &&
        prev.angle === it.angle && gap >= -2 && gap <= it.fontSize * 0.45;
      if (same) {
        prev.text += it.text;
        prev.width = Math.max(prev.x + prev.width, it.x + it.width) - prev.x;
        prev.height = Math.max(prev.height, it.height);
      } else {
        merged.push({ ...it });
      }
    }
    return merged;
  }

  global.PdfTextTools = { extractPageText, cssFont, collectStreamStyles };
})(window);
