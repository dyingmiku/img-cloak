/* ============================================================================
 * APNG Cloak Tool v2.6.4 - Pure JS APNG Synthesis & Uncloak Engine
 * 100% binary-aligned with apng_cloak_v2.6.3.py:
 *   - 常规静态伪装：IHDR -> sRGB -> gAMA -> pHYs -> tEXt(128KiB) -> acTL(off=131179, num_frames=2, num_plays=0) ->
 *     IDAT(Cover) -> fcTL+fdAT(Hidden) -> fcTL(1×1)+fdAT(1×1 Transparent) -> IEND
 *   - 限时闪照（2 帧极简）：acTL(num_frames=2, num_plays=1) -> IDAT(Cover) ->
 *     fcTL(ms/1000, dispose=1, blend=0)+fdAT(Hidden) -> fcTL(3600/1, dispose=0, blend=0)+fdAT(复用 Cover zlib) -> IEND
 *   - 多帧动态里层（三档定型压制引擎 + 默认常开无损帧间差分裁剪）：
 *     1. off     ：32-bit RGBA 无损 + 帧间无损裁剪（Δ=0）+ level 6
 *     2. hd      ：里层优先256色 PNG8（85%~90%权重给里层, 索引0透明 tRNS=0x00, filter=None, 0.7轻度Bayer）+ 严格无损差分(Δ=0) + level 6
 *     3. extreme ：里层优先64/128/256色 PNG8 + 0.7轻度Bayer + 累积画布有损差分(Δ<=10) + level 6
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = (root.APNGCloak = root.APNGCloak || {});

  function getCodec() {
    if (NS.PngCodec) return NS.PngCodec;
    if (typeof require === "function") return require("./png-codec.js");
    throw new Error("PngCodec 未加载");
  }

  function getProtector() {
    if (NS.HiddenProtector) return NS.HiddenProtector;
    if (typeof require === "function") return require("./hidden-protector.js");
    throw new Error("HiddenProtector 未加载");
  }

  const NOT_CLOAKED_MESSAGE = "这不是一张伪装图（未检测到隐藏层）";
  const FRAME_DELAY_NUM = 10;
  const FRAME_DELAY_DEN = 100;
  const NUM_PLAYS = 0;
  const DECOY_TEXT_PADDING_BYTES = 128 * 1024; // 精确 131,072 字节
  const MAX_DATA_CHUNK_SIZE = 65536;

  // ---- Filename Utilities (matches FilePathAllocator in Python) ----
  const SUPPORTED_EXTS = new Set([
    ".png",
    ".apng",
    ".jpg",
    ".jpeg",
    ".bmp",
    ".webp",
    ".gif",
    ".tif",
    ".tiff",
  ]);

  function getExtLower(filename) {
    const idx = filename.lastIndexOf(".");
    return idx >= 0 ? filename.slice(idx).toLowerCase() : "";
  }

  function getStem(filename) {
    const idx = filename.lastIndexOf(".");
    return idx > 0 ? filename.slice(0, idx) : filename;
  }

  function isSupportedImageName(filename) {
    return SUPPORTED_EXTS.has(getExtLower(filename || ""));
  }

  function sanitizeStem(name, fallback) {
    const cleaned = String(name || "")
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
      .replace(/^[ .]+|[ .]+$/g, "");
    return cleaned || fallback || "image";
  }

  function formatDatetimeStem(date) {
    const d = date || new Date();
    const pad2 = (n) => (n < 10 ? "0" + n : "" + n);
    return (
      d.getFullYear() +
      "." +
      pad2(d.getMonth() + 1) +
      "." +
      pad2(d.getDate()) +
      "_" +
      pad2(d.getHours()) +
      pad2(d.getMinutes()) +
      pad2(d.getSeconds())
    );
  }

  function buildHiddenStem(sourceFilename, namingRule, now) {
    if (namingRule === "datetime") {
      return formatDatetimeStem(now);
    }
    return sanitizeStem(getStem(sourceFilename)) + "_hidden";
  }

  function allocateUniqueNameInSet(usedSet, stem, ext) {
    const safeStem = sanitizeStem(stem);
    const normExt = ext.startsWith(".") ? ext : "." + ext;
    let index = 0;
    while (true) {
      const candidate = index === 0 ? safeStem + normExt : safeStem + "_" + index + normExt;
      const key = candidate.toLowerCase();
      if (!usedSet.has(key)) {
        usedSet.add(key);
        return candidate;
      }
      index++;
    }
  }

  // ---- APNG Cloaker (v1.4.3 Dual-Protected Exact Binary Layout) ----
  function buildPreActlAncillaryChunks() {
    const codec = getCodec();
    const protector = getProtector();

    const srgb = codec.makeChunk("sRGB", new Uint8Array([0]));

    const gamaData = new Uint8Array(4);
    codec.writeU32BE(gamaData, 0, 45455);
    const gama = codec.makeChunk("gAMA", gamaData);

    const physData = new Uint8Array(9);
    codec.writeU32BE(physData, 0, 2664);
    codec.writeU32BE(physData, 4, 2664);
    physData[8] = 1;
    const phys = codec.makeChunk("pHYs", physData);

    const prefix = codec.asciiToBytes("Comment\0IDAT"); // 12 bytes
    const padding = protector.getOsRandomBytes(DECOY_TEXT_PADDING_BYTES);
    const textPayload = new Uint8Array(prefix.length + padding.length);
    textPayload.set(prefix, 0);
    textPayload.set(padding, prefix.length);
    const textChunk = codec.makeChunk("tEXt", textPayload);

    return [srgb, gama, phys, textChunk];
  }

  function makeFctlData(seq, width, height, xOff, yOff, delayNum, delayDen, disposeOp, blendOp) {
    const codec = getCodec();
    const data = new Uint8Array(26);
    codec.writeU32BE(data, 0, seq);
    codec.writeU32BE(data, 4, width);
    codec.writeU32BE(data, 8, height);
    codec.writeU32BE(data, 12, xOff);
    codec.writeU32BE(data, 16, yOff);
    codec.writeU16BE(data, 20, delayNum);
    codec.writeU16BE(data, 22, delayDen);
    data[24] = disposeOp & 0xff;
    data[25] = blendOp & 0xff;
    return data;
  }

  function extractIdatPayloads(pngBytes) {
    const codec = getCodec();
    const chunks = codec.parseChunks(pngBytes);
    const payloads = [];
    for (let i = 0; i < chunks.length; i++) {
      if (chunks[i].type === "IDAT") {
        payloads.push(chunks[i].data);
      }
    }
    return payloads;
  }

  /**
   * Compose a v1.5 cloaked APNG directly from aligned (and optionally hinted) cover RGBA
   * & hidden RGBA buffers.
   * Protection (pHash + YCbCr noise + micro-pixel RGB ±1 hash perturbation) applies ONLY to hidden,
   * preserving cover sharpness and compact file size; the 128 KiB true-random tEXt chunk guarantees
   * every generated APNG output has a unique hash.
   */
  function composeFromRgba(params) {
    const codec = getCodec();
    const protector = getProtector();

    const width = params.width;
    const height = params.height;
    const coverRgba = params.coverRgba;
    const hiddenRgba = params.hiddenRgba;
    const protection = params.protection || {};
    const suggestedName = params.suggestedName || "cloaked.png";

    const rngHidden = protector.createRng();

    // 1. Protect ONLY hidden image using true-random entropy (cover stays clean/sharp)
    const protectedHiddenRgba = protector.protectRgba(
      hiddenRgba,
      width,
      height,
      protection,
      rngHidden
    );

    // 2. Encode clean metadata-free PNGs (IHDR + IDAT + IEND only)
    const coverPngBytes = codec.encodeRgbaToPng(coverRgba, width, height, {
      maxChunkSize: MAX_DATA_CHUNK_SIZE,
      zlibLevel: 6,
    });
    const hiddenPngBytes = codec.encodeRgbaToPng(protectedHiddenRgba, width, height, {
      maxChunkSize: MAX_DATA_CHUNK_SIZE,
      zlibLevel: 6,
    });
    const hold1x1PngBytes = codec.encodeRgbaToPng(new Uint8Array([0, 0, 0, 0]), 1, 1, {
      maxChunkSize: MAX_DATA_CHUNK_SIZE,
      forceFilterZero: true,
      zlibLevel: 6,
    });

    const coverIdats = extractIdatPayloads(coverPngBytes);
    const hiddenIdats = extractIdatPayloads(hiddenPngBytes);
    const holdIdats = extractIdatPayloads(hold1x1PngBytes);

    // 3. Assemble exact v1.4.3 / target.png APNG binary structure
    const ihdrData = new Uint8Array(13);
    codec.writeU32BE(ihdrData, 0, width);
    codec.writeU32BE(ihdrData, 4, height);
    ihdrData[8] = 8; // bit_depth = 8
    ihdrData[9] = 6; // color_type = 6 (RGBA)
    ihdrData[10] = 0;
    ihdrData[11] = 0;
    ihdrData[12] = 0;

    const actlData = new Uint8Array(8);
    codec.writeU32BE(actlData, 0, 2); // num_frames = 2
    codec.writeU32BE(actlData, 4, NUM_PLAYS); // num_plays = 0

    const parts = [codec.PNG_SIGNATURE, codec.makeChunk("IHDR", ihdrData)];

    // Inject sRGB, gAMA, pHYs, 128 KiB true-random tEXt before acTL (acTL offset = 131,179)
    const ancChunks = buildPreActlAncillaryChunks();
    for (let i = 0; i < ancChunks.length; i++) parts.push(ancChunks[i]);

    parts.push(codec.makeChunk("acTL", actlData));

    // Frame 0 (default static IDAT, no fcTL): pure Cover
    for (let i = 0; i < coverIdats.length; i++) {
      parts.push(codec.makeChunk("IDAT", coverIdats[i]));
    }

    let seq = 0;

    // Frame 1 (Anim frame 1): protected Hidden (W×H, 10/100, dispose=0, blend=0)
    parts.push(
      codec.makeChunk(
        "fcTL",
        makeFctlData(seq++, width, height, 0, 0, FRAME_DELAY_NUM, FRAME_DELAY_DEN, 0, 0)
      )
    );
    for (let i = 0; i < hiddenIdats.length; i++) {
      const fdat = new Uint8Array(4 + hiddenIdats[i].length);
      codec.writeU32BE(fdat, 0, seq++);
      fdat.set(hiddenIdats[i], 4);
      parts.push(codec.makeChunk("fdAT", fdat));
    }

    // Frame 2 (Anim frame 2): 1×1 transparent hold frame (1×1, 10/100, dispose=0, blend=1)
    parts.push(
      codec.makeChunk(
        "fcTL",
        makeFctlData(seq++, 1, 1, 0, 0, FRAME_DELAY_NUM, FRAME_DELAY_DEN, 0, 1)
      )
    );
    for (let i = 0; i < holdIdats.length; i++) {
      const fdat = new Uint8Array(4 + holdIdats[i].length);
      codec.writeU32BE(fdat, 0, seq++);
      fdat.set(holdIdats[i], 4);
      parts.push(codec.makeChunk("fdAT", fdat));
    }

    parts.push(codec.makeChunk("IEND", new Uint8Array(0)));

    return {
      apngBytes: codec.concatUint8Arrays(parts),
      coverPngBytes: coverPngBytes,
      hiddenPngBytes: hiddenPngBytes,
      width: width,
      height: height,
      suggestedName: suggestedName,
    };
  }

  const FLASH_DURATION_MIN_MS = 100;
  const FLASH_DURATION_MAX_MS = 10000;
  const DEFAULT_FLASH_DURATION_MS = 500;
  const FLASH_HOLD_COVER_DELAY_NUM = 3600;
  const FLASH_HOLD_COVER_DELAY_DEN = 1;
  const FLASH_UNCLOAK_HOLD_THRESHOLD_SEC = 60.0;

  function clampFlashDurationMs(val) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return DEFAULT_FLASH_DURATION_MS;
    return Math.max(FLASH_DURATION_MIN_MS, Math.min(FLASH_DURATION_MAX_MS, n));
  }

  function clampFrameDelayMs(val) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n) || n < 10) return 100;
    return Math.min(65535, n);
  }

  function getFctlDelaySeconds(ctrl) {
    if (!ctrl) return 0;
    const den = ctrl.delayDen > 0 ? ctrl.delayDen : 100;
    return (ctrl.delayNum || 0) / den;
  }

  function getFctlDelayMs(ctrl) {
    if (!ctrl) return 100;
    const sec = getFctlDelaySeconds(ctrl);
    const ms = Math.round(sec * 1000);
    return ms < 10 ? 100 : Math.min(65535, ms);
  }

  /**
   * 2 帧极简「限时闪照」编码（不加多余缓冲帧）：
   *   - IDAT：静态表层（不参与动画序列，保留防电脑端穿帮机制）
   *   - acTL：num_frames=2, num_plays=1（仅播 1 遍停在末帧）
   *   - Frame 1 (fdAT)：受保护里层，停留 flashDurationMs / 1000s (dispose=1, blend=0)
   *   - Frame 2 (fdAT)：直接复用表层 IDAT 的 zlib 压缩字节（零重复压缩），停留 3600/1s (dispose=0, blend=0)
   */
  function composeFlashFromRgba(params) {
    const codec = getCodec();
    const protector = getProtector();

    const width = params.width;
    const height = params.height;
    const coverRgba = params.coverRgba;
    const hiddenRgba = params.hiddenRgba;
    const protection = params.protection || {};
    const flashDurationMs = clampFlashDurationMs(params.flashDurationMs);
    const suggestedName = params.suggestedName || "cloaked_flash.png";

    const rngHidden = protector.createRng();
    const protectedHiddenRgba = protector.protectRgba(
      hiddenRgba,
      width,
      height,
      protection,
      rngHidden
    );

    // 表层仅压缩一次，同一份 zlib 字节同时用于 IDAT 与第 2 帧 fdAT
    const coverPngBytes = codec.encodeRgbaToPng(coverRgba, width, height, {
      maxChunkSize: MAX_DATA_CHUNK_SIZE,
      zlibLevel: 6,
    });
    const hiddenPngBytes = codec.encodeRgbaToPng(protectedHiddenRgba, width, height, {
      maxChunkSize: MAX_DATA_CHUNK_SIZE,
      zlibLevel: 6,
    });

    const coverIdats = extractIdatPayloads(coverPngBytes);
    const hiddenIdats = extractIdatPayloads(hiddenPngBytes);

    const ihdrData = new Uint8Array(13);
    codec.writeU32BE(ihdrData, 0, width);
    codec.writeU32BE(ihdrData, 4, height);
    ihdrData[8] = 8;
    ihdrData[9] = 6;
    ihdrData[10] = 0;
    ihdrData[11] = 0;
    ihdrData[12] = 0;

    const actlData = new Uint8Array(8);
    codec.writeU32BE(actlData, 0, 2); // num_frames = 2
    codec.writeU32BE(actlData, 4, 1); // num_plays = 1

    const parts = [codec.PNG_SIGNATURE, codec.makeChunk("IHDR", ihdrData)];
    const ancChunks = buildPreActlAncillaryChunks();
    for (let i = 0; i < ancChunks.length; i++) parts.push(ancChunks[i]);
    parts.push(codec.makeChunk("acTL", actlData));

    // 默认静态封面帧 IDAT（无前置 fcTL）
    for (let i = 0; i < coverIdats.length; i++) {
      parts.push(codec.makeChunk("IDAT", coverIdats[i]));
    }

    let seq = 0;

    // 第 1 帧 (fdAT)：里层，停留自定义毫秒数（dispose=1, blend=0）
    parts.push(
      codec.makeChunk(
        "fcTL",
        makeFctlData(seq++, width, height, 0, 0, flashDurationMs, 1000, 1, 0)
      )
    );
    for (let i = 0; i < hiddenIdats.length; i++) {
      const fdat = new Uint8Array(4 + hiddenIdats[i].length);
      codec.writeU32BE(fdat, 0, seq++);
      fdat.set(hiddenIdats[i], 4);
      parts.push(codec.makeChunk("fdAT", fdat));
    }

    // 第 2 帧 (fdAT)：表层副本（直接复用 coverIdats 压缩数据），停留 3600s（dispose=0, blend=0）
    parts.push(
      codec.makeChunk(
        "fcTL",
        makeFctlData(
          seq++,
          width,
          height,
          0,
          0,
          FLASH_HOLD_COVER_DELAY_NUM,
          FLASH_HOLD_COVER_DELAY_DEN,
          0,
          0
        )
      )
    );
    for (let i = 0; i < coverIdats.length; i++) {
      const fdat = new Uint8Array(4 + coverIdats[i].length);
      codec.writeU32BE(fdat, 0, seq++);
      fdat.set(coverIdats[i], 4);
      parts.push(codec.makeChunk("fdAT", fdat));
    }

    parts.push(codec.makeChunk("IEND", new Uint8Array(0)));

    return {
      apngBytes: codec.concatUint8Arrays(parts),
      coverPngBytes: coverPngBytes,
      hiddenPngBytes: hiddenPngBytes,
      width: width,
      height: height,
      numFrames: 2,
      numPlays: 1,
      flashDurationMs: flashDurationMs,
      isFlash: true,
      isAnimated: false,
      suggestedName: suggestedName,
    };
  }

  // ---- v2.6.3 动态里层定型三档体积压制引擎（里层优先共享调色板 PNG8 + 0.7 轻度固定 Bayer 抖动 + 累积画布帧间差分裁剪） ----

  const BAYER_2X2_MILD = new Int8Array([-4, 1, 4, -1]);

  function normalizeCompressionMode(rawMode, legacyQuantize256) {
    if (rawMode === "hd" || rawMode === "balanced") {
      return "hd";
    }
    if (rawMode === "extreme" || rawMode === "off") {
      return rawMode;
    }
    return legacyQuantize256 ? "hd" : "off";
  }

  function normalizeColorCount(rawCount) {
    const n = Math.round(Number(rawCount) || 128);
    if (n <= 64) return 64;
    if (n <= 128) return 128;
    return 256;
  }

  /**
   * 里层优先共享索引调色板构建（5-bit RGB 直方图 + Median Cut）：
   * 固定预留索引 0 为全透明色（PLTE[0]=(0,0,0), tRNS=[0x00]），并将 85%~90% 采样权重分配给动态里层帧。
   */
  function buildSharedPaletteIndexed(coverRgba, hiddenFrames, width, height, maxColors) {
    const pixelCount = width * height;
    const hist = new Uint32Array(32768);
    const totalBudget = Math.max(2, Math.min(256, Math.round(maxColors) || 256));
    const maxOpaqueColors = totalBudget - 1; // 索引 0 固定保留给全透明色

    function sampleRgba(rgba, targetSamples, weight) {
      const step = Math.max(1, Math.floor(pixelCount / Math.max(1, targetSamples)));
      let hits = 0;
      for (let p = 0; p < pixelCount; p += step) {
        const off = p * 4;
        if (rgba[off + 3] >= 128) {
          const idx =
            ((rgba[off] >> 3) << 10) | ((rgba[off + 1] >> 3) << 5) | (rgba[off + 2] >> 3);
          hist[idx] += weight;
          hits++;
        }
      }
      return hits;
    }

    // 10%~15% 给静态表层，85%~90% 给动态里层帧（防止表层抢占里层色彩槽位）
    const coverHits = sampleRgba(coverRgba, 12000, 1);
    const frameCount = hiddenFrames.length;
    const maxSampledFrames = Math.min(frameCount, 24);
    const perFrameBudget = Math.max(1500, Math.floor(80000 / Math.max(1, maxSampledFrames)));
    const expectedHiddenHits = maxSampledFrames * Math.min(pixelCount, perFrameBudget);
    const hiddenWeight =
      expectedHiddenHits > 0 && coverHits > 0
        ? Math.max(1, Math.min(8, Math.round((coverHits * 7.2) / expectedHiddenHits) || 1))
        : 1;
    for (let s = 0; s < maxSampledFrames; s++) {
      const fIdx =
        maxSampledFrames === 1
          ? 0
          : Math.min(frameCount - 1, Math.round((s * (frameCount - 1)) / (maxSampledFrames - 1)));
      sampleRgba(hiddenFrames[fIdx].rgba, perFrameBudget, hiddenWeight);
    }

    const entries = [];
    for (let i = 0; i < 32768; i++) {
      const cnt = hist[i];
      if (cnt > 0) {
        entries.push({
          r: (i >> 10) & 31,
          g: (i >> 5) & 31,
          b: i & 31,
          count: cnt,
        });
      }
    }

    function makeBox(list) {
      let rMin = 31;
      let rMax = 0;
      let gMin = 31;
      let gMax = 0;
      let bMin = 31;
      let bMax = 0;
      let total = 0;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (e.r < rMin) rMin = e.r;
        if (e.r > rMax) rMax = e.r;
        if (e.g < gMin) gMin = e.g;
        if (e.g > gMax) gMax = e.g;
        if (e.b < bMin) bMin = e.b;
        if (e.b > bMax) bMax = e.b;
        total += e.count;
      }
      const rSpan = rMax - rMin;
      const gSpan = gMax - gMin;
      const bSpan = bMax - bMin;
      const maxSpan =
        rSpan >= gSpan ? (rSpan >= bSpan ? rSpan : bSpan) : gSpan >= bSpan ? gSpan : bSpan;
      return {
        list: list,
        total: total,
        rSpan: rSpan,
        gSpan: gSpan,
        bSpan: bSpan,
        priority: maxSpan > 0 ? total * maxSpan : 0,
      };
    }

    const boxes = entries.length > 0 ? [makeBox(entries)] : [];
    while (boxes.length > 0 && boxes.length < maxOpaqueColors) {
      let bestIdx = -1;
      let bestPri = 0;
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].list.length > 1 && boxes[i].priority > bestPri) {
          bestPri = boxes[i].priority;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;

      const box = boxes[bestIdx];
      const list = box.list;
      if (box.gSpan >= box.rSpan && box.gSpan >= box.bSpan) {
        list.sort(function (a, b) {
          return a.g - b.g;
        });
      } else if (box.rSpan >= box.bSpan) {
        list.sort(function (a, b) {
          return a.r - b.r;
        });
      } else {
        list.sort(function (a, b) {
          return a.b - b.b;
        });
      }

      const half = box.total / 2;
      let acc = 0;
      let split = 1;
      for (let i = 0; i < list.length - 1; i++) {
        acc += list[i].count;
        if (acc >= half) {
          split = i + 1;
          break;
        }
      }
      boxes.splice(bestIdx, 1, makeBox(list.slice(0, split)), makeBox(list.slice(split)));
    }

    const totalColors = Math.max(1, 1 + boxes.length);
    const paletteRgb = new Uint8Array(totalColors * 3);
    // 索引 0 固定全透明槽位
    paletteRgb[0] = 0;
    paletteRgb[1] = 0;
    paletteRgb[2] = 0;

    for (let i = 0; i < boxes.length; i++) {
      const list = boxes[i].list;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumW = 0;
      for (let j = 0; j < list.length; j++) {
        const e = list[j];
        const r8 = (e.r << 3) | (e.r >> 2);
        const g8 = (e.g << 3) | (e.g >> 2);
        const b8 = (e.b << 3) | (e.b >> 2);
        sumR += r8 * e.count;
        sumG += g8 * e.count;
        sumB += b8 * e.count;
        sumW += e.count;
      }
      const pOff = (1 + i) * 3;
      paletteRgb[pOff] = sumW > 0 ? Math.round(sumR / sumW) : 0;
      paletteRgb[pOff + 1] = sumW > 0 ? Math.round(sumG / sumW) : 0;
      paletteRgb[pOff + 2] = sumW > 0 ? Math.round(sumB / sumW) : 0;
    }

    const lut = new Int16Array(32768);
    lut.fill(-1);

    return {
      paletteRgb: paletteRgb,
      paletteAlpha: new Uint8Array([0]), // 单字节 tRNS = 0x00（仅索引 0 透明，其余不透明）
      numColors: totalColors,
      lut: lut,
    };
  }

  function lookupOpaquePaletteIndex(r, g, b, pal) {
    if (pal.numColors <= 1) return 0;
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    const cached = pal.lut[key];
    if (cached >= 1) return cached;

    const qr = ((r >> 3) << 3) | (r >> 5);
    const qg = ((g >> 3) << 3) | (g >> 5);
    const qb = ((b >> 3) << 3) | (b >> 5);
    const paletteRgb = pal.paletteRgb;
    const numColors = pal.numColors;

    let bestIdx = 1;
    let bestDist = 0x7fffffff;
    for (let ci = 1; ci < numColors; ci++) {
      const cOff = ci * 3;
      const dr = qr - paletteRgb[cOff];
      const dg = qg - paletteRgb[cOff + 1];
      const db = qb - paletteRgb[cOff + 2];
      const dist = dr * dr * 2 + dg * dg * 4 + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = ci;
        if (dist === 0) break;
      }
    }
    pal.lut[key] = bestIdx;
    return bestIdx;
  }

  /**
   * 轻度固定位置 2×2 Bayer 有序抖动映射（strength = 0.7，即 [-4, 1, 4, -1]）：
   * 消除色阶断层，且同一画布坐标跨帧抖动值恒定，不破坏静止背景的帧间无损差分一致性。
   */
  function mapRgbaToIndexedMildBayer(rgba, width, height, pal) {
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const bayerRow = (y & 1) << 1;
      const rowPix = y * width;
      for (let x = 0; x < width; x++) {
        const p = rowPix + x;
        const off = p * 4;
        if (rgba[off + 3] < 128) {
          out[p] = 0;
          continue;
        }
        const d = BAYER_2X2_MILD[bayerRow | (x & 1)];
        let r = rgba[off] + d;
        let g = rgba[off + 1] + d;
        let b = rgba[off + 2] + d;
        if (r < 0) r = 0;
        else if (r > 255) r = 255;
        if (g < 0) g = 0;
        else if (g > 255) g = 255;
        if (b < 0) b = 0;
        else if (b > 255) b = 255;
        out[p] = lookupOpaquePaletteIndex(r, g, b, pal);
      }
    }
    return out;
  }

  /**
   * 多帧动态里层（GIF / APNG / 视频抽帧）伪装编码（v2.6.3 定型三档体积压制引擎）：
   *   - IDAT：静态表层（不参与动画循环），acTL 偏移量精确维持 131,179
   *   - 第 1 帧全画幅 dispose_op=0, blend_op=0（防与表层 IDAT 串色）
   *   - 第 2 帧起与已输出画布累积状态对比：不变像素置透明并裁剪最小包围矩形（dispose_op=0, blend_op=1）
   *   - 三档压制（统一 zlib level 6，兼顾画质与编码速度）：
   *       "off"     : 32-bit 真彩 + 无损帧间裁剪(Δ=0) + level 6
   *       "hd"      : 里层优先256色 PNG8(filter=0, 0.7轻度Bayer, tRNS=0x00) + 严格无损差分(Δ=0) + level 6
   *       "extreme" : 里层优先64/128/256色 PNG8 + 0.7轻度Bayer + 累积画布有损差分(Δ<=10) + level 6
   */
  function composeAnimatedFromRgba(params) {
    const codec = getCodec();
    const protector = getProtector();

    const width = params.width;
    const height = params.height;
    const coverRgba = params.coverRgba;
    const hiddenFrames = Array.isArray(params.hiddenFrames) ? params.hiddenFrames : [];
    const compressionMode = normalizeCompressionMode(
      params.compressionMode,
      Boolean(params.quantize256)
    );
    const targetColors =
      compressionMode === "extreme"
        ? normalizeColorCount(params.colorCount)
        : 256;
    const useIndexed = compressionMode === "hd" || compressionMode === "extreme";
    const diffThreshold = compressionMode === "extreme" ? 10 : 0;
    const zlibLevel = 6;
    const enableHashPerturb = Boolean(
      !useIndexed && params.protection && params.protection.enableHashPerturb === true
    );
    const suggestedName = params.suggestedName || "cloaked_anim.png";
    const onProgress = typeof params.onProgress === "function" ? params.onProgress : null;

    if (hiddenFrames.length === 0) {
      throw new Error("动态里层帧列表为空");
    }

    const actlData = new Uint8Array(8);
    codec.writeU32BE(actlData, 0, hiddenFrames.length);
    codec.writeU32BE(actlData, 4, 0); // num_plays = 0 (无限循环)

    // ---- 分支 A：高清压制 / 极限压制（里层优先 PNG8 + 固定索引0透明 + Filter None + 0.7 轻度 Bayer + 累积画布差分） ----
    if (useIndexed) {
      const workFrames = [];
      for (let i = 0; i < hiddenFrames.length; i++) {
        workFrames.push({
          rgba: hiddenFrames[i].rgba,
          delayMs: clampFrameDelayMs(hiddenFrames[i].delayMs),
        });
      }

      const pal = buildSharedPaletteIndexed(coverRgba, workFrames, width, height, targetColors);
      const coverIndices = mapRgbaToIndexedMildBayer(coverRgba, width, height, pal);
      const coverPngBytes = codec.encodeIndexedToPng(
        coverIndices,
        width,
        height,
        pal.paletteRgb,
        pal.paletteAlpha,
        { maxChunkSize: MAX_DATA_CHUNK_SIZE, zlibLevel: zlibLevel }
      );
      const coverIdats = extractIdatPayloads(coverPngBytes);

      const ihdrData = new Uint8Array(13);
      codec.writeU32BE(ihdrData, 0, width);
      codec.writeU32BE(ihdrData, 4, height);
      ihdrData[8] = 8; // bit_depth = 8
      ihdrData[9] = 3; // color_type = 3 (Indexed PNG8)
      ihdrData[10] = 0;
      ihdrData[11] = 0;
      ihdrData[12] = 0;

      const parts = [codec.PNG_SIGNATURE, codec.makeChunk("IHDR", ihdrData)];
      const ancChunks = buildPreActlAncillaryChunks();
      for (let i = 0; i < ancChunks.length; i++) parts.push(ancChunks[i]);
      parts.push(codec.makeChunk("acTL", actlData));
      parts.push(codec.makeChunk("PLTE", pal.paletteRgb));
      parts.push(codec.makeChunk("tRNS", pal.paletteAlpha)); // 固定写入单字节 0x00
      for (let i = 0; i < coverIdats.length; i++) {
        parts.push(codec.makeChunk("IDAT", coverIdats[i]));
      }

      const pixelCount = width * height;
      const canvasIdx = new Uint8Array(pixelCount);
      const diffIdxBuf = new Uint8Array(pixelCount);
      const paletteRgb = pal.paletteRgb;
      const singleTransIdx = new Uint8Array([0]);

      let seq = 0;
      let totalDurationMs = 0;

      for (let f = 0; f < workFrames.length; f++) {
        const delayMs = workFrames[f].delayMs;
        totalDurationMs += delayMs;
        const srcRgba = workFrames[f].rgba;

        if (f === 0) {
          // 第 1 帧全画幅不透明/完整覆写（dispose_op=0, blend_op=0），严防与 IDAT 表层串色
          const f0Idx = mapRgbaToIndexedMildBayer(srcRgba, width, height, pal);
          canvasIdx.set(f0Idx);
          const f0Idats = codec.compressIndexedScanlines(f0Idx, width, height, {
            maxChunkSize: MAX_DATA_CHUNK_SIZE,
            zlibLevel: zlibLevel,
          });
          parts.push(
            codec.makeChunk("fcTL", makeFctlData(seq++, width, height, 0, 0, delayMs, 1000, 0, 0))
          );
          for (let c = 0; c < f0Idats.length; c++) {
            const payload = f0Idats[c];
            const fdat = new Uint8Array(4 + payload.length);
            codec.writeU32BE(fdat, 0, seq++);
            fdat.set(payload, 4);
            parts.push(codec.makeChunk("fdAT", fdat));
          }
        } else {
          // 第 2 帧起：与【已输出的画布累积状态 canvasIdx】对比，防止慢速渐变累积脏块
          let minX = width;
          let minY = height;
          let maxX = -1;
          let maxY = -1;
          let needsSource = false;

          for (let y = 0; y < height && !needsSource; y++) {
            const rowPix = y * width;
            const bayerRow = (y & 1) << 1;
            for (let x = 0; x < width; x++) {
              const p = rowPix + x;
              const off = p * 4;
              const cIdx = canvasIdx[p];
              const isSrcTrans = srcRgba[off + 3] < 128;

              if (isSrcTrans) {
                if (cIdx !== 0) {
                  // 画布不透明像素需恢复为透明：无法通过 OVER(blend=1) 擦除，回退 SOURCE(blend=0)
                  needsSource = true;
                  break;
                }
                diffIdxBuf[p] = 0;
                continue;
              }

              const sr = srcRgba[off];
              const sg = srcRgba[off + 1];
              const sb = srcRgba[off + 2];

              if (diffThreshold > 0 && cIdx !== 0) {
                const cOff = cIdx * 3;
                const dr = sr - paletteRgb[cOff];
                const dg = sg - paletteRgb[cOff + 1];
                const db = sb - paletteRgb[cOff + 2];
                if (
                  dr >= -diffThreshold && dr <= diffThreshold &&
                  dg >= -diffThreshold && dg <= diffThreshold &&
                  db >= -diffThreshold && db <= diffThreshold
                ) {
                  diffIdxBuf[p] = 0; // 未变化：置透明索引 0，保持画布原值
                  continue;
                }
              }

              const bd = BAYER_2X2_MILD[bayerRow | (x & 1)];
              let dr = sr + bd;
              let dg = sg + bd;
              let db = sb + bd;
              if (dr < 0) dr = 0;
              else if (dr > 255) dr = 255;
              if (dg < 0) dg = 0;
              else if (dg > 255) dg = 255;
              if (db < 0) db = 0;
              else if (db > 255) db = 255;

              const newIdx = lookupOpaquePaletteIndex(dr, dg, db, pal);
              if (newIdx === cIdx) {
                diffIdxBuf[p] = 0;
                continue;
              }
              diffIdxBuf[p] = newIdx;
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }

          if (needsSource) {
            const fullIdx = mapRgbaToIndexedMildBayer(srcRgba, width, height, pal);
            canvasIdx.set(fullIdx);
            const fullIdats = codec.compressIndexedScanlines(fullIdx, width, height, {
              maxChunkSize: MAX_DATA_CHUNK_SIZE,
              zlibLevel: zlibLevel,
            });
            parts.push(
              codec.makeChunk(
                "fcTL",
                makeFctlData(seq++, width, height, 0, 0, delayMs, 1000, 0, 0)
              )
            );
            for (let c = 0; c < fullIdats.length; c++) {
              const payload = fullIdats[c];
              const fdat = new Uint8Array(4 + payload.length);
              codec.writeU32BE(fdat, 0, seq++);
              fdat.set(payload, 4);
              parts.push(codec.makeChunk("fdAT", fdat));
            }
          } else if (maxX < minX || maxY < minY) {
            // 完全无变化帧：输出 1×1 透明索引帧（blend_op=1, dispose_op=0）
            const holdIdats = codec.compressIndexedScanlines(singleTransIdx, 1, 1, {
              maxChunkSize: MAX_DATA_CHUNK_SIZE,
              zlibLevel: zlibLevel,
            });
            parts.push(
              codec.makeChunk("fcTL", makeFctlData(seq++, 1, 1, 0, 0, delayMs, 1000, 0, 1))
            );
            for (let c = 0; c < holdIdats.length; c++) {
              const payload = holdIdats[c];
              const fdat = new Uint8Array(4 + payload.length);
              codec.writeU32BE(fdat, 0, seq++);
              fdat.set(payload, 4);
              parts.push(codec.makeChunk("fdAT", fdat));
            }
          } else {
            const cropW = maxX - minX + 1;
            const cropH = maxY - minY + 1;
            const cropIdx = new Uint8Array(cropW * cropH);
            for (let cy = 0; cy < cropH; cy++) {
              const srcRow = (minY + cy) * width + minX;
              const dstRow = cy * cropW;
              for (let cx = 0; cx < cropW; cx++) {
                const v = diffIdxBuf[srcRow + cx];
                cropIdx[dstRow + cx] = v;
                if (v !== 0) {
                  canvasIdx[srcRow + cx] = v;
                }
              }
            }
            const cropIdats = codec.compressIndexedScanlines(cropIdx, cropW, cropH, {
              maxChunkSize: MAX_DATA_CHUNK_SIZE,
              zlibLevel: zlibLevel,
            });
            parts.push(
              codec.makeChunk(
                "fcTL",
                makeFctlData(seq++, cropW, cropH, minX, minY, delayMs, 1000, 0, 1)
              )
            );
            for (let c = 0; c < cropIdats.length; c++) {
              const payload = cropIdats[c];
              const fdat = new Uint8Array(4 + payload.length);
              codec.writeU32BE(fdat, 0, seq++);
              fdat.set(payload, 4);
              parts.push(codec.makeChunk("fdAT", fdat));
            }
          }
        }

        if (onProgress) {
          onProgress(f + 1, workFrames.length);
        }
      }

      parts.push(codec.makeChunk("IEND", new Uint8Array(0)));
      return {
        apngBytes: codec.concatUint8Arrays(parts),
        coverPngBytes: coverPngBytes,
        hiddenPngBytes: null,
        width: width,
        height: height,
        numFrames: workFrames.length,
        numPlays: 0,
        totalDurationMs: totalDurationMs,
        isFlash: false,
        isAnimated: true,
        compressionMode: compressionMode,
        colorCount: pal.numColors,
        quantized256: true,
        suggestedName: suggestedName,
      };
    }

    // ---- 分支 B：关闭压制（原画最快：32-bit RGBA 无损 + 默认常开无损帧间裁剪 Δ=0 + level 6） ----
    const coverPngBytes = codec.encodeRgbaToPng(coverRgba, width, height, {
      maxChunkSize: MAX_DATA_CHUNK_SIZE,
      zlibLevel: 6,
    });
    const coverIdats = extractIdatPayloads(coverPngBytes);

    const ihdrData = new Uint8Array(13);
    codec.writeU32BE(ihdrData, 0, width);
    codec.writeU32BE(ihdrData, 4, height);
    ihdrData[8] = 8;
    ihdrData[9] = 6;
    ihdrData[10] = 0;
    ihdrData[11] = 0;
    ihdrData[12] = 0;

    const parts = [codec.PNG_SIGNATURE, codec.makeChunk("IHDR", ihdrData)];
    const ancChunks = buildPreActlAncillaryChunks();
    for (let i = 0; i < ancChunks.length; i++) parts.push(ancChunks[i]);
    parts.push(codec.makeChunk("acTL", actlData));

    for (let i = 0; i < coverIdats.length; i++) {
      parts.push(codec.makeChunk("IDAT", coverIdats[i]));
    }

    const rng = enableHashPerturb ? protector.createRng() : null;
    const lightProtection = {
      noiseLevel: "off",
      enablePhashPerturb: false,
      enableHashPerturb: enableHashPerturb,
    };

    const canvasRgba = new Uint8Array(width * height * 4);
    const singleTransRgba = new Uint8Array(4);
    let seq = 0;
    let totalDurationMs = 0;

    for (let f = 0; f < hiddenFrames.length; f++) {
      const frame = hiddenFrames[f];
      const delayMs = clampFrameDelayMs(frame.delayMs);
      totalDurationMs += delayMs;

      const frameRgba = enableHashPerturb
        ? protector.protectRgba(frame.rgba, width, height, lightProtection, rng)
        : frame.rgba;

      if (f === 0) {
        // 第 1 帧全画幅（dispose_op=0, blend_op=0）
        canvasRgba.set(frameRgba);
        const f0Png = codec.encodeRgbaToPng(frameRgba, width, height, {
          maxChunkSize: MAX_DATA_CHUNK_SIZE,
          zlibLevel: 6,
        });
        const f0Idats = extractIdatPayloads(f0Png);
        parts.push(
          codec.makeChunk("fcTL", makeFctlData(seq++, width, height, 0, 0, delayMs, 1000, 0, 0))
        );
        for (let c = 0; c < f0Idats.length; c++) {
          const payload = f0Idats[c];
          const fdat = new Uint8Array(4 + payload.length);
          codec.writeU32BE(fdat, 0, seq++);
          fdat.set(payload, 4);
          parts.push(codec.makeChunk("fdAT", fdat));
        }
      } else {
        // 第 2 帧起无损差分裁剪（Δ=0）
        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;
        let needsSource = false;

        for (let y = 0; y < height && !needsSource; y++) {
          const rowPix = y * width;
          for (let x = 0; x < width; x++) {
            const off = (rowPix + x) * 4;
            const sr = frameRgba[off];
            const sg = frameRgba[off + 1];
            const sb = frameRgba[off + 2];
            const sa = frameRgba[off + 3];
            const cr = canvasRgba[off];
            const cg = canvasRgba[off + 1];
            const cb = canvasRgba[off + 2];
            const ca = canvasRgba[off + 3];

            if (sr === cr && sg === cg && sb === cb && sa === ca) {
              continue;
            }
            if (ca > 0 && sa < 255) {
              // 画布已有像素且新像素半透明或全透明：OVER 混合无法精确还原，该帧回退 SOURCE 全幅
              needsSource = true;
              break;
            }
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }

        if (needsSource) {
          canvasRgba.set(frameRgba);
          const fullPng = codec.encodeRgbaToPng(frameRgba, width, height, {
            maxChunkSize: MAX_DATA_CHUNK_SIZE,
            zlibLevel: 6,
          });
          const fullIdats = extractIdatPayloads(fullPng);
          parts.push(
            codec.makeChunk("fcTL", makeFctlData(seq++, width, height, 0, 0, delayMs, 1000, 0, 0))
          );
          for (let c = 0; c < fullIdats.length; c++) {
            const payload = fullIdats[c];
            const fdat = new Uint8Array(4 + payload.length);
            codec.writeU32BE(fdat, 0, seq++);
            fdat.set(payload, 4);
            parts.push(codec.makeChunk("fdAT", fdat));
          }
        } else if (maxX < minX || maxY < minY) {
          const holdPng = codec.encodeRgbaToPng(singleTransRgba, 1, 1, {
            maxChunkSize: MAX_DATA_CHUNK_SIZE,
            forceFilterZero: true,
            zlibLevel: 6,
          });
          const holdIdats = extractIdatPayloads(holdPng);
          parts.push(
            codec.makeChunk("fcTL", makeFctlData(seq++, 1, 1, 0, 0, delayMs, 1000, 0, 1))
          );
          for (let c = 0; c < holdIdats.length; c++) {
            const payload = holdIdats[c];
            const fdat = new Uint8Array(4 + payload.length);
            codec.writeU32BE(fdat, 0, seq++);
            fdat.set(payload, 4);
            parts.push(codec.makeChunk("fdAT", fdat));
          }
        } else {
          const cropW = maxX - minX + 1;
          const cropH = maxY - minY + 1;
          const cropRgba = new Uint8Array(cropW * cropH * 4);
          for (let cy = 0; cy < cropH; cy++) {
            const srcRowPix = (minY + cy) * width + minX;
            const dstRowPix = cy * cropW;
            for (let cx = 0; cx < cropW; cx++) {
              const sOff = (srcRowPix + cx) * 4;
              const sr = frameRgba[sOff];
              const sg = frameRgba[sOff + 1];
              const sb = frameRgba[sOff + 2];
              const sa = frameRgba[sOff + 3];
              if (
                sr === canvasRgba[sOff] &&
                sg === canvasRgba[sOff + 1] &&
                sb === canvasRgba[sOff + 2] &&
                sa === canvasRgba[sOff + 3]
              ) {
                continue; // 保持透明 (0,0,0,0)
              }
              const dOff = (dstRowPix + cx) * 4;
              cropRgba[dOff] = sr;
              cropRgba[dOff + 1] = sg;
              cropRgba[dOff + 2] = sb;
              cropRgba[dOff + 3] = sa;
              canvasRgba[sOff] = sr;
              canvasRgba[sOff + 1] = sg;
              canvasRgba[sOff + 2] = sb;
              canvasRgba[sOff + 3] = sa;
            }
          }
          const cropPng = codec.encodeRgbaToPng(cropRgba, cropW, cropH, {
            maxChunkSize: MAX_DATA_CHUNK_SIZE,
            zlibLevel: 6,
          });
          const cropIdats = extractIdatPayloads(cropPng);
          parts.push(
            codec.makeChunk(
              "fcTL",
              makeFctlData(seq++, cropW, cropH, minX, minY, delayMs, 1000, 0, 1)
            )
          );
          for (let c = 0; c < cropIdats.length; c++) {
            const payload = cropIdats[c];
            const fdat = new Uint8Array(4 + payload.length);
            codec.writeU32BE(fdat, 0, seq++);
            fdat.set(payload, 4);
            parts.push(codec.makeChunk("fdAT", fdat));
          }
        }
      }

      if (onProgress) {
        onProgress(f + 1, hiddenFrames.length);
      }
    }

    parts.push(codec.makeChunk("IEND", new Uint8Array(0)));

    return {
      apngBytes: codec.concatUint8Arrays(parts),
      coverPngBytes: coverPngBytes,
      hiddenPngBytes: null,
      width: width,
      height: height,
      numFrames: hiddenFrames.length,
      numPlays: 0,
      totalDurationMs: totalDurationMs,
      isFlash: false,
      isAnimated: true,
      compressionMode: "off",
      colorCount: 0,
      quantized256: false,
      suggestedName: suggestedName,
    };
  }

  /**
   * 完整解码任意 APNG 的动画帧序列（含每帧全尺寸 RGBA 与延迟 ms），供多帧动图里层导入使用。
   */
  function decodeApngFrames(rawBytes) {
    const header = inspectApngHeader(rawBytes);
    if (!header.isApng) {
      throw new Error("不是多帧 APNG 文件");
    }
    const frames = parseApngFrames(rawBytes);
    // 若第 0 帧无 fcTL，说明默认 IDAT 不参与动画循环，仅取动画帧序列
    const animItems =
      frames.length >= 2 && frames[0].control === null ? frames.slice(1) : frames;
    if (animItems.length === 0) {
      throw new Error("APNG 中未找到有效动画帧");
    }
    const rendered = renderFrameSequence(
      animItems,
      header.width,
      header.height,
      animItems.length
    );
    const outFrames = [];
    for (let i = 0; i < rendered.length; i++) {
      outFrames.push({
        rgba: rendered[i].data,
        delayMs: getFctlDelayMs(animItems[i].control),
      });
    }
    return {
      width: rendered[0].width,
      height: rendered[0].height,
      frames: outFrames,
    };
  }

  /**
   * 将多帧里层重新封装为可独立无限循环播放的纯里层 APNG（首帧含 fcTL+IDAT 参与循环）。
   */
  function buildStandaloneAnimatedApng(renderedFrames, controls, width, height) {
    const codec = getCodec();
    const ihdrData = new Uint8Array(13);
    codec.writeU32BE(ihdrData, 0, width);
    codec.writeU32BE(ihdrData, 4, height);
    ihdrData[8] = 8;
    ihdrData[9] = 6;
    ihdrData[10] = 0;
    ihdrData[11] = 0;
    ihdrData[12] = 0;

    const actlData = new Uint8Array(8);
    codec.writeU32BE(actlData, 0, renderedFrames.length);
    codec.writeU32BE(actlData, 4, 0); // 无限循环

    const parts = [
      codec.PNG_SIGNATURE,
      codec.makeChunk("IHDR", ihdrData),
      codec.makeChunk("acTL", actlData),
    ];

    let seq = 0;
    for (let i = 0; i < renderedFrames.length; i++) {
      const ctrl = controls[i];
      const delayNum = ctrl && ctrl.delayNum > 0 ? ctrl.delayNum : 100;
      const delayDen = ctrl && ctrl.delayDen > 0 ? ctrl.delayDen : 1000;

      const framePng = codec.encodeRgbaToPng(renderedFrames[i].data, width, height, {
        maxChunkSize: MAX_DATA_CHUNK_SIZE,
        zlibLevel: 6,
      });
      const idats = extractIdatPayloads(framePng);

      parts.push(
        codec.makeChunk(
          "fcTL",
          makeFctlData(seq++, width, height, 0, 0, delayNum, delayDen, 1, 0)
        )
      );

      if (i === 0) {
        for (let c = 0; c < idats.length; c++) {
          parts.push(codec.makeChunk("IDAT", idats[c]));
        }
      } else {
        for (let c = 0; c < idats.length; c++) {
          const payload = idats[c];
          const fdat = new Uint8Array(4 + payload.length);
          codec.writeU32BE(fdat, 0, seq++);
          fdat.set(payload, 4);
          parts.push(codec.makeChunk("fdAT", fdat));
        }
      }
    }

    parts.push(codec.makeChunk("IEND", new Uint8Array(0)));
    return codec.concatUint8Arrays(parts);
  }

  // ---- APNG Uncloaker (supports v2.6 Flash/Animated, v1.4/v1.3/v1.2, v1.1, and v1.0) ----
  const CHUNK_BEFORE_IDAT = new Set([
    "cHRM",
    "gAMA",
    "iCCP",
    "sBIT",
    "sRGB",
    "bKGD",
    "hIST",
    "tRNS",
    "pHYs",
    "sPLT",
    "tIME",
    "PLTE",
  ]);

  function inspectApngHeader(rawBytes) {
    const codec = getCodec();
    if (!rawBytes || rawBytes.length < 33 || !codec.hasPngSignature(rawBytes)) {
      return { isApng: false, width: 0, height: 0, numFrames: 0, numPlays: 0 };
    }
    let pos = 8;
    const total = rawBytes.length;
    let width = 0;
    let height = 0;
    let numFrames = 0;
    let numPlays = 0;
    let hasValidActl = false;

    while (pos + 12 <= total) {
      const len = codec.readU32BE(rawBytes, pos);
      const dataStart = pos + 8;
      const dataEnd = dataStart + len;
      if (dataEnd + 4 > total) break;
      const type = codec.bytesToAscii(rawBytes, pos + 4, pos + 8);
      if (type === "IHDR" && len >= 8) {
        width = codec.readU32BE(rawBytes, dataStart);
        height = codec.readU32BE(rawBytes, dataStart + 4);
      } else if (type === "acTL" && len >= 8) {
        numFrames = codec.readU32BE(rawBytes, dataStart);
        numPlays = codec.readU32BE(rawBytes, dataStart + 4);
        if (numFrames >= 2) hasValidActl = true;
      } else if (type === "IEND") {
        break;
      }
      pos = dataEnd + 4;
    }

    return {
      isApng: hasValidActl,
      width: width,
      height: height,
      numFrames: numFrames,
      numPlays: numPlays,
    };
  }

  function parseFctl(data) {
    const codec = getCodec();
    return {
      seq: codec.readU32BE(data, 0),
      width: codec.readU32BE(data, 4),
      height: codec.readU32BE(data, 8),
      xOffset: codec.readU32BE(data, 12),
      yOffset: codec.readU32BE(data, 16),
      delayNum: codec.readU16BE(data, 20),
      delayDen: codec.readU16BE(data, 22),
      disposeOp: data[24],
      blendOp: data[25],
    };
  }

  function parseApngFrames(rawBytes) {
    const codec = getCodec();
    const chunks = codec.parseChunks(rawBytes);
    const iendChunk = codec.makeChunk("IEND", new Uint8Array(0));

    let baseIhdrData = null;
    const headChunks = [];
    const frames = [];

    let curControl = null;
    let curIdats = [];
    let curWidth = 0;
    let curHeight = 0;

    function flushFrame() {
      if (curIdats.length === 0 || !baseIhdrData) return;
      const frameIhdr = new Uint8Array(baseIhdrData);
      codec.writeU32BE(frameIhdr, 0, curWidth);
      codec.writeU32BE(frameIhdr, 4, curHeight);

      const parts = [codec.PNG_SIGNATURE, codec.makeChunk("IHDR", frameIhdr)];
      for (let i = 0; i < headChunks.length; i++) parts.push(headChunks[i]);
      for (let i = 0; i < curIdats.length; i++) parts.push(curIdats[i]);
      parts.push(iendChunk);

      frames.push({
        pngBytes: codec.concatUint8Arrays(parts),
        control: curControl,
      });
      curIdats = [];
    }

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (c.type === "IHDR") {
        baseIhdrData = new Uint8Array(c.data);
        curWidth = codec.readU32BE(c.data, 0);
        curHeight = codec.readU32BE(c.data, 4);
      } else if (c.type === "acTL") {
        continue;
      } else if (c.type === "fcTL") {
        if (curIdats.length > 0) {
          flushFrame();
        }
        curControl = parseFctl(c.data);
        curWidth = curControl.width;
        curHeight = curControl.height;
      } else if (c.type === "IDAT") {
        curIdats.push(c.raw);
      } else if (c.type === "fdAT") {
        // Strip 4-byte sequence number -> standalone IDAT
        curIdats.push(codec.makeChunk("IDAT", c.data.subarray(4)));
      } else if (c.type === "IEND") {
        flushFrame();
        break;
      } else if (CHUNK_BEFORE_IDAT.has(c.type)) {
        headChunks.push(c.raw);
      }
    }

    return frames;
  }

  // Exact Porter-Duff SOURCE / OVER compositing on RGBA Uint8Array (zero Canvas premultiplication error)
  function blitRgba(canvas, canvasW, canvasH, src, srcW, srcH, xOff, yOff, blendOp) {
    for (let y = 0; y < srcH; y++) {
      const dy = yOff + y;
      if (dy < 0 || dy >= canvasH) continue;
      for (let x = 0; x < srcW; x++) {
        const dx = xOff + x;
        if (dx < 0 || dx >= canvasW) continue;
        const sIdx = (y * srcW + x) * 4;
        const dIdx = (dy * canvasW + dx) * 4;

        if (blendOp === 0) {
          // APNG_BLEND_OP_SOURCE
          canvas[dIdx] = src[sIdx];
          canvas[dIdx + 1] = src[sIdx + 1];
          canvas[dIdx + 2] = src[sIdx + 2];
          canvas[dIdx + 3] = src[sIdx + 3];
        } else {
          // APNG_BLEND_OP_OVER
          const sa = src[sIdx + 3];
          if (sa === 0) continue;
          if (sa === 255) {
            canvas[dIdx] = src[sIdx];
            canvas[dIdx + 1] = src[sIdx + 1];
            canvas[dIdx + 2] = src[sIdx + 2];
            canvas[dIdx + 3] = 255;
            continue;
          }
          const da = canvas[dIdx + 3];
          const sAlpha = sa / 255.0;
          const dAlpha = da / 255.0;
          const outAlpha = sAlpha + dAlpha * (1.0 - sAlpha);
          if (outAlpha <= 0) {
            canvas[dIdx] = 0;
            canvas[dIdx + 1] = 0;
            canvas[dIdx + 2] = 0;
            canvas[dIdx + 3] = 0;
          } else {
            const inv = 1.0 / outAlpha;
            canvas[dIdx] = Math.round(
              (src[sIdx] * sAlpha + canvas[dIdx] * dAlpha * (1.0 - sAlpha)) * inv
            );
            canvas[dIdx + 1] = Math.round(
              (src[sIdx + 1] * sAlpha + canvas[dIdx + 1] * dAlpha * (1.0 - sAlpha)) * inv
            );
            canvas[dIdx + 2] = Math.round(
              (src[sIdx + 2] * sAlpha + canvas[dIdx + 2] * dAlpha * (1.0 - sAlpha)) * inv
            );
            canvas[dIdx + 3] = Math.round(outAlpha * 255.0);
          }
        }
      }
    }
  }

  function clearRectRgba(canvas, canvasW, canvasH, xOff, yOff, w, h) {
    for (let y = 0; y < h; y++) {
      const dy = yOff + y;
      if (dy < 0 || dy >= canvasH) continue;
      for (let x = 0; x < w; x++) {
        const dx = xOff + x;
        if (dx < 0 || dx >= canvasW) continue;
        const idx = (dy * canvasW + dx) * 4;
        canvas[idx] = 0;
        canvas[idx + 1] = 0;
        canvas[idx + 2] = 0;
        canvas[idx + 3] = 0;
      }
    }
  }

  function renderFrameSequence(frameItems, canvasW, canvasH, maxFrames) {
    const codec = getCodec();
    const firstDecoded = codec.decodePngToRgba(frameItems[0].pngBytes);
    const w = canvasW > 0 ? canvasW : firstDecoded.width;
    const h = canvasH > 0 ? canvasH : firstDecoded.height;
    const canvas = new Uint8Array(w * h * 4);
    const rendered = [];
    const limit = Math.min(maxFrames, frameItems.length);

    for (let i = 0; i < limit; i++) {
      const item = frameItems[i];
      const decoded = i === 0 ? firstDecoded : codec.decodePngToRgba(item.pngBytes);
      const ctrl = item.control;
      const xOff = ctrl ? ctrl.xOffset : 0;
      const yOff = ctrl ? ctrl.yOffset : 0;
      const blendOp = ctrl ? ctrl.blendOp : 0;
      const disposeOp = ctrl ? ctrl.disposeOp : 0;

      const prevCanvas = disposeOp === 2 ? new Uint8Array(canvas) : null;

      blitRgba(canvas, w, h, decoded.data, decoded.width, decoded.height, xOff, yOff, blendOp);
      rendered.push({ width: w, height: h, data: new Uint8Array(canvas) });

      if (disposeOp === 1) {
        clearRectRgba(canvas, w, h, xOff, yOff, decoded.width, decoded.height);
      } else if (disposeOp === 2 && prevCanvas) {
        canvas.set(prevCanvas);
      }
    }
    return rendered;
  }

  function uint8Equal(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function uncloakBytes(rawBytes, sourceFilename) {
    const codec = getCodec();
    const header = inspectApngHeader(rawBytes);
    if (!header.isApng) {
      const err = new Error(NOT_CLOAKED_MESSAGE);
      err.code = "NOT_CLOAKED";
      throw err;
    }

    let frames;
    try {
      frames = parseApngFrames(rawBytes);
    } catch (_e) {
      const err = new Error(NOT_CLOAKED_MESSAGE);
      err.code = "NOT_CLOAKED";
      throw err;
    }

    if (frames.length < 2) {
      const err = new Error(NOT_CLOAKED_MESSAGE);
      err.code = "NOT_CLOAKED";
      throw err;
    }

    let coverImg;
    let hiddenImg = null;
    let hiddenBytesOverride = null;
    let isFlashPhoto = false;
    let isAnimatedHidden = false;
    let hiddenFrameCount = 1;

    if (frames.length >= 3 && frames[0].control === null) {
      const defaultIdat = codec.decodePngToRgba(frames[0].pngBytes);
      const animFrames = frames.slice(1);
      const lastAnimCtrl = animFrames[animFrames.length - 1].control;
      const lastDelaySec = getFctlDelaySeconds(lastAnimCtrl);

      // 1. 识别 2 帧限时闪照：num_frames === 2 且 (num_plays === 1 或 末帧停留 >= 60s)
      if (
        animFrames.length === 2 &&
        (header.numPlays === 1 || lastDelaySec >= FLASH_UNCLOAK_HOLD_THRESHOLD_SEC)
      ) {
        const renderedFirst = renderFrameSequence(animFrames, header.width, header.height, 1);
        coverImg = defaultIdat;
        hiddenImg = renderedFirst[0];
        isFlashPhoto = true;
        hiddenFrameCount = 1;
      } else {
        // 2. 判定是否为常规 1×1 透明维持帧或同像素双帧伪装
        const animRendered2 = renderFrameSequence(animFrames, header.width, header.height, 2);
        const animF1 = animRendered2[0];
        const animF2 = animRendered2[1];
        const ctrl2 = animFrames[1].control;
        const isHoldFrame =
          animFrames.length === 2 &&
          ((ctrl2 !== null && ctrl2.width === 1 && ctrl2.height === 1) ||
            uint8Equal(animF1.data, animF2.data));

        if (isHoldFrame) {
          // 常规三帧结构（默认 IDAT = 表层，动画第 1 帧 = 里层，第 2 帧 = 维持帧）
          coverImg = defaultIdat;
          hiddenImg = animF1;
          hiddenFrameCount = 1;
        } else {
          // 3. 多帧动态里层（GIF / APNG / MP4）：保留表层，将全部里层动画帧重封为可独立无限循环 APNG
          const allAnimRendered = renderFrameSequence(
            animFrames,
            header.width,
            header.height,
            animFrames.length
          );
          const animCtrls = animFrames.map(function (f) {
            return f.control;
          });
          coverImg = defaultIdat;
          hiddenImg = allAnimRendered[0];
          hiddenBytesOverride = buildStandaloneAnimatedApng(
            allAnimRendered,
            animCtrls,
            allAnimRendered[0].width,
            allAnimRendered[0].height
          );
          isAnimatedHidden = true;
          hiddenFrameCount = allAnimRendered.length;
        }
      }
    } else {
      // v1.0 / 传统 2 帧 APNG
      const rendered = renderFrameSequence(frames, header.width, header.height, 2);
      coverImg = rendered[0];
      hiddenImg = rendered[1];
      hiddenFrameCount = 1;
    }

    const coverPngBytes = codec.encodeRgbaToPng(coverImg.data, coverImg.width, coverImg.height);
    const hiddenPngBytes =
      hiddenBytesOverride ||
      codec.encodeRgbaToPng(hiddenImg.data, hiddenImg.width, hiddenImg.height);

    return {
      sourceFilename: sourceFilename || "image.png",
      coverBytes: coverPngBytes,
      hiddenBytes: hiddenPngBytes,
      coverSize: [coverImg.width, coverImg.height],
      hiddenSize: [hiddenImg.width, hiddenImg.height],
      frameCount: frames.length,
      hiddenFrameCount: hiddenFrameCount,
      isFlash: isFlashPhoto,
      isAnimatedHidden: isAnimatedHidden,
    };
  }

  NS.ApngEngine = {
    VERSION: "2.6.4",
    NOT_CLOAKED_MESSAGE: NOT_CLOAKED_MESSAGE,
    FLASH_DURATION_MIN_MS: FLASH_DURATION_MIN_MS,
    FLASH_DURATION_MAX_MS: FLASH_DURATION_MAX_MS,
    DEFAULT_FLASH_DURATION_MS: DEFAULT_FLASH_DURATION_MS,
    clampFlashDurationMs: clampFlashDurationMs,
    isSupportedImageName: isSupportedImageName,
    sanitizeStem: sanitizeStem,
    getStem: getStem,
    formatDatetimeStem: formatDatetimeStem,
    buildHiddenStem: buildHiddenStem,
    allocateUniqueNameInSet: allocateUniqueNameInSet,
    inspectApngHeader: inspectApngHeader,
    decodeApngFrames: decodeApngFrames,
    composeFromRgba: composeFromRgba,
    composeFlashFromRgba: composeFlashFromRgba,
    composeAnimatedFromRgba: composeAnimatedFromRgba,
    uncloakBytes: uncloakBytes,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = NS.ApngEngine;
  }
})(typeof self !== "undefined" ? self : globalThis);
