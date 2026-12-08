/* ============================================================================
 * APNG Cloak Tool v1.4 - Pure JS APNG Synthesis & Uncloak Engine
 * 100% binary-aligned with apng_cloak_v1.4.py:
 *   IHDR -> sRGB(0) -> gAMA(45455) -> pHYs(2664,2664,1) ->
 *   tEXt(Comment\0IDAT + 128KiB) -> acTL(off=131179, num_frames=2, num_plays=0) ->
 *   IDAT(Cover) -> fcTL(W×H,10/100,0,0)+fdAT(Protected Hidden) ->
 *   fcTL(1×1,10/100,0,1)+fdAT(1×1 Transparent) -> IEND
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

  // ---- APNG Cloaker (v1.4 Exact Binary Layout) ----
  function buildPreActlAncillaryChunks(rng, deterministic) {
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
    const padding =
      deterministic && rng
        ? rng.nextBytes(DECOY_TEXT_PADDING_BYTES)
        : protector.getOsRandomBytes(DECOY_TEXT_PADDING_BYTES);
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
   * Compose a v1.4 cloaked APNG directly from aligned cover RGBA & hidden RGBA buffers.
   * Cover RGBA must already be aligned to (width, height) = hidden dimensions.
   * Cover is NEVER modified by HiddenProtector.
   */
  function composeFromRgba(params) {
    const codec = getCodec();
    const protector = getProtector();

    const width = params.width;
    const height = params.height;
    const coverRgba = params.coverRgba;
    const hiddenRgba = params.hiddenRgba;
    const protection = params.protection || {};
    const batchIndex = params.batchIndex || 0;
    const itemSalt = params.itemSalt || "";
    const suggestedName = params.suggestedName || "cloaked.png";

    const seedText = protection.seedText || "";
    const deterministic = Boolean(seedText.trim());
    const rng = protector.createRng(seedText, batchIndex, itemSalt);

    // 1. Protect ONLY hidden image (never cover!)
    const protectedHiddenRgba = protector.protectHiddenRgba(
      hiddenRgba,
      width,
      height,
      protection,
      rng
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

    // 3. Assemble exact v1.4 / target.png APNG binary structure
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

    // Inject sRGB, gAMA, pHYs, 128 KiB tEXt before acTL (acTL offset = 131,179)
    const ancChunks = buildPreActlAncillaryChunks(rng, deterministic);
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
      width: width,
      height: height,
      suggestedName: suggestedName,
    };
  }

  // ---- APNG Uncloaker (supports v1.4/v1.3/v1.2/target.png, v1.1, and v1.0 2-frame) ----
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
    let hiddenImg;

    if (frames.length >= 3 && frames[0].control === null) {
      const defaultIdat = codec.decodePngToRgba(frames[0].pngBytes);
      const animRendered = renderFrameSequence(
        frames.slice(1),
        header.width,
        header.height,
        2
      );
      const animF1 = animRendered[0];
      const animF2 = animRendered[1];
      const ctrl2 = frames[2].control;
      const isHoldFrame =
        (ctrl2 !== null && ctrl2.width === 1 && ctrl2.height === 1) ||
        uint8Equal(animF1.data, animF2.data);

      if (isHoldFrame) {
        // v1.4 / v1.3 / v1.2 / target.png: default IDAT = cover, anim frame 1 = hidden
        coverImg = defaultIdat;
        hiddenImg = animF1;
      } else {
        // v1.1: anim frame 1 = cover, anim frame 2 = hidden
        coverImg = animF1;
        hiddenImg = animF2;
      }
    } else {
      // v1.0 / traditional 2-frame APNG
      const rendered = renderFrameSequence(frames, header.width, header.height, 2);
      coverImg = rendered[0];
      hiddenImg = rendered[1];
    }

    const coverPngBytes = codec.encodeRgbaToPng(coverImg.data, coverImg.width, coverImg.height);
    const hiddenPngBytes = codec.encodeRgbaToPng(
      hiddenImg.data,
      hiddenImg.width,
      hiddenImg.height
    );

    return {
      sourceFilename: sourceFilename || "image.png",
      coverBytes: coverPngBytes,
      hiddenBytes: hiddenPngBytes,
      coverSize: [coverImg.width, coverImg.height],
      hiddenSize: [hiddenImg.width, hiddenImg.height],
      frameCount: frames.length,
    };
  }

  NS.ApngEngine = {
    VERSION: "1.4.2",
    NOT_CLOAKED_MESSAGE: NOT_CLOAKED_MESSAGE,
    isSupportedImageName: isSupportedImageName,
    sanitizeStem: sanitizeStem,
    getStem: getStem,
    formatDatetimeStem: formatDatetimeStem,
    buildHiddenStem: buildHiddenStem,
    allocateUniqueNameInSet: allocateUniqueNameInSet,
    inspectApngHeader: inspectApngHeader,
    composeFromRgba: composeFromRgba,
    uncloakBytes: uncloakBytes,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = NS.ApngEngine;
  }
})(typeof self !== "undefined" ? self : globalThis);
