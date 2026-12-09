/* ============================================================================
 * APNG 伪装与去伪装工具 v2.0 - 贴图伪装（高级微调）实时编辑画布
 * 特点：
 *   - 传统 IIFE 封装（无 ES module，file:// 双击零报错）
 *   - Pointer Events 统一兼容 PC 鼠标与移动端触屏，touch-action: none 防页面滚动
 *   - 支持多贴纸自由拖拽、右上角 × 删除、右下角等比缩放、顶部旋转杆（±4° 吸附归正）
 *   - 支持鼠标滚轮微调缩放、Delete/Backspace 快捷删除、小贴纸手柄自动外移防误触
 *   - 更换贴纸图 A 自动保留全部已有贴纸的中心位置、缩放、旋转角度与水平翻转状态
 *   - 按原图 B 原始高清像素分辨率无损合成表图 RGBA，超界部分自动裁切
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = (root.APNGCloak = root.APNGCloak || {});

  const DEFAULT_SIZE_RATIO = 0.32; // 默认占原图短边 32%（30%~35%）
  const MIN_SIZE_RATIO = 0.05;
  const MAX_SIZE_RATIO = 2.2;
  const STAGGER_STEP = 0.07; // 新增贴纸向右下错开 7%（6%~8%）
  const SNAP_THRESHOLD_DEG = 4.0;
  const SNAP_TARGETS = [0, 90, -90, 180, -180];

  function clamp(val, min, max) {
    return val < min ? min : val > max ? max : val;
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

  function computeNextStaggerPosition(existingItems) {
    if (!existingItems || existingItems.length === 0) {
      return { cx: 0.5, cy: 0.5 };
    }
    const ref = existingItems[existingItems.length - 1];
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

    // 防重叠保护：若回绕后恰好与已有贴纸几乎同坐标，额外横向错位
    for (let attempt = 0; attempt < 8; attempt++) {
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

  function createStickerEditor(options) {
    const canvas = options.canvas;
    const emptyEl = options.emptyEl || null;
    const onChangeCallback = typeof options.onChange === "function" ? options.onChange : null;

    let baseDecoded = null;
    let baseCanvas = null;
    let stickerDecoded = null;
    let stickerCanvas = null;

    let stickers = [];
    let selectedId = null;
    let nextStickerId = 1;
    let activeInteraction = null; // { type: 'move'|'resize'|'rotate', pointerId, stickerId, ... }
    let hoverCursor = "default";
    let rotatingBadge = null; // { angle, snapped, x, y }
    let viewWidth = 0;
    let viewHeight = 0;
    let imageRect = { x: 0, y: 0, w: 0, h: 0, scale: 1 };

    function isCoarsePointer() {
      try {
        return Boolean(
          root.matchMedia && root.matchMedia("(pointer: coarse)").matches
        );
      } catch (_e) {
        return false;
      }
    }

    function notifyChange() {
      if (emptyEl) {
        const ready = Boolean(baseCanvas && stickerCanvas);
        emptyEl.classList.toggle("is-hidden", ready);
        if (!ready) {
          if (!baseCanvas && !stickerCanvas) {
            emptyEl.textContent = "请先在左侧导入贴纸图 A 与原图 B";
          } else if (!stickerCanvas) {
            emptyEl.textContent = "请再导入贴纸图 A 即可开始微调";
          } else {
            emptyEl.textContent = "请再导入原图 B 即可开始微调";
          }
        }
      }
      if (onChangeCallback) {
        onChangeCallback({
          count: stickers.length,
          selectedId: selectedId,
          ready: Boolean(baseCanvas && stickerCanvas),
        });
      }
    }

    function findStickerById(id) {
      for (let i = 0; i < stickers.length; i++) {
        if (stickers[i].id === id) return stickers[i];
      }
      return null;
    }

    function ensureInitialStickerIfReady() {
      if (baseCanvas && stickerCanvas && stickers.length === 0) {
        const item = {
          id: nextStickerId++,
          cx: 0.5,
          cy: 0.5,
          sizeRatio: DEFAULT_SIZE_RATIO,
          angleDeg: 0,
          flipX: false,
        };
        stickers.push(item);
        selectedId = item.id;
      }
    }

    function setBaseDecoded(decoded) {
      baseDecoded = decoded || null;
      baseCanvas = decoded ? rgbaToOffscreenCanvas(decoded) : null;
      ensureInitialStickerIfReady();
      notifyChange();
      render();
    }

    function setStickerDecoded(decoded) {
      // 更换贴纸图 A 时保留全部已有贴纸的位置、缩放、旋转与水平翻转状态
      stickerDecoded = decoded || null;
      stickerCanvas = decoded ? rgbaToOffscreenCanvas(decoded) : null;
      ensureInitialStickerIfReady();
      notifyChange();
      render();
    }

    function addSticker() {
      if (!baseCanvas || !stickerCanvas) return null;
      const pos = computeNextStaggerPosition(stickers);
      const item = {
        id: nextStickerId++,
        cx: pos.cx,
        cy: pos.cy,
        sizeRatio: DEFAULT_SIZE_RATIO,
        angleDeg: 0,
        flipX: false,
      };
      stickers.push(item);
      selectedId = item.id;
      notifyChange();
      render();
      return item;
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
      rotatingBadge = null;
      notifyChange();
      render();
      return true;
    }

    function resetStickers() {
      stickers = [];
      selectedId = null;
      activeInteraction = null;
      rotatingBadge = null;
      ensureInitialStickerIfReady();
      notifyChange();
      render();
    }

    function computeImageRect(cw, ch) {
      if (!baseDecoded || cw <= 4 || ch <= 4) {
        return { x: 0, y: 0, w: 0, h: 0, scale: 1 };
      }
      const pad = 16;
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
        stickerDecoded.width,
        stickerDecoded.height,
        item.sizeRatio
      );
      const sx = imageRect.x + item.cx * imageRect.w;
      const sy = imageRect.y + item.cy * imageRect.h;
      const sw = baseDims.width * imageRect.scale;
      const sh = baseDims.height * imageRect.scale;
      const actualHw = sw / 2;
      const actualHh = sh / 2;
      const minHalf = Math.min(actualHw, actualHh);
      // 贴纸较小时自动外移控制框手柄，防误触删除按钮
      const handlePad = minHalf < 36 ? Math.min(24, 36 - minHalf) : 0;
      const boxHw = actualHw + handlePad;
      const boxHh = actualHh + handlePad;
      const rad = (item.angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const stemLen = isCoarsePointer() ? 32 : 26;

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
        resizePos: toCanvas(boxHw, boxHh),
        stemStart: toCanvas(0, -boxHh),
        rotatePos: toCanvas(0, -boxHh - stemLen),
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
        for (let c = (r % 2); c < cols; c += 2) {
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
      ctx.shadowColor = "rgba(15, 23, 42, 0.22)";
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
      const handleR = coarse ? 12 : 10.5;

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

      // 2. 顶部旋转杆连线
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(g.stemStart.x, g.stemStart.y);
      ctx.lineTo(g.rotatePos.x, g.rotatePos.y);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
      ctx.lineWidth = 3.2;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(g.stemStart.x, g.stemStart.y);
      ctx.lineTo(g.rotatePos.x, g.rotatePos.y);
      ctx.strokeStyle = "#EC4899";
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.restore();

      // 3. 顶部旋转手柄
      const isSnapped = Boolean(rotatingBadge && rotatingBadge.snapped);
      drawHandleCircle(
        ctx,
        g.rotatePos,
        handleR,
        isSnapped ? "#FCE7F3" : "#FFFFFF",
        isSnapped ? "#DB2777" : "#EC4899",
        2
      );
      ctx.save();
      ctx.translate(g.rotatePos.x, g.rotatePos.y);
      ctx.strokeStyle = "#DB2777";
      ctx.lineWidth = 1.6;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(0, 0, handleR * 0.44, -Math.PI * 0.7, Math.PI * 0.65);
      ctx.stroke();
      // 小箭头
      const ax = Math.cos(Math.PI * 0.65) * handleR * 0.44;
      const ay = Math.sin(Math.PI * 0.65) * handleR * 0.44;
      ctx.beginPath();
      ctx.moveTo(ax - 2.6, ay - 0.5);
      ctx.lineTo(ax + 0.5, ay + 0.2);
      ctx.lineTo(ax - 0.5, ay - 3.2);
      ctx.stroke();
      ctx.restore();

      // 4. 右上角删除按钮 ×
      drawHandleCircle(ctx, g.deletePos, handleR, "#E11D48", "#FFFFFF", 2);
      ctx.save();
      ctx.translate(g.deletePos.x, g.deletePos.y);
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = 2;
      ctx.lineCap = "round";
      const d = handleR * 0.36;
      ctx.beginPath();
      ctx.moveTo(-d, -d);
      ctx.lineTo(d, d);
      ctx.moveTo(d, -d);
      ctx.lineTo(-d, d);
      ctx.stroke();
      ctx.restore();

      // 5. 右下角等比缩放手柄
      drawHandleCircle(ctx, g.resizePos, handleR, "#FFFFFF", "#EC4899", 2);
      ctx.save();
      ctx.translate(g.resizePos.x, g.resizePos.y);
      ctx.rotate(g.rad);
      ctx.strokeStyle = "#DB2777";
      ctx.lineWidth = 1.7;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      const r = handleR * 0.38;
      ctx.beginPath();
      ctx.moveTo(-r, -r);
      ctx.lineTo(r, r);
      ctx.moveTo(r - 3.5, r);
      ctx.lineTo(r, r);
      ctx.lineTo(r, r - 3.5);
      ctx.moveTo(-r + 3.5, -r);
      ctx.lineTo(-r, -r);
      ctx.lineTo(-r, -r + 3.5);
      ctx.stroke();
      ctx.restore();

      // 6. 旋转角度吸附实时气泡
      if (rotatingBadge) {
        const text =
          (rotatingBadge.snapped ? "✦ " : "") + Math.round(rotatingBadge.angle) + "°";
        ctx.save();
        ctx.font = "600 11px system-ui, -apple-system, sans-serif";
        const tw = ctx.measureText(text).width;
        const bw = tw + 14;
        const bh = 21;
        const bx = clamp(g.rotatePos.x - bw / 2, 6, Math.max(6, viewWidth - bw - 6));
        const by = clamp(g.rotatePos.y - handleR - bh - 6, 6, Math.max(6, viewHeight - bh - 6));
        ctx.fillStyle = rotatingBadge.snapped ? "#DB2777" : "rgba(24, 24, 27, 0.84)";
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(bx, by, bw, bh, 999) : ctx.rect(bx, by, bw, bh);
        ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(text, bx + bw / 2, by + bh / 2 + 0.5);
        ctx.restore();
      }
    }

    function syncCanvasSize() {
      const rect = canvas.getBoundingClientRect();
      const cw = Math.max(1, Math.floor(rect.width));
      const ch = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.max(1, Math.round(cw * dpr));
      const targetH = Math.max(1, Math.round(ch * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      viewWidth = cw;
      viewHeight = ch;
      return dpr;
    }

    function render() {
      if (!canvas) return;
      const dpr = syncCanvasSize();
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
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

      // 棋盘格 + 原图 B
      drawCheckerboard(ctx, imageRect.x, imageRect.y, imageRect.w, imageRect.h);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(baseCanvas, imageRect.x, imageRect.y, imageRect.w, imageRect.h);

      // 贴纸层（严格裁切到原图 B 区域，确保所见即所得）
      if (stickerCanvas && stickers.length > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(imageRect.x, imageRect.y, imageRect.w, imageRect.h);
        ctx.clip();
        for (let i = 0; i < stickers.length; i++) {
          const item = stickers[i];
          const g = getStickerGeometry(item);
          ctx.save();
          ctx.translate(g.sx, g.sy);
          ctx.rotate(g.rad);
          if (item.flipX) ctx.scale(-1, 1);
          ctx.drawImage(stickerCanvas, -g.actualHw, -g.actualHh, g.sw, g.sh);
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

      // 选中态手柄叠加层（绘制在裁切之外，防止贴纸贴边时手柄被截断）
      if (stickerCanvas && selectedId !== null) {
        const sel = findStickerById(selectedId);
        if (sel) {
          drawSelectionOverlay(ctx, sel);
        }
      }

      ctx.restore();
    }

    function getCanvasPointerPos(ev) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: ev.clientX - rect.left,
        y: ev.clientY - rect.top,
      };
    }

    function dist(a, b) {
      return Math.hypot(a.x - b.x, a.y - b.y);
    }

    function hitTest(pos, isTouch) {
      if (!baseCanvas || !stickerCanvas) return { kind: "none" };
      const handleHitR = isTouch ? 22 : 14;

      // 1. 优先命中当前选中贴纸的手柄
      if (selectedId !== null) {
        const sel = findStickerById(selectedId);
        if (sel) {
          const g = getStickerGeometry(sel);
          if (dist(pos, g.deletePos) <= handleHitR) {
            return { kind: "delete", item: sel, geom: g };
          }
          if (dist(pos, g.resizePos) <= handleHitR) {
            return { kind: "resize", item: sel, geom: g };
          }
          if (dist(pos, g.rotatePos) <= handleHitR) {
            return { kind: "rotate", item: sel, geom: g };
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
      else if (hit.kind === "resize") next = "nwse-resize";
      else if (hit.kind === "rotate") next = "grab";
      else if (hit.kind === "body") next = "move";
      if (next !== hoverCursor) {
        hoverCursor = next;
        canvas.style.cursor = next;
      }
    }

    canvas.addEventListener("pointerdown", function (ev) {
      if (ev.button !== undefined && ev.button !== 0 && ev.pointerType === "mouse") {
        return;
      }
      if (!baseCanvas || !stickerCanvas) return;

      const isTouch = ev.pointerType !== "mouse";
      const pos = getCanvasPointerPos(ev);
      const hit = hitTest(pos, isTouch);

      try {
        canvas.focus({ preventScroll: true });
      } catch (_e) {}

      if (hit.kind === "delete") {
        ev.preventDefault();
        deleteSelected();
        return;
      }

      if (hit.kind === "resize") {
        ev.preventDefault();
        const startDist = Math.max(8, Math.hypot(pos.x - hit.geom.sx, pos.y - hit.geom.sy));
        activeInteraction = {
          type: "resize",
          pointerId: ev.pointerId,
          stickerId: hit.item.id,
          startDist: startDist,
          startSizeRatio: hit.item.sizeRatio,
        };
        try {
          canvas.setPointerCapture(ev.pointerId);
        } catch (_e) {}
        return;
      }

      if (hit.kind === "rotate") {
        ev.preventDefault();
        activeInteraction = {
          type: "rotate",
          pointerId: ev.pointerId,
          stickerId: hit.item.id,
        };
        rotatingBadge = {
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

      // 点击空白处取消选中
      if (selectedId !== null) {
        selectedId = null;
        notifyChange();
        render();
      }
    });

    canvas.addEventListener("pointermove", function (ev) {
      const pos = getCanvasPointerPos(ev);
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
        // 允许贴纸部分探出原图边缘（边缘遮挡场景很常见），但中心限制在 [-0.15, 1.15] 防止拖丢
        item.cx = clamp((targetSx - imageRect.x) / imageRect.w, -0.15, 1.15);
        item.cy = clamp((targetSy - imageRect.y) / imageRect.h, -0.15, 1.15);
        render();
      } else if (activeInteraction.type === "resize") {
        const g = getStickerGeometry(item);
        const curDist = Math.max(6, Math.hypot(pos.x - g.sx, pos.y - g.sy));
        const factor = curDist / activeInteraction.startDist;
        item.sizeRatio = clamp(
          activeInteraction.startSizeRatio * factor,
          MIN_SIZE_RATIO,
          MAX_SIZE_RATIO
        );
        render();
      } else if (activeInteraction.type === "rotate") {
        const g = getStickerGeometry(item);
        const rawDeg = (Math.atan2(pos.y - g.sy, pos.x - g.sx) * 180) / Math.PI + 90;
        const snapped = snapAngleDeg(rawDeg, SNAP_THRESHOLD_DEG);
        item.angleDeg = snapped.angle;
        rotatingBadge = {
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
      rotatingBadge = null;
      hoverCursor = "default";
      canvas.style.cursor = "default";
      render();
    }

    canvas.addEventListener("pointerup", finishPointerInteraction);
    canvas.addEventListener("pointercancel", finishPointerInteraction);

    // 鼠标滚轮微调当前选中贴纸大小
    canvas.addEventListener(
      "wheel",
      function (ev) {
        if (selectedId === null || !baseCanvas || !stickerCanvas) return;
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
      // 仅当贴图编辑画布可见时生效
      if (!canvas.offsetParent) return;
      ev.preventDefault();
      deleteSelected();
    });

    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(function () {
        render();
      });
      ro.observe(canvas);
    }
    window.addEventListener("resize", render);

    /**
     * 按原图 B 的原始高清像素分辨率合成最终表图 RGBA（超界自动裁切）。
     */
    function composeHighResCoverRgba() {
      if (!baseDecoded || !baseCanvas || !stickerDecoded || !stickerCanvas) {
        throw new Error("请先导入贴纸图 A 与原图 B");
      }
      if (stickers.length === 0) {
        throw new Error("画布中当前没有贴纸，请先点击“+ 增加贴纸”");
      }

      const w = baseDecoded.width;
      const h = baseDecoded.height;
      const outCanvas = document.createElement("canvas");
      outCanvas.width = w;
      outCanvas.height = h;
      const ctx = outCanvas.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";

      // 1. 先绘制完整原图 B
      ctx.drawImage(baseCanvas, 0, 0, w, h);

      // 2. 按图层顺序绘制全部贴纸（Canvas 边界天然裁切超出原图 B 的部分）
      for (let i = 0; i < stickers.length; i++) {
        const item = stickers[i];
        const dims = computeStickerBasePixels(
          w,
          h,
          stickerDecoded.width,
          stickerDecoded.height,
          item.sizeRatio
        );
        ctx.save();
        ctx.translate(item.cx * w, item.cy * h);
        ctx.rotate((item.angleDeg * Math.PI) / 180);
        if (item.flipX) {
          ctx.scale(-1, 1);
        }
        ctx.drawImage(
          stickerCanvas,
          -dims.width / 2,
          -dims.height / 2,
          dims.width,
          dims.height
        );
        ctx.restore();
      }

      const imgData = ctx.getImageData(0, 0, w, h);
      return new Uint8Array(imgData.data.buffer);
    }

    notifyChange();
    render();

    return {
      setBaseDecoded: setBaseDecoded,
      setStickerDecoded: setStickerDecoded,
      addSticker: addSticker,
      flipSelected: flipSelected,
      deleteSelected: deleteSelected,
      resetStickers: resetStickers,
      render: render,
      composeHighResCoverRgba: composeHighResCoverRgba,
      getCount: function () {
        return stickers.length;
      },
      hasSelected: function () {
        return selectedId !== null && findStickerById(selectedId) !== null;
      },
      getStickersSnapshot: function () {
        return stickers.map(function (s) {
          return Object.assign({}, s);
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
    normalizeAngleDeg: normalizeAngleDeg,
    snapAngleDeg: snapAngleDeg,
    computeStickerBasePixels: computeStickerBasePixels,
    computeNextStaggerPosition: computeNextStaggerPosition,
    create: createStickerEditor,
  };
})(typeof window !== "undefined" ? window : globalThis);
