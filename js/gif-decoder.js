/* ============================================================================
 * APNG Cloak Tool v2.6 - Pure JS Offline GIF87a/89a Decoder
 * 零外部依赖、零 ES module，100% 兼容 file:// 与单文件离线 HTML
 * 支持：LZW 解压、全局/局部调色板、透明色索引、交错扫描（Interlace）、
 *       完整 4 种帧处置方式（Disposal 0/1/2/3）与原始帧延迟还原。
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = (root.APNGCloak = root.APNGCloak || {});

  function hasGifSignature(bytes) {
    if (!bytes || bytes.length < 13) return false;
    // "GIF87a" or "GIF89a"
    return (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    );
  }

  function readU16LE(bytes, off) {
    return bytes[off] | (bytes[off + 1] << 8);
  }

  function skipSubBlocks(bytes, pos) {
    const len = bytes.length;
    while (pos < len) {
      const blockSize = bytes[pos++];
      if (blockSize === 0) break;
      pos += blockSize;
    }
    return pos;
  }

  function readSubBlocks(bytes, startPos) {
    const len = bytes.length;
    let pos = startPos;
    let total = 0;
    while (pos < len) {
      const sz = bytes[pos++];
      if (sz === 0) break;
      const avail = Math.min(sz, len - pos);
      total += avail;
      pos += sz;
    }
    const out = new Uint8Array(total);
    pos = startPos;
    let outOff = 0;
    while (pos < len) {
      const sz = bytes[pos++];
      if (sz === 0) break;
      const avail = Math.min(sz, len - pos);
      out.set(bytes.subarray(pos, pos + avail), outOff);
      outOff += avail;
      pos += sz;
    }
    return { data: out, nextPos: pos };
  }

  /**
   * 标准 GIF 变长 LZW 解码器（最高 12-bit 码字，含 Clear / EOI / 栈溢出容错）
   */
  function lzwDecode(minCodeSize, compressed, pixelCount) {
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;

    const prefix = new Int32Array(4096);
    const suffix = new Uint8Array(4096);
    const pixelStack = new Uint8Array(4097);
    const out = new Uint8Array(pixelCount);

    let codeSize = minCodeSize + 1;
    let codeMask = (1 << codeSize) - 1;
    let available = clearCode + 2;
    let oldCode = -1;
    let first = 0;

    for (let i = 0; i < clearCode; i++) {
      prefix[i] = 0;
      suffix[i] = i;
    }

    let datum = 0;
    let bits = 0;
    let bytePos = 0;
    const dataLen = compressed.length;
    let outPos = 0;
    let top = 0;

    while (outPos < pixelCount) {
      if (top === 0) {
        while (bits < codeSize) {
          if (bytePos >= dataLen) {
            return out;
          }
          datum |= compressed[bytePos++] << bits;
          bits += 8;
        }
        let code = datum & codeMask;
        datum >>>= codeSize;
        bits -= codeSize;

        if (code === eoiCode) {
          break;
        }
        if (code === clearCode) {
          codeSize = minCodeSize + 1;
          codeMask = (1 << codeSize) - 1;
          available = clearCode + 2;
          oldCode = -1;
          continue;
        }
        if (oldCode === -1) {
          if (code < clearCode) {
            pixelStack[top++] = suffix[code];
            oldCode = code;
            first = code;
          }
          continue;
        }

        const inCode = code;
        if (code >= available) {
          if (code > available) {
            break;
          }
          pixelStack[top++] = first;
          code = oldCode;
        }

        let guard = 0;
        while (code >= clearCode && guard < 4096) {
          pixelStack[top++] = suffix[code];
          code = prefix[code];
          guard++;
        }
        first = suffix[code] & 0xff;
        pixelStack[top++] = first;

        if (available < 4096) {
          prefix[available] = oldCode;
          suffix[available] = first;
          available++;
          if ((available & codeMask) === 0 && available < 4096) {
            codeSize++;
            codeMask = (1 << codeSize) - 1;
          }
        }
        oldCode = inCode;
      }

      if (top > 0) {
        out[outPos++] = pixelStack[--top];
      }
    }

    return out;
  }

  function deinterlaceRows(indices, width, height) {
    const out = new Uint8Array(width * height);
    const passes = [
      { start: 0, step: 8 },
      { start: 4, step: 8 },
      { start: 2, step: 4 },
      { start: 1, step: 2 },
    ];
    let srcRow = 0;
    for (let p = 0; p < passes.length; p++) {
      for (let y = passes[p].start; y < height; y += passes[p].step) {
        if (srcRow >= height) break;
        const srcStart = srcRow * width;
        out.set(indices.subarray(srcStart, srcStart + width), y * width);
        srcRow++;
      }
    }
    return out;
  }

  /**
   * 极速扫描 GIF 帧数量（不执行 LZW 解压），判断是否为多帧动图。
   */
  function inspectGif(bytes) {
    if (!hasGifSignature(bytes)) {
      return { isGif: false, isAnimated: false, width: 0, height: 0, frameCount: 0 };
    }
    const width = readU16LE(bytes, 6);
    const height = readU16LE(bytes, 8);
    const packed = bytes[10];
    let pos = 13;
    if (packed & 0x80) {
      const gctSize = 3 * (1 << ((packed & 0x07) + 1));
      pos += gctSize;
    }

    let frameCount = 0;
    const len = bytes.length;
    while (pos < len) {
      const sentinel = bytes[pos++];
      if (sentinel === 0x3b) {
        break;
      } else if (sentinel === 0x21) {
        if (pos >= len) break;
        pos++; // label
        pos = skipSubBlocks(bytes, pos);
      } else if (sentinel === 0x2c) {
        if (pos + 9 > len) break;
        const imgPacked = bytes[pos + 8];
        pos += 9;
        if (imgPacked & 0x80) {
          pos += 3 * (1 << ((imgPacked & 0x07) + 1));
        }
        if (pos >= len) break;
        pos++; // LZW min code size
        pos = skipSubBlocks(bytes, pos);
        frameCount++;
      } else {
        break;
      }
    }

    return {
      isGif: true,
      isAnimated: frameCount >= 2,
      width: width,
      height: height,
      frameCount: frameCount,
    };
  }

  /**
   * 完整解码 GIF 全部帧，返回合成后的逐帧全尺寸 RGBA 与帧延迟（ms）。
   */
  function decodeGifFrames(bytes) {
    if (!hasGifSignature(bytes)) {
      throw new Error("不是合法的 GIF 文件");
    }

    const screenW = readU16LE(bytes, 6);
    const screenH = readU16LE(bytes, 8);
    if (!screenW || !screenH) {
      throw new Error("GIF 尺寸无效");
    }

    const packed = bytes[10];
    let pos = 13;
    let globalPalette = null;
    if (packed & 0x80) {
      const gctCount = 1 << ((packed & 0x07) + 1);
      const gctBytes = gctCount * 3;
      if (pos + gctBytes > bytes.length) {
        throw new Error("GIF 全局调色板损坏");
      }
      globalPalette = bytes.subarray(pos, pos + gctBytes);
      pos += gctBytes;
    }

    const canvas = new Uint8Array(screenW * screenH * 4);
    const frames = [];

    // 当前 Graphic Control Extension 状态
    let gceDisposal = 0;
    let gceHasTrans = false;
    let gceTransIndex = -1;
    let gceDelayMs = 100;

    const len = bytes.length;
    while (pos < len) {
      const sentinel = bytes[pos++];
      if (sentinel === 0x3b) {
        break;
      } else if (sentinel === 0x21) {
        if (pos >= len) break;
        const label = bytes[pos++];
        if (label === 0xf9 && pos + 5 <= len) {
          const blockSize = bytes[pos++];
          if (blockSize >= 4 && pos + blockSize <= len) {
            const gcePacked = bytes[pos];
            gceDisposal = (gcePacked >> 2) & 0x07;
            gceHasTrans = (gcePacked & 0x01) !== 0;
            const delayCs = readU16LE(bytes, pos + 1);
            // 浏览器规范：delay <= 1cs (10ms) 时默认回退 100ms，其余按 delayCs * 10ms
            gceDelayMs = delayCs <= 1 ? 100 : delayCs * 10;
            gceTransIndex = bytes[pos + 3];
          }
          pos += blockSize;
          if (pos < len && bytes[pos] === 0) pos++;
        } else {
          pos = skipSubBlocks(bytes, pos);
        }
      } else if (sentinel === 0x2c) {
        if (pos + 9 > len) break;
        const left = readU16LE(bytes, pos);
        const top = readU16LE(bytes, pos + 2);
        const fw = readU16LE(bytes, pos + 4);
        const fh = readU16LE(bytes, pos + 6);
        const imgPacked = bytes[pos + 8];
        pos += 9;

        const hasLct = (imgPacked & 0x80) !== 0;
        const interlaced = (imgPacked & 0x40) !== 0;
        let palette = globalPalette;
        if (hasLct) {
          const lctCount = 1 << ((imgPacked & 0x07) + 1);
          const lctBytes = lctCount * 3;
          if (pos + lctBytes > len) break;
          palette = bytes.subarray(pos, pos + lctBytes);
          pos += lctBytes;
        }

        if (pos >= len) break;
        const minCodeSize = bytes[pos++];
        const blocks = readSubBlocks(bytes, pos);
        pos = blocks.nextPos;

        if (!palette || fw <= 0 || fh <= 0 || minCodeSize < 2 || minCodeSize > 8) {
          gceDisposal = 0;
          gceHasTrans = false;
          gceTransIndex = -1;
          gceDelayMs = 100;
          continue;
        }

        const prevSnapshot = gceDisposal === 3 ? new Uint8Array(canvas) : null;

        let indices = lzwDecode(minCodeSize, blocks.data, fw * fh);
        if (interlaced) {
          indices = deinterlaceRows(indices, fw, fh);
        }

        const palMax = Math.floor(palette.length / 3);
        for (let y = 0; y < fh; y++) {
          const dy = top + y;
          if (dy < 0 || dy >= screenH) continue;
          for (let x = 0; x < fw; x++) {
            const dx = left + x;
            if (dx < 0 || dx >= screenW) continue;
            const colorIdx = indices[y * fw + x];
            if (gceHasTrans && colorIdx === gceTransIndex) continue;
            if (colorIdx >= palMax) continue;
            const pOff = colorIdx * 3;
            const dOff = (dy * screenW + dx) * 4;
            canvas[dOff] = palette[pOff];
            canvas[dOff + 1] = palette[pOff + 1];
            canvas[dOff + 2] = palette[pOff + 2];
            canvas[dOff + 3] = 255;
          }
        }

        frames.push({
          rgba: new Uint8Array(canvas),
          delayMs: gceDelayMs,
        });

        // 帧后处置
        if (gceDisposal === 2) {
          for (let y = 0; y < fh; y++) {
            const dy = top + y;
            if (dy < 0 || dy >= screenH) continue;
            for (let x = 0; x < fw; x++) {
              const dx = left + x;
              if (dx < 0 || dx >= screenW) continue;
              const dOff = (dy * screenW + dx) * 4;
              canvas[dOff] = 0;
              canvas[dOff + 1] = 0;
              canvas[dOff + 2] = 0;
              canvas[dOff + 3] = 0;
            }
          }
        } else if (gceDisposal === 3 && prevSnapshot) {
          canvas.set(prevSnapshot);
        }

        // 重置 GCE，准备下一帧
        gceDisposal = 0;
        gceHasTrans = false;
        gceTransIndex = -1;
        gceDelayMs = 100;
      } else {
        break;
      }
    }

    if (frames.length === 0) {
      throw new Error("GIF 中未解析到有效图像帧");
    }

    return {
      width: screenW,
      height: screenH,
      frames: frames,
    };
  }

  NS.GifDecoder = {
    hasGifSignature: hasGifSignature,
    inspectGif: inspectGif,
    decodeGifFrames: decodeGifFrames,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = NS.GifDecoder;
  }
})(typeof self !== "undefined" ? self : globalThis);
