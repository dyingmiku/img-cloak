/* ============================================================================
 * APNG Cloak Tool v1.4 - Pure JS PNG Binary Codec & Chunk Utilities
 * Dependencies: pako (global window.pako or CommonJS pako)
 * Zero ES module syntax; works identically under file://, https://, and Node.
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = (root.APNGCloak = root.APNGCloak || {});

  const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  function getPako() {
    if (root.pako) return root.pako;
    if (typeof require === "function") {
      try {
        return require("../libs/pako.min.js");
      } catch (_e) {
        return require("pako");
      }
    }
    throw new Error("未找到 pako 压缩库，请确认 libs/pako.min.js 已正确加载。");
  }

  // ---- CRC32 (IEEE 802.3, matches Python binascii.crc32) ----
  const CRC32_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC32_TABLE[n] = c >>> 0;
  }

  function crc32(bytes, start, end) {
    const s = start || 0;
    const e = end === undefined ? bytes.length : end;
    let c = 0xffffffff;
    for (let i = s; i < e; i++) {
      c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  // ---- Binary Helpers ----
  function readU32BE(buf, offset) {
    return (
      ((buf[offset] << 24) |
        (buf[offset + 1] << 16) |
        (buf[offset + 2] << 8) |
        buf[offset + 3]) >>>
      0
    );
  }

  function readU16BE(buf, offset) {
    return ((buf[offset] << 8) | buf[offset + 1]) & 0xffff;
  }

  function writeU32BE(buf, offset, val) {
    buf[offset] = (val >>> 24) & 0xff;
    buf[offset + 1] = (val >>> 16) & 0xff;
    buf[offset + 2] = (val >>> 8) & 0xff;
    buf[offset + 3] = val & 0xff;
  }

  function writeU16BE(buf, offset, val) {
    buf[offset] = (val >>> 8) & 0xff;
    buf[offset + 1] = val & 0xff;
  }

  function asciiToBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      out[i] = str.charCodeAt(i) & 0xff;
    }
    return out;
  }

  function bytesToAscii(bytes, start, end) {
    let s = "";
    for (let i = start; i < end; i++) {
      s += String.fromCharCode(bytes[i]);
    }
    return s;
  }

  function concatUint8Arrays(arrays) {
    let total = 0;
    for (let i = 0; i < arrays.length; i++) total += arrays[i].length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < arrays.length; i++) {
      out.set(arrays[i], offset);
      offset += arrays[i].length;
    }
    return out;
  }

  function hasPngSignature(bytes) {
    if (!bytes || bytes.length < 8) return false;
    for (let i = 0; i < 8; i++) {
      if (bytes[i] !== PNG_SIGNATURE[i]) return false;
    }
    return true;
  }

  // ---- PNG Chunk Builder & Parser ----
  function makeChunk(chunkType, chunkData) {
    const data = chunkData || new Uint8Array(0);
    const out = new Uint8Array(12 + data.length);
    writeU32BE(out, 0, data.length);
    for (let i = 0; i < 4; i++) {
      out[4 + i] = chunkType.charCodeAt(i) & 0xff;
    }
    if (data.length > 0) {
      out.set(data, 8);
    }
    const crc = crc32(out, 4, 8 + data.length);
    writeU32BE(out, 8 + data.length, crc);
    return out;
  }

  function parseChunks(bytes) {
    if (!hasPngSignature(bytes)) {
      throw new Error("不是合法的 PNG 文件（文件头签名不匹配）");
    }
    const chunks = [];
    let pos = 8;
    const total = bytes.length;
    while (pos + 12 <= total) {
      const length = readU32BE(bytes, pos);
      const dataStart = pos + 8;
      const dataEnd = dataStart + length;
      const chunkEnd = dataEnd + 4;
      if (chunkEnd > total) break;
      const type = bytesToAscii(bytes, pos + 4, pos + 8);
      const data = bytes.subarray(dataStart, dataEnd);
      const raw = bytes.subarray(pos, chunkEnd);
      const storedCrc = readU32BE(bytes, dataEnd);
      const calcCrc = crc32(bytes, pos + 4, dataEnd);
      chunks.push({
        type: type,
        offset: pos,
        length: length,
        data: data,
        raw: raw,
        crcOk: storedCrc === calcCrc,
      });
      pos = chunkEnd;
      if (type === "IEND") break;
    }
    return chunks;
  }

  // ---- PNG Scanline Filters ----
  function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = p >= a ? p - a : a - p;
    const pb = p >= b ? p - b : b - p;
    const pc = p >= c ? p - c : c - p;
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  /**
   * Encode pure RGBA Uint8Array/Uint8ClampedArray into a clean, metadata-free PNG
   * (IHDR bit_depth=8 color_type=6 + adaptive-filtered IDAT chunked at 65536 B + IEND).
   * Matches Pillow's adaptive row filtering & 0x789c zlib header.
   */
  function encodeRgbaToPng(rgbaBytes, width, height, options) {
    const opts = options || {};
    const maxChunkSize = opts.maxChunkSize || 65536;
    const forceFilterZero = Boolean(opts.forceFilterZero);
    const zlibLevel = opts.zlibLevel !== undefined ? opts.zlibLevel : 6;
    const pako = getPako();

    const bpp = 4;
    const stride = width * bpp;
    const rawScanlines = new Uint8Array((stride + 1) * height);

    const candNone = new Uint8Array(stride);
    const candSub = new Uint8Array(stride);
    const candUp = new Uint8Array(stride);
    const candAvg = new Uint8Array(stride);
    const candPaeth = new Uint8Array(stride);

    for (let y = 0; y < height; y++) {
      const rowOff = y * stride;
      const prevOff = (y - 1) * stride;
      const dstOff = y * (stride + 1);

      if (forceFilterZero || (width === 1 && height === 1)) {
        rawScanlines[dstOff] = 0;
        rawScanlines.set(rgbaBytes.subarray(rowOff, rowOff + stride), dstOff + 1);
        continue;
      }

      let sNone = 0;
      let sSub = 0;
      let sUp = 0;
      let sAvg = 0;
      let sPaeth = 0;

      for (let x = 0; x < stride; x++) {
        const cur = rgbaBytes[rowOff + x];
        const left = x >= bpp ? rgbaBytes[rowOff + x - bpp] : 0;
        const up = y > 0 ? rgbaBytes[prevOff + x] : 0;
        const upLeft = y > 0 && x >= bpp ? rgbaBytes[prevOff + x - bpp] : 0;

        // 0: None
        candNone[x] = cur;
        sNone += cur < 128 ? cur : 256 - cur;

        // 1: Sub
        const vSub = (cur - left) & 0xff;
        candSub[x] = vSub;
        sSub += vSub < 128 ? vSub : 256 - vSub;

        // 2: Up
        const vUp = (cur - up) & 0xff;
        candUp[x] = vUp;
        sUp += vUp < 128 ? vUp : 256 - vUp;

        // 3: Average
        const vAvg = (cur - ((left + up) >>> 1)) & 0xff;
        candAvg[x] = vAvg;
        sAvg += vAvg < 128 ? vAvg : 256 - vAvg;

        // 4: Paeth
        const vPaeth = (cur - paethPredictor(left, up, upLeft)) & 0xff;
        candPaeth[x] = vPaeth;
        sPaeth += vPaeth < 128 ? vPaeth : 256 - vPaeth;
      }

      let bestType = 0;
      let bestScore = sNone;
      let bestBuf = candNone;

      if (sSub < bestScore) {
        bestType = 1;
        bestScore = sSub;
        bestBuf = candSub;
      }
      if (sUp < bestScore) {
        bestType = 2;
        bestScore = sUp;
        bestBuf = candUp;
      }
      if (sAvg < bestScore) {
        bestType = 3;
        bestScore = sAvg;
        bestBuf = candAvg;
      }
      if (sPaeth < bestScore) {
        bestType = 4;
        bestBuf = candPaeth;
      }

      rawScanlines[dstOff] = bestType;
      rawScanlines.set(bestBuf, dstOff + 1);
    }

    const compressed = pako.deflate(rawScanlines, { level: zlibLevel });

    const ihdrData = new Uint8Array(13);
    writeU32BE(ihdrData, 0, width);
    writeU32BE(ihdrData, 4, height);
    ihdrData[8] = 8; // bit_depth = 8
    ihdrData[9] = 6; // color_type = 6 (RGBA)
    ihdrData[10] = 0; // compression = 0
    ihdrData[11] = 0; // filter = 0
    ihdrData[12] = 0; // interlace = 0

    const parts = [PNG_SIGNATURE, makeChunk("IHDR", ihdrData)];
    for (let i = 0; i < compressed.length; i += maxChunkSize) {
      parts.push(
        makeChunk(
          "IDAT",
          compressed.subarray(i, Math.min(i + maxChunkSize, compressed.length))
        )
      );
    }
    parts.push(makeChunk("IEND", new Uint8Array(0)));
    return concatUint8Arrays(parts);
  }

  /**
   * Compress 8-bit palette indices (1 byte/pixel) with filter=0 (None) into zlib bytes
   * and split into IDAT payload slices (maxChunkSize).
   */
  function compressIndexedScanlines(indices, width, height, options) {
    const opts = options || {};
    const maxChunkSize = opts.maxChunkSize || 65536;
    const zlibLevel = opts.zlibLevel !== undefined ? opts.zlibLevel : 6;
    const pako = getPako();

    const rawScanlines = new Uint8Array((width + 1) * height);
    for (let y = 0; y < height; y++) {
      const dstOff = y * (width + 1);
      rawScanlines[dstOff] = 0; // Filter 0 (None) — optimal for indexed-color PNG8
      rawScanlines.set(indices.subarray(y * width, (y + 1) * width), dstOff + 1);
    }
    const compressed = pako.deflate(rawScanlines, { level: zlibLevel });
    const slices = [];
    for (let i = 0; i < compressed.length; i += maxChunkSize) {
      slices.push(compressed.subarray(i, Math.min(i + maxChunkSize, compressed.length)));
    }
    return slices;
  }

  /**
   * Encode 8-bit palette indices + RGB PLTE (+ optional tRNS alpha table) into a valid PNG8
   * (IHDR bit_depth=8 color_type=3 + PLTE + optional tRNS + IDAT + IEND).
   */
  function encodeIndexedToPng(indices, width, height, paletteRgb, paletteAlpha, options) {
    const ihdrData = new Uint8Array(13);
    writeU32BE(ihdrData, 0, width);
    writeU32BE(ihdrData, 4, height);
    ihdrData[8] = 8; // bit_depth = 8
    ihdrData[9] = 3; // color_type = 3 (Indexed-color)
    ihdrData[10] = 0;
    ihdrData[11] = 0;
    ihdrData[12] = 0;

    const parts = [
      PNG_SIGNATURE,
      makeChunk("IHDR", ihdrData),
      makeChunk("PLTE", paletteRgb),
    ];
    if (paletteAlpha && paletteAlpha.length > 0) {
      parts.push(makeChunk("tRNS", paletteAlpha));
    }
    const idatSlices = compressIndexedScanlines(indices, width, height, options);
    for (let i = 0; i < idatSlices.length; i++) {
      parts.push(makeChunk("IDAT", idatSlices[i]));
    }
    parts.push(makeChunk("IEND", new Uint8Array(0)));
    return concatUint8Arrays(parts);
  }

  // ---- Pure JS PNG RGBA Decoder (supports color types 0/2/3/4/6, bit depths 1/2/4/8/16, tRNS, Adam7) ----
  function unfilterScanlines(data, offset, width, height, bpp, rowBytes) {
    const out = new Uint8Array(height * rowBytes);
    let srcPos = offset;
    for (let y = 0; y < height; y++) {
      const filterType = data[srcPos++];
      const dstRow = y * rowBytes;
      const prevRow = (y - 1) * rowBytes;

      if (filterType === 0) {
        out.set(data.subarray(srcPos, srcPos + rowBytes), dstRow);
      } else if (filterType === 1) {
        for (let x = 0; x < rowBytes; x++) {
          const left = x >= bpp ? out[dstRow + x - bpp] : 0;
          out[dstRow + x] = (data[srcPos + x] + left) & 0xff;
        }
      } else if (filterType === 2) {
        for (let x = 0; x < rowBytes; x++) {
          const up = y > 0 ? out[prevRow + x] : 0;
          out[dstRow + x] = (data[srcPos + x] + up) & 0xff;
        }
      } else if (filterType === 3) {
        for (let x = 0; x < rowBytes; x++) {
          const left = x >= bpp ? out[dstRow + x - bpp] : 0;
          const up = y > 0 ? out[prevRow + x] : 0;
          out[dstRow + x] = (data[srcPos + x] + ((left + up) >>> 1)) & 0xff;
        }
      } else if (filterType === 4) {
        for (let x = 0; x < rowBytes; x++) {
          const left = x >= bpp ? out[dstRow + x - bpp] : 0;
          const up = y > 0 ? out[prevRow + x] : 0;
          const upLeft = y > 0 && x >= bpp ? out[prevRow + x - bpp] : 0;
          out[dstRow + x] = (data[srcPos + x] + paethPredictor(left, up, upLeft)) & 0xff;
        }
      } else {
        throw new Error("未知的 PNG 行滤波类型: " + filterType);
      }
      srcPos += rowBytes;
    }
    return { pixels: out, nextOffset: srcPos };
  }

  function expandPassToRgba(rawPixels, w, h, bitDepth, colorType, plte, trns) {
    const rgba = new Uint8Array(w * h * 4);
    const channels =
      colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
    const rowBytes = Math.ceil((w * channels * bitDepth) / 8);

    function readSample(rowOff, sampleIdx) {
      if (bitDepth === 8) return rawPixels[rowOff + sampleIdx];
      if (bitDepth === 16) return rawPixels[rowOff + sampleIdx * 2]; // MSB -> 8-bit
      const bitsPerSample = bitDepth;
      const bitPos = sampleIdx * bitsPerSample;
      const byteVal = rawPixels[rowOff + (bitPos >>> 3)];
      const shift = 8 - bitsPerSample - (bitPos & 7);
      const mask = (1 << bitsPerSample) - 1;
      const val = (byteVal >>> shift) & mask;
      if (colorType === 3) return val; // Palette index
      return Math.round((val * 255) / mask);
    }

    const trnsGray =
      colorType === 0 && trns && trns.length >= 2 ? readU16BE(trns, 0) : -1;
    const trnsRgb =
      colorType === 2 && trns && trns.length >= 6
        ? [readU16BE(trns, 0), readU16BE(trns, 2), readU16BE(trns, 4)]
        : null;

    for (let y = 0; y < h; y++) {
      const rowOff = y * rowBytes;
      for (let x = 0; x < w; x++) {
        const dst = (y * w + x) * 4;
        if (colorType === 6 && bitDepth === 8) {
          const s = rowOff + x * 4;
          rgba[dst] = rawPixels[s];
          rgba[dst + 1] = rawPixels[s + 1];
          rgba[dst + 2] = rawPixels[s + 2];
          rgba[dst + 3] = rawPixels[s + 3];
        } else if (colorType === 2 && bitDepth === 8) {
          const s = rowOff + x * 3;
          const r = rawPixels[s];
          const g = rawPixels[s + 1];
          const b = rawPixels[s + 2];
          rgba[dst] = r;
          rgba[dst + 1] = g;
          rgba[dst + 2] = b;
          rgba[dst + 3] =
            trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2] ? 0 : 255;
        } else if (colorType === 3) {
          const idx = readSample(rowOff, x);
          const pOff = idx * 3;
          rgba[dst] = plte && pOff + 2 < plte.length ? plte[pOff] : 0;
          rgba[dst + 1] = plte && pOff + 2 < plte.length ? plte[pOff + 1] : 0;
          rgba[dst + 2] = plte && pOff + 2 < plte.length ? plte[pOff + 2] : 0;
          rgba[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
        } else if (colorType === 0) {
          const g = readSample(rowOff, x);
          rgba[dst] = g;
          rgba[dst + 1] = g;
          rgba[dst + 2] = g;
          rgba[dst + 3] = trnsGray >= 0 && g === (trnsGray & 0xff) ? 0 : 255;
        } else if (colorType === 4) {
          const g = readSample(rowOff, x * 2);
          const a = readSample(rowOff, x * 2 + 1);
          rgba[dst] = g;
          rgba[dst + 1] = g;
          rgba[dst + 2] = g;
          rgba[dst + 3] = a;
        } else if (colorType === 2) {
          const r = readSample(rowOff, x * 3);
          const g = readSample(rowOff, x * 3 + 1);
          const b = readSample(rowOff, x * 3 + 2);
          rgba[dst] = r;
          rgba[dst + 1] = g;
          rgba[dst + 2] = b;
          rgba[dst + 3] = 255;
        } else if (colorType === 6) {
          rgba[dst] = readSample(rowOff, x * 4);
          rgba[dst + 1] = readSample(rowOff, x * 4 + 1);
          rgba[dst + 2] = readSample(rowOff, x * 4 + 2);
          rgba[dst + 3] = readSample(rowOff, x * 4 + 3);
        }
      }
    }
    return rgba;
  }

  function decodePngToRgba(pngBytes) {
    const pako = getPako();
    const chunks = parseChunks(pngBytes);
    let width = 0;
    let height = 0;
    let bitDepth = 8;
    let colorType = 6;
    let interlace = 0;
    let plte = null;
    let trns = null;
    const idatParts = [];

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (c.type === "IHDR") {
        width = readU32BE(c.data, 0);
        height = readU32BE(c.data, 4);
        bitDepth = c.data[8];
        colorType = c.data[9];
        interlace = c.data[12];
      } else if (c.type === "PLTE") {
        plte = c.data;
      } else if (c.type === "tRNS") {
        trns = c.data;
      } else if (c.type === "IDAT") {
        idatParts.push(c.data);
      }
    }

    if (width <= 0 || height <= 0 || idatParts.length === 0) {
      throw new Error("PNG 数据不完整，缺少 IHDR 或 IDAT");
    }

    const compressed = concatUint8Arrays(idatParts);
    const inflated = pako.inflate(compressed);

    const channels =
      colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
    const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));

    if (interlace === 0) {
      const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
      const unf = unfilterScanlines(inflated, 0, width, height, bpp, rowBytes);
      const rgba = expandPassToRgba(
        unf.pixels,
        width,
        height,
        bitDepth,
        colorType,
        plte,
        trns
      );
      return { width: width, height: height, data: rgba };
    }

    // Adam7 interlacing (interlace === 1)
    const startX = [0, 4, 0, 2, 0, 1, 0];
    const startY = [0, 0, 4, 0, 2, 0, 1];
    const stepX = [8, 8, 4, 4, 2, 2, 1];
    const stepY = [8, 8, 8, 4, 4, 2, 2];

    const fullRgba = new Uint8Array(width * height * 4);
    let offset = 0;

    for (let pass = 0; pass < 7; pass++) {
      const pw = Math.ceil((width - startX[pass]) / stepX[pass]);
      const ph = Math.ceil((height - startY[pass]) / stepY[pass]);
      if (pw <= 0 || ph <= 0) continue;

      const rowBytes = Math.ceil((pw * channels * bitDepth) / 8);
      const unf = unfilterScanlines(inflated, offset, pw, ph, bpp, rowBytes);
      offset = unf.nextOffset;
      const passRgba = expandPassToRgba(
        unf.pixels,
        pw,
        ph,
        bitDepth,
        colorType,
        plte,
        trns
      );

      for (let py = 0; py < ph; py++) {
        const dy = startY[pass] + py * stepY[pass];
        for (let px = 0; px < pw; px++) {
          const dx = startX[pass] + px * stepX[pass];
          const src = (py * pw + px) * 4;
          const dst = (dy * width + dx) * 4;
          fullRgba[dst] = passRgba[src];
          fullRgba[dst + 1] = passRgba[src + 1];
          fullRgba[dst + 2] = passRgba[src + 2];
          fullRgba[dst + 3] = passRgba[src + 3];
        }
      }
    }

    return { width: width, height: height, data: fullRgba };
  }

  NS.PngCodec = {
    PNG_SIGNATURE: PNG_SIGNATURE,
    crc32: crc32,
    readU32BE: readU32BE,
    readU16BE: readU16BE,
    writeU32BE: writeU32BE,
    writeU16BE: writeU16BE,
    asciiToBytes: asciiToBytes,
    bytesToAscii: bytesToAscii,
    concatUint8Arrays: concatUint8Arrays,
    hasPngSignature: hasPngSignature,
    makeChunk: makeChunk,
    parseChunks: parseChunks,
    encodeRgbaToPng: encodeRgbaToPng,
    compressIndexedScanlines: compressIndexedScanlines,
    encodeIndexedToPng: encodeIndexedToPng,
    decodePngToRgba: decodePngToRgba,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = NS.PngCodec;
  }
})(typeof self !== "undefined" ? self : globalThis);
