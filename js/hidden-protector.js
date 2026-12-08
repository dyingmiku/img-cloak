/* ============================================================================
 * APNG Cloak Tool v1.4 - Hidden Image Protection Pipeline (Pure JS)
 * 1:1 port of HiddenImageProtector from apng_cloak_v1.4.py:
 *   1. pHash perturbation (0.5%~1.2% asymmetric crop + Lanczos-3 restore + ±1%~2% gamma/contrast)
 *   2. YCbCr chroma adversarial noise (OFF / LIGHT / MEDIUM / STRONG, Alpha protected)
 *   3. Random micro-pixel RGB ±1 hash perturbation (48~96 opaque pixels, 0->+1, 255->-1)
 * Pure JS SHA-256 + crypto.getRandomValues -> 100% works on file://, Workers, and Node.
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = (root.APNGCloak = root.APNGCloak || {});

  const NoiseLevel = {
    OFF: "off",
    LIGHT: "light",
    MEDIUM: "medium",
    STRONG: "strong",
  };

  // Matches apng_cloak_v1.4.py _NOISE_PROFILES:
  // (ySigma, cCheckerAmp, cGaussSigma, cMaxDelta)
  const NOISE_PROFILES = {
    off: [0.0, 0.0, 0.0, 0.0],
    light: [0.0, 1.5, 1.2, 4.0],
    medium: [0.35, 3.0, 2.4, 7.0],
    strong: [0.75, 5.0, 4.0, 12.0],
  };

  // ---- Pure JS SHA-256 (FIPS 180-4, zero dependency on crypto.subtle / secureContext) ----
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function utf8Encode(str) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(str);
    }
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) {
        bytes.push(c);
      } else if (c < 0x800) {
        bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else {
        bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(bytes);
  }

  function sha256Bytes(inputBytes) {
    const len = inputBytes.length;
    const bitLenHi = Math.floor((len * 8) / 0x100000000);
    const bitLenLo = (len * 8) >>> 0;
    const paddedLen = ((len + 9 + 63) & ~63);
    const msg = new Uint8Array(paddedLen);
    msg.set(inputBytes);
    msg[len] = 0x80;
    const dv = new DataView(msg.buffer);
    dv.setUint32(paddedLen - 8, bitLenHi, false);
    dv.setUint32(paddedLen - 4, bitLenLo, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    const w = new Uint32Array(64);
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = dv.getUint32(off + i * 4, false);
      }
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const y = w[i - 2];
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }

      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      let f = h5;
      let g = h6;
      let h = h7;

      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;

        h = g;
        g = f;
        f = e;
        e = (d + temp1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) >>> 0;
      }

      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
      h5 = (h5 + f) >>> 0;
      h6 = (h6 + g) >>> 0;
      h7 = (h7 + h) >>> 0;
    }

    const out = new Uint8Array(32);
    const odv = new DataView(out.buffer);
    odv.setUint32(0, h0, false);
    odv.setUint32(4, h1, false);
    odv.setUint32(8, h2, false);
    odv.setUint32(12, h3, false);
    odv.setUint32(16, h4, false);
    odv.setUint32(20, h5, false);
    odv.setUint32(24, h6, false);
    odv.setUint32(28, h7, false);
    return out;
  }

  function getOsRandomBytes(length) {
    const out = new Uint8Array(length);
    const cryptoObj =
      typeof crypto !== "undefined" && crypto.getRandomValues
        ? crypto
        : root.crypto && root.crypto.getRandomValues
        ? root.crypto
        : null;
    if (cryptoObj) {
      // crypto.getRandomValues has a 65536-byte per-call quota
      for (let off = 0; off < length; off += 65536) {
        const slice = out.subarray(off, Math.min(off + 65536, length));
        cryptoObj.getRandomValues(slice);
      }
      return out;
    }
    // Node.js fallback
    if (typeof require === "function") {
      try {
        const nodeCrypto = require("crypto");
        return new Uint8Array(nodeCrypto.randomBytes(length));
      } catch (_e) {
        // fall through
      }
    }
    for (let i = 0; i < length; i++) {
      out[i] = (Math.random() * 256) | 0;
    }
    return out;
  }

  // ---- SFC32 PRNG (128-bit state, fast, high quality, deterministic from seed) ----
  function createRng(seedText, batchIndex, itemSalt) {
    const cleaned = (seedText || "").trim();
    const bIdx = batchIndex || 0;
    const salt = itemSalt || "";

    let seedBytes;
    if (!cleaned) {
      seedBytes = getOsRandomBytes(16);
    } else {
      const material =
        bIdx === 0 && !salt
          ? cleaned
          : cleaned + "::batch=" + bIdx + "::item=" + salt;
      seedBytes = sha256Bytes(utf8Encode(material)).subarray(0, 16);
    }

    const dv = new DataView(seedBytes.buffer, seedBytes.byteOffset, 16);
    let a = dv.getUint32(0, false);
    let b = dv.getUint32(4, false);
    let c = dv.getUint32(8, false);
    let d = dv.getUint32(12, false);

    function nextU32() {
      a >>>= 0;
      b >>>= 0;
      c >>>= 0;
      d >>>= 0;
      let t = (a + b) | 0;
      a = b ^ (b >>> 9);
      b = (c + (c << 3)) | 0;
      c = (c << 21) | (c >>> 11);
      d = (d + 1) | 0;
      t = (t + d) | 0;
      c = (c + t) | 0;
      return t >>> 0;
    }

    // Warm up 15 rounds
    for (let i = 0; i < 15; i++) nextU32();

    let hasSpareGauss = false;
    let spareGauss = 0;

    return {
      isDeterministic: Boolean(cleaned),
      nextU32: nextU32,
      nextFloat: function () {
        return nextU32() / 4294967296.0;
      },
      uniform: function (lo, hi) {
        return lo + (hi - lo) * (nextU32() / 4294967296.0);
      },
      // Inclusive [lo, hi]
      intRange: function (lo, hi) {
        const span = hi - lo + 1;
        return lo + (nextU32() % span);
      },
      nextSign: function () {
        return (nextU32() & 1) === 0 ? -1 : 1;
      },
      nextGaussian: function (sigma) {
        if (sigma <= 0) return 0;
        if (hasSpareGauss) {
          hasSpareGauss = false;
          return spareGauss * sigma;
        }
        let u = 0;
        let v = 0;
        while (u <= 1e-12) u = nextU32() / 4294967296.0;
        v = nextU32() / 4294967296.0;
        const mag = Math.sqrt(-2.0 * Math.log(u));
        const angle = 2.0 * Math.PI * v;
        spareGauss = mag * Math.sin(angle);
        hasSpareGauss = true;
        return mag * Math.cos(angle) * sigma;
      },
      nextBytes: function (length) {
        const out = new Uint8Array(length);
        let i = 0;
        while (i + 4 <= length) {
          const val = nextU32();
          out[i++] = (val >>> 24) & 0xff;
          out[i++] = (val >>> 16) & 0xff;
          out[i++] = (val >>> 8) & 0xff;
          out[i++] = val & 0xff;
        }
        if (i < length) {
          let val = nextU32();
          while (i < length) {
            out[i++] = (val >>> 24) & 0xff;
            val <<= 8;
          }
        }
        return out;
      },
    };
  }

  // ---- Pure JS Separable Lanczos-3 Resampler (matches Pillow Image.Resampling.LANCZOS) ----
  function lanczos3Kernel(x) {
    const ax = Math.abs(x);
    if (ax < 1e-7) return 1.0;
    if (ax >= 3.0) return 0.0;
    const pix = Math.PI * ax;
    return (3.0 * Math.sin(pix) * Math.sin(pix / 3.0)) / (pix * pix);
  }

  function buildResampleWeights(srcLen, dstLen) {
    const scale = srcLen / dstLen;
    const filterScale = scale > 1.0 ? scale : 1.0;
    const radius = 3.0 * filterScale;
    const maxTaps = Math.ceil(radius * 2) + 2;

    const starts = new Int32Array(dstLen);
    const counts = new Int32Array(dstLen);
    const weights = new Float32Array(dstLen * maxTaps);

    for (let dst = 0; dst < dstLen; dst++) {
      const center = (dst + 0.5) * scale - 0.5;
      const left = Math.max(0, Math.floor(center - radius));
      const right = Math.min(srcLen - 1, Math.ceil(center + radius));
      starts[dst] = left;
      const count = right - left + 1;
      counts[dst] = count;

      let sum = 0.0;
      const base = dst * maxTaps;
      for (let k = 0; k < count; k++) {
        const w = lanczos3Kernel((left + k - center) / filterScale);
        weights[base + k] = w;
        sum += w;
      }
      if (sum !== 0.0) {
        const inv = 1.0 / sum;
        for (let k = 0; k < count; k++) {
          weights[base + k] *= inv;
        }
      }
    }

    return { starts: starts, counts: counts, weights: weights, maxTaps: maxTaps };
  }

  function cropAndResizeLanczosRgba(srcRgba, srcW, srcH, cropL, cropT, cropW, cropH, dstW, dstH) {
    // Pass 1: horizontal resample cropW -> dstW (keeping cropH rows)
    const hW = buildResampleWeights(cropW, dstW);
    const temp = new Float32Array(cropH * dstW * 4);

    for (let y = 0; y < cropH; y++) {
      const srcRowOff = (cropT + y) * srcW * 4;
      const dstRowOff = y * dstW * 4;
      for (let dx = 0; dx < dstW; dx++) {
        const s0 = hW.starts[dx];
        const cnt = hW.counts[dx];
        const wBase = dx * hW.maxTaps;
        let r = 0, g = 0, b = 0, a = 0;
        for (let k = 0; k < cnt; k++) {
          const wt = hW.weights[wBase + k];
          const pOff = srcRowOff + (cropL + s0 + k) * 4;
          r += srcRgba[pOff] * wt;
          g += srcRgba[pOff + 1] * wt;
          b += srcRgba[pOff + 2] * wt;
          a += srcRgba[pOff + 3] * wt;
        }
        const dOff = dstRowOff + dx * 4;
        temp[dOff] = r;
        temp[dOff + 1] = g;
        temp[dOff + 2] = b;
        temp[dOff + 3] = a;
      }
    }

    // Pass 2: vertical resample cropH -> dstH
    const vW = buildResampleWeights(cropH, dstH);
    const out = new Uint8Array(dstW * dstH * 4);

    for (let dy = 0; dy < dstH; dy++) {
      const s0 = vW.starts[dy];
      const cnt = vW.counts[dy];
      const wBase = dy * vW.maxTaps;
      const dstRowOff = dy * dstW * 4;

      for (let dx = 0; dx < dstW; dx++) {
        let r = 0, g = 0, b = 0, a = 0;
        for (let k = 0; k < cnt; k++) {
          const wt = vW.weights[wBase + k];
          const tOff = ((s0 + k) * dstW + dx) * 4;
          r += temp[tOff] * wt;
          g += temp[tOff + 1] * wt;
          b += temp[tOff + 2] * wt;
          a += temp[tOff + 3] * wt;
        }
        const dOff = dstRowOff + dx * 4;
        out[dOff] = r <= 0 ? 0 : r >= 255 ? 255 : Math.round(r);
        out[dOff + 1] = g <= 0 ? 0 : g >= 255 ? 255 : Math.round(g);
        out[dOff + 2] = b <= 0 ? 0 : b >= 255 ? 255 : Math.round(b);
        out[dOff + 3] = a <= 0 ? 0 : a >= 255 ? 255 : Math.round(a);
      }
    }

    return out;
  }

  // ---- Step 1: pHash Perturbation ----
  function applyPhashPerturbation(rgba, width, height, rng) {
    let cur = rgba;

    if (width >= 32 && height >= 32) {
      const ratioX = rng.uniform(0.005, 0.012);
      const ratioY = rng.uniform(0.005, 0.012);
      const cropXTotal = Math.min(Math.max(2, Math.round(width * ratioX)), Math.max(2, Math.floor(width / 10)));
      const cropYTotal = Math.min(Math.max(2, Math.round(height * ratioY)), Math.max(2, Math.floor(height / 10)));

      const left = rng.intRange(0, cropXTotal);
      const right = width - (cropXTotal - left);
      const top = rng.intRange(0, cropYTotal);
      const bottom = height - (cropYTotal - top);

      if (right - left >= 16 && bottom - top >= 16) {
        cur = cropAndResizeLanczosRgba(
          cur,
          width,
          height,
          left,
          top,
          right - left,
          bottom - top,
          width,
          height
        );
      }
    }

    // Subtle global gamma & contrast (±1% ~ ±2%), Alpha untouched
    const gamma = 1.0 + rng.nextSign() * rng.uniform(0.01, 0.02);
    const contrast = 1.0 + rng.nextSign() * rng.uniform(0.01, 0.02);

    // Precompute 256-entry LUT for ultra-fast exact float32 mapping
    const lut = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      const f = Math.pow(i / 255.0, gamma);
      const v = ((f - 0.5) * contrast + 0.5) * 255.0;
      lut[i] = v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
    }

    const out = cur === rgba ? new Uint8Array(rgba.length) : cur;
    for (let i = 0; i < cur.length; i += 4) {
      out[i] = lut[cur[i]];
      out[i + 1] = lut[cur[i + 1]];
      out[i + 2] = lut[cur[i + 2]];
      out[i + 3] = cur[i + 3];
    }
    return out;
  }

  // ---- Step 2: YCbCr Chroma Adversarial Noise (Alpha protected) ----
  function applyYcbcrAdversarialNoise(rgba, width, height, level, rng) {
    if (!level || level === NoiseLevel.OFF) {
      return rgba;
    }
    const profile = NOISE_PROFILES[level] || NOISE_PROFILES.light;
    const ySigma = profile[0];
    const cCheckerAmp = profile[1];
    const cGaussSigma = profile[2];
    const cMaxDelta = profile[3];

    const out = new Uint8Array(rgba.length);
    const phaseCb = rng.nextSign();
    const phaseCr = rng.nextSign();

    for (let y = 0; y < height; y++) {
      const rowBase = y * width * 4;
      for (let x = 0; x < width; x++) {
        const idx = rowBase + x * 4;
        const r = rgba[idx];
        const g = rgba[idx + 1];
        const b = rgba[idx + 2];
        const a = rgba[idx + 3];

        // BT.601 full-range RGB -> YCbCr (matches Pillow)
        let Y = 0.299 * r + 0.587 * g + 0.114 * b;
        let Cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b;
        let Cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b;

        const checker = (((y + x) & 1) * 2 - 1);

        if (ySigma > 0.0) {
          let dy = rng.nextGaussian(ySigma);
          if (dy < -2.0) dy = -2.0;
          else if (dy > 2.0) dy = 2.0;
          Y += dy;
        }

        let dCb = phaseCb * cCheckerAmp * checker + rng.nextGaussian(cGaussSigma);
        if (dCb < -cMaxDelta) dCb = -cMaxDelta;
        else if (dCb > cMaxDelta) dCb = cMaxDelta;
        Cb += dCb;

        let dCr = phaseCr * cCheckerAmp * checker + rng.nextGaussian(cGaussSigma);
        if (dCr < -cMaxDelta) dCr = -cMaxDelta;
        else if (dCr > cMaxDelta) dCr = cMaxDelta;
        Cr += dCr;

        // Quantize & clip YCbCr to 0..255 just like Pillow uint8 YCbCr
        const Yu = Y <= 0 ? 0 : Y >= 255 ? 255 : Math.round(Y);
        const Cbu = Cb <= 0 ? 0 : Cb >= 255 ? 255 : Math.round(Cb);
        const Cru = Cr <= 0 ? 0 : Cr >= 255 ? 255 : Math.round(Cr);

        // Inverse BT.601 YCbCr -> RGB
        const cbShift = Cbu - 128.0;
        const crShift = Cru - 128.0;
        const nr = Yu + 1.402 * crShift;
        const ng = Yu - 0.344136 * cbShift - 0.714136 * crShift;
        const nb = Yu + 1.772 * cbShift;

        out[idx] = nr <= 0 ? 0 : nr >= 255 ? 255 : Math.round(nr);
        out[idx + 1] = ng <= 0 ? 0 : ng >= 255 ? 255 : Math.round(ng);
        out[idx + 2] = nb <= 0 ? 0 : nb >= 255 ? 255 : Math.round(nb);
        out[idx + 3] = a; // Alpha strictly preserved
      }
    }
    return out;
  }

  // ---- Step 3: Random Micro-Pixel Hash Perturbation (48~96 opaque pixels, RGB ±1) ----
  function applyMicroPixelHashPerturbation(rgba, width, height, rng, minPixels, maxPixels) {
    const minP = minPixels === undefined ? 48 : minPixels;
    const maxP = maxPixels === undefined ? 96 : maxPixels;
    const out = new Uint8Array(rgba);
    const totalPixels = width * height;

    // Collect candidate pixel indices (prefer alpha === 255)
    let candidates = [];
    for (let p = 0; p < totalPixels; p++) {
      if (out[p * 4 + 3] === 255) candidates.push(p);
    }
    if (candidates.length === 0) {
      for (let p = 0; p < totalPixels; p++) {
        if (out[p * 4 + 3] > 0) candidates.push(p);
      }
    }
    if (candidates.length === 0) {
      for (let p = 0; p < totalPixels; p++) candidates.push(p);
    }
    if (candidates.length === 0) return out;

    const count = Math.min(rng.intRange(minP, maxP), candidates.length);
    const n = candidates.length;

    // Partial Fisher-Yates for exact sampling without replacement
    for (let i = 0; i < count; i++) {
      const j = rng.intRange(i, n - 1);
      const picked = candidates[j];
      candidates[j] = candidates[i];
      candidates[i] = picked;

      const base = picked * 4;
      for (let c = 0; c < 3; c++) {
        const v = out[base + c];
        if (v === 0) {
          out[base + c] = 1;
        } else if (v === 255) {
          out[base + c] = 254;
        } else {
          out[base + c] = v + rng.nextSign();
        }
      }
    }

    return out;
  }

  function protectHiddenRgba(rgba, width, height, options, rng) {
    const opts = options || {};
    const noiseLevel = opts.noiseLevel || NoiseLevel.LIGHT;
    const enablePhash = opts.enablePhashPerturb !== undefined ? Boolean(opts.enablePhashPerturb) : true;
    const enableHash = opts.enableHashPerturb !== undefined ? Boolean(opts.enableHashPerturb) : true;

    let work = rgba;
    if (enablePhash) {
      work = applyPhashPerturbation(work, width, height, rng);
    }
    if (noiseLevel !== NoiseLevel.OFF) {
      work = applyYcbcrAdversarialNoise(work, width, height, noiseLevel, rng);
    }
    if (enableHash) {
      work = applyMicroPixelHashPerturbation(work, width, height, rng, 48, 96);
    }
    return work;
  }

  NS.HiddenProtector = {
    NoiseLevel: NoiseLevel,
    sha256Bytes: sha256Bytes,
    getOsRandomBytes: getOsRandomBytes,
    createRng: createRng,
    applyPhashPerturbation: applyPhashPerturbation,
    applyYcbcrAdversarialNoise: applyYcbcrAdversarialNoise,
    applyMicroPixelHashPerturbation: applyMicroPixelHashPerturbation,
    protectHiddenRgba: protectHiddenRgba,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = NS.HiddenProtector;
  }
})(typeof self !== "undefined" ? self : globalThis);
