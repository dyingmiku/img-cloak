/* ============================================================================
 * APNG 伪装与去伪装工具 v2.6.1 - 贴图伪装（高级微调）实时编辑画布
 * 升级特性：
 *   - 自动裁切贴纸多余透明留白（Alpha > 8 最小外接矩形 + 2px 抗锯齿余量），选框与手柄紧贴实体
 *   - 独立多贴图混搭：每个贴纸实例独立保存图片源、坐标、缩放、旋转、翻转与纯白描边粗细
 *   - 极简三控手柄：中间拖拽移动、右上角 × 删除、右下角【缩放 + 旋转合一】手柄（±4° 自动吸附）
 *   - 纯白轮廓描边（0~20）：按贴纸 Alpha 透明通道多角度偏移膨胀生成圆润纯白外描边
 *   - 支持预设贴图拖拽精准投放（含落点跟随预览）与单击添加、复制上一张
 *   - 精准手机滑屏修复：touch-action: pan-y + 仅在命中里层 / 贴纸 / 手柄时阻止默认滚动
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = (root.APNGCloak = root.APNGCloak || {});

  const DEFAULT_SIZE_RATIO = 0.32;
  const MIN_SIZE_RATIO = 0.05;
  const MAX_SIZE_RATIO = 2.2;
  const STAGGER_STEP = 0.07;
  const SNAP_THRESHOLD_DEG = 4.0;
  const SNAP_TARGETS = [0, 90, -90, 180, -180];
  const MIN_STROKE_WIDTH = 0;
  const MAX_STROKE_WIDTH = 20;
  const STROKE_REF_DIM = 720.0;
  const ALPHA_TRIM_THRESHOLD = 8;
  const ALPHA_TRIM_MARGIN = 2;

  /**
   * 扫描 RGBA 像素 Alpha 通道，计算非透明像素（alpha > 8）最小外接矩形并四周保留 2px 抗锯齿余量裁切；
   * 若整图全透明则原样返回绝不报错。
   */
  function trimDecodedTransparentMargins(decoded, alphaThreshold, margin) {
    if (!decoded || !decoded.width || !decoded.height || !decoded.data) {
      return decoded;
    }
    const w = decoded.width;
    const h = decoded.height;
    const data = decoded.data;
    const thresh = typeof alphaThreshold === "number" ? alphaThreshold : ALPHA_TRIM_THRESHOLD;
    const pad = typeof margin === "number" ? margin : ALPHA_TRIM_MARGIN;

    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < h; y++) {
      const rowOff = y * w * 4;
      for (let x = 0; x < w; x++) {
        if (data[rowOff + x * 4 + 3] > thresh) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    // 整图全透明：保持原图返回
    if (maxX < minX || maxY < minY) {
      return decoded;
    }

    const x0 = Math.max(0, minX - pad);
    const y0 = Math.max(0, minY - pad);
    const x1 = Math.min(w, maxX + 1 + pad);
    const y1 = Math.min(h, maxY + 1 + pad);
    const newW = x1 - x0;
    const newH = y1 - y0;

    if (x0 === 0 && y0 === 0 && newW === w && newH === h) {
      return decoded;
    }

    const cropped = new Uint8Array(newW * newH * 4);
    for (let row = 0; row < newH; row++) {
      const srcStart = ((y0 + row) * w + x0) * 4;
      const srcEnd = srcStart + newW * 4;
      cropped.set(data.subarray(srcStart, srcEnd), row * newW * 4);
    }

    return {
      width: newW,
      height: newH,
      data: cropped,
    };
  }

  function clamp(val, min, max) {
    return val < min ? min : val > max ? max : val;
  }

  function clampStrokeWidth(val) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return 0;
    return clamp(n, MIN_STROKE_WIDTH, MAX_STROKE_WIDTH);
  }

  function normalizeAngleDeg(deg) {
    let a = ((Number(deg) || 0) % 360 + 540) % 360 - 180;
    if (a <= -180) a += 360;
    return a;
  }

  function snapAngleDeg(rawDeg, threshold) {
    const tol = typeof threshold === "number" ? threshold : SNAP_THRESHOLD_DEG;
    const norm = normalizeAngleDeg(rawDeg);
    for (let i = 0; i < SNAP_TARGETS.length; i++) {
      const target = SNAP_TARGETS[i];
      if (Math.abs(norm - target) <= tol) {
        return {
          angle: target === -180 ? 180 : target,
          snapped: true,
        };
      }
    }
    return {
      angle: Math.round(norm * 10) / 10,
      snapped: false,
    };
  }

  function computeStickerBasePixels(baseW, baseH, stickerW, stickerH, sizeRatio) {
    const baseShort = Math.max(1, Math.min(baseW, baseH));
    const sMax = Math.max(1, Math.max(stickerW, stickerH));
    const targetMax = clamp(sizeRatio, MIN_SIZE_RATIO, MAX_SIZE_RATIO) * baseShort;
    return {
      width: Math.max(1, (stickerW / sMax) * targetMax),
      height: Math.max(1, (stickerH / sMax) * targetMax),
    };
  }

  function computeStrokeBasePixels(baseW, baseH, strokeWidth) {
    const sw = clampStrokeWidth(strokeWidth);
    if (sw <= 0) return 0;
    const baseShort = Math.max(1, Math.min(baseW, baseH));
    return Math.max(1, sw * (baseShort / STROKE_REF_DIM));
  }

  function computeNextStaggerPosition(existingItems, refItem) {
    if (!existingItems || existingItems.length === 0) {
      return { cx: 0.5, cy: 0.5 };
    }
    const ref = refItem || existingItems[existingItems.length - 1];
    let cx = ref.cx + STAGGER_STEP;
    let cy = ref.cy + STAGGER_STEP;

    if (cx > 0.85) {
      cx = 0.18 + ((cx - 0.85) % 0.6);
    }
    if (cy > 0.85) {
      cy = 0.18 + ((cy - 0.85) % 0.6);
    }
    if (cx < 0.15) cx = 0.18;
    if (cy < 0.15) cy = 0.18;

    for (let attempt = 0; attempt < 10; attempt++) {
      let overlaps = false;
      for (let i = 0; i < existingItems.length; i++) {
        const it = existingItems[i];
        if (Math.abs(it.cx - cx) < 0.018 && Math.abs(it.cy - cy) < 0.018) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) break;
      cx += 0.055;
      if (cx > 0.84) {
        cx = 0.18 + ((cx - 0.84) % 0.58);
        cy += 0.04;
        if (cy > 0.84) cy = 0.2;
      }
    }

    return {
      cx: Math.round(cx * 10000) / 10000,
      cy: Math.round(cy * 10000) / 10000,
    };
  }

  function computeCenterAddPosition(existingItems) {
    if (!existingItems || existingItems.length === 0) {
      return { cx: 0.5, cy: 0.5 };
    }
    // 优先放在画布正中央；若中央恰好已有贴纸则略微错开，避免视觉完全重合
    let cx = 0.5;
    let cy = 0.5;
    for (let step = 0; step < 10; step++) {
      let occupied = false;
      for (let i = 0; i < existingItems.length; i++) {
        const it = existingItems[i];
        if (Math.abs(it.cx - cx) < 0.015 && Math.abs(it.cy - cy) < 0.015) {
          occupied = true;
          break;
        }
      }
      if (!occupied) break;
      cx += 0.032;
      cy += 0.032;
      if (cx > 0.82) cx = 0.24;
      if (cy > 0.82) cy = 0.24;
    }
    return {
      cx: Math.round(cx * 10000) / 10000,
      cy: Math.round(cy * 10000) / 10000,
    };
  }

  function rgbaToOffscreenCanvas(decoded) {
    if (!decoded || !decoded.width || !decoded.height || !decoded.data) {
      return null;
    }
    const canvas = document.createElement("canvas");
    canvas.width = decoded.width;
    canvas.height = decoded.height;
    const ctx = canvas.getContext("2d");
    const imgData = new ImageData(
      new Uint8ClampedArray(
        decoded.data.buffer,
        decoded.data.byteOffset,
        decoded.data.byteLength
      ),
      decoded.width,
      decoded.height
    );
    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

  /**
   * 创建贴纸纯白 Alpha 轮廓蒙版（#FFFFFF 保留原 Alpha 通道）
   */
  function buildWhiteSilhouetteCanvas(srcCanvas) {
    const c = document.createElement("canvas");
    c.width = srcCanvas.width;
    c.height = srcCanvas.height;
    const ctx = c.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(srcCanvas, 0, 0);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, c.width, c.height);
    return c;
  }

  /**
   * 按贴纸 Alpha 透明轮廓生成圆润纯白外描边（多环多角度偏移绘制，绝非矩形边框）
   */
  function buildStrokedStickerCanvas(srcCanvas, whiteMaskCanvas, drawW, drawH, radiusPx, highRes) {
    const r = Math.max(0, Number(radiusPx) || 0);
    const dw = Math.max(1, Math.round(drawW));
    const dh = Math.max(1, Math.round(drawH));
    if (r < 0.4) {
      return { canvas: srcCanvas, pad: 0 };
    }

    const pad = Math.ceil(r) + 2;
    const out = document.createElement("canvas");
    out.width = dw + pad * 2;
    out.height = dh + pad * 2;
    const ctx = out.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    // 根据半径自动构建多层同心圆环，确保粗描边（如 20）内部无空洞且边缘圆润平滑
    const ringCount = r <= 3 ? 1 : r <= 8 ? 2 : 3;
    for (let ring = 1; ring <= ringCount; ring++) {
      const rr = (r * ring) / ringCount;
      const minSteps = highRes ? 28 : 16;
      const maxSteps = highRes ? 48 : 28;
      const steps = clamp(Math.ceil(rr * (highRes ? 4 : 2.6)), minSteps, maxSteps);
      for (let k = 0; k < steps; k++) {
        const theta = (k * Math.PI * 2) / steps;
        const ox = Math.cos(theta) * rr;
        const oy = Math.sin(theta) * rr;
        ctx.drawImage(whiteMaskCanvas, pad + ox, pad + oy, dw, dh);
      }
    }

    // 原始贴纸覆盖最顶层
    ctx.drawImage(srcCanvas, pad, pad, dw, dh);
    return { canvas: out, pad: pad };
  }

  function createStickerEditor(options) {
    const canvas = options.canvas;
    const emptyEl = options.emptyEl || null;
    const onChangeCallback = typeof options.onChange === "function" ? options.onChange : null;

    let baseDecoded = null;
    let baseCanvas = null;

    // 每个贴纸独立携带 sourceKey / sourceName / decoded / canvas / whiteMask / strokeWidth
    let stickers = [];
    let selectedId = null;
    let nextStickerId = 1;
    let defaultStrokeWidth = 0;
    let pendingSource = null; // 未导入里层 时暂存待投放贴纸
    let lastUsedSource = null; // 最近使用过的贴纸源（用于重置或空画布复制）

    let activeInteraction = null; // { type: 'move'|'transform', pointerId, stickerId, ... }
    let touchScrollLocked = false;
    let hoverCursor = "default";
    let transformBadge = null; // { angle, snapped }
    let dropPreview = null; // { canvasX, canvasY, name, canvas }
    let viewWidth = 0;
    let viewHeight = 0;
    let imageRect = { x: 0, y: 0, w: 0, h: 0, scale: 1 };

    // 实时预览描边缓存（按物理像素分辨率缓存，适配 3x 高分屏避免缩成小图再放大发糊；LRU 上限 28 项）
    const strokeCache = new Map();
    const MAX_STROKE_CACHE = 28;
    const MAX_PREVIEW_STROKE_EDGE = 1536;

    function getCachedPreviewStroked(item, sw, sh, dispRadius, dpr) {
      if (dispRadius < 0.4) {
        return { canvas: item.canvas, padCss: 0 };
      }
      const effDpr = Math.max(1, Number(dpr) || 1);
      const rawPhysW = Math.max(1, sw * effDpr);
      const rawPhysH = Math.max(1, sh * effDpr);
      const limitScale =
        Math.max(rawPhysW, rawPhysH) > MAX_PREVIEW_STROKE_EDGE
          ? MAX_PREVIEW_STROKE_EDGE / Math.max(rawPhysW, rawPhysH)
          : 1;
      const cacheScale = effDpr * limitScale;
      const qW = Math.max(1, Math.round(sw * cacheScale));
      const qH = Math.max(1, Math.round(sh * cacheScale));
      const qR = Math.round(dispRadius * cacheScale * 2) / 2;
      const cacheKey = item.sourceKey + "|" + qW + "x" + qH + "|r" + qR;
      const hit = strokeCache.get(cacheKey);
      if (hit) return hit;

      const built = buildStrokedStickerCanvas(
        item.canvas,
        item.whiteMask,
        qW,
        qH,
        qR,
        false
      );
      const entry = {
        canvas: built.canvas,
        padCss: built.pad / cacheScale,
      };
      if (strokeCache.size >= MAX_STROKE_CACHE) {
        const firstKey = strokeCache.keys().next().value;
        strokeCache.delete(firstKey);
      }
      strokeCache.set(cacheKey, entry);
      return entry;
    }

    function normalizeSource(source) {
      if (!source || !source.decoded) return null;
      const trimmedDecoded = trimDecodedTransparentMargins(source.decoded);
      const wasTrimmed =
        trimmedDecoded.width !== source.decoded.width ||
        trimmedDecoded.height !== source.decoded.height;
      const srcCanvas =
        !wasTrimmed && source.canvas
          ? source.canvas
          : rgbaToOffscreenCanvas(trimmedDecoded);
      if (!srcCanvas) return null;
      const whiteMask =
        !wasTrimmed && source.whiteMask
          ? source.whiteMask
          : buildWhiteSilhouetteCanvas(srcCanvas);
      return {
        key: String(source.key || "custom_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7)),
        name: String(source.name || "贴纸"),
        decoded: trimmedDecoded,
        canvas: srcCanvas,
        whiteMask: whiteMask,
      };
    }

    function isCoarsePointer() {
      try {
        return Boolean(root.matchMedia && root.matchMedia("(pointer: coarse)").matches);
      } catch (_e) {
        return false;
      }
    }

    function findStickerById(id) {
      for (let i = 0; i < stickers.length; i++) {
        if (stickers[i].id === id) return stickers[i];
      }
      return null;
    }

    function notifyChange() {
      const sel = findStickerById(selectedId);
      if (emptyEl) {
        const hasBase = Boolean(baseCanvas);
        emptyEl.classList.toggle("is-hidden", hasBase);
        if (!hasBase) {
          const emptySubEl = emptyEl.querySelector(".image-placeholder") || emptyEl;
          if (pendingSource) {
            emptySubEl.textContent =
              "已选贴图「" + pendingSource.name + "」，请先导入里层";
          } else {
            emptySubEl.textContent = "请先导入里层，再从上方贴图库点击或拖入贴图";
          }
        }
      }
      if (onChangeCallback) {
        onChangeCallback({
          count: stickers.length,
          selectedId: sel ? sel.id : null,
          selectedStrokeWidth: sel ? sel.strokeWidth : defaultStrokeWidth,
          hasBase: Boolean(baseCanvas),
          hasLastSource: Boolean(lastUsedSource || stickers.length > 0),
          ready: Boolean(baseCanvas && (stickers.length > 0 || lastUsedSource)),
        });
      }
    }

    function createItemFromSource(normSrc, cx, cy, overrides) {
      const ov = overrides || {};
      return {
        id: nextStickerId++,
        sourceKey: normSrc.key,
        sourceName: normSrc.name,
        decoded: normSrc.decoded,
        canvas: normSrc.canvas,
        whiteMask: normSrc.whiteMask,
        cx: cx,
        cy: cy,
        sizeRatio: typeof ov.sizeRatio === "number" ? ov.sizeRatio : DEFAULT_SIZE_RATIO,
        angleDeg: typeof ov.angleDeg === "number" ? ov.angleDeg : 0,
        flipX: Boolean(ov.flipX),
        strokeWidth:
          typeof ov.strokeWidth === "number"
            ? clampStrokeWidth(ov.strokeWidth)
            : defaultStrokeWidth,
      };
    }

    function setBaseDecoded(decoded) {
      baseDecoded = decoded || null;
      baseCanvas = decoded ? rgbaToOffscreenCanvas(decoded) : null;
      strokeCache.clear();

      // 若此前用户已先选了贴纸（或有最近贴纸且画布为空），导入里层 后自动居中放置
      if (baseCanvas && stickers.length === 0) {
        const autoSrc = pendingSource || lastUsedSource;
        if (autoSrc) {
          const item = createItemFromSource(autoSrc, 0.5, 0.5);
          stickers.push(item);
          selectedId = item.id;
          lastUsedSource = autoSrc;
          pendingSource = null;
        }
      }

      notifyChange();
      render();
    }

    function addStickerWithSource(source, placeOpts) {
      const norm = normalizeSource(source);
      if (!norm) return null;
      lastUsedSource = norm;

      if (!baseCanvas) {
        pendingSource = norm;
        notifyChange();
        render();
        return null;
      }

      let cx;
      let cy;
      if (
        placeOpts &&
        typeof placeOpts.cx === "number" &&
        typeof placeOpts.cy === "number"
      ) {
        cx = clamp(placeOpts.cx, 0.02, 0.98);
        cy = clamp(placeOpts.cy, 0.02, 0.98);
      } else {
        const pos = computeCenterAddPosition(stickers);
        cx = pos.cx;
        cy = pos.cy;
      }

      const item = createItemFromSource(norm, cx, cy);
      stickers.push(item);
      selectedId = item.id;
      pendingSource = null;
      notifyChange();
      render();
      return item;
    }

    function duplicateLastOrSelected() {
      if (!baseCanvas) return null;
      const ref = findStickerById(selectedId) || (stickers.length > 0 ? stickers[stickers.length - 1] : null);
      if (!ref) {
        if (lastUsedSource) {
          return addStickerWithSource(lastUsedSource);
        }
        return null;
      }
      const pos = computeNextStaggerPosition(stickers, ref);
      const item = createItemFromSource(
        {
          key: ref.sourceKey,
          name: ref.sourceName,
          decoded: ref.decoded,
          canvas: ref.canvas,
          whiteMask: ref.whiteMask,
        },
        pos.cx,
        pos.cy,
        {
          sizeRatio: ref.sizeRatio,
          angleDeg: ref.angleDeg,
          flipX: ref.flipX,
          strokeWidth: ref.strokeWidth,
        }
      );
      stickers.push(item);
      selectedId = item.id;
      notifyChange();
      render();
      return item;
    }

    function setSelectedStrokeWidth(val) {
      const sw = clampStrokeWidth(val);
      defaultStrokeWidth = sw;
      const sel = findStickerById(selectedId);
      if (sel) {
        sel.strokeWidth = sw;
      }
      notifyChange();
      render();
    }

    function flipSelected() {
      const item = findStickerById(selectedId);
      if (!item) return false;
      item.flipX = !item.flipX;
      notifyChange();
      render();
      return true;
    }

    function deleteSelected() {
      if (selectedId === null) return false;
      const idx = stickers.findIndex(function (s) {
        return s.id === selectedId;
      });
      if (idx < 0) return false;
      stickers.splice(idx, 1);
      if (stickers.length > 0) {
        selectedId = stickers[Math.min(idx, stickers.length - 1)].id;
      } else {
        selectedId = null;
      }
      activeInteraction = null;
      transformBadge = null;
      notifyChange();
      render();
      return true;
    }

    function resetStickers() {
      const keepSrc =
        (selectedId !== null && findStickerById(selectedId)) ||
        (stickers.length > 0 ? stickers[stickers.length - 1] : null);
      if (keepSrc) {
        lastUsedSource = {
          key: keepSrc.sourceKey,
          name: keepSrc.sourceName,
          decoded: keepSrc.decoded,
          canvas: keepSrc.canvas,
          whiteMask: keepSrc.whiteMask,
        };
      }
      stickers = [];
      selectedId = null;
      activeInteraction = null;
      transformBadge = null;

      if (baseCanvas && lastUsedSource) {
        const item = createItemFromSource(lastUsedSource, 0.5, 0.5);
        stickers.push(item);
        selectedId = item.id;
      }
      notifyChange();
      render();
    }

    function computeImageRect(cw, ch) {
      if (!baseDecoded || cw <= 4 || ch <= 4) {
        return { x: 0, y: 0, w: 0, h: 0, scale: 1 };
      }
      const pad = 18;
      const availW = Math.max(20, cw - pad * 2);
      const availH = Math.max(20, ch - pad * 2);
      const scale = Math.min(availW / baseDecoded.width, availH / baseDecoded.height);
      const w = baseDecoded.width * scale;
      const h = baseDecoded.height * scale;
      return {
        x: (cw - w) / 2,
        y: (ch - h) / 2,
        w: w,
        h: h,
        scale: scale,
      };
    }

    function getStickerGeometry(item) {
      const baseDims = computeStickerBasePixels(
        baseDecoded.width,
        baseDecoded.height,
        item.decoded.width,
        item.decoded.height,
        item.sizeRatio
      );
      const sx = imageRect.x + item.cx * imageRect.w;
      const sy = imageRect.y + item.cy * imageRect.h;
      const sw = baseDims.width * imageRect.scale;
      const sh = baseDims.height * imageRect.scale;
      const actualHw = sw / 2;
      const actualHh = sh / 2;
      const minHalf = Math.min(actualHw, actualHh);
      const handlePad = minHalf < 36 ? Math.min(24, 36 - minHalf) : 0;
      const boxHw = actualHw + handlePad;
      const boxHh = actualHh + handlePad;
      const rad = (item.angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      function toCanvas(lx, ly) {
        return {
          x: sx + lx * cos - ly * sin,
          y: sy + lx * sin + ly * cos,
        };
      }

      function toLocal(px, py) {
        const dx = px - sx;
        const dy = py - sy;
        return {
          x: dx * cos + dy * sin,
          y: -dx * sin + dy * cos,
        };
      }

      return {
        sx: sx,
        sy: sy,
        sw: sw,
        sh: sh,
        actualHw: actualHw,
        actualHh: actualHh,
        boxHw: boxHw,
        boxHh: boxHh,
        rad: rad,
        toCanvas: toCanvas,
        toLocal: toLocal,
        deletePos: toCanvas(boxHw, -boxHh),
        transformPos: toCanvas(boxHw, boxHh),
      };
    }

    function drawCheckerboard(ctx, x, y, w, h) {
      const tile = 12;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = "rgba(226, 232, 240, 0.72)";
      const cols = Math.ceil(w / tile);
      const rows = Math.ceil(h / tile);
      for (let r = 0; r < rows; r++) {
        for (let c = r % 2; c < cols; c += 2) {
          ctx.fillRect(x + c * tile, y + r * tile, tile, tile);
        }
      }
      ctx.restore();
    }

    function drawHandleCircle(ctx, pos, radius, fill, stroke, lineWidth) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.shadowColor = "rgba(15, 23, 42, 0.24)";
      ctx.shadowBlur = 5;
      ctx.shadowOffsetY = 1.5;
      ctx.fill();
      ctx.shadowColor = "transparent";
      ctx.lineWidth = lineWidth || 2;
      ctx.strokeStyle = stroke;
      ctx.stroke();
      ctx.restore();
    }

    function drawSelectionOverlay(ctx, item) {
      const g = getStickerGeometry(item);
      const coarse = isCoarsePointer();
      const handleR = coarse ? 12.5 : 11;

      // 1. 樱花粉虚线选中框
      ctx.save();
      ctx.translate(g.sx, g.sy);
      ctx.rotate(g.rad);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
      ctx.lineWidth = 3;
      ctx.strokeRect(-g.boxHw, -g.boxHh, g.boxHw * 2, g.boxHh * 2);

      ctx.strokeStyle = "#EC4899";
      ctx.lineWidth = 1.8;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(-g.boxHw, -g.boxHh, g.boxHw * 2, g.boxHh * 2);
      ctx.setLineDash([]);
      ctx.restore();

      // 2. 右上角删除按钮 ×
      drawHandleCircle(ctx, g.deletePos, handleR, "#E11D48", "#FFFFFF", 2);
      ctx.save();
      ctx.translate(g.deletePos.x, g.deletePos.y);
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = 2;
      ctx.lineCap = "round";
      const d = handleR * 0.35;
      ctx.beginPath();
      ctx.moveTo(-d, -d);
      ctx.lineTo(d, d);
      ctx.moveTo(d, -d);
      ctx.lineTo(-d, d);
      ctx.stroke();
      ctx.restore();

      // 3. 右下角【缩放 + 旋转合一】手柄（直观双向缩放+旋转圆弧双意图标）
      const isSnapped = Boolean(transformBadge && transformBadge.snapped);
      drawHandleCircle(
        ctx,
        g.transformPos,
        handleR,
        isSnapped ? "#FCE7F3" : "#FFFFFF",
        isSnapped ? "#DB2777" : "#EC4899",
        2
      );
      ctx.save();
      ctx.translate(g.transformPos.x, g.transformPos.y);
      ctx.strokeStyle = "#DB2777";
      ctx.lineWidth = 1.65;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      // 外弧表示旋转
      const arcR = handleR * 0.5;
      ctx.beginPath();
      ctx.arc(0, 0, arcR, -Math.PI * 0.82, Math.PI * 0.18);
      ctx.stroke();
      // 右上旋转小箭头
      const ax = Math.cos(Math.PI * 0.18) * arcR;
      const ay = Math.sin(Math.PI * 0.18) * arcR;
      ctx.beginPath();
      ctx.moveTo(ax - 2.6, ay - 2.2);
      ctx.lineTo(ax + 0.5, ay + 0.2);
      ctx.lineTo(ax - 2.8, ay + 1.6);
      ctx.stroke();
      // 内对角双向线段表示缩放
      const sr = handleR * 0.26;
      ctx.beginPath();
      ctx.moveTo(-sr, -sr);
      ctx.lineTo(sr, sr);
      ctx.moveTo(sr - 2.4, sr);
      ctx.lineTo(sr, sr);
      ctx.lineTo(sr, sr - 2.4);
      ctx.stroke();
      ctx.restore();

      // 4. 缩放/旋转角度实时吸附提示气泡
      if (transformBadge) {
        const text =
          (transformBadge.snapped ? "✦ " : "") + Math.round(transformBadge.angle) + "°";
        ctx.save();
        ctx.font = "600 11px system-ui, -apple-system, sans-serif";
        const tw = ctx.measureText(text).width;
        const bw = tw + 14;
        const bh = 21;
        const bx = clamp(
          g.transformPos.x + handleR + 6,
          6,
          Math.max(6, viewWidth - bw - 6)
        );
        const by = clamp(
          g.transformPos.y - bh / 2,
          6,
          Math.max(6, viewHeight - bh - 6)
        );
        ctx.fillStyle = transformBadge.snapped ? "#DB2777" : "rgba(24, 24, 27, 0.84)";
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(bx, by, bw, bh, 999);
        } else {
          ctx.rect(bx, by, bw, bh);
        }
        ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(text, bx + bw / 2, by + bh / 2 + 0.5);
        ctx.restore();
      }
    }

    function drawDropPreviewOverlay(ctx) {
      if (!dropPreview || !baseCanvas) return;
      const x = dropPreview.canvasX;
      const y = dropPreview.canvasY;
      ctx.save();
      // 柔和落点光晕与虚线圆环
      ctx.beginPath();
      ctx.arc(x, y, 30, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(236, 72, 153, 0.14)";
      ctx.fill();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "#EC4899";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.setLineDash([]);

      if (dropPreview.canvas) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.globalAlpha = 0.72;
        const aspect = dropPreview.canvas.width / Math.max(1, dropPreview.canvas.height);
        let pw = 52;
        let ph = 52;
        if (aspect >= 1) ph = 52 / aspect;
        else pw = 52 * aspect;
        ctx.drawImage(dropPreview.canvas, x - pw / 2, y - ph / 2, pw, ph);
        ctx.globalAlpha = 1;
      }

      // 十字准星
      ctx.strokeStyle = "#DB2777";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x - 7, y);
      ctx.lineTo(x + 7, y);
      ctx.moveTo(x, y - 7);
      ctx.lineTo(x, y + 7);
      ctx.stroke();
      ctx.restore();
    }

    function syncCanvasSize() {
      const rect = canvas.getBoundingClientRect();
      const cw = Math.max(1, rect.width);
      const ch = Math.max(1, rect.height);
      // 适配主流手机 3x 高分屏，消除 CSS 尺寸与物理缓冲失配引起的糊边
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const targetW = Math.max(1, Math.round(cw * dpr));
      const targetH = Math.max(1, Math.round(ch * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      viewWidth = cw;
      viewHeight = ch;
      return {
        dpr: dpr,
        scaleX: targetW / cw,
        scaleY: targetH / ch,
      };
    }

    function render() {
      if (!canvas) return;
      const metrics = syncCanvasSize();
      const dpr = metrics.dpr;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.setTransform(metrics.scaleX, 0, 0, metrics.scaleY, 0, 0);
      ctx.clearRect(0, 0, viewWidth, viewHeight);

      if (!baseCanvas) {
        ctx.restore();
        return;
      }

      imageRect = computeImageRect(viewWidth, viewHeight);
      if (imageRect.w <= 0 || imageRect.h <= 0) {
        ctx.restore();
        return;
      }

      // 棋盘格 + 里层（显式开启高质量平滑缩放）
      drawCheckerboard(ctx, imageRect.x, imageRect.y, imageRect.w, imageRect.h);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(baseCanvas, imageRect.x, imageRect.y, imageRect.w, imageRect.h);

      // 贴纸层（严格裁切于里层内，按物理像素分辨率高清绘制，所见即所得）
      if (stickers.length > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(imageRect.x, imageRect.y, imageRect.w, imageRect.h);
        ctx.clip();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        for (let i = 0; i < stickers.length; i++) {
          const item = stickers[i];
          const g = getStickerGeometry(item);
          const baseStrokePx = computeStrokeBasePixels(
            baseDecoded.width,
            baseDecoded.height,
            item.strokeWidth
          );
          const dispStrokePx = baseStrokePx * imageRect.scale;
          const stroked = getCachedPreviewStroked(item, g.sw, g.sh, dispStrokePx, dpr);

          ctx.save();
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          ctx.translate(g.sx, g.sy);
          ctx.rotate(g.rad);
          if (item.flipX) ctx.scale(-1, 1);
          if (stroked.padCss > 0) {
            ctx.drawImage(
              stroked.canvas,
              -g.actualHw - stroked.padCss,
              -g.actualHh - stroked.padCss,
              g.sw + stroked.padCss * 2,
              g.sh + stroked.padCss * 2
            );
          } else {
            ctx.drawImage(item.canvas, -g.actualHw, -g.actualHh, g.sw, g.sh);
          }
          ctx.restore();
        }
        ctx.restore();
      }

      // 原图边框细线
      ctx.strokeStyle = "rgba(214, 155, 184, 0.65)";
      ctx.lineWidth = 1;
      ctx.strokeRect(
        imageRect.x + 0.5,
        imageRect.y + 0.5,
        Math.max(0, imageRect.w - 1),
        Math.max(0, imageRect.h - 1)
      );

      // 选中态三控手柄叠加层
      if (selectedId !== null) {
        const sel = findStickerById(selectedId);
        if (sel) {
          drawSelectionOverlay(ctx, sel);
        }
      }

      // 拖拽投放落点跟随预览
      drawDropPreviewOverlay(ctx);

      ctx.restore();
    }

    function getCanvasPosFromClient(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: clientX - rect.left,
        y: clientY - rect.top,
        width: rect.width,
        height: rect.height,
      };
    }

    function dist(a, b) {
      return Math.hypot(a.x - b.x, a.y - b.y);
    }

    function isInsideImageRect(pos) {
      if (!baseCanvas || imageRect.w <= 0 || imageRect.h <= 0) return false;
      return (
        pos.x >= imageRect.x &&
        pos.x <= imageRect.x + imageRect.w &&
        pos.y >= imageRect.y &&
        pos.y <= imageRect.y + imageRect.h
      );
    }

    function hitTest(pos, isTouch) {
      if (!baseCanvas || stickers.length === 0) return { kind: "none" };
      const handleHitR = isTouch ? 24 : 15;

      // 1. 优先命中当前选中贴纸的两个角手柄（右上删除 / 右下缩放旋转合一）
      if (selectedId !== null) {
        const sel = findStickerById(selectedId);
        if (sel) {
          const g = getStickerGeometry(sel);
          if (dist(pos, g.deletePos) <= handleHitR) {
            return { kind: "delete", item: sel, geom: g };
          }
          if (dist(pos, g.transformPos) <= handleHitR) {
            return { kind: "transform", item: sel, geom: g };
          }
        }
      }

      // 2. 由顶到底命中贴纸本体
      const bodyPad = isTouch ? 12 : 4;
      for (let i = stickers.length - 1; i >= 0; i--) {
        const item = stickers[i];
        const g = getStickerGeometry(item);
        const local = g.toLocal(pos.x, pos.y);
        const hitHw = Math.max(g.actualHw + bodyPad, isTouch ? 22 : 14);
        const hitHh = Math.max(g.actualHh + bodyPad, isTouch ? 22 : 14);
        if (Math.abs(local.x) <= hitHw && Math.abs(local.y) <= hitHh) {
          return { kind: "body", item: item, geom: g };
        }
      }

      return { kind: "none" };
    }

    function isInteractiveTouchPoint(pos) {
      if (!baseCanvas) return false;
      if (hitTest(pos, true).kind !== "none") return true;
      return isInsideImageRect(pos);
    }

    function bringToFront(itemId) {
      const idx = stickers.findIndex(function (s) {
        return s.id === itemId;
      });
      if (idx >= 0 && idx < stickers.length - 1) {
        const moved = stickers.splice(idx, 1)[0];
        stickers.push(moved);
      }
    }

    function updateCursorForHit(hit) {
      let next = "default";
      if (hit.kind === "delete") next = "pointer";
      else if (hit.kind === "transform") next = "nwse-resize";
      else if (hit.kind === "body") next = "move";
      if (next !== hoverCursor) {
        hoverCursor = next;
        canvas.style.cursor = next;
      }
    }

    // ---- 精准手机滑屏判定：仅在命中里层 / 贴纸 / 手柄时阻止默认滚动 ----
    canvas.addEventListener(
      "touchstart",
      function (ev) {
        if (!ev.touches || ev.touches.length !== 1) {
          touchScrollLocked = false;
          return;
        }
        const t = ev.touches[0];
        const pos = getCanvasPosFromClient(t.clientX, t.clientY);
        if (isInteractiveTouchPoint(pos)) {
          touchScrollLocked = true;
          ev.preventDefault();
        } else {
          touchScrollLocked = false;
        }
      },
      { passive: false }
    );

    canvas.addEventListener(
      "touchmove",
      function (ev) {
        if (touchScrollLocked || activeInteraction !== null) {
          ev.preventDefault();
        }
      },
      { passive: false }
    );

    canvas.addEventListener("touchend", function () {
      touchScrollLocked = false;
    });
    canvas.addEventListener("touchcancel", function () {
      touchScrollLocked = false;
    });

    canvas.addEventListener("pointerdown", function (ev) {
      if (ev.button !== undefined && ev.button !== 0 && ev.pointerType === "mouse") {
        return;
      }
      if (!baseCanvas) return;

      const isTouch = ev.pointerType !== "mouse";
      const pos = getCanvasPosFromClient(ev.clientX, ev.clientY);
      const hit = hitTest(pos, isTouch);

      // 触摸在里层 以外空白边距且未命中任何贴纸/手柄：直接放行给浏览器上下滑屏，并取消选中
      if (isTouch && hit.kind === "none" && !isInsideImageRect(pos)) {
        if (selectedId !== null) {
          selectedId = null;
          notifyChange();
          render();
        }
        return;
      }

      try {
        canvas.focus({ preventScroll: true });
      } catch (_e) {}

      if (hit.kind === "delete") {
        ev.preventDefault();
        deleteSelected();
        return;
      }

      if (hit.kind === "transform") {
        ev.preventDefault();
        const startDist = Math.max(8, Math.hypot(pos.x - hit.geom.sx, pos.y - hit.geom.sy));
        const startPointerAngle =
          (Math.atan2(pos.y - hit.geom.sy, pos.x - hit.geom.sx) * 180) / Math.PI;
        activeInteraction = {
          type: "transform",
          pointerId: ev.pointerId,
          stickerId: hit.item.id,
          startDist: startDist,
          startPointerAngle: startPointerAngle,
          startSizeRatio: hit.item.sizeRatio,
          startAngleDeg: hit.item.angleDeg,
        };
        transformBadge = {
          angle: hit.item.angleDeg,
          snapped: false,
        };
        canvas.style.cursor = "grabbing";
        try {
          canvas.setPointerCapture(ev.pointerId);
        } catch (_e) {}
        render();
        return;
      }

      if (hit.kind === "body") {
        ev.preventDefault();
        selectedId = hit.item.id;
        bringToFront(hit.item.id);
        activeInteraction = {
          type: "move",
          pointerId: ev.pointerId,
          stickerId: hit.item.id,
          offsetX: pos.x - hit.geom.sx,
          offsetY: pos.y - hit.geom.sy,
        };
        try {
          canvas.setPointerCapture(ev.pointerId);
        } catch (_e) {}
        notifyChange();
        render();
        return;
      }

      // 点击里层 空白处取消选中
      if (selectedId !== null) {
        selectedId = null;
        notifyChange();
        render();
      }
    });

    canvas.addEventListener("pointermove", function (ev) {
      const pos = getCanvasPosFromClient(ev.clientX, ev.clientY);
      if (!activeInteraction) {
        if (ev.pointerType === "mouse") {
          updateCursorForHit(hitTest(pos, false));
        }
        return;
      }
      if (ev.pointerId !== activeInteraction.pointerId) return;

      const item = findStickerById(activeInteraction.stickerId);
      if (!item || imageRect.w <= 0 || imageRect.h <= 0) return;

      ev.preventDefault();

      if (activeInteraction.type === "move") {
        const targetSx = pos.x - activeInteraction.offsetX;
        const targetSy = pos.y - activeInteraction.offsetY;
        item.cx = clamp((targetSx - imageRect.x) / imageRect.w, -0.15, 1.15);
        item.cy = clamp((targetSy - imageRect.y) / imageRect.h, -0.15, 1.15);
        render();
      } else if (activeInteraction.type === "transform") {
        const g = getStickerGeometry(item);
        const curDist = Math.max(6, Math.hypot(pos.x - g.sx, pos.y - g.sy));
        const factor = curDist / activeInteraction.startDist;
        item.sizeRatio = clamp(
          activeInteraction.startSizeRatio * factor,
          MIN_SIZE_RATIO,
          MAX_SIZE_RATIO
        );

        const curPointerAngle =
          (Math.atan2(pos.y - g.sy, pos.x - g.sx) * 180) / Math.PI;
        const deltaAngle = curPointerAngle - activeInteraction.startPointerAngle;
        const snapped = snapAngleDeg(
          activeInteraction.startAngleDeg + deltaAngle,
          SNAP_THRESHOLD_DEG
        );
        item.angleDeg = snapped.angle;
        transformBadge = {
          angle: snapped.angle,
          snapped: snapped.snapped,
        };
        render();
      }
    });

    function finishPointerInteraction(ev) {
      if (!activeInteraction || ev.pointerId !== activeInteraction.pointerId) return;
      try {
        canvas.releasePointerCapture(ev.pointerId);
      } catch (_e) {}
      activeInteraction = null;
      touchScrollLocked = false;
      transformBadge = null;
      hoverCursor = "default";
      canvas.style.cursor = "default";
      render();
    }

    canvas.addEventListener("pointerup", finishPointerInteraction);
    canvas.addEventListener("pointercancel", finishPointerInteraction);

    // PC 鼠标滚轮微调当前选中贴纸大小
    canvas.addEventListener(
      "wheel",
      function (ev) {
        if (selectedId === null || !baseCanvas) return;
        const item = findStickerById(selectedId);
        if (!item) return;
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.06 : 1 / 1.06;
        item.sizeRatio = clamp(item.sizeRatio * factor, MIN_SIZE_RATIO, MAX_SIZE_RATIO);
        render();
      },
      { passive: false }
    );

    // PC 键盘 Delete / Backspace 删除当前选中贴纸
    document.addEventListener("keydown", function (ev) {
      if (selectedId === null) return;
      if (ev.key !== "Delete" && ev.key !== "Backspace") return;
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.isContentEditable)
      ) {
        return;
      }
      if (!canvas.offsetParent) return;
      ev.preventDefault();
      deleteSelected();
    });

    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(function () {
        render();
      });
      ro.observe(canvas);
      if (canvas.parentElement) {
        ro.observe(canvas.parentElement);
      }
    }
    window.addEventListener("resize", render);
    window.addEventListener("orientationchange", function () {
      setTimeout(render, 120);
    });

    // ---- 外部拖拽预设贴图精准投放 API ----
    function screenPointToCanvasInfo(clientX, clientY) {
      const pos = getCanvasPosFromClient(clientX, clientY);
      const insideCanvas =
        pos.x >= 0 && pos.x <= pos.width && pos.y >= 0 && pos.y <= pos.height;
      const insideImage = isInsideImageRect(pos);
      let cx = 0.5;
      let cy = 0.5;
      if (baseCanvas && imageRect.w > 0 && imageRect.h > 0) {
        cx = clamp((pos.x - imageRect.x) / imageRect.w, 0.02, 0.98);
        cy = clamp((pos.y - imageRect.y) / imageRect.h, 0.02, 0.98);
      }
      return {
        insideCanvas: insideCanvas,
        insideImage: insideImage,
        canvasX: pos.x,
        canvasY: pos.y,
        cx: cx,
        cy: cy,
      };
    }

    function setDropPreview(previewInfo) {
      dropPreview = previewInfo || null;
      render();
    }

    function dropStickerAtClientPoint(source, clientX, clientY) {
      const info = screenPointToCanvasInfo(clientX, clientY);
      dropPreview = null;
      if (!info.insideCanvas) {
        render();
        return null;
      }
      return addStickerWithSource(source, { cx: info.cx, cy: info.cy });
    }

    /**
     * 按里层 的原始高清像素分辨率合成全部贴纸（含等比换算后的纯白轮廓描边，超界自动裁切）。
     */
    function composeHighResCoverRgba() {
      if (!baseDecoded || !baseCanvas) {
        throw new Error("请先导入里层");
      }
      if (stickers.length === 0) {
        throw new Error("画布中当前没有贴图，请先从贴图库选择或导入贴图");
      }

      const w = baseDecoded.width;
      const h = baseDecoded.height;
      const outCanvas = document.createElement("canvas");
      outCanvas.width = w;
      outCanvas.height = h;
      const ctx = outCanvas.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";

      // 1. 绘制完整里层
      ctx.drawImage(baseCanvas, 0, 0, w, h);

      // 2. 按图层顺序绘制全部独立贴纸（含纯白 Alpha 外轮廓描边，超界天然裁切）
      for (let i = 0; i < stickers.length; i++) {
        const item = stickers[i];
        const dims = computeStickerBasePixels(
          w,
          h,
          item.decoded.width,
          item.decoded.height,
          item.sizeRatio
        );
        const strokePx = computeStrokeBasePixels(w, h, item.strokeWidth);
        const stroked =
          strokePx > 0
            ? buildStrokedStickerCanvas(
                item.canvas,
                item.whiteMask,
                dims.width,
                dims.height,
                strokePx,
                true
              )
            : { canvas: item.canvas, pad: 0 };

        ctx.save();
        ctx.translate(item.cx * w, item.cy * h);
        ctx.rotate((item.angleDeg * Math.PI) / 180);
        if (item.flipX) {
          ctx.scale(-1, 1);
        }
        if (stroked.pad > 0) {
          ctx.drawImage(
            stroked.canvas,
            -dims.width / 2 - stroked.pad,
            -dims.height / 2 - stroked.pad,
            dims.width + stroked.pad * 2,
            dims.height + stroked.pad * 2
          );
        } else {
          ctx.drawImage(
            item.canvas,
            -dims.width / 2,
            -dims.height / 2,
            dims.width,
            dims.height
          );
        }
        ctx.restore();
      }

      const imgData = ctx.getImageData(0, 0, w, h);
      return new Uint8Array(imgData.data.buffer);
    }

    notifyChange();
    render();

    return {
      setBaseDecoded: setBaseDecoded,
      addStickerWithSource: addStickerWithSource,
      duplicateLastOrSelected: duplicateLastOrSelected,
      setSelectedStrokeWidth: setSelectedStrokeWidth,
      flipSelected: flipSelected,
      deleteSelected: deleteSelected,
      resetStickers: resetStickers,
      screenPointToCanvasInfo: screenPointToCanvasInfo,
      setDropPreview: setDropPreview,
      dropStickerAtClientPoint: dropStickerAtClientPoint,
      render: render,
      composeHighResCoverRgba: composeHighResCoverRgba,
      getCount: function () {
        return stickers.length;
      },
      hasSelected: function () {
        return selectedId !== null && findStickerById(selectedId) !== null;
      },
      getSelectedStrokeWidth: function () {
        const sel = findStickerById(selectedId);
        return sel ? sel.strokeWidth : defaultStrokeWidth;
      },
      getStickersSnapshot: function () {
        return stickers.map(function (s) {
          return {
            id: s.id,
            sourceKey: s.sourceKey,
            sourceName: s.sourceName,
            cx: s.cx,
            cy: s.cy,
            sizeRatio: s.sizeRatio,
            angleDeg: s.angleDeg,
            flipX: s.flipX,
            strokeWidth: s.strokeWidth,
          };
        });
      },
    };
  }

  NS.StickerEditor = {
    DEFAULT_SIZE_RATIO: DEFAULT_SIZE_RATIO,
    MIN_SIZE_RATIO: MIN_SIZE_RATIO,
    MAX_SIZE_RATIO: MAX_SIZE_RATIO,
    STAGGER_STEP: STAGGER_STEP,
    SNAP_THRESHOLD_DEG: SNAP_THRESHOLD_DEG,
    MIN_STROKE_WIDTH: MIN_STROKE_WIDTH,
    MAX_STROKE_WIDTH: MAX_STROKE_WIDTH,
    ALPHA_TRIM_THRESHOLD: ALPHA_TRIM_THRESHOLD,
    ALPHA_TRIM_MARGIN: ALPHA_TRIM_MARGIN,
    trimDecodedTransparentMargins: trimDecodedTransparentMargins,
    clampStrokeWidth: clampStrokeWidth,
    normalizeAngleDeg: normalizeAngleDeg,
    snapAngleDeg: snapAngleDeg,
    computeStickerBasePixels: computeStickerBasePixels,
    computeStrokeBasePixels: computeStrokeBasePixels,
    computeNextStaggerPosition: computeNextStaggerPosition,
    computeCenterAddPosition: computeCenterAddPosition,
    create: createStickerEditor,
  };
})(typeof window !== "undefined" ? window : globalThis);
