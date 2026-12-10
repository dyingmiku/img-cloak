/* ============================================================================
 * APNG 伪装与去伪装工具 v2.6.4 - 前端交互与工作流控制器
 * 特点：
 *   - 传统 IIFE 封装（无 ES module，file:// 双击零报错）
 *   - 支持常规静态伪装、2 帧自定义时长限时闪照、GIF / APNG 动图 & MP4 短视频抽帧动态里层
 *   - Blob Web Worker（单文件版与 https 版自动启用）+ 失败平滑降级为主线程异步分片
 *   - 全局防误拖跳转、webkitGetAsEntry 循环读取完整文件夹、file input 自动重置
 *   - File System Access API 安全上下文检测 + AbortError 静默 + 无覆盖写入 + ZIP 降级下载
 *   - 左右面板独立 isBusy 锁、严格 URL.revokeObjectURL 内存回收、无损 Uint8Array 直接下载
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = root.APNGCloak;
  const PngCodec = NS.PngCodec;
  const ApngEngine = NS.ApngEngine;
  const GifDecoder = NS.GifDecoder;

  // ==========================================================================
  // 1. 工具函数：UI 让帧、Blob 下载、文件解码、尺寸对齐、文件夹遍历
  // ==========================================================================

  function yieldToUI() {
    return new Promise(function (resolve) {
      setTimeout(resolve, 0);
    });
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 3000);
  }

  function triggerBytesDownload(uint8Bytes, filename, mimeType) {
    const blob = new Blob([uint8Bytes], { type: mimeType || "image/png" });
    triggerBlobDownload(blob, filename);
  }

  function formatKB(byteLen) {
    if (byteLen >= 1024 * 1024) {
      return (byteLen / (1024 * 1024)).toFixed(2) + " MB";
    }
    return (byteLen / 1024).toFixed(1) + " KB";
  }

  const ANIM_SIZE_WARNING_BYTES = 15 * 1024 * 1024;
  const VIDEO_UNSUPPORTED_CODEC_MSG =
    "当前浏览器不支持该视频编码，请转为 H.264 MP4 后重试";

  /**
   * 兼容桌面端扩展名与移动端相册（部分移动端图片文件名无扩展名但具备 image/* MIME 类型）。
   */
  function isSupportedImageFile(file) {
    if (!file) return false;
    if (ApngEngine.isSupportedImageName(file.name)) return true;
    if (file.type && file.type.toLowerCase().indexOf("image/") === 0) return true;
    return false;
  }

  const SUPPORTED_VIDEO_EXTS = [".mp4", ".mov", ".webm", ".m4v", ".mkv", ".avi", ".ogv"];

  function isSupportedVideoFile(file) {
    if (!file) return false;
    const lower = String(file.name || "").toLowerCase();
    for (let i = 0; i < SUPPORTED_VIDEO_EXTS.length; i++) {
      if (lower.endsWith(SUPPORTED_VIDEO_EXTS[i])) return true;
    }
    const t = String(file.type || "").toLowerCase();
    return t.indexOf("video/") === 0;
  }

  function isSupportedHiddenFile(file) {
    return isSupportedImageFile(file) || isSupportedVideoFile(file);
  }

  function computeScaledDims(w, h, maxEdge) {
    const limit = Math.round(Number(maxEdge) || 0);
    if (limit <= 0 || Math.max(w, h) <= limit) {
      return { width: w, height: h };
    }
    const scale = limit / Math.max(w, h);
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
    };
  }

  function scaleRgbaToSize(rgba, srcW, srcH, dstW, dstH) {
    if (srcW === dstW && srcH === dstH) {
      return new Uint8Array(rgba);
    }
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = srcW;
    srcCanvas.height = srcH;
    const srcCtx = srcCanvas.getContext("2d");
    srcCtx.putImageData(
      new ImageData(
        new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength),
        srcW,
        srcH
      ),
      0,
      0
    );
    const dstCanvas = document.createElement("canvas");
    dstCanvas.width = dstW;
    dstCanvas.height = dstH;
    const dstCtx = dstCanvas.getContext("2d", { willReadFrequently: true });
    dstCtx.imageSmoothingEnabled = true;
    dstCtx.imageSmoothingQuality = "high";
    dstCtx.clearRect(0, 0, dstW, dstH);
    dstCtx.drawImage(srcCanvas, 0, 0, srcW, srcH, 0, 0, dstW, dstH);
    const out = dstCtx.getImageData(0, 0, dstW, dstH);
    return new Uint8Array(out.data.buffer);
  }

  /**
   * 按最大帧率抽稀动画帧：跳过多余帧时将其停留时长累加至保留帧，保证播放总速度不变。
   */
  function decimateFramesByMaxFps(frames, maxFps) {
    if (!frames || frames.length <= 1) {
      return (frames || []).map(function (f) {
        return { rgba: f.rgba, delayMs: Math.max(10, Math.round(f.delayMs || 100)) };
      });
    }
    const fps = Number(maxFps) || 0;
    if (fps <= 0) {
      return frames.map(function (f) {
        return { rgba: f.rgba, delayMs: Math.max(10, Math.round(f.delayMs || 100)) };
      });
    }
    const minIntervalMs = 1000 / fps;
    const kept = [
      { rgba: frames[0].rgba, delayMs: Math.max(10, Math.round(frames[0].delayMs || 100)) },
    ];
    let accSinceKept = kept[0].delayMs;

    for (let i = 1; i < frames.length; i++) {
      const curDelay = Math.max(10, Math.round(frames[i].delayMs || 100));
      if (accSinceKept >= minIntervalMs - 1) {
        kept.push({ rgba: frames[i].rgba, delayMs: curDelay });
        accSinceKept = curDelay;
      } else {
        kept[kept.length - 1].delayMs = Math.min(65535, kept[kept.length - 1].delayMs + curDelay);
        accSinceKept += curDelay;
      }
    }
    return kept;
  }

  function createOffscreenVideoElement(url) {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    video.preload = "auto";
    video.src = url;
    return video;
  }

  function waitForVideoEvent(video, eventName, timeoutMs) {
    return new Promise(function (resolve, reject) {
      let settled = false;
      const tid = setTimeout(function () {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(VIDEO_UNSUPPORTED_CODEC_MSG));
      }, timeoutMs || 8000);

      function onOk() {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }
      function onErr() {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(VIDEO_UNSUPPORTED_CODEC_MSG));
      }
      function cleanup() {
        clearTimeout(tid);
        video.removeEventListener(eventName, onOk);
        video.removeEventListener("error", onErr);
      }
      video.addEventListener(eventName, onOk);
      video.addEventListener("error", onErr);
    });
  }

  async function seekVideoAndCapture(video, targetTimeSec, canvas, ctx, w, h) {
    const clampedTime = Math.max(
      0,
      Math.min(targetTimeSec, Math.max(0, (video.duration || 0) - 0.02))
    );
    if (Math.abs((video.currentTime || 0) - clampedTime) > 0.004 || video.readyState < 2) {
      const seekPromise = waitForVideoEvent(video, "seeked", 6000);
      video.currentTime = clampedTime;
      await seekPromise;
    }
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(video, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return new Uint8Array(imgData.data.buffer);
  }

  async function probeVideoAndExtractFrame(file, startSec) {
    const url = URL.createObjectURL(file);
    const video = createOffscreenVideoElement(url);
    try {
      const metaPromise = waitForVideoEvent(video, "loadeddata", 8000);
      video.load();
      await metaPromise;

      const vw = video.videoWidth || 0;
      const vh = video.videoHeight || 0;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      if (!vw || !vh || dur <= 0) {
        throw new Error(VIDEO_UNSUPPORTED_CODEC_MSG);
      }

      const canvas = document.createElement("canvas");
      canvas.width = vw;
      canvas.height = vh;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const firstRgba = await seekVideoAndCapture(video, Number(startSec) || 0, canvas, ctx, vw, vh);
      const previewBlob = await new Promise(function (resolve) {
        canvas.toBlob(function (b) {
          resolve(b || new Blob([PngCodec.encodeRgbaToPng(firstRgba, vw, vh)], { type: "image/png" }));
        }, "image/png");
      });

      return {
        width: vw,
        height: vh,
        durationSec: dur,
        firstFrameDecoded: { width: vw, height: vh, data: firstRgba },
        previewBlob: previewBlob,
      };
    } catch (_err) {
      throw new Error(VIDEO_UNSUPPORTED_CODEC_MSG);
    } finally {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch (_e) {}
      URL.revokeObjectURL(url);
    }
  }

  async function extractVideoFrames(file, startSec, durationSec, maxEdge, maxFps, speed, onProgress) {
    const url = URL.createObjectURL(file);
    const video = createOffscreenVideoElement(url);
    try {
      const metaPromise = waitForVideoEvent(video, "loadeddata", 8000);
      video.load();
      await metaPromise;

      const vw = video.videoWidth || 0;
      const vh = video.videoHeight || 0;
      const totalDur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      if (!vw || !vh || totalDur <= 0) {
        throw new Error(VIDEO_UNSUPPORTED_CODEC_MSG);
      }

      const dims = computeScaledDims(vw, vh, maxEdge);
      const effStart = Math.max(0, Math.min(Number(startSec) || 0, Math.max(0, totalDur - 0.08)));
      const reqDur = Math.max(0.5, Number(durationSec) || 3);
      const effDur = Math.min(reqDur, Math.max(0.1, totalDur - effStart));
      const effSpeed = Math.max(0.25, Math.min(8, Number(speed) || 1));
      const fps = Number(maxFps) > 0 ? Number(maxFps) : 12;
      const srcStepSec = effSpeed / fps;
      const delayMs = Math.max(20, Math.round(1000 / fps));
      const totalSteps = Math.max(2, Math.min(1200, Math.floor(effDur / srcStepSec) + 1));

      const canvas = document.createElement("canvas");
      canvas.width = dims.width;
      canvas.height = dims.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";

      const frames = [];
      for (let i = 0; i < totalSteps; i++) {
        const t = effStart + i * srcStepSec;
        if (i > 0 && t > effStart + effDur + 0.001) break;
        const rgba = await seekVideoAndCapture(video, t, canvas, ctx, dims.width, dims.height);
        frames.push({ rgba: rgba, delayMs: delayMs });
        if (onProgress) {
          onProgress(i + 1, totalSteps);
        }
        await yieldToUI();
      }

      if (frames.length === 0) {
        throw new Error(VIDEO_UNSUPPORTED_CODEC_MSG);
      }
      return {
        width: dims.width,
        height: dims.height,
        frames: frames,
      };
    } catch (err) {
      if (err && err.message === VIDEO_UNSUPPORTED_CODEC_MSG) {
        throw err;
      }
      throw new Error(VIDEO_UNSUPPORTED_CODEC_MSG);
    } finally {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch (_e) {}
      URL.revokeObjectURL(url);
    }
  }

  function pickPreferredVideoMime() {
    if (typeof MediaRecorder !== "function") return null;
    const candidates = [
      { mime: "video/mp4;codecs=avc1.42E01E", ext: ".mp4", label: "MP4" },
      { mime: "video/mp4;codecs=avc1", ext: ".mp4", label: "MP4" },
      { mime: "video/mp4", ext: ".mp4", label: "MP4" },
      { mime: "video/webm;codecs=vp9", ext: ".webm", label: "WebM" },
      { mime: "video/webm;codecs=vp8", ext: ".webm", label: "WebM" },
      { mime: "video/webm", ext: ".webm", label: "WebM" },
    ];
    if (typeof MediaRecorder.isTypeSupported !== "function") {
      return { mime: "", ext: ".webm", label: "WebM" };
    }
    for (let i = 0; i < candidates.length; i++) {
      try {
        if (MediaRecorder.isTypeSupported(candidates[i].mime)) {
          return candidates[i];
        }
      } catch (_ignore) {}
    }
    return null;
  }

  /**
   * 纯前端离线视频导出（Canvas + MediaRecorder）：
   * 按原 APNG 帧序列与每帧原始延迟实时渲染录制为 MP4（优先）或 WebM 视频文件，零外部库依赖。
   */
  async function exportApngBytesToVideo(apngBytes, onProgress) {
    const picked = pickPreferredVideoMime();
    if (!picked) {
      throw new Error("当前浏览器不支持离线导出视频，请点击「下载原 APNG」保存动图。");
    }

    const decoded = ApngEngine.decodeApngFrames(apngBytes);
    const frames = decoded.frames;
    if (!frames || frames.length < 2) {
      throw new Error("未检测到多帧动态里层，无法导出视频。");
    }

    // H.264 / MP4 编码器普遍要求宽高为偶数
    const encW = decoded.width + (decoded.width & 1);
    const encH = decoded.height + (decoded.height & 1);

    const canvas = document.createElement("canvas");
    canvas.width = encW;
    canvas.height = encH;
    if (typeof canvas.captureStream !== "function") {
      throw new Error("当前浏览器不支持 Canvas 录屏流，请点击「下载原 APNG」保存动图。");
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("无法创建离屏画布上下文。");
    }

    // 预构建每帧 ImageData，确保录制期间零分配卡顿
    const frameImgDatas = new Array(frames.length);
    for (let i = 0; i < frames.length; i++) {
      const rgba = frames[i].rgba;
      frameImgDatas[i] = new ImageData(
        new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength),
        decoded.width,
        decoded.height
      );
    }

    function drawFrame(idx) {
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, encW, encH);
      ctx.putImageData(frameImgDatas[idx], 0, 0);
    }

    // 先绘好第 1 帧再启动录制，避免开头出现黑帧
    drawFrame(0);

    const stream = canvas.captureStream(30);
    const recOpts = { videoBitsPerSecond: 3500000 };
    if (picked.mime) {
      recOpts.mimeType = picked.mime;
    }

    let recorder;
    try {
      recorder = new MediaRecorder(stream, recOpts);
    } catch (_err) {
      recorder = picked.mime ? new MediaRecorder(stream, { mimeType: picked.mime }) : new MediaRecorder(stream);
    }

    const chunks = [];
    const stoppedPromise = new Promise(function (resolve, reject) {
      recorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size > 0) {
          chunks.push(ev.data);
        }
      };
      recorder.onerror = function (ev) {
        reject(
          new Error(
            (ev && ev.error && ev.error.message) || "视频录制编码失败，请尝试下载原 APNG。"
          )
        );
      };
      recorder.onstop = function () {
        resolve();
      };
    });

    function sleepMs(ms) {
      return new Promise(function (resolve) {
        setTimeout(resolve, Math.max(10, Math.round(ms)));
      });
    }

    try {
      recorder.start();
      const startTime = performance.now();
      let elapsedTarget = 0;

      for (let i = 0; i < frames.length; i++) {
        if (i > 0) {
          drawFrame(i);
        }
        if (onProgress) {
          onProgress(i + 1, frames.length);
        }
        const delayMs = Math.max(20, Math.round(frames[i].delayMs || 100));
        elapsedTarget += delayMs;
        const remain = elapsedTarget - (performance.now() - startTime);
        if (remain > 4) {
          await sleepMs(remain);
        } else {
          await yieldToUI();
        }
      }

      if (recorder.state !== "inactive") {
        recorder.stop();
      }
      await stoppedPromise;
    } finally {
      try {
        const tracks = stream.getTracks();
        for (let t = 0; t < tracks.length; t++) tracks[t].stop();
      } catch (_e) {}
    }

    const finalMime = (recorder.mimeType || picked.mime || "video/webm").split(";")[0];
    const finalExt = finalMime.indexOf("mp4") >= 0 ? ".mp4" : ".webm";
    const blob = new Blob(chunks, { type: recorder.mimeType || picked.mime || "video/webm" });
    if (!blob || blob.size === 0) {
      throw new Error("导出的视频数据为空，请尝试点击「下载原 APNG」。");
    }
    return {
      blob: blob,
      ext: finalExt,
      label: finalExt === ".mp4" ? "MP4" : "WebM",
      frameCount: frames.length,
    };
  }

  /**
   * 通过 <img> + Canvas 将任意浏览器支持的图片（JPG/WebP/BMP/GIF/PNG 等）解码为 RGBA 像素。
   * 若输入为普通静态 PNG，优先用纯 JS PngCodec 解码以避免 Canvas 预乘 Alpha 损失。
   */
  async function decodeFileToRgba(file) {
    const buf = await file.arrayBuffer();
    const raw = new Uint8Array(buf);

    // 优先使用无损纯 JS PNG 解码器（避免 Canvas premultiplied alpha 损伤半透明像素）
    if (PngCodec.hasPngSignature(raw)) {
      try {
        const decoded = PngCodec.decodePngToRgba(raw);
        if (decoded && decoded.width > 0 && decoded.height > 0) {
          return decoded;
        }
      } catch (_ignore) {
        // 回退至浏览器原生解码
      }
    }

    return decodeBlobViaCanvas(file);
  }

  function decodeBlobViaCanvas(blob) {
    return new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = function () {
        try {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (!w || !h) {
            throw new Error("无法读取图片尺寸");
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, w, h);
          const imageData = ctx.getImageData(0, 0, w, h);
          resolve({
            width: w,
            height: h,
            data: new Uint8Array(imageData.data.buffer),
          });
        } catch (err) {
          reject(err);
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error("图片解码失败，文件可能已损坏或格式不受浏览器支持"));
      };
      img.src = url;
    });
  }

  /**
   * 全色域自适应表层边缘吸色（采样外圈 1~2px 像素），与 Python ImagePreprocessor.detect_auto_bg_color 1:1 一致：
   *   - 透明像素（Alpha < 200）占比 >= 60% → 返回透明底 { r:0, g:0, b:0, a:0 }
   *   - 否则 16 阶量化定位主色桶种子，在 RGB 容差（单通道 <= 24 且欧氏距离 <= 32）内聚类：
   *     若主色簇占全部边缘像素 >= 65%，返回平均 RGB 作为精确画布填充色 { r, g, b, a:255 }
   *   - 杂色边缘回退透明底 { r:0, g:0, b:0, a:0 }
   */
  function detectAutoBgColor(coverDecoded) {
    const w = coverDecoded.width;
    const h = coverDecoded.height;
    const data = coverDecoded.data;
    if (!w || !h || !data) {
      return { r: 0, g: 0, b: 0, a: 0 };
    }

    const ring = w >= 4 && h >= 4 ? 2 : 1;
    let total = 0;
    let transparentCount = 0;
    const opaqueR = [];
    const opaqueG = [];
    const opaqueB = [];
    const binCounts = new Uint32Array(4096);

    for (let y = 0; y < h; y++) {
      const isYEdge = y < ring || y >= h - ring;
      for (let x = 0; x < w; x++) {
        if (!isYEdge && x >= ring && x < w - ring) {
          continue;
        }
        const idx = (y * w + x) * 4;
        const a = data[idx + 3];
        total++;
        if (a < 200) {
          transparentCount++;
          continue;
        }
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        opaqueR.push(r);
        opaqueG.push(g);
        opaqueB.push(b);
        const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        binCounts[bin]++;
      }
    }

    if (total === 0 || transparentCount / total >= 0.6) {
      return { r: 0, g: 0, b: 0, a: 0 };
    }

    const opaqueLen = opaqueR.length;
    if (opaqueLen === 0) {
      return { r: 0, g: 0, b: 0, a: 0 };
    }

    // Pass 1: 寻找像素最多的 16×16×16 颜色桶并计算种子均值
    let bestBin = 0;
    let bestCount = 0;
    for (let b = 0; b < 4096; b++) {
      if (binCounts[b] > bestCount) {
        bestCount = binCounts[b];
        bestBin = b;
      }
    }

    let seedSumR = 0;
    let seedSumG = 0;
    let seedSumB = 0;
    let seedCount = 0;
    for (let i = 0; i < opaqueLen; i++) {
      const r = opaqueR[i];
      const g = opaqueG[i];
      const b = opaqueB[i];
      const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      if (bin === bestBin) {
        seedSumR += r;
        seedSumG += g;
        seedSumB += b;
        seedCount++;
      }
    }

    if (seedCount === 0) {
      return { r: 0, g: 0, b: 0, a: 0 };
    }

    const seedR = seedSumR / seedCount;
    const seedG = seedSumG / seedCount;
    const seedB = seedSumB / seedCount;

    // Pass 2: 跨越量化边界的精确 RGB 容差聚类
    let clusterSumR = 0;
    let clusterSumG = 0;
    let clusterSumB = 0;
    let clusterCount = 0;
    for (let i = 0; i < opaqueLen; i++) {
      const dr = Math.abs(opaqueR[i] - seedR);
      const dg = Math.abs(opaqueG[i] - seedG);
      const db = Math.abs(opaqueB[i] - seedB);
      const maxD = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
      if (maxD <= 24.0 && dr * dr + dg * dg + db * db <= 1024.0) {
        clusterSumR += opaqueR[i];
        clusterSumG += opaqueG[i];
        clusterSumB += opaqueB[i];
        clusterCount++;
      }
    }

    if (clusterCount > 0 && clusterCount / total >= 0.65) {
      return {
        r: Math.max(0, Math.min(255, Math.round(clusterSumR / clusterCount))),
        g: Math.max(0, Math.min(255, Math.round(clusterSumG / clusterCount))),
        b: Math.max(0, Math.min(255, Math.round(clusterSumB / clusterCount))),
        a: 255,
      };
    }

    return { r: 0, g: 0, b: 0, a: 0 };
  }

  NS.ResizeHelper = {
    detectAutoBgColor: detectAutoBgColor,
  };

  /**
   * 1:1 复刻 Python ImagePreprocessor.align_cover_to_hidden 的对齐策略（含全色域自动边缘吸色，以里层尺寸为基准）。
   * 尺寸完全一致时直接返回原无损 RGBA 拷贝；尺寸不一致时使用高质量平滑缩放 Canvas。
   */
  function alignCoverRgbaToTarget(coverDecoded, targetW, targetH, resizeMode) {
    const cw = coverDecoded.width;
    const ch = coverDecoded.height;
    if (cw === targetW && ch === targetH) {
      return new Uint8Array(coverDecoded.data);
    }

    // 先将无损 cover RGBA 绘入源 Canvas
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = cw;
    srcCanvas.height = ch;
    const srcCtx = srcCanvas.getContext("2d");
    const srcImgData = new ImageData(
      new Uint8ClampedArray(coverDecoded.data.buffer, coverDecoded.data.byteOffset, coverDecoded.data.byteLength),
      cw,
      ch
    );
    srcCtx.putImageData(srcImgData, 0, 0);

    const dstCanvas = document.createElement("canvas");
    dstCanvas.width = targetW;
    dstCanvas.height = targetH;
    const dstCtx = dstCanvas.getContext("2d", { willReadFrequently: true });
    dstCtx.imageSmoothingEnabled = true;
    dstCtx.imageSmoothingQuality = "high";

    if (resizeMode === "stretch_fill") {
      dstCtx.clearRect(0, 0, targetW, targetH);
      dstCtx.drawImage(srcCanvas, 0, 0, targetW, targetH);
      const outStretch = dstCtx.getImageData(0, 0, targetW, targetH);
      return new Uint8Array(outStretch.data.buffer);
    }

    if (resizeMode === "auto") {
      const bg = detectAutoBgColor(coverDecoded);
      if (bg.a === 0) {
        dstCtx.clearRect(0, 0, targetW, targetH);
      } else {
        dstCtx.fillStyle = "rgb(" + bg.r + "," + bg.g + "," + bg.b + ")";
        dstCtx.fillRect(0, 0, targetW, targetH);
      }
    } else if (resizeMode === "white_center") {
      dstCtx.fillStyle = "#FFFFFF";
      dstCtx.fillRect(0, 0, targetW, targetH);
    } else if (resizeMode === "black_center") {
      dstCtx.fillStyle = "#000000";
      dstCtx.fillRect(0, 0, targetW, targetH);
    } else {
      dstCtx.clearRect(0, 0, targetW, targetH);
    }

    const scale = Math.min(targetW / cw, targetH / ch);
    const newW = Math.max(1, Math.round(cw * scale));
    const newH = Math.max(1, Math.round(ch * scale));
    const offsetX = Math.floor((targetW - newW) / 2);
    const offsetY = Math.floor((targetH - newH) / 2);
    dstCtx.drawImage(srcCanvas, 0, 0, cw, ch, offsetX, offsetY, newW, newH);

    const outData = dstCtx.getImageData(0, 0, targetW, targetH);
    return new Uint8Array(outData.data.buffer);
  }

  // ---- v1.5.2 表层提示水印图层渲染器（与桌面版 CoverHintRenderer 视觉与缩放公式 1:1 保持一致） ----
  const COVER_HINT_FONT_FAMILY =
    '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Hiragino Sans GB", "SimHei", sans-serif';
  const COVER_HINT_FONT_SIZE_MIN = 16;
  const COVER_HINT_FONT_SIZE_MAX = 120;
  const DEFAULT_COVER_HINT_FONT_SIZE = 70;
  const COVER_HINT_REF_DIM = 1080.0;

  function clampCoverHintFontSize(val) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return DEFAULT_COVER_HINT_FONT_SIZE;
    return Math.max(COVER_HINT_FONT_SIZE_MIN, Math.min(COVER_HINT_FONT_SIZE_MAX, n));
  }

  function parseCoverHintLines(text) {
    const normalized = String(text || "").replace(/\r\n?/g, "\n");
    const rawLines = normalized.split("\n");
    const lines = [];
    for (let i = 0; i < rawLines.length; i++) {
      const trimmed = rawLines[i].trim();
      if (trimmed.length > 0) lines.push(trimmed);
    }
    return lines;
  }

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function measureCoverHintLayout(ctx, lines, fontSize) {
    const strokeW = Math.max(2, Math.round(fontSize * 0.13));
    const lineGap = Math.max(2, Math.round(fontSize * 0.28));
    const padX = Math.max(8, Math.round(fontSize * 0.55));
    const padY = Math.max(6, Math.round(fontSize * 0.36));
    const minLineH = Math.max(1, Math.round(fontSize * 0.95));

    ctx.font = "700 " + fontSize + "px " + COVER_HINT_FONT_FAMILY;

    const lineHeights = [];
    let maxLineW = 0;
    let totalTextH = 0;

    for (let i = 0; i < lines.length; i++) {
      const m = ctx.measureText(lines[i]);
      const lw = Math.max(1, Math.ceil(m.width + strokeW * 2));
      let measuredH = Math.round(fontSize * 1.05 + strokeW * 2);
      if (
        typeof m.actualBoundingBoxAscent === "number" &&
        typeof m.actualBoundingBoxDescent === "number" &&
        m.actualBoundingBoxAscent + m.actualBoundingBoxDescent > 0
      ) {
        measuredH = Math.ceil(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent + strokeW * 2);
      }
      const lh = Math.max(minLineH, measuredH);
      lineHeights.push(lh);
      if (lw > maxLineW) maxLineW = lw;
      totalTextH += lh;
      if (i > 0) totalTextH += lineGap;
    }

    return {
      fontSize: fontSize,
      strokeW: strokeW,
      lineGap: lineGap,
      padX: padX,
      padY: padY,
      lineHeights: lineHeights,
      maxLineW: maxLineW,
      totalTextH: totalTextH,
    };
  }

  /**
   * 仅在透明叠加层 Canvas 上绘制高不透明度白色圆角胶囊与多行描边文字，再无损 Porter-Duff OVER 合成至表层 RGBA 副本；
   * 胶囊区域外的表层像素保持 100% 比特无损，且绝不影响里层与去伪装。
   */
  function applyCoverHintWatermarkOnRgba(coverRgba, width, height, hintOptions) {
    if (!hintOptions || !hintOptions.enabled) {
      return coverRgba;
    }
    const lines = parseCoverHintLines(hintOptions.text);
    if (lines.length === 0 || width < 24 || height < 24) {
      return coverRgba;
    }

    const overlayCanvas = document.createElement("canvas");
    overlayCanvas.width = width;
    overlayCanvas.height = height;
    const ctx = overlayCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      return coverRgba;
    }

    const minDim = Math.min(width, height);
    const userFontSize = clampCoverHintFontSize(hintOptions.fontSize);
    let fontSize = Math.max(10, Math.round(userFontSize * (minDim / COVER_HINT_REF_DIM)));
    const marginX = Math.max(6, Math.round(width * 0.032));
    const marginY = Math.max(6, Math.round(height * 0.035));
    const maxCapsuleW = Math.max(20, width - 2 * marginX);
    const maxCapsuleH = Math.max(
      18,
      Math.min(height - 2 * marginY, Math.round(height * 0.65))
    );

    let layout = measureCoverHintLayout(ctx, lines, fontSize);
    let capsuleW = layout.maxLineW + 2 * layout.padX;
    let capsuleH = layout.totalTextH + 2 * layout.padY;

    // 若长文案、大字号或行数较多导致超出安全区，自动等比缩字重测防止溢出
    if (capsuleW > maxCapsuleW || capsuleH > maxCapsuleH) {
      const scale = Math.min(
        maxCapsuleW / Math.max(1, capsuleW),
        maxCapsuleH / Math.max(1, capsuleH)
      );
      const shrunk = Math.max(10, Math.floor(fontSize * scale * 0.96));
      if (shrunk < fontSize) {
        fontSize = shrunk;
        layout = measureCoverHintLayout(ctx, lines, fontSize);
        capsuleW = layout.maxLineW + 2 * layout.padX;
        capsuleH = layout.totalTextH + 2 * layout.padY;
      }
    }

    capsuleW = Math.min(capsuleW, Math.max(16, width - 4));
    capsuleH = Math.min(capsuleH, Math.max(16, height - 4));
    const radius = Math.max(
      6,
      Math.min(Math.round(layout.fontSize * 0.45), Math.floor(capsuleH / 2), Math.floor(capsuleW / 2))
    );

    let boxX;
    let boxY;
    if (hintOptions.position === "bottom_left") {
      boxX = Math.max(2, Math.min(marginX, width - capsuleW - 2));
      boxY = Math.max(2, Math.min(height - marginY - capsuleH, height - capsuleH - 2));
    } else {
      // top_center: 正中央上方
      boxX = Math.max(2, Math.min(Math.round((width - capsuleW) / 2), width - capsuleW - 2));
      boxY = Math.max(2, Math.min(marginY, height - capsuleH - 2));
    }

    // 1. 绘制高不透明度白色圆角胶囊底板 + 细微浅灰深色描边（防止在纯白表层上融为一体）
    drawRoundedRectPath(ctx, boxX, boxY, capsuleW, capsuleH, radius);
    ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
    ctx.fill();
    ctx.lineWidth = Math.max(1, Math.round(layout.fontSize * 0.045));
    ctx.strokeStyle = "rgba(15, 23, 42, 0.22)";
    ctx.stroke();

    // 2. 逐行居中绘制黑色描边 + 白色粗体字
    ctx.font = "700 " + layout.fontSize + "px " + COVER_HINT_FONT_FAMILY;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.miterLimit = 2;

    const textCx = boxX + capsuleW / 2;
    let curY = boxY + (capsuleH - layout.totalTextH) / 2;
    for (let i = 0; i < lines.length; i++) {
      const lh = layout.lineHeights[i];
      const cy = curY + lh / 2;
      ctx.lineWidth = layout.strokeW * 2;
      ctx.strokeStyle = "rgba(0, 0, 0, 0.96)";
      ctx.strokeText(lines[i], textCx, cy);
      ctx.fillStyle = "#FFFFFF";
      ctx.fillText(lines[i], textCx, cy);
      curY += lh + layout.lineGap;
    }

    // 3. 将透明叠加层通过精确 Porter-Duff OVER 合成到表层 RGBA 副本上
    const ov = ctx.getImageData(0, 0, width, height).data;
    const out = new Uint8Array(coverRgba);
    const total = out.length;
    for (let idx = 0; idx < total; idx += 4) {
      const sa = ov[idx + 3];
      if (sa === 0) continue;
      if (sa === 255) {
        out[idx] = ov[idx];
        out[idx + 1] = ov[idx + 1];
        out[idx + 2] = ov[idx + 2];
        out[idx + 3] = 255;
        continue;
      }
      const sAlpha = sa / 255.0;
      const dAlpha = out[idx + 3] / 255.0;
      const outAlpha = sAlpha + dAlpha * (1.0 - sAlpha);
      if (outAlpha <= 0) {
        out[idx] = 0;
        out[idx + 1] = 0;
        out[idx + 2] = 0;
        out[idx + 3] = 0;
      } else {
        const inv = 1.0 / outAlpha;
        out[idx] = Math.round((ov[idx] * sAlpha + out[idx] * dAlpha * (1.0 - sAlpha)) * inv);
        out[idx + 1] = Math.round(
          (ov[idx + 1] * sAlpha + out[idx + 1] * dAlpha * (1.0 - sAlpha)) * inv
        );
        out[idx + 2] = Math.round(
          (ov[idx + 2] * sAlpha + out[idx + 2] * dAlpha * (1.0 - sAlpha)) * inv
        );
        out[idx + 3] = Math.round(outAlpha * 255.0);
      }
    }
    return out;
  }

  NS.CoverHintRenderer = {
    parseLines: parseCoverHintLines,
    applyToRgba: applyCoverHintWatermarkOnRgba,
  };

  // ---- 完整文件夹拖入读取（循环 readEntries 突破 Chrome 单次 100 条上限） ----
  function readAllDirectoryEntries(dirEntry) {
    return new Promise(function (resolve, reject) {
      const reader = dirEntry.createReader();
      const allEntries = [];
      function readNextBatch() {
        reader.readEntries(
          function (batch) {
            if (!batch || batch.length === 0) {
              resolve(allEntries);
            } else {
              for (let i = 0; i < batch.length; i++) {
                allEntries.push(batch[i]);
              }
              readNextBatch();
            }
          },
          function (err) {
            reject(err);
          }
        );
      }
      readNextBatch();
    });
  }

  function fileEntryToFile(fileEntry) {
    return new Promise(function (resolve, reject) {
      fileEntry.file(resolve, reject);
    });
  }

  async function collectSupportedImagesFromDirEntry(dirEntry) {
    const entries = await readAllDirectoryEntries(dirEntry);
    const directFiles = [];
    const subDirs = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.isFile) {
        if (ApngEngine.isSupportedImageName(entry.name)) {
          try {
            const f = await fileEntryToFile(entry);
            directFiles.push(f);
          } catch (_e) {
            // 忽略单个无法读取的受限文件
          }
        }
      } else if (entry.isDirectory) {
        subDirs.push(entry);
      }
    }

    // 与 Python collect_images_from_dir 一致：优先取当前目录图片；若顶层为空且存在子目录，则向下递归一层兜底
    if (directFiles.length === 0 && subDirs.length > 0) {
      for (let i = 0; i < subDirs.length; i++) {
        const nested = await collectSupportedImagesFromDirEntry(subDirs[i]);
        for (let j = 0; j < nested.length; j++) {
          directFiles.push(nested[j]);
        }
      }
    }

    directFiles.sort(function (a, b) {
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    return directFiles;
  }

  // ---- File System Access API 无覆盖写入 ----
  const SUPPORTS_DIR_PICKER = Boolean(
    window.isSecureContext && typeof window.showDirectoryPicker === "function"
  );

  async function pickDirectorySafely() {
    if (!SUPPORTS_DIR_PICKER) return null;
    try {
      return await window.showDirectoryPicker({ mode: "readwrite" });
    } catch (err) {
      // 用户点击取消时静默忽略 AbortError，绝不弹红错
      if (err && err.name === "AbortError") {
        return null;
      }
      throw err;
    }
  }

  async function writeBytesToDirNoOverwrite(dirHandle, stem, bytes, ext) {
    const safeStem = ApngEngine.sanitizeStem(stem);
    const normExt = ext.startsWith(".") ? ext : "." + ext;

    let index = 0;
    while (true) {
      const filename =
        index === 0 ? safeStem + normExt : safeStem + "_" + index + normExt;
      let exists = false;
      try {
        await dirHandle.getFileHandle(filename, { create: false });
        exists = true;
      } catch (err) {
        if (err && err.name === "NotFoundError") {
          exists = false;
        } else {
          throw err;
        }
      }

      if (exists) {
        index++;
        continue;
      }

      const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
      const writable = await fileHandle.createWritable();
      try {
        await writable.write(bytes);
      } finally {
        await writable.close();
      }
      return filename;
    }
  }

  // ==========================================================================
  // 2. Blob Web Worker 执行器（支持单文件版内联 & https 版；失败自动平滑降级）
  // ==========================================================================

  function createCoreTaskRunner() {
    let worker = null;
    let workerFailed = false;
    let nextId = 1;
    const pending = new Map();

    function buildWorkerScript() {
      const bundleOrder = ["pako", "png-codec", "hidden-protector", "apng-engine"];
      const scripts = {};
      let allInline = true;

      for (let i = 0; i < bundleOrder.length; i++) {
        const key = bundleOrder[i];
        const el = document.querySelector('script[data-worker-bundle="' + key + '"]');
        if (el && !el.getAttribute("src") && el.textContent && el.textContent.trim().length > 0) {
          scripts[key] = el.textContent;
        } else {
          allInline = false;
        }
      }

      const handlerSource = [
        "self.onmessage = function(ev) {",
        "  var msg = ev.data;",
        "  try {",
        "    if (msg.cmd === 'cloak' || msg.cmd === 'cloakFlash') {",
        "      var fn = msg.cmd === 'cloakFlash' ? self.APNGCloak.ApngEngine.composeFlashFromRgba : self.APNGCloak.ApngEngine.composeFromRgba;",
        "      var res = fn({",
        "        width: msg.width,",
        "        height: msg.height,",
        "        coverRgba: new Uint8Array(msg.coverBuffer),",
        "        hiddenRgba: new Uint8Array(msg.hiddenBuffer),",
        "        protection: msg.protection,",
        "        flashDurationMs: msg.flashDurationMs,",
        "        suggestedName: msg.suggestedName",
        "      });",
        "      var xfer = [res.apngBytes.buffer];",
        "      if (res.coverPngBytes) xfer.push(res.coverPngBytes.buffer);",
        "      if (res.hiddenPngBytes) xfer.push(res.hiddenPngBytes.buffer);",
        "      self.postMessage({ id: msg.id, ok: true, result: {",
        "        apngBuffer: res.apngBytes.buffer,",
        "        coverPngBuffer: res.coverPngBytes ? res.coverPngBytes.buffer : null,",
        "        hiddenPngBuffer: res.hiddenPngBytes ? res.hiddenPngBytes.buffer : null,",
        "        width: res.width,",
        "        height: res.height,",
        "        numFrames: res.numFrames || 2,",
        "        numPlays: res.numPlays || 0,",
        "        flashDurationMs: res.flashDurationMs || 0,",
        "        isFlash: Boolean(res.isFlash),",
        "        suggestedName: res.suggestedName",
        "      }}, xfer);",
        "    } else if (msg.cmd === 'cloakAnimated') {",
        "      var hFrames = [];",
        "      for (var fi = 0; fi < msg.frameBuffers.length; fi++) {",
        "        hFrames.push({ rgba: new Uint8Array(msg.frameBuffers[fi]), delayMs: msg.frameDelays[fi] });",
        "      }",
        "      var ares = self.APNGCloak.ApngEngine.composeAnimatedFromRgba({",
        "        width: msg.width,",
        "        height: msg.height,",
        "        coverRgba: new Uint8Array(msg.coverBuffer),",
        "        hiddenFrames: hFrames,",
        "        protection: msg.protection,",
        "        compressionMode: msg.compressionMode || 'off',",
        "        colorCount: msg.colorCount || 128,",
        "        suggestedName: msg.suggestedName,",
        "        onProgress: function (done, total) {",
        "          self.postMessage({ id: msg.id, progress: true, done: done, total: total });",
        "        }",
        "      });",
        "      var axfer = [ares.apngBytes.buffer];",
        "      if (ares.coverPngBytes) axfer.push(ares.coverPngBytes.buffer);",
        "      self.postMessage({ id: msg.id, ok: true, result: {",
        "        apngBuffer: ares.apngBytes.buffer,",
        "        coverPngBuffer: ares.coverPngBytes ? ares.coverPngBytes.buffer : null,",
        "        width: ares.width,",
        "        height: ares.height,",
        "        numFrames: ares.numFrames,",
        "        numPlays: ares.numPlays,",
        "        totalDurationMs: ares.totalDurationMs,",
        "        isAnimated: true,",
        "        compressionMode: ares.compressionMode || 'off',",
        "        colorCount: ares.colorCount || 0,",
        "        suggestedName: ares.suggestedName",
        "      }}, axfer);",
        "    } else if (msg.cmd === 'uncloak') {",
        "      var ures = self.APNGCloak.ApngEngine.uncloakBytes(new Uint8Array(msg.rawBuffer), msg.sourceFilename);",
        "      self.postMessage({ id: msg.id, ok: true, result: {",
        "        sourceFilename: ures.sourceFilename,",
        "        coverBuffer: ures.coverBytes.buffer,",
        "        hiddenBuffer: ures.hiddenBytes.buffer,",
        "        coverSize: ures.coverSize,",
        "        hiddenSize: ures.hiddenSize,",
        "        frameCount: ures.frameCount,",
        "        hiddenFrameCount: ures.hiddenFrameCount || 1,",
        "        isFlash: Boolean(ures.isFlash),",
        "        isAnimatedHidden: Boolean(ures.isAnimatedHidden)",
        "      }}, [ures.coverBytes.buffer, ures.hiddenBytes.buffer]);",
        "    }",
        "  } catch (err) {",
        "    self.postMessage({ id: msg.id, ok: false, error: {",
        "      message: err && err.message ? err.message : String(err),",
        "      code: err && err.code ? err.code : ''",
        "    }});",
        "  }",
        "};",
      ].join("\n");

      if (allInline) {
        return (
          bundleOrder
            .map(function (k) {
              return scripts[k];
            })
            .join("\n;\n") +
          "\n;\n" +
          handlerSource
        );
      }

      // 文件夹版在 http(s) 下可通过绝对 URL importScripts 启动 Blob Worker；
      // 在 file:// 文件夹版下跳过直接走主线程异步分片，避免浏览器安全策略报错
      if (
        window.location.protocol === "http:" ||
        window.location.protocol === "https:"
      ) {
        const urls = [];
        for (let i = 0; i < bundleOrder.length; i++) {
          const el = document.querySelector(
            'script[data-worker-bundle="' + bundleOrder[i] + '"]'
          );
          if (!el || !el.getAttribute("src")) return null;
          urls.push(JSON.stringify(new URL(el.getAttribute("src"), window.location.href).href));
        }
        return "importScripts(" + urls.join(", ") + ");\n" + handlerSource;
      }

      return null;
    }

    function ensureWorker() {
      if (workerFailed) return null;
      if (worker) return worker;
      if (typeof Worker !== "function" || typeof Blob !== "function") {
        workerFailed = true;
        return null;
      }

      const source = buildWorkerScript();
      if (!source) {
        workerFailed = true;
        return null;
      }

      try {
        const blob = new Blob([source], { type: "application/javascript" });
        const url = URL.createObjectURL(blob);
        const w = new Worker(url);
        URL.revokeObjectURL(url);

        w.onmessage = function (ev) {
          const data = ev.data;
          const entry = pending.get(data.id);
          if (!entry) return;
          if (data.progress) {
            if (typeof entry.onProgress === "function") {
              entry.onProgress(data.done, data.total);
            }
            return;
          }
          pending.delete(data.id);
          if (data.ok) {
            entry.resolve(data.result);
          } else {
            const err = new Error(data.error.message || "Worker 执行失败");
            err.code = data.error.code || "";
            entry.reject(err);
          }
        };

        w.onerror = function () {
          // Worker 异常时自动降级，并把未完成的任务用 fallback 重新执行
          workerFailed = true;
          try {
            w.terminate();
          } catch (_e) {}
          worker = null;
          pending.forEach(function (entry) {
            entry.onFallback();
          });
          pending.clear();
        };

        worker = w;
        return worker;
      } catch (_err) {
        workerFailed = true;
        return null;
      }
    }

    async function runCloak(params) {
      const w = ensureWorker();
      if (!w) {
        await yieldToUI();
        return ApngEngine.composeFromRgba(params);
      }

      // 复制独立 buffer 以便 transfer 且失败时仍可回退主线程
      const coverCopy = new Uint8Array(params.coverRgba);
      const hiddenCopy = new Uint8Array(params.hiddenRgba);

      return new Promise(function (resolve, reject) {
        const id = nextId++;
        pending.set(id, {
          resolve: function (res) {
            resolve({
              apngBytes: new Uint8Array(res.apngBuffer),
              coverPngBytes: res.coverPngBuffer ? new Uint8Array(res.coverPngBuffer) : null,
              hiddenPngBytes: res.hiddenPngBuffer ? new Uint8Array(res.hiddenPngBuffer) : null,
              width: res.width,
              height: res.height,
              suggestedName: res.suggestedName,
            });
          },
          reject: reject,
          onFallback: function () {
            yieldToUI()
              .then(function () {
                resolve(ApngEngine.composeFromRgba(params));
              })
              .catch(reject);
          },
        });

        try {
          w.postMessage(
            {
              id: id,
              cmd: "cloak",
              width: params.width,
              height: params.height,
              coverBuffer: coverCopy.buffer,
              hiddenBuffer: hiddenCopy.buffer,
              protection: params.protection,
              suggestedName: params.suggestedName,
            },
            [coverCopy.buffer, hiddenCopy.buffer]
          );
        } catch (_err) {
          pending.delete(id);
          workerFailed = true;
          yieldToUI()
            .then(function () {
              resolve(ApngEngine.composeFromRgba(params));
            })
            .catch(reject);
        }
      });
    }

    async function runCloakFlash(params) {
      const w = ensureWorker();
      if (!w) {
        await yieldToUI();
        return ApngEngine.composeFlashFromRgba(params);
      }
      const coverCopy = new Uint8Array(params.coverRgba);
      const hiddenCopy = new Uint8Array(params.hiddenRgba);

      return new Promise(function (resolve, reject) {
        const id = nextId++;
        pending.set(id, {
          resolve: function (res) {
            resolve({
              apngBytes: new Uint8Array(res.apngBuffer),
              coverPngBytes: res.coverPngBuffer ? new Uint8Array(res.coverPngBuffer) : null,
              hiddenPngBytes: res.hiddenPngBuffer ? new Uint8Array(res.hiddenPngBuffer) : null,
              width: res.width,
              height: res.height,
              numFrames: res.numFrames || 2,
              numPlays: res.numPlays || 1,
              flashDurationMs: res.flashDurationMs || params.flashDurationMs,
              isFlash: true,
              suggestedName: res.suggestedName,
            });
          },
          reject: reject,
          onFallback: function () {
            yieldToUI()
              .then(function () {
                resolve(ApngEngine.composeFlashFromRgba(params));
              })
              .catch(reject);
          },
        });

        try {
          w.postMessage(
            {
              id: id,
              cmd: "cloakFlash",
              width: params.width,
              height: params.height,
              coverBuffer: coverCopy.buffer,
              hiddenBuffer: hiddenCopy.buffer,
              protection: params.protection,
              flashDurationMs: params.flashDurationMs,
              suggestedName: params.suggestedName,
            },
            [coverCopy.buffer, hiddenCopy.buffer]
          );
        } catch (_err) {
          pending.delete(id);
          workerFailed = true;
          yieldToUI()
            .then(function () {
              resolve(ApngEngine.composeFlashFromRgba(params));
            })
            .catch(reject);
        }
      });
    }

    async function runCloakAnimated(params) {
      const w = ensureWorker();
      if (!w) {
        await yieldToUI();
        return ApngEngine.composeAnimatedFromRgba(params);
      }

      const coverCopy = new Uint8Array(params.coverRgba);
      const frameBuffers = [];
      const frameDelays = [];
      const transferList = [coverCopy.buffer];
      for (let i = 0; i < params.hiddenFrames.length; i++) {
        const copy = new Uint8Array(params.hiddenFrames[i].rgba);
        frameBuffers.push(copy.buffer);
        frameDelays.push(params.hiddenFrames[i].delayMs);
        transferList.push(copy.buffer);
      }

      return new Promise(function (resolve, reject) {
        const id = nextId++;
        pending.set(id, {
          onProgress: params.onProgress,
          resolve: function (res) {
            resolve({
              apngBytes: new Uint8Array(res.apngBuffer),
              coverPngBytes: res.coverPngBuffer ? new Uint8Array(res.coverPngBuffer) : null,
              hiddenPngBytes: null,
              width: res.width,
              height: res.height,
              numFrames: res.numFrames,
              numPlays: res.numPlays,
              totalDurationMs: res.totalDurationMs,
              isAnimated: true,
              compressionMode: res.compressionMode || "off",
              colorCount: res.colorCount || 0,
              suggestedName: res.suggestedName,
            });
          },
          reject: reject,
          onFallback: function () {
            yieldToUI()
              .then(function () {
                resolve(ApngEngine.composeAnimatedFromRgba(params));
              })
              .catch(reject);
          },
        });

        try {
          w.postMessage(
            {
              id: id,
              cmd: "cloakAnimated",
              width: params.width,
              height: params.height,
              coverBuffer: coverCopy.buffer,
              frameBuffers: frameBuffers,
              frameDelays: frameDelays,
              protection: params.protection,
              compressionMode: params.compressionMode || "off",
              colorCount: params.colorCount || 128,
              suggestedName: params.suggestedName,
            },
            transferList
          );
        } catch (_err) {
          pending.delete(id);
          workerFailed = true;
          yieldToUI()
            .then(function () {
              resolve(ApngEngine.composeAnimatedFromRgba(params));
            })
            .catch(reject);
        }
      });
    }

    async function runUncloak(rawBytes, sourceFilename) {
      const w = ensureWorker();
      if (!w) {
        await yieldToUI();
        return ApngEngine.uncloakBytes(rawBytes, sourceFilename);
      }

      const rawCopy = new Uint8Array(rawBytes);

      return new Promise(function (resolve, reject) {
        const id = nextId++;
        pending.set(id, {
          resolve: function (res) {
            resolve({
              sourceFilename: res.sourceFilename,
              coverBytes: new Uint8Array(res.coverBuffer),
              hiddenBytes: new Uint8Array(res.hiddenBuffer),
              coverSize: res.coverSize,
              hiddenSize: res.hiddenSize,
              frameCount: res.frameCount,
              hiddenFrameCount: res.hiddenFrameCount || 1,
              isFlash: Boolean(res.isFlash),
              isAnimatedHidden: Boolean(res.isAnimatedHidden),
            });
          },
          reject: reject,
          onFallback: function () {
            yieldToUI()
              .then(function () {
                resolve(ApngEngine.uncloakBytes(rawBytes, sourceFilename));
              })
              .catch(reject);
          },
        });

        try {
          w.postMessage(
            {
              id: id,
              cmd: "uncloak",
              rawBuffer: rawCopy.buffer,
              sourceFilename: sourceFilename,
            },
            [rawCopy.buffer]
          );
        } catch (_err) {
          pending.delete(id);
          workerFailed = true;
          yieldToUI()
            .then(function () {
              resolve(ApngEngine.uncloakBytes(rawBytes, sourceFilename));
            })
            .catch(reject);
        }
      });
    }

    return {
      runCloak: runCloak,
      runCloakFlash: runCloakFlash,
      runCloakAnimated: runCloakAnimated,
      runUncloak: runUncloak,
    };
  }

  // ==========================================================================
  // 3. 预览框封装（严格 URL.revokeObjectURL 内存回收 + 无损原字节下载）
  // ==========================================================================

  function createInputPreviewBox(boxEl, defaultPlaceholder) {
    const imgEl = boxEl.querySelector(".image-preview");
    const placeholderEl = boxEl.querySelector(".image-placeholder");
    const captionEl = boxEl.querySelector(".image-caption");
    let currentUrl = null;

    function revokeCurrent() {
      if (currentUrl) {
        URL.revokeObjectURL(currentUrl);
        currentUrl = null;
      }
    }

    function setFilePreview(file, extraTag) {
      revokeCurrent();
      const url = URL.createObjectURL(file);
      currentUrl = url;

      function applyLoadedCaption() {
        const w = imgEl.naturalWidth || 0;
        const h = imgEl.naturalHeight || 0;
        let text = file.name + (w && h ? "  (" + w + "×" + h + ")" : "");
        if (extraTag) text += " · " + extraTag;
        captionEl.textContent = text;
        captionEl.classList.add("visible");
      }

      imgEl.onload = applyLoadedCaption;
      imgEl.onerror = function () {
        boxEl.classList.remove("has-image");
        placeholderEl.textContent = "已选择：" + file.name;
        captionEl.textContent = extraTag || "";
        captionEl.classList.toggle("visible", Boolean(extraTag));
      };
      imgEl.src = url;
      boxEl.classList.add("has-image");
      captionEl.textContent = file.name + (extraTag ? " · " + extraTag : "");
      captionEl.classList.add("visible");
      if (imgEl.complete && imgEl.naturalWidth > 0) {
        applyLoadedCaption();
      }
    }

    function setFolderBatchPreview(folderName, files) {
      revokeCurrent();
      const count = files.length;
      const prefix =
        folderName === "多选文件" ? "批量多选" : "批量文件夹：" + folderName;
      const caption = prefix + "（共 " + count + " 张图片）";
      if (count > 0) {
        const url = URL.createObjectURL(files[0]);
        currentUrl = url;
        imgEl.onload = null;
        imgEl.onerror = function () {
          boxEl.classList.remove("has-image");
          placeholderEl.textContent =
            "批量模式\n文件夹：" + folderName + "\n共检测到 " + count + " 张图片";
        };
        imgEl.src = url;
        boxEl.classList.add("has-image");
        captionEl.textContent = caption;
        captionEl.classList.add("visible");
      } else {
        boxEl.classList.remove("has-image");
        placeholderEl.textContent = defaultPlaceholder;
        captionEl.textContent = "";
        captionEl.classList.remove("visible");
      }
    }

    let currentDefaultPlaceholder = defaultPlaceholder;

    function setDefaultPlaceholder(text) {
      currentDefaultPlaceholder = text;
      if (!boxEl.classList.contains("has-image")) {
        placeholderEl.textContent = currentDefaultPlaceholder;
      }
    }

    function setBlobPreview(blob, displayName, w, h, extraTag) {
      revokeCurrent();
      const url = URL.createObjectURL(blob);
      currentUrl = url;
      imgEl.onload = null;
      imgEl.onerror = null;
      imgEl.src = url;
      boxEl.classList.add("has-image");
      let text = (displayName || "media") + (w && h ? "  (" + w + "×" + h + ")" : "");
      if (extraTag) text += " · " + extraTag;
      captionEl.textContent = text;
      captionEl.classList.add("visible");
    }

    function clear() {
      revokeCurrent();
      imgEl.removeAttribute("src");
      boxEl.classList.remove("has-image");
      placeholderEl.textContent = currentDefaultPlaceholder;
      captionEl.textContent = "";
      captionEl.classList.remove("visible");
    }

    return {
      el: boxEl,
      setFilePreview: setFilePreview,
      setBlobPreview: setBlobPreview,
      setFolderBatchPreview: setFolderBatchPreview,
      setDefaultPlaceholder: setDefaultPlaceholder,
      clear: clear,
    };
  }

  function createOutputPreviewBox(boxEl, downloadBtnEl, defaultPlaceholder, boxOptions) {
    const opts = boxOptions || {};
    const imgEl = boxEl.querySelector(".image-preview");
    const stageEl = boxEl.querySelector(".image-stage");
    const placeholderEl = boxEl.querySelector(".image-placeholder");
    const captionEl = boxEl.querySelector(".image-caption");
    let currentUrl = null;
    let coverPreviewUrl = null;
    let hiddenPreviewUrl = null;
    let hiddenPreviewBytes = null;
    let activeFrame = "cover";
    let resultMeta = { isFlash: false, isAnimated: false };
    let rawBytes = null;
    let suggestedName = "output.png";

    // 防右键 / 移动端长按保存弹窗（仅在显式启用 blockContextSave 时生效，如伪装图预览框）
    if (opts.blockContextSave) {
      if (imgEl) {
        imgEl.setAttribute("draggable", "false");
        imgEl.addEventListener("contextmenu", function (ev) {
          ev.preventDefault();
        });
        imgEl.addEventListener("dragstart", function (ev) {
          ev.preventDefault();
        });
      }
      if (stageEl) {
        stageEl.addEventListener("contextmenu", function (ev) {
          ev.preventDefault();
        });
      }
    }

    function revokeAllUrls() {
      if (currentUrl) {
        URL.revokeObjectURL(currentUrl);
        currentUrl = null;
      }
      if (coverPreviewUrl) {
        URL.revokeObjectURL(coverPreviewUrl);
        coverPreviewUrl = null;
      }
      if (hiddenPreviewUrl) {
        URL.revokeObjectURL(hiddenPreviewUrl);
        hiddenPreviewUrl = null;
      }
    }

    function setResultBytes(uint8Bytes, filename, caption) {
      revokeAllUrls();
      rawBytes = uint8Bytes;
      suggestedName = filename || "output.png";
      activeFrame = "cover";

      const blob = new Blob([uint8Bytes], { type: "image/png" });
      const url = URL.createObjectURL(blob);
      currentUrl = url;

      imgEl.src = url;
      boxEl.classList.add("has-image", "has-result");
      captionEl.textContent = caption || suggestedName;
      captionEl.classList.add("visible");
    }

    function setResultWithFrames(apngBytes, coverBytes, hiddenBytes, filename, caption, meta) {
      revokeAllUrls();
      rawBytes = apngBytes;
      suggestedName = filename || "output.png";
      activeFrame = "cover";
      resultMeta = {
        isFlash: Boolean(meta && meta.isFlash),
        isAnimated: Boolean(meta && meta.isAnimated),
      };

      const coverSrcBytes = coverBytes || apngBytes;
      hiddenPreviewBytes =
        resultMeta.isFlash || resultMeta.isAnimated ? apngBytes : hiddenBytes || apngBytes;
      coverPreviewUrl = URL.createObjectURL(new Blob([coverSrcBytes], { type: "image/png" }));
      hiddenPreviewUrl = URL.createObjectURL(new Blob([hiddenPreviewBytes], { type: "image/png" }));

      imgEl.src = coverPreviewUrl;
      boxEl.classList.add("has-image", "has-result");
      captionEl.textContent = caption || suggestedName;
      captionEl.classList.add("visible");
    }

    function refreshHiddenPreviewUrl() {
      if (!hiddenPreviewBytes) return;
      if (hiddenPreviewUrl) {
        URL.revokeObjectURL(hiddenPreviewUrl);
      }
      hiddenPreviewUrl = URL.createObjectURL(
        new Blob([hiddenPreviewBytes], { type: "image/png" })
      );
    }

    function setPreviewFrame(frame) {
      if (!rawBytes || !coverPreviewUrl || !hiddenPreviewUrl) return;
      activeFrame = frame === "hidden" ? "hidden" : "cover";
      if (activeFrame === "hidden" && resultMeta.isFlash) {
        // 限时闪照 num_plays=1：每次切到里层或重播时刷新 Blob URL，确保从第 1 帧重新播放
        refreshHiddenPreviewUrl();
      }
      imgEl.src = activeFrame === "hidden" ? hiddenPreviewUrl : coverPreviewUrl;
    }

    function replayHidden() {
      if (!rawBytes || !hiddenPreviewBytes) return;
      activeFrame = "hidden";
      refreshHiddenPreviewUrl();
      imgEl.src = hiddenPreviewUrl;
    }

    function clear(customPlaceholder) {
      revokeAllUrls();
      rawBytes = null;
      hiddenPreviewBytes = null;
      resultMeta = { isFlash: false, isAnimated: false };
      suggestedName = "output.png";
      activeFrame = "cover";
      imgEl.removeAttribute("src");
      boxEl.classList.remove("has-image", "has-result");
      placeholderEl.textContent =
        customPlaceholder !== undefined ? customPlaceholder : defaultPlaceholder;
      captionEl.textContent = "";
      captionEl.classList.remove("visible");
    }

    let customDownloadHandler = null;

    // 绝对不经 Canvas 重绘：直接将原始无损 Uint8Array（完整 APNG）打包为 Blob 下载；
    // 若设置了 customDownloadHandler（如动态里层导出视频），则交由自定义回调处理
    downloadBtnEl.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (!rawBytes) return;
      if (typeof customDownloadHandler === "function") {
        customDownloadHandler(rawBytes, suggestedName);
        return;
      }
      triggerBytesDownload(rawBytes, suggestedName, "image/png");
    });

    return {
      setResultBytes: setResultBytes,
      setResultWithFrames: setResultWithFrames,
      setPreviewFrame: setPreviewFrame,
      replayHidden: replayHidden,
      setCustomDownloadHandler: function (fn) {
        customDownloadHandler = typeof fn === "function" ? fn : null;
      },
      getPreviewFrame: function () {
        return activeFrame;
      },
      isFlashResult: function () {
        return Boolean(rawBytes && resultMeta.isFlash);
      },
      clear: clear,
      hasResult: function () {
        return rawBytes !== null;
      },
    };
  }

  // ---- 绑定通用输入框的点击、键盘与拖放（含文件夹 webkitGetAsEntry 支持） ----
  function bindDropAndClickZone(zoneEl, fileInputEl, options) {
    function isFolderAllowed() {
      if (typeof options.allowFolder === "function") {
        return Boolean(options.allowFolder());
      }
      return Boolean(options.allowFolder);
    }
    const onSingleFile = options.onSingleFile;
    const onFolderFiles = options.onFolderFiles;
    const onMultiFiles = options.onMultiFiles;
    const onInvalidDrop = options.onInvalidDrop;

    zoneEl.addEventListener("click", function () {
      fileInputEl.click();
    });

    zoneEl.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        fileInputEl.click();
      }
    });

    // 选择后立即清空 input.value = ''，支持重复选择同一张图片
    fileInputEl.addEventListener("change", function () {
      const files = Array.from(fileInputEl.files || []);
      fileInputEl.value = "";
      if (files.length === 0) return;
      if (files.length === 1) {
        onSingleFile(files[0]);
      } else if (isFolderAllowed() && onMultiFiles) {
        onMultiFiles(files);
      } else {
        onSingleFile(files[0]);
      }
    });

    let dragDepth = 0;

    zoneEl.addEventListener("dragenter", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      dragDepth++;
      zoneEl.classList.add("drag-over");
    });

    zoneEl.addEventListener("dragover", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.dataTransfer) {
        ev.dataTransfer.dropEffect = "copy";
      }
    });

    zoneEl.addEventListener("dragleave", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        zoneEl.classList.remove("drag-over");
      }
    });

    zoneEl.addEventListener("drop", async function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      dragDepth = 0;
      zoneEl.classList.remove("drag-over");

      const dt = ev.dataTransfer;
      if (!dt) return;

      // 必须在同步事件帧内提取全部 webkitGetAsEntry，否则异步后 dataTransfer.items 会被清空
      const items = Array.from(dt.items || []);
      const entries = [];
      for (let i = 0; i < items.length; i++) {
        if (typeof items[i].webkitGetAsEntry === "function") {
          const entry = items[i].webkitGetAsEntry();
          if (entry) entries.push(entry);
        }
      }
      const fallbackFiles = Array.from(dt.files || []);

      // 1. 若检测到文件夹拖入
      const dirEntry = entries.find(function (en) {
        return en.isDirectory;
      });
      if (dirEntry) {
        if (!isFolderAllowed()) {
          if (onInvalidDrop) {
            onInvalidDrop("此区域当前仅支持拖入单张图片文件，不支持文件夹。");
          }
          return;
        }
        try {
          const folderFiles = await collectSupportedImagesFromDirEntry(dirEntry);
          onFolderFiles(dirEntry.name, folderFiles);
        } catch (err) {
          if (onInvalidDrop) {
            onInvalidDrop("读取拖入文件夹失败：" + (err.message || err));
          }
        }
        return;
      }

      // 2. 文件拖入
      let droppedFiles = fallbackFiles;
      if (droppedFiles.length === 0 && entries.length > 0) {
        droppedFiles = [];
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].isFile) {
            try {
              droppedFiles.push(await fileEntryToFile(entries[i]));
            } catch (_e) {}
          }
        }
      }

      if (droppedFiles.length === 0) {
        if (onInvalidDrop) onInvalidDrop("未检测到有效文件。");
        return;
      }

      if (droppedFiles.length > 1 && isFolderAllowed() && onMultiFiles) {
        onMultiFiles(droppedFiles);
      } else {
        onSingleFile(droppedFiles[0]);
      }
    });
  }

  // ==========================================================================
  // 3.5 底部建站时长 / 距上次更新时长 & 免鉴权访问量/生成数量实时统计
  // ==========================================================================

  const ABACUS_BASE_URL = "https://abacus.jasoncameron.dev";
  const ABACUS_NAMESPACE = "dyingmiku-img-cloak";
  const VISIT_BASE_OFFSET = 87;
  const GENERATED_BASE_OFFSET = 124;
  const STATS_TIMEOUT_MS = 5000;
  const BATCH_REPORT_CAP = 20;
  const SESSION_VISIT_KEY = "apng_cloak_visited_dyingmiku";
  const SITE_CREATED_TS = "2026-12-08T05:44:00+08:00";
  const FALLBACK_LAST_UPDATED_TS = "2026-12-10T00:06:00+08:00";

  /**
   * 分级时长格式化（差值防负数）：
   *   - < 1 小时  -> "X min"
   *   - 1~24 小时 -> "X h Y min"
   *   - >= 1 天   -> "X d Y h"
   */
  function formatDurationTiered(diffMs) {
    const safeMs = Math.max(0, Number(diffMs) || 0);
    const totalMins = Math.floor(safeMs / 60000);
    if (totalMins < 60) {
      return totalMins + " min";
    }
    if (totalMins < 1440) {
      const hours = Math.floor(totalMins / 60);
      const mins = totalMins % 60;
      return hours + " h " + mins + " min";
    }
    const totalHours = Math.floor(totalMins / 60);
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    return days + " d " + hours + " h";
  }

  function createStatsTracker() {
    const footerEl = document.getElementById("siteFooter");
    const uptimeEl = document.getElementById("statUptime");
    const lastUpdateEl = document.getElementById("statLastUpdate");
    const onlineGroupEl = document.getElementById("statOnlineGroup");
    const visitCountEl = document.getElementById("statVisitCount");
    const generatedAnchorEl = document.getElementById("statGeneratedAnchor");
    const generatedCountEl = document.getElementById("statGeneratedCount");

    const protocol =
      window.location && window.location.protocol ? window.location.protocol : "";
    const isOnline =
      (protocol === "http:" || protocol === "https:") &&
      typeof window.fetch === "function";

    const createdMs = Date.parse(SITE_CREATED_TS);
    const lastUpdatedIso =
      (typeof root.SITE_LAST_UPDATED_TS === "string" && root.SITE_LAST_UPDATED_TS) ||
      FALLBACK_LAST_UPDATED_TS;
    const lastUpdatedMs = Date.parse(lastUpdatedIso);

    const STEP_INCREMENT_MS = 170;
    let statsLoaded = false;
    let lastVisitRaw = 0;
    let lastGeneratedRaw = 0;
    let displayedGeneratedTotal = 0;
    let targetGeneratedTotal = 0;
    let stepTimerId = 0;
    let tickPopCleanupTimer = 0;

    function prefersReducedMotion() {
      try {
        return Boolean(
          window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
        );
      } catch (_err) {
        return false;
      }
    }

    function renderDurations() {
      const now = Date.now();
      if (uptimeEl && Number.isFinite(createdMs)) {
        uptimeEl.textContent = formatDurationTiered(now - createdMs);
      }
      if (lastUpdateEl && Number.isFinite(lastUpdatedMs)) {
        lastUpdateEl.textContent = formatDurationTiered(now - lastUpdatedMs);
      }
    }

    function triggerGeneratedTickBounce() {
      if (!generatedCountEl || prefersReducedMotion()) return;
      if (tickPopCleanupTimer) {
        clearTimeout(tickPopCleanupTimer);
        tickPopCleanupTimer = 0;
      }
      generatedCountEl.classList.remove("is-tick-up");
      void generatedCountEl.offsetWidth;
      generatedCountEl.classList.add("is-tick-up");
      tickPopCleanupTimer = setTimeout(function () {
        tickPopCleanupTimer = 0;
        generatedCountEl.classList.remove("is-tick-up");
      }, 160);
    }

    function spawnGeneratedDeltaFloat(delta) {
      if (!generatedAnchorEl || !statsLoaded || delta <= 0 || prefersReducedMotion()) return;
      const badge = document.createElement("span");
      badge.className = "stat-delta-float";
      badge.setAttribute("aria-hidden", "true");
      badge.textContent = "+" + delta;
      generatedAnchorEl.appendChild(badge);
      let removed = false;
      const removeBadge = function () {
        if (removed) return;
        removed = true;
        if (badge.parentNode) {
          badge.parentNode.removeChild(badge);
        }
      };
      badge.addEventListener("animationend", removeBadge);
      setTimeout(removeBadge, 1080);
    }

    function pumpGeneratedStepIncrement() {
      if (stepTimerId || !statsLoaded) return;
      if (displayedGeneratedTotal >= targetGeneratedTotal) return;

      if (prefersReducedMotion()) {
        displayedGeneratedTotal = targetGeneratedTotal;
        if (generatedCountEl) {
          generatedCountEl.textContent = displayedGeneratedTotal.toLocaleString();
        }
        return;
      }

      const tickOnce = function () {
        stepTimerId = 0;
        if (!statsLoaded || displayedGeneratedTotal >= targetGeneratedTotal) return;
        displayedGeneratedTotal += 1;
        if (generatedCountEl) {
          generatedCountEl.textContent = displayedGeneratedTotal.toLocaleString();
          triggerGeneratedTickBounce();
        }
        if (displayedGeneratedTotal < targetGeneratedTotal) {
          stepTimerId = setTimeout(tickOnce, STEP_INCREMENT_MS);
        }
      };

      // 首次跳字在生成后立即清脆响应，随后保持统一节奏逐个 +1 递增
      tickOnce();
    }

    function renderInitialOnlineCounts() {
      if (!statsLoaded || !onlineGroupEl) return;
      const totalVisits = VISIT_BASE_OFFSET + lastVisitRaw;
      const totalGenerated = GENERATED_BASE_OFFSET + lastGeneratedRaw;
      displayedGeneratedTotal = totalGenerated;
      targetGeneratedTotal = totalGenerated;
      if (visitCountEl) {
        visitCountEl.textContent = totalVisits.toLocaleString();
      }
      if (generatedCountEl) {
        generatedCountEl.textContent = displayedGeneratedTotal.toLocaleString();
      }
      onlineGroupEl.classList.remove("is-hidden");
    }

    function readSessionVisited() {
      try {
        return window.sessionStorage && window.sessionStorage.getItem(SESSION_VISIT_KEY) === "1";
      } catch (_e) {
        return false;
      }
    }

    function markSessionVisited() {
      try {
        if (window.sessionStorage) {
          window.sessionStorage.setItem(SESSION_VISIT_KEY, "1");
        }
      } catch (_e) {
        // 无痕模式或受限环境忽略存储异常
      }
    }

    async function fetchCounter(action, key) {
      const url = ABACUS_BASE_URL + "/" + action + "/" + ABACUS_NAMESPACE + "/" + key;
      const hasAbort = typeof AbortController === "function";
      const controller = hasAbort ? new AbortController() : null;
      const timerId = setTimeout(function () {
        if (controller) {
          try {
            controller.abort();
          } catch (_e) {}
        }
      }, STATS_TIMEOUT_MS);

      try {
        const res = await window.fetch(url, {
          method: "GET",
          mode: "cors",
          cache: "no-store",
          signal: controller ? controller.signal : undefined,
        });
        // 新键首次未写入前，Abacus 对 /get 可能返回 404，按 0 处理
        if (res.status === 404 && action === "get") {
          return 0;
        }
        if (!res.ok) {
          throw new Error("HTTP " + res.status);
        }
        const data = await res.json();
        if (!data || typeof data.value !== "number" || !Number.isFinite(data.value)) {
          throw new Error("Invalid counter payload");
        }
        return Math.max(0, Math.floor(data.value));
      } finally {
        clearTimeout(timerId);
      }
    }

    function init() {
      // 立刻显示左侧建站时长与距上次更新时长，每 60 秒自动刷新
      renderDurations();
      setInterval(renderDurations, 60000);

      // 离线或无 fetch 时右侧统计区保持隐藏，绝不闪烁初始假数字
      if (!isOnline || !footerEl) {
        return;
      }

      const prefetch = root.__APNG_STATS_PREFETCH__;
      const alreadyVisited = prefetch ? Boolean(prefetch.alreadyVisited) : readSessionVisited();
      const pendingPromise =
        prefetch && prefetch.promise
          ? prefetch.promise
          : Promise.all([
              fetchCounter(alreadyVisited ? "get" : "hit", "visits"),
              fetchCounter("get", "generated"),
            ]);

      pendingPromise
        .then(function (values) {
          if (!alreadyVisited) {
            markSessionVisited();
          }
          lastVisitRaw = values[0];
          lastGeneratedRaw = values[1];
          statsLoaded = true;
          renderInitialOnlineCounts();
        })
        .catch(function () {
          // 请求失败或超时时保持右侧访问/生成区隐藏，绝不露出未拉取的基数
          statsLoaded = false;
        });
    }

    function sleepMs(ms) {
      return new Promise(function (resolve) {
        setTimeout(resolve, ms);
      });
    }

    function reportGenerated(count) {
      if (!isOnline) return;
      const hits = Math.min(Math.max(0, Math.floor(Number(count) || 0)), BATCH_REPORT_CAP);
      if (hits <= 0) return;

      // 仅在本次会话实际生成上涨且统计已就绪时触发：右上角飘出 +N 浮标 + 匀速逐一 +1 递增
      if (statsLoaded) {
        const baseTarget = Math.max(targetGeneratedTotal, displayedGeneratedTotal);
        targetGeneratedTotal = baseTarget + hits;
        spawnGeneratedDeltaFloat(hits);
        pumpGeneratedStepIncrement();
      }

      // 后台异步节流上报，绝不阻塞预览、目录保存或 ZIP 下载
      (async function () {
        for (let i = 0; i < hits; i++) {
          try {
            const updatedRaw = await fetchCounter("hit", "generated");
            if (updatedRaw > lastGeneratedRaw) {
              lastGeneratedRaw = updatedRaw;
            } else {
              lastGeneratedRaw += 1;
            }
            if (statsLoaded) {
              const serverTotal = GENERATED_BASE_OFFSET + lastGeneratedRaw;
              if (serverTotal > targetGeneratedTotal) {
                targetGeneratedTotal = serverTotal;
                pumpGeneratedStepIncrement();
              }
            }
          } catch (_err) {
            // 静默终止本批后续上报，避免触发网络报错或限流重试风暴
            break;
          }
          if (i + 1 < hits) {
            await sleepMs(120);
          }
        }
      })();
    }

    return {
      init: init,
      reportGenerated: reportGenerated,
    };
  }

  NS.StatsConfig = {
    BASE_URL: ABACUS_BASE_URL,
    NAMESPACE: ABACUS_NAMESPACE,
    VISIT_BASE_OFFSET: VISIT_BASE_OFFSET,
    GENERATED_BASE_OFFSET: GENERATED_BASE_OFFSET,
    TIMEOUT_MS: STATS_TIMEOUT_MS,
    BATCH_REPORT_CAP: BATCH_REPORT_CAP,
    SITE_CREATED_TS: SITE_CREATED_TS,
    formatDurationDH: formatDurationTiered,
    formatDurationTiered: formatDurationTiered,
  };

  // ==========================================================================
  // 4. 应用初始化与左右双独立面板控制逻辑
  // ==========================================================================

  function initApp() {
    // 1. 全局防误拖跳转
    window.addEventListener(
      "dragover",
      function (ev) {
        ev.preventDefault();
      },
      false
    );
    window.addEventListener(
      "drop",
      function (ev) {
        ev.preventDefault();
      },
      false
    );

    // 1.5 问号提示气泡点击/触摸切换（兼容桌面悬停与移动端点击）
    const allHelpTips = Array.from(document.querySelectorAll(".help-tip"));
    function closeAllHelpTips(exceptTip) {
      for (let i = 0; i < allHelpTips.length; i++) {
        if (allHelpTips[i] !== exceptTip) {
          allHelpTips[i].classList.remove("is-open");
        }
      }
    }
    for (let i = 0; i < allHelpTips.length; i++) {
      (function (tipEl) {
        const btn = tipEl.querySelector(".help-badge");
        if (!btn) return;
        btn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          const willOpen = !tipEl.classList.contains("is-open");
          closeAllHelpTips(tipEl);
          tipEl.classList.toggle("is-open", willOpen);
        });
      })(allHelpTips[i]);
    }
    document.addEventListener("click", function () {
      closeAllHelpTips(null);
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") {
        closeAllHelpTips(null);
      }
    });

    const taskRunner = createCoreTaskRunner();
    const statsTracker = createStatsTracker();
    statsTracker.init();

    // 顶部「更新日志」轻量弹窗
    const openChangelogBtn = document.getElementById("openChangelogBtn");
    const changelogModal = document.getElementById("changelogModal");
    const closeChangelogBtn = document.getElementById("closeChangelogBtn");

    function setChangelogModalOpen(open) {
      if (!changelogModal) return;
      changelogModal.classList.toggle("is-hidden", !open);
    }

    if (openChangelogBtn && changelogModal) {
      openChangelogBtn.addEventListener("click", function () {
        setChangelogModalOpen(true);
      });
      changelogModal.addEventListener("click", function (ev) {
        if (ev.target === changelogModal) {
          setChangelogModalOpen(false);
        }
      });
    }
    if (closeChangelogBtn) {
      closeChangelogBtn.addEventListener("click", function () {
        setChangelogModalOpen(false);
      });
    }
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && changelogModal && !changelogModal.classList.contains("is-hidden")) {
        setChangelogModalOpen(false);
      }
    });

    // 右上角 QQ 联系胶囊一键复制（支持安全上下文 clipboard API 与离线/移动端 execCommand 兜底）
    const copyQqBtn = document.getElementById("copyQqBtn");
    const copyQqText = document.getElementById("copyQqText");
    let copyQqTimer = null;

    async function copyTextToClipboard(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch (_err) {}
      }
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
      } catch (_err2) {
        return false;
      }
    }

    if (copyQqBtn && copyQqText) {
      const qqNum = copyQqBtn.getAttribute("data-qq") || "1457732749";
      const defaultLabel = "QQ：" + qqNum;
      copyQqBtn.addEventListener("click", async function () {
        const copied = await copyTextToClipboard(qqNum);
        copyQqBtn.classList.add("is-copied");
        copyQqText.textContent = copied ? "已复制 QQ" : "QQ：" + qqNum;
        if (copyQqTimer) clearTimeout(copyQqTimer);
        copyQqTimer = setTimeout(function () {
          copyQqBtn.classList.remove("is-copied");
          copyQqText.textContent = defaultLabel;
          copyQqTimer = null;
        }, 2000);
      });
    }

    // ------------------------------------------------------------------------
    // 左侧面板：伪装模块（独立 isBusy 锁 + 整图/贴图双模式）
    // ------------------------------------------------------------------------
    const appShellEl = document.getElementById("appShell");
    const modeFullBtn = document.getElementById("modeFullBtn");
    const modeStickerBtn = document.getElementById("modeStickerBtn");
    const stickerEditorCol = document.getElementById("stickerEditorCol");
    const stickerEditorCanvas = document.getElementById("stickerEditorCanvas");
    const stickerCanvasEmpty = document.getElementById("stickerCanvasEmpty");
    const addStickerBtn = document.getElementById("addStickerBtn");
    const stickerCountBadge = document.getElementById("stickerCountBadge");
    const stickerStrokeRange = document.getElementById("stickerStrokeRange");
    const stickerStrokeValue = document.getElementById("stickerStrokeValue");
    const flipStickerBtn = document.getElementById("flipStickerBtn");
    const resetStickersBtn = document.getElementById("resetStickersBtn");
    const expandCanvasBtn = document.getElementById("expandCanvasBtn");
    const exitFullscreenCanvasBtn = document.getElementById("exitFullscreenCanvasBtn");
    const stickerPresetSection = document.getElementById("stickerPresetSection");
    const stickerPresetCount = document.getElementById("stickerPresetCount");
    const stickerPresetTrack = document.getElementById("stickerPresetTrack");
    const cloakPreviewToggle = document.getElementById("cloakPreviewToggle");
    const replayCloakBtn = document.getElementById("replayCloakBtn");
    const previewCoverFrameBtn = document.getElementById("previewCoverFrameBtn");
    const previewHiddenFrameBtn = document.getElementById("previewHiddenFrameBtn");

    const coverSectionLabel = document.getElementById("coverSectionLabel");
    const coverHelpPopover = document.getElementById("coverHelpPopover");
    const coverPlaceholderTitle = document.getElementById("coverPlaceholderTitle");
    const hiddenSectionLabel = document.getElementById("hiddenSectionLabel");
    const hiddenHelpPopover = document.getElementById("hiddenHelpPopover");
    const hiddenPlaceholderTitle = document.getElementById("hiddenPlaceholderTitle");
    const hiddenMobileNote = document.getElementById("hiddenMobileNote");
    const resizeModeRow = document.getElementById("resizeModeRow");
    const protectionHelpPopover = document.getElementById("protectionHelpPopover");
    const phashCheckLabel = document.getElementById("phashCheckLabel");

    const cloakState = {
      mode: "full", // "full" | "sticker"
      isBusy: false,
      coverFile: null,
      coverDecoded: null,
      coverLoadToken: 0,
      hiddenSingleFile: null,
      hiddenDecoded: null,
      hiddenMedia: null, // null | { kind: "gif"|"apng"|"video", file, width, height, frameCount?, durationSec?, decodedFrames?, firstFrameDecoded, previewBlob? }
      hiddenLoadToken: 0,
      hiddenBatchFiles: [],
      hiddenBatchFolderName: "",
      exportDirHandle: null,
    };

    const coverBox = createInputPreviewBox(
      document.getElementById("coverInputBox"),
      "导入拖入 图片"
    );
    const hiddenBox = createInputPreviewBox(
      document.getElementById("hiddenInputBox"),
      "支持多选、文件夹导入"
    );
    const cloakResultBox = createOutputPreviewBox(
      document.getElementById("cloakResultBox"),
      document.getElementById("downloadCloakBtn"),
      "点击“执行生成（预览）”\n生成后可点击下方按钮下载原图",
      { blockContextSave: true }
    );

    function syncCloakPreviewToggle(frame) {
      const hasRes = cloakResultBox.hasResult();
      const activeFrame = frame || cloakResultBox.getPreviewFrame();
      const isFlashRes = cloakResultBox.isFlashResult();
      if (cloakPreviewToggle) {
        cloakPreviewToggle.classList.toggle("is-disabled", !hasRes);
      }
      if (previewCoverFrameBtn) {
        previewCoverFrameBtn.disabled = !hasRes;
        previewCoverFrameBtn.classList.toggle("is-active", activeFrame !== "hidden");
      }
      if (previewHiddenFrameBtn) {
        previewHiddenFrameBtn.disabled = !hasRes;
        previewHiddenFrameBtn.classList.toggle("is-active", activeFrame === "hidden");
      }
      if (replayCloakBtn) {
        replayCloakBtn.classList.toggle("is-hidden", !isFlashRes);
        replayCloakBtn.disabled = cloakState.isBusy || !isFlashRes;
      }
    }

    if (previewCoverFrameBtn) {
      previewCoverFrameBtn.addEventListener("click", function () {
        if (!cloakResultBox.hasResult()) return;
        cloakResultBox.setPreviewFrame("cover");
        syncCloakPreviewToggle("cover");
      });
    }
    if (previewHiddenFrameBtn) {
      previewHiddenFrameBtn.addEventListener("click", function () {
        if (!cloakResultBox.hasResult()) return;
        cloakResultBox.setPreviewFrame("hidden");
        syncCloakPreviewToggle("hidden");
      });
    }
    if (replayCloakBtn) {
      replayCloakBtn.addEventListener("click", function () {
        if (!cloakResultBox.isFlashResult() || cloakState.isBusy) return;
        cloakResultBox.replayHidden();
        syncCloakPreviewToggle("hidden");
      });
    }
    syncCloakPreviewToggle("cover");

    const coverFileInput = document.getElementById("coverFileInput");
    const hiddenFileInput = document.getElementById("hiddenFileInput");
    const hiddenFolderInput = document.getElementById("hiddenFolderInput");
    const importHiddenFolderBtn = document.getElementById("importHiddenFolderBtn");
    const resizeModeSelect = document.getElementById("resizeModeSelect");
    const coverHintCheck = document.getElementById("coverHintCheck");
    const coverHintSummaryEl = document.getElementById("coverHintSummary");
    const coverHintToggleBtn = document.getElementById("coverHintToggleBtn");
    const coverHintBody = document.getElementById("coverHintBody");
    const coverHintPosSelect = document.getElementById("coverHintPosSelect");
    const coverHintFontSizeInput = document.getElementById("coverHintFontSizeInput");
    const coverHintTextInput = document.getElementById("coverHintTextInput");
    const protectionCard = document.getElementById("protectionCard");
    const protectionMasterCheck = document.getElementById("protectionMasterCheck");
    const protectionSummaryEl = document.getElementById("protectionSummary");
    const protectionToggleBtn = document.getElementById("protectionToggleBtn");
    const protectionBody = document.getElementById("protectionBody");
    const noiseLevelSelect = document.getElementById("noiseLevelSelect");
    const phashPerturbCheck = document.getElementById("phashPerturbCheck");
    const hashPerturbCheck = document.getElementById("hashPerturbCheck");

    const animParamsCard = document.getElementById("animParamsCard");
    const animParamsTitle = document.getElementById("animParamsTitle");
    const animParamsMeta = document.getElementById("animParamsMeta");
    const animMaxEdgeSelect = document.getElementById("animMaxEdgeSelect");
    const animMaxFpsCombo = document.getElementById("animMaxFpsCombo");
    const animMaxFpsInput = document.getElementById("animMaxFpsInput");
    const animMaxFpsDropdownBtn = document.getElementById("animMaxFpsDropdownBtn");
    const animMaxFpsMenu = document.getElementById("animMaxFpsMenu");
    const videoTrimRow = document.getElementById("videoTrimRow");
    const videoStartSecInput = document.getElementById("videoStartSecInput");
    const videoDurationCombo = document.getElementById("videoDurationCombo");
    const videoDurationSecInput = document.getElementById("videoDurationSecInput");
    const videoDurationDropdownBtn = document.getElementById("videoDurationDropdownBtn");
    const videoDurationMenu = document.getElementById("videoDurationMenu");
    const videoSpeedSelect = document.getElementById("videoSpeedSelect");
    const videoTotalDurationNote = document.getElementById("videoTotalDurationNote");
    const videoDurationWarn = document.getElementById("videoDurationWarn");
    const animCompressionSelect = document.getElementById("animCompressionSelect");
    const animExtremeSubRow = document.getElementById("animExtremeSubRow");
    const animColorCountSelect = document.getElementById("animColorCountSelect");

    const flashPhotoCheck = document.getElementById("flashPhotoCheck");
    const flashPhotoSummaryEl = document.getElementById("flashPhotoSummary");
    const flashPhotoToggleBtn = document.getElementById("flashPhotoToggleBtn");
    const flashPhotoBody = document.getElementById("flashPhotoBody");
    const flashDurationInput = document.getElementById("flashDurationInput");
    const flashMutexNote = document.getElementById("flashMutexNote");
    const flashPresetBtns = Array.from(document.querySelectorAll(".btn-flash-preset"));

    const batchExportDirDisplay = document.getElementById("batchExportDirDisplay");
    const chooseBatchExportDirBtn = document.getElementById("chooseBatchExportDirBtn");
    const clearBatchExportDirBtn = document.getElementById("clearBatchExportDirBtn");
    const generateBtn = document.getElementById("generateBtn");
    const cloakStatusBar = document.getElementById("cloakStatusBar");

    if (!SUPPORTS_DIR_PICKER) {
      chooseBatchExportDirBtn.disabled = true;
      clearBatchExportDirBtn.disabled = true;
      batchExportDirDisplay.placeholder =
        "当前环境不支持直接写入目录，批量将自动打包 .zip 下载";
      const batchExportDirRow = batchExportDirDisplay.closest(".control-row");
      if (batchExportDirRow) {
        batchExportDirRow.classList.add("is-hidden");
      }
    }

    const COVER_HINT_POS_LABELS = {
      top_center: "正中央上方",
      bottom_left: "左下角",
    };

    const NOISE_LABEL_MAP = {
      off: "关闭",
      light: "轻度",
      medium: "中度",
      strong: "重度",
    };

    function bindCardCollapseToggle(toggleBtn, bodyEl) {
      if (!toggleBtn || !bodyEl) return;
      toggleBtn.addEventListener("click", function () {
        const willExpand = bodyEl.classList.contains("is-collapsed");
        bodyEl.classList.toggle("is-collapsed", !willExpand);
        toggleBtn.setAttribute("aria-expanded", willExpand ? "true" : "false");
        toggleBtn.textContent = willExpand ? "收起 ▾" : "展开 ▸";
      });
    }

    function updateCoverHintSummary() {
      if (!coverHintSummaryEl) return;
      if (!coverHintCheck.checked) {
        coverHintSummaryEl.textContent = "已关闭";
        coverHintSummaryEl.classList.add("is-off");
        return;
      }
      const lines = parseCoverHintLines(coverHintTextInput.value);
      if (lines.length === 0) {
        coverHintSummaryEl.textContent = "文案为空";
        coverHintSummaryEl.classList.add("is-off");
        return;
      }
      const posLabel = COVER_HINT_POS_LABELS[coverHintPosSelect.value] || "左下角";
      const sizeVal = clampCoverHintFontSize(coverHintFontSizeInput.value);
      coverHintSummaryEl.textContent = posLabel + " · 字号 " + sizeVal;
      coverHintSummaryEl.classList.remove("is-off");
    }

    function syncCoverHintControls() {
      const hintActive = Boolean(coverHintCheck.checked && !cloakState.isBusy);
      coverHintPosSelect.disabled = !hintActive;
      coverHintFontSizeInput.disabled = !hintActive;
      coverHintTextInput.disabled = !hintActive;
      updateCoverHintSummary();
    }

    let savedProtectionMasterChecked = protectionMasterCheck ? protectionMasterCheck.checked : true;
    let wasProtectionBlockedByAnim = false;

    function updateProtectionSummary() {
      if (!protectionSummaryEl) return;
      if (isAnimatedHidden()) {
        protectionSummaryEl.textContent = "动态里层已禁用";
        protectionSummaryEl.classList.add("is-off");
        return;
      }
      if (!protectionMasterCheck.checked) {
        protectionSummaryEl.textContent = "已关闭";
        protectionSummaryEl.classList.add("is-off");
        return;
      }
      const isSticker = cloakState.mode === "sticker";
      const parts = [];
      const noiseVal = noiseLevelSelect.value;
      if (noiseVal && noiseVal !== "off") {
        parts.push((NOISE_LABEL_MAP[noiseVal] || noiseVal) + "噪点");
      }
      if (!isSticker && phashPerturbCheck.checked) {
        parts.push("pHash");
      }
      if (hashPerturbCheck.checked) {
        parts.push("随机哈希");
      }
      if (parts.length > 0) {
        protectionSummaryEl.textContent = parts.join(" · ");
        protectionSummaryEl.classList.remove("is-off");
      } else {
        protectionSummaryEl.textContent = "无启用项";
        protectionSummaryEl.classList.add("is-off");
      }
    }

    function syncProtectionControls() {
      const blockedByAnim = isAnimatedHidden();
      if (blockedByAnim) {
        if (!wasProtectionBlockedByAnim) {
          savedProtectionMasterChecked = protectionMasterCheck.checked;
          wasProtectionBlockedByAnim = true;
        }
        protectionMasterCheck.checked = false;
      } else if (wasProtectionBlockedByAnim) {
        wasProtectionBlockedByAnim = false;
        protectionMasterCheck.checked = savedProtectionMasterChecked;
      }

      protectionMasterCheck.disabled = cloakState.isBusy || blockedByAnim;
      const protActive = Boolean(
        protectionMasterCheck.checked && !blockedByAnim && !cloakState.isBusy
      );
      noiseLevelSelect.disabled = !protActive;
      phashPerturbCheck.disabled = !protActive || cloakState.mode === "sticker";
      hashPerturbCheck.disabled = !protActive;
      if (protectionCard) {
        protectionCard.title = blockedByAnim ? "动态里层模式下自动禁用，避免体积暴涨" : "";
      }
      updateProtectionSummary();
    }

    function isAnimatedHidden() {
      return Boolean(cloakState.hiddenMedia);
    }

    function clampFlashDurationMs(val) {
      const n = Math.round(Number(val));
      if (!Number.isFinite(n)) return 500;
      return Math.max(100, Math.min(10000, n));
    }

    function updateFlashPresetActive(ms) {
      for (let i = 0; i < flashPresetBtns.length; i++) {
        const btn = flashPresetBtns[i];
        const presetVal = Number(btn.getAttribute("data-flash-ms"));
        btn.classList.toggle("is-active", presetVal === ms);
      }
    }

    function syncFlashPhotoControls() {
      if (!flashPhotoCheck) return;
      const blockedByAnim = isAnimatedHidden();
      if (blockedByAnim && flashPhotoCheck.checked) {
        flashPhotoCheck.checked = false;
      }
      flashPhotoCheck.disabled = cloakState.isBusy || blockedByAnim;
      const flashActive = Boolean(flashPhotoCheck.checked && !blockedByAnim && !cloakState.isBusy);
      if (flashDurationInput) {
        flashDurationInput.disabled = !flashActive;
      }
      for (let i = 0; i < flashPresetBtns.length; i++) {
        flashPresetBtns[i].disabled = !flashActive;
      }
      if (flashMutexNote) {
        flashMutexNote.classList.toggle("is-hidden", !blockedByAnim);
      }
      if (flashPhotoSummaryEl) {
        if (blockedByAnim) {
          flashPhotoSummaryEl.textContent = "动图/视频不可用";
          flashPhotoSummaryEl.classList.add("is-off");
        } else if (!flashPhotoCheck.checked) {
          flashPhotoSummaryEl.textContent = "已关闭";
          flashPhotoSummaryEl.classList.add("is-off");
        } else {
          const ms = clampFlashDurationMs(flashDurationInput ? flashDurationInput.value : 500);
          flashPhotoSummaryEl.textContent = ms + " ms";
          flashPhotoSummaryEl.classList.remove("is-off");
          updateFlashPresetActive(ms);
        }
      }
    }

    function clampCustomMaxFps(val, fallback) {
      const n = Math.round(Number(val));
      if (!Number.isFinite(n)) return fallback || 12;
      return Math.max(1, Math.min(60, n));
    }

    function getVideoMaxAvailDuration() {
      const media = cloakState.hiddenMedia;
      const startSec = Math.max(0, Number(videoStartSecInput ? videoStartSecInput.value : 0) || 0);
      return media && media.kind === "video"
        ? Math.max(0.5, Number((media.durationSec - startSec).toFixed(1)))
        : 3600;
    }

    // ---- 可编辑下拉组合框通用控制器（点击箭头始终展示全部预设，同时支持自由输入） ----
    const editableComboControllers = [];

    function closeAllEditableCombos(exceptCtrl) {
      for (let i = 0; i < editableComboControllers.length; i++) {
        if (editableComboControllers[i] !== exceptCtrl) {
          editableComboControllers[i].close();
        }
      }
    }

    function createEditableCombo(config) {
      const rootEl = config.rootEl;
      const inputEl = config.inputEl;
      const toggleBtn = config.toggleBtn;
      const menuEl = config.menuEl;
      if (!rootEl || !inputEl || !toggleBtn || !menuEl) {
        return {
          close: function () {},
          setDisabled: function () {},
          syncSelected: function () {},
        };
      }
      const optionBtns = Array.from(menuEl.querySelectorAll(".editable-combo-option"));
      let isOpen = false;

      function syncSelected() {
        const curVal = inputEl.value;
        for (let i = 0; i < optionBtns.length; i++) {
          const btn = optionBtns[i];
          const optVal = btn.getAttribute("data-combo-value");
          const selected = Boolean(config.isOptionSelected && config.isOptionSelected(optVal, curVal));
          btn.classList.toggle("is-selected", selected);
          btn.setAttribute("aria-selected", selected ? "true" : "false");
        }
      }

      function open() {
        if (toggleBtn.disabled || inputEl.disabled) return;
        closeAllEditableCombos(ctrl);
        syncSelected();
        isOpen = true;
        rootEl.classList.add("is-open");
        menuEl.classList.remove("is-hidden");
        toggleBtn.setAttribute("aria-expanded", "true");
      }

      function close() {
        if (!isOpen) return;
        isOpen = false;
        rootEl.classList.remove("is-open");
        menuEl.classList.add("is-hidden");
        toggleBtn.setAttribute("aria-expanded", "false");
      }

      function setDisabled(disabled) {
        const dis = Boolean(disabled);
        inputEl.disabled = dis;
        toggleBtn.disabled = dis;
        rootEl.classList.toggle("is-disabled", dis);
        if (dis) close();
      }

      toggleBtn.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (isOpen) close();
        else open();
      });

      for (let i = 0; i < optionBtns.length; i++) {
        (function (btn) {
          btn.addEventListener("click", function (e) {
            e.preventDefault();
            e.stopPropagation();
            if (toggleBtn.disabled) return;
            const optVal = btn.getAttribute("data-combo-value");
            if (config.onSelect) {
              config.onSelect(optVal);
            }
            syncSelected();
            close();
          });
        })(optionBtns[i]);
      }

      const ctrl = {
        rootEl: rootEl,
        close: close,
        setDisabled: setDisabled,
        syncSelected: syncSelected,
      };
      editableComboControllers.push(ctrl);
      return ctrl;
    }

    const animMaxFpsComboCtrl = createEditableCombo({
      rootEl: animMaxFpsCombo,
      inputEl: animMaxFpsInput,
      toggleBtn: animMaxFpsDropdownBtn,
      menuEl: animMaxFpsMenu,
      isOptionSelected: function (optVal, inputVal) {
        const parsed = Number(inputVal);
        return inputVal !== "" && Number.isFinite(parsed) && Number(optVal) === parsed;
      },
      onSelect: function (optVal) {
        if (!animMaxFpsInput) return;
        const fps = clampCustomMaxFps(optVal, 12);
        animMaxFpsInput.value = String(fps);
        updateVideoDurationWarning();
      },
    });

    const videoDurationComboCtrl = createEditableCombo({
      rootEl: videoDurationCombo,
      inputEl: videoDurationSecInput,
      toggleBtn: videoDurationDropdownBtn,
      menuEl: videoDurationMenu,
      isOptionSelected: function (optVal, inputVal) {
        const parsed = Number(inputVal);
        if (inputVal === "" || !Number.isFinite(parsed)) return false;
        if (optVal === "full") {
          const media = cloakState.hiddenMedia;
          return Boolean(
            media &&
              media.kind === "video" &&
              Math.abs(parsed - getVideoMaxAvailDuration()) <= 0.05
          );
        }
        return Number(optVal) === parsed;
      },
      onSelect: function (optVal) {
        if (!videoDurationSecInput) return;
        const maxDur = getVideoMaxAvailDuration();
        let nextVal;
        if (optVal === "full") {
          nextVal = maxDur;
        } else {
          const parsed = Number(optVal);
          nextVal = Math.max(0.5, Math.min(maxDur, Number.isFinite(parsed) ? parsed : 3));
        }
        videoDurationSecInput.value = String(nextVal);
        updateVideoDurationWarning();
      },
    });

    document.addEventListener("pointerdown", function (e) {
      for (let i = 0; i < editableComboControllers.length; i++) {
        const ctrl = editableComboControllers[i];
        if (ctrl.rootEl && !ctrl.rootEl.contains(e.target)) {
          ctrl.close();
        }
      }
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        closeAllEditableCombos(null);
      }
    });

    function applyDefaultAnimParamsForMedia(media) {
      if (!media) return;
      if (media.kind === "video") {
        if (animMaxEdgeSelect) animMaxEdgeSelect.value = "480";
        if (animMaxFpsInput) animMaxFpsInput.value = "10";
        if (videoStartSecInput) videoStartSecInput.value = "0";
        if (videoSpeedSelect) videoSpeedSelect.value = "1";
        if (videoDurationSecInput) {
          const defDur = Math.min(3, Math.max(0.5, Math.round(media.durationSec * 10) / 10));
          videoDurationSecInput.value = String(defDur);
        }
      } else {
        if (animMaxEdgeSelect) animMaxEdgeSelect.value = "720";
        if (animMaxFpsInput) animMaxFpsInput.value = "12";
      }
      animMaxFpsComboCtrl.syncSelected();
      videoDurationComboCtrl.syncSelected();
    }

    function updateVideoDurationWarning() {
      if (!videoDurationWarn) return;
      const media = cloakState.hiddenMedia;
      if (!media || media.kind !== "video") {
        videoDurationWarn.textContent = "";
        videoDurationWarn.classList.add("is-hidden");
        return;
      }
      const startSec = Math.max(0, Number(videoStartSecInput ? videoStartSecInput.value : 0) || 0);
      const reqDur = Math.max(0.5, Number(videoDurationSecInput ? videoDurationSecInput.value : 3) || 3);
      const effDur = Math.min(reqDur, Math.max(0.1, media.durationSec - startSec));
      const speed = Math.max(0.25, Number(videoSpeedSelect ? videoSpeedSelect.value : 1) || 1);
      const fps = clampCustomMaxFps(animMaxFpsInput ? animMaxFpsInput.value : 10, 10);
      const estFrames = Math.max(2, Math.floor(effDur / (speed / fps)) + 1);
      if (effDur > 15 || estFrames > 150) {
        videoDurationWarn.textContent =
          "体积提醒：预计截取约 " +
          estFrames +
          " 帧（" +
          effDur.toFixed(1) +
          "s @ " +
          speed +
          "x），输出体积可能偏大，建议配合调小边长、降低帧率、提高倍速或启用「高清/极限压制」。";
        videoDurationWarn.classList.remove("is-hidden");
      } else {
        videoDurationWarn.textContent = "";
        videoDurationWarn.classList.add("is-hidden");
      }
    }

    function syncAnimParamsControls() {
      if (!animParamsCard) return;
      const media = cloakState.hiddenMedia;
      if (!media) {
        animParamsCard.classList.add("is-hidden");
        closeAllEditableCombos(null);
        updateVideoDurationWarning();
        return;
      }
      animParamsCard.classList.remove("is-hidden");
      if (animParamsTitle) {
        animParamsTitle.textContent =
          media.kind === "video"
            ? "视频抽帧参数"
            : media.kind === "gif"
              ? "GIF 动图参数"
              : "APNG 动图参数";
      }
      if (animParamsMeta) {
        animParamsMeta.textContent =
          media.kind === "video"
            ? media.width + "×" + media.height + " · " + media.durationSec.toFixed(1) + "s"
            : media.width + "×" + media.height + " · " + media.frameCount + " 帧";
      }
      if (videoTrimRow) {
        videoTrimRow.classList.toggle("is-hidden", media.kind !== "video");
      }
      if (videoTotalDurationNote) {
        videoTotalDurationNote.textContent =
          media.kind === "video" ? "视频总长 " + media.durationSec.toFixed(1) + "s" : "";
      }
      const compMode = animCompressionSelect ? animCompressionSelect.value : "hd";
      if (animExtremeSubRow) {
        animExtremeSubRow.classList.toggle("is-hidden", compMode !== "extreme");
      }
      if (animMaxEdgeSelect) animMaxEdgeSelect.disabled = cloakState.isBusy;
      animMaxFpsComboCtrl.setDisabled(cloakState.isBusy);
      animMaxFpsComboCtrl.syncSelected();
      if (videoStartSecInput) videoStartSecInput.disabled = cloakState.isBusy;
      videoDurationComboCtrl.setDisabled(cloakState.isBusy);
      videoDurationComboCtrl.syncSelected();
      if (videoSpeedSelect) videoSpeedSelect.disabled = cloakState.isBusy;
      if (animCompressionSelect) animCompressionSelect.disabled = cloakState.isBusy;
      if (animColorCountSelect) animColorCountSelect.disabled = cloakState.isBusy || compMode !== "extreme";
      updateVideoDurationWarning();
    }

    // ---- 贴图伪装实时编辑画布实例、白边调节与全屏专注模式（DOM Portal 防移动端露底） ----
    let stickerEditor = null;
    let isCanvasFullscreen = false;
    let savedFullscreenScrollY = 0;
    let stickerEditorOriginParent = null;
    let stickerEditorOriginNextSibling = null;
    let lastEditorState = {
      count: 0,
      selectedId: null,
      selectedStrokeWidth: 0,
      hasBase: false,
      hasLastSource: false,
      ready: false,
    };

    function syncStickerToolbarState(stateOverride) {
      const st = stateOverride || lastEditorState;
      const count = stickerEditor ? stickerEditor.getCount() : st.count;
      const hasSel = stickerEditor ? stickerEditor.hasSelected() : Boolean(st.selectedId);
      const hasBase = Boolean(cloakState.hiddenDecoded);
      const canDup = hasBase && (count > 0 || st.hasLastSource);

      if (stickerCountBadge) {
        stickerCountBadge.textContent = "贴纸：" + count;
      }
      if (addStickerBtn) {
        addStickerBtn.disabled = cloakState.isBusy || !canDup;
      }
      if (flipStickerBtn) {
        flipStickerBtn.disabled = cloakState.isBusy || !hasBase || !hasSel;
      }
      if (resetStickersBtn) {
        resetStickersBtn.disabled = cloakState.isBusy || !canDup;
      }
      if (stickerStrokeRange && stickerStrokeValue) {
        const sw = stickerEditor ? stickerEditor.getSelectedStrokeWidth() : 0;
        stickerStrokeRange.value = String(sw);
        stickerStrokeValue.textContent = String(sw);
        stickerStrokeRange.disabled = cloakState.isBusy || !hasBase || (count === 0 && !st.hasLastSource);
      }
      if (expandCanvasBtn) {
        expandCanvasBtn.disabled = cloakState.isBusy;
      }
    }

    function setCanvasFullscreen(active) {
      const next = Boolean(active && cloakState.mode === "sticker");
      if (isCanvasFullscreen === next) return;
      isCanvasFullscreen = next;

      if (next) {
        savedFullscreenScrollY = window.scrollY || window.pageYOffset || 0;
        if (stickerEditorCol && stickerEditorCol.parentNode !== document.body) {
          stickerEditorOriginParent = stickerEditorCol.parentNode;
          stickerEditorOriginNextSibling = stickerEditorCol.nextSibling;
          document.body.appendChild(stickerEditorCol);
        }
        if (stickerEditorCol) {
          stickerEditorCol.classList.add("is-fullscreen-portal");
        }
        document.documentElement.classList.add("is-canvas-fullscreen");
        document.body.classList.add("is-canvas-fullscreen");
        if (appShellEl) {
          appShellEl.classList.add("is-canvas-fullscreen");
        }
      } else {
        if (stickerEditorCol) {
          stickerEditorCol.classList.remove("is-fullscreen-portal");
          if (stickerEditorOriginParent && stickerEditorCol.parentNode !== stickerEditorOriginParent) {
            if (
              stickerEditorOriginNextSibling &&
              stickerEditorOriginNextSibling.parentNode === stickerEditorOriginParent
            ) {
              stickerEditorOriginParent.insertBefore(
                stickerEditorCol,
                stickerEditorOriginNextSibling
              );
            } else {
              stickerEditorOriginParent.appendChild(stickerEditorCol);
            }
          }
        }
        document.documentElement.classList.remove("is-canvas-fullscreen");
        document.body.classList.remove("is-canvas-fullscreen");
        if (appShellEl) {
          appShellEl.classList.remove("is-canvas-fullscreen");
        }
        window.scrollTo(0, savedFullscreenScrollY);
      }

      if (stickerEditor) {
        requestAnimationFrame(function () {
          stickerEditor.render();
        });
        setTimeout(function () {
          stickerEditor.render();
        }, 120);
      }
    }

    if (expandCanvasBtn) {
      expandCanvasBtn.addEventListener("click", function () {
        if (cloakState.isBusy) return;
        setCanvasFullscreen(true);
      });
    }

    if (exitFullscreenCanvasBtn) {
      exitFullscreenCanvasBtn.addEventListener("click", function () {
        setCanvasFullscreen(false);
      });
    }

    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && isCanvasFullscreen) {
        setCanvasFullscreen(false);
      }
    });

    if (stickerEditorCanvas && NS.StickerEditor) {
      stickerEditor = NS.StickerEditor.create({
        canvas: stickerEditorCanvas,
        emptyEl: stickerCanvasEmpty,
        onChange: function (st) {
          lastEditorState = st;
          syncStickerToolbarState(st);
        },
      });
    }

    if (addStickerBtn) {
      addStickerBtn.addEventListener("click", function () {
        if (!stickerEditor || cloakState.isBusy) return;
        stickerEditor.duplicateLastOrSelected();
      });
    }

    if (stickerStrokeRange) {
      stickerStrokeRange.addEventListener("input", function () {
        if (!stickerEditor || cloakState.isBusy) return;
        const val = NS.StickerEditor.clampStrokeWidth(stickerStrokeRange.value);
        if (stickerStrokeValue) stickerStrokeValue.textContent = String(val);
        stickerEditor.setSelectedStrokeWidth(val);
      });
    }

    if (flipStickerBtn) {
      flipStickerBtn.addEventListener("click", function () {
        if (!stickerEditor || cloakState.isBusy) return;
        stickerEditor.flipSelected();
      });
    }

    if (resetStickersBtn) {
      resetStickersBtn.addEventListener("click", function () {
        if (!stickerEditor || cloakState.isBusy) return;
        stickerEditor.resetStickers();
      });
    }

    // ---- 预设贴图库（Base64 Data URL 零跨域 + 支持拖拽精准投放与单击新增） ----
    const presetButtons = [];
    const presetSourceCache = new Map();
    let activePresetPath = null;

    function updatePresetSelectionUI() {
      for (let i = 0; i < presetButtons.length; i++) {
        const entry = presetButtons[i];
        const isSel = activePresetPath !== null && entry.key === activePresetPath;
        entry.btn.classList.toggle("is-selected", isSel);
        entry.btn.setAttribute("aria-selected", isSel ? "true" : "false");
      }
    }

    function setPresetButtonsDisabled(disabled) {
      for (let i = 0; i < presetButtons.length; i++) {
        presetButtons[i].btn.disabled = disabled;
      }
    }

    function dataUriToFile(dataUri, displayName) {
      const commaIdx = dataUri.indexOf(",");
      if (commaIdx < 0) {
        throw new Error("无效的内联贴图数据");
      }
      const header = dataUri.slice(0, commaIdx);
      const b64 = dataUri.slice(commaIdx + 1);
      const mimeMatch = header.match(/data:([^;]+);base64/i);
      const mime = mimeMatch ? mimeMatch[1] : "image/png";
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const extMap = {
        "image/png": ".png",
        "image/webp": ".webp",
        "image/jpeg": ".jpg",
        "image/gif": ".gif",
      };
      const ext = extMap[mime.toLowerCase()] || ".png";
      const fname = displayName.toLowerCase().endsWith(ext) ? displayName : displayName + ext;
      return new File([bytes], fname, { type: mime });
    }

    async function loadPresetStickerAsFile(item) {
      const rawName = (item && item.name ? String(item.name) : "sticker").trim() || "sticker";
      const src = item && item.path ? String(item.path) : "";
      if (!src) {
        throw new Error("预设贴图路径为空");
      }
      if (src.indexOf("data:") === 0) {
        return dataUriToFile(src, rawName);
      }
      const fallbackName = src.split("/").pop().split("?")[0] || rawName + ".png";
      const res = await window.fetch(src);
      if (!res.ok) {
        throw new Error("HTTP " + res.status);
      }
      const blob = await res.blob();
      return new File([blob], fallbackName, { type: blob.type || "image/png" });
    }

    async function resolvePresetSource(item, itemKey) {
      if (presetSourceCache.has(itemKey)) {
        return presetSourceCache.get(itemKey);
      }
      const file = await loadPresetStickerAsFile(item);
      const decoded = await decodeFileToRgba(file);
      const previewCanvas = document.createElement("canvas");
      previewCanvas.width = decoded.width;
      previewCanvas.height = decoded.height;
      const pCtx = previewCanvas.getContext("2d");
      pCtx.putImageData(
        new ImageData(
          new Uint8ClampedArray(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength),
          decoded.width,
          decoded.height
        ),
        0,
        0
      );
      const entry = {
        key: itemKey,
        name: item.name || file.name,
        file: file,
        decoded: decoded,
        canvas: previewCanvas,
      };
      presetSourceCache.set(itemKey, entry);
      return entry;
    }

    function applyPresetToCoverPreview(entry) {
      activePresetPath = entry.key;
      updatePresetSelectionUI();
      cloakState.coverFile = entry.file;
      cloakState.coverDecoded = entry.decoded;
      coverBox.setFilePreview(entry.file, "");
    }

    function initPresetStickerLibrary() {
      if (!stickerPresetSection || !stickerPresetTrack) return;
      const manifest = Array.isArray(root.STICKER_MANIFEST) ? root.STICKER_MANIFEST : [];
      if (manifest.length === 0) {
        stickerPresetSection.classList.add("is-hidden");
        return;
      }

      stickerPresetSection.classList.remove("is-hidden");
      if (stickerPresetCount) {
        stickerPresetCount.textContent = manifest.length + " 张";
      }

      const frag = document.createDocumentFragment();
      for (let i = 0; i < manifest.length; i++) {
        (function (item, idx) {
          const itemKey = "preset_" + idx + "_" + (item.name || "sticker");
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "sticker-preset-item";
          btn.setAttribute("role", "option");
          btn.setAttribute("aria-selected", "false");
          btn.title = "拖动到画布精准投放，或单击添加：" + (item.name || "贴纸");

          const img = document.createElement("img");
          img.src = item.path;
          img.alt = item.name || "预设贴纸";
          img.loading = "lazy";
          img.draggable = false;
          btn.appendChild(img);

          // 统一 Pointer Events 实现“单击直接添加 + 按住拖动到画布精准投放”（兼顾移动端横向滑动）
          btn.addEventListener("pointerdown", function (downEv) {
            if (cloakState.isBusy) return;
            if (downEv.pointerType === "mouse" && downEv.button !== 0) return;

            const isTouch = downEv.pointerType !== "mouse";
            const startX = downEv.clientX;
            const startY = downEv.clientY;
            const pointerId = downEv.pointerId;
            let dragging = false;
            let cancelledForScroll = false;
            let ghostEl = null;
            let resolvedEntry = presetSourceCache.get(itemKey) || null;

            // 预热解码，保证拖拽松手瞬间无延迟投放
            const resolvePromise = resolvedEntry
              ? Promise.resolve(resolvedEntry)
              : resolvePresetSource(item, itemKey)
                  .then(function (en) {
                    resolvedEntry = en;
                    return en;
                  })
                  .catch(function () {
                    return null;
                  });

            function createGhost(x, y) {
              const el = document.createElement("div");
              el.className = "sticker-drag-ghost";
              const gImg = document.createElement("img");
              gImg.src = item.path;
              gImg.alt = "";
              el.appendChild(gImg);
              el.style.left = x + "px";
              el.style.top = y + "px";
              document.body.appendChild(el);
              return el;
            }

            function cleanupDrag() {
              window.removeEventListener("pointermove", onMove, true);
              window.removeEventListener("pointerup", onUp, true);
              window.removeEventListener("pointercancel", onCancel, true);
              if (ghostEl && ghostEl.parentNode) {
                ghostEl.parentNode.removeChild(ghostEl);
              }
              ghostEl = null;
              if (stickerEditor) {
                stickerEditor.setDropPreview(null);
              }
            }

            function onMove(moveEv) {
              if (moveEv.pointerId !== pointerId || cancelledForScroll) return;
              const dx = moveEv.clientX - startX;
              const dy = moveEv.clientY - startY;

              if (!dragging) {
                if (isTouch) {
                  // 手机端左右滑优先让给贴图栏横向滚动；明显向下拉向画布时触发精准拖拽投放
                  if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.1) {
                    cancelledForScroll = true;
                    cleanupDrag();
                    return;
                  }
                  if (dy > 14 && dy > Math.abs(dx) * 1.15) {
                    dragging = true;
                    ghostEl = createGhost(moveEv.clientX, moveEv.clientY);
                  } else {
                    return;
                  }
                } else {
                  if (Math.hypot(dx, dy) > 6) {
                    dragging = true;
                    ghostEl = createGhost(moveEv.clientX, moveEv.clientY);
                  } else {
                    return;
                  }
                }
              }

              moveEv.preventDefault();
              if (ghostEl) {
                ghostEl.style.left = moveEv.clientX + "px";
                ghostEl.style.top = moveEv.clientY + "px";
              }
              if (stickerEditor) {
                const info = stickerEditor.screenPointToCanvasInfo(
                  moveEv.clientX,
                  moveEv.clientY
                );
                if (info.insideCanvas) {
                  stickerEditor.setDropPreview({
                    canvasX: info.canvasX,
                    canvasY: info.canvasY,
                    name: item.name || "贴纸",
                    canvas: resolvedEntry ? resolvedEntry.canvas : null,
                  });
                } else {
                  stickerEditor.setDropPreview(null);
                }
              }
            }

            async function onUp(upEv) {
              if (upEv.pointerId !== pointerId) return;
              const wasDragging = dragging;
              const dropX = upEv.clientX;
              const dropY = upEv.clientY;
              cleanupDrag();
              if (cancelledForScroll) return;

              try {
                const entry = resolvedEntry || (await resolvePromise);
                if (!entry) {
                  setCloakStatus("加载预设贴图失败，请重试。", "warning");
                  return;
                }
                applyPresetToCoverPreview(entry);

                if (wasDragging && stickerEditor) {
                  const info = stickerEditor.screenPointToCanvasInfo(dropX, dropY);
                  if (info.insideCanvas) {
                    const placed = stickerEditor.dropStickerAtClientPoint(entry, dropX, dropY);
                    if (placed) {
                      setCloakStatus("已精准投放贴图：" + entry.name, "info");
                    } else {
                      setCloakStatus(
                        "已选贴图「" + entry.name + "」，请先导入里层。",
                        "info"
                      );
                    }
                  }
                } else if (stickerEditor) {
                  // 单击预设贴图直接往画布中央新增一个贴图
                  const placed = stickerEditor.addStickerWithSource(entry);
                  if (placed) {
                    setCloakStatus("已添加贴图：" + entry.name, "info");
                  } else {
                    setCloakStatus(
                      "已选贴图「" + entry.name + "」，请先导入里层。",
                      "info"
                    );
                  }
                }
              } catch (err) {
                setCloakStatus(
                  "加载预设贴图失败：" + (err && err.message ? err.message : err),
                  "warning"
                );
              }
            }

            function onCancel(cancelEv) {
              if (cancelEv.pointerId !== pointerId) return;
              cleanupDrag();
            }

            window.addEventListener("pointermove", onMove, true);
            window.addEventListener("pointerup", onUp, true);
            window.addEventListener("pointercancel", onCancel, true);
          });

          presetButtons.push({ key: itemKey, btn: btn });
          frag.appendChild(btn);
        })(manifest[i], i);
      }

      stickerPresetTrack.innerHTML = "";
      stickerPresetTrack.appendChild(frag);

      // PC 端支持在预设贴图栏上直接滚动鼠标滚轮横向浏览
      stickerPresetTrack.addEventListener(
        "wheel",
        function (ev) {
          if (stickerPresetTrack.scrollWidth <= stickerPresetTrack.clientWidth) return;
          if (Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) && ev.deltaY !== 0) {
            ev.preventDefault();
            stickerPresetTrack.scrollLeft += ev.deltaY;
          }
        },
        { passive: false }
      );
    }

    initPresetStickerLibrary();

    async function decodeAndAddCustomCoverToEditor(file) {
      const token = ++cloakState.coverLoadToken;
      try {
        const decoded = await decodeFileToRgba(file);
        if (token !== cloakState.coverLoadToken || cloakState.coverFile !== file) return null;
        cloakState.coverDecoded = decoded;
        if (stickerEditor) {
          const placed = stickerEditor.addStickerWithSource({
            key: "custom_" + Date.now() + "_" + file.name,
            name: ApngEngine.getStem(file.name) || file.name,
            decoded: decoded,
          });
          if (placed) {
            setCloakStatus("已新增自定义贴图：" + file.name, "info");
          } else {
            setCloakStatus("已选贴图「" + file.name + "」，请先导入里层。", "info");
          }
        }
        syncStickerToolbarState();
        return decoded;
      } catch (err) {
        if (token === cloakState.coverLoadToken) {
          cloakState.coverDecoded = null;
          syncStickerToolbarState();
          setCloakStatus("贴图解码失败：" + (err && err.message ? err.message : err), "error");
        }
        return null;
      }
    }

    function refreshHiddenInputBoxPreview() {
      const file = cloakState.hiddenSingleFile;
      if (!file) return;
      const media = cloakState.hiddenMedia;
      if (media && media.file === file) {
        if (media.kind === "video" && media.previewBlob) {
          hiddenBox.setBlobPreview(
            media.previewBlob,
            file.name,
            media.width,
            media.height,
            "短视频 " + media.durationSec.toFixed(1) + "s"
          );
          return;
        }
        if (media.kind === "gif") {
          hiddenBox.setFilePreview(file, "GIF 动图 · " + media.frameCount + " 帧");
          return;
        }
        if (media.kind === "apng") {
          hiddenBox.setFilePreview(file, "APNG 动图 · " + media.frameCount + " 帧");
          return;
        }
      }
      hiddenBox.setFilePreview(file, cloakState.mode === "sticker" ? "里层" : "单图模式");
    }

    async function decodeAndFeedHiddenForEditor(file) {
      if (
        cloakState.hiddenMedia &&
        cloakState.hiddenMedia.file === file &&
        cloakState.hiddenMedia.firstFrameDecoded
      ) {
        cloakState.hiddenDecoded = cloakState.hiddenMedia.firstFrameDecoded;
        if (stickerEditor) {
          stickerEditor.setBaseDecoded(cloakState.hiddenDecoded);
        }
        syncStickerToolbarState();
        return cloakState.hiddenDecoded;
      }
      const token = ++cloakState.hiddenLoadToken;
      try {
        const decoded = await decodeFileToRgba(file);
        if (token !== cloakState.hiddenLoadToken || cloakState.hiddenSingleFile !== file) return null;
        cloakState.hiddenDecoded = decoded;
        if (stickerEditor) {
          stickerEditor.setBaseDecoded(decoded);
        }
        syncStickerToolbarState();
        return decoded;
      } catch (err) {
        if (token === cloakState.hiddenLoadToken) {
          cloakState.hiddenDecoded = null;
          if (stickerEditor) stickerEditor.setBaseDecoded(null);
          syncStickerToolbarState();
          setCloakStatus("里层解码失败：" + (err && err.message ? err.message : err), "error");
        }
        return null;
      }
    }

    async function loadSingleHiddenMedia(file) {
      const token = ++cloakState.hiddenLoadToken;
      cloakState.hiddenSingleFile = file;
      cloakState.hiddenDecoded = null;
      cloakState.hiddenMedia = null;
      cloakState.hiddenBatchFiles = [];
      cloakState.hiddenBatchFolderName = "";
      syncAnimParamsControls();
      syncFlashPhotoControls();
      syncProtectionControls();

      // 1. 常见视频格式（MP4 / MOV / WebM / M4V / MKV / AVI / OGV 等）
      if (isSupportedVideoFile(file)) {
        setCloakStatus("正在解析视频首帧：" + file.name + " ...", "info");
        try {
          const probe = await probeVideoAndExtractFrame(file, 0);
          if (token !== cloakState.hiddenLoadToken || cloakState.hiddenSingleFile !== file) {
            return;
          }
          const media = {
            kind: "video",
            file: file,
            width: probe.width,
            height: probe.height,
            durationSec: probe.durationSec,
            firstFrameDecoded: probe.firstFrameDecoded,
            previewBlob: probe.previewBlob,
          };
          cloakState.hiddenMedia = media;
          cloakState.hiddenDecoded = probe.firstFrameDecoded;
          applyDefaultAnimParamsForMedia(media);
          refreshHiddenInputBoxPreview();
          syncAnimParamsControls();
          syncFlashPhotoControls();
          syncProtectionControls();
          if (cloakState.mode === "sticker" && stickerEditor) {
            stickerEditor.setBaseDecoded(probe.firstFrameDecoded);
            syncStickerToolbarState();
          }
          setCloakStatus(
            "已加载视频里层：" +
              file.name +
              "（" +
              probe.width +
              "×" +
              probe.height +
              " · " +
              probe.durationSec.toFixed(1) +
              "s），默认抽帧 480px / 10 fps。",
            "info"
          );
        } catch (err) {
          if (token !== cloakState.hiddenLoadToken) return;
          cloakState.hiddenSingleFile = null;
          cloakState.hiddenDecoded = null;
          cloakState.hiddenMedia = null;
          hiddenBox.clear();
          if (stickerEditor) stickerEditor.setBaseDecoded(null);
          syncStickerToolbarState();
          syncAnimParamsControls();
          syncFlashPhotoControls();
          syncProtectionControls();
          setCloakStatus(
            err && err.message ? err.message : VIDEO_UNSUPPORTED_CODEC_MSG,
            "error"
          );
        }
        return;
      }

      // 2. 检查是否为多帧 GIF 或多帧 APNG
      try {
        const raw = new Uint8Array(await file.arrayBuffer());
        if (token !== cloakState.hiddenLoadToken || cloakState.hiddenSingleFile !== file) {
          return;
        }

        if (GifDecoder && GifDecoder.hasGifSignature(raw)) {
          const info = GifDecoder.inspectGif(raw);
          if (info && info.isAnimated) {
            setCloakStatus("正在解析 GIF 动图帧：" + file.name + " ...", "info");
            await yieldToUI();
            const decodedGif = GifDecoder.decodeGifFrames(raw);
            if (token !== cloakState.hiddenLoadToken || cloakState.hiddenSingleFile !== file) {
              return;
            }
            if (decodedGif.frames.length >= 2) {
              const firstDecoded = {
                width: decodedGif.width,
                height: decodedGif.height,
                data: decodedGif.frames[0].rgba,
              };
              const media = {
                kind: "gif",
                file: file,
                width: decodedGif.width,
                height: decodedGif.height,
                frameCount: decodedGif.frames.length,
                decodedFrames: decodedGif.frames,
                firstFrameDecoded: firstDecoded,
              };
              cloakState.hiddenMedia = media;
              cloakState.hiddenDecoded = firstDecoded;
              applyDefaultAnimParamsForMedia(media);
              refreshHiddenInputBoxPreview();
              syncAnimParamsControls();
              syncFlashPhotoControls();
              syncProtectionControls();
              if (cloakState.mode === "sticker" && stickerEditor) {
                stickerEditor.setBaseDecoded(firstDecoded);
                syncStickerToolbarState();
              }
              setCloakStatus(
                "已加载 GIF 动态里层：" +
                  file.name +
                  "（" +
                  decodedGif.width +
                  "×" +
                  decodedGif.height +
                  " · " +
                  decodedGif.frames.length +
                  " 帧），默认限制 720px / 12 fps。",
                "info"
              );
              return;
            }
          }
        } else if (PngCodec.hasPngSignature(raw)) {
          let isAnimApng = false;
          try {
            const chunks = PngCodec.parseChunks(raw);
            for (let ci = 0; ci < chunks.length; ci++) {
              if (chunks[ci].type === "acTL" && chunks[ci].data.length >= 8) {
                const nFrames = PngCodec.readU32BE(chunks[ci].data, 0);
                if (nFrames >= 2) {
                  isAnimApng = true;
                }
                break;
              }
            }
          } catch (_ignoreApngInspect) {}

          if (isAnimApng) {
            setCloakStatus("正在解析 APNG 动图帧：" + file.name + " ...", "info");
            await yieldToUI();
            const decodedApng = ApngEngine.decodeApngFrames(raw);
            if (token !== cloakState.hiddenLoadToken || cloakState.hiddenSingleFile !== file) {
              return;
            }
            if (decodedApng.frames.length >= 2) {
              const firstDecoded = {
                width: decodedApng.width,
                height: decodedApng.height,
                data: decodedApng.frames[0].rgba,
              };
              const media = {
                kind: "apng",
                file: file,
                width: decodedApng.width,
                height: decodedApng.height,
                frameCount: decodedApng.frames.length,
                decodedFrames: decodedApng.frames,
                firstFrameDecoded: firstDecoded,
              };
              cloakState.hiddenMedia = media;
              cloakState.hiddenDecoded = firstDecoded;
              applyDefaultAnimParamsForMedia(media);
              refreshHiddenInputBoxPreview();
              syncAnimParamsControls();
              syncFlashPhotoControls();
              syncProtectionControls();
              if (cloakState.mode === "sticker" && stickerEditor) {
                stickerEditor.setBaseDecoded(firstDecoded);
                syncStickerToolbarState();
              }
              setCloakStatus(
                "已加载 APNG 动态里层：" +
                  file.name +
                  "（" +
                  decodedApng.width +
                  "×" +
                  decodedApng.height +
                  " · " +
                  decodedApng.frames.length +
                  " 帧），默认限制 720px / 12 fps。",
                "info"
              );
              return;
            }
          }
        }
      } catch (_mediaErr) {
        // 动图探测异常时退回静态图片解码
      }

      if (token !== cloakState.hiddenLoadToken || cloakState.hiddenSingleFile !== file) {
        return;
      }

      // 3. 常规静态图片
      syncAnimParamsControls();
      syncFlashPhotoControls();
      syncProtectionControls();
      if (cloakState.mode === "sticker") {
        hiddenBox.setFilePreview(file, "里层");
        setCloakStatus("已加载里层：" + file.name, "info");
        decodeAndFeedHiddenForEditor(file);
      } else {
        hiddenBox.setFilePreview(file, "单图模式");
        setCloakStatus("已加载单张里层：" + file.name, "info");
      }
    }

    async function ensureStickerEditorSynced() {
      const tasks = [];
      if (cloakState.hiddenSingleFile && !cloakState.hiddenDecoded) {
        tasks.push(decodeAndFeedHiddenForEditor(cloakState.hiddenSingleFile));
      } else if (cloakState.hiddenDecoded && stickerEditor) {
        stickerEditor.setBaseDecoded(cloakState.hiddenDecoded);
      }

      // 若切换模式前在整图模式已导入表层且画布尚无贴纸，则自动将其作为首张贴纸加入画布
      if (
        cloakState.coverFile &&
        stickerEditor &&
        stickerEditor.getCount() === 0 &&
        !lastEditorState.hasLastSource
      ) {
        if (!cloakState.coverDecoded) {
          tasks.push(decodeAndAddCustomCoverToEditor(cloakState.coverFile));
        } else {
          stickerEditor.addStickerWithSource({
            key: "cover_" + cloakState.coverFile.name,
            name: ApngEngine.getStem(cloakState.coverFile.name) || cloakState.coverFile.name,
            decoded: cloakState.coverDecoded,
          });
        }
      }

      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
      syncStickerToolbarState();
      if (stickerEditor) {
        requestAnimationFrame(function () {
          stickerEditor.render();
        });
      }
    }

    function setCloakMode(nextMode) {
      if (cloakState.isBusy) return;
      const normalized = nextMode === "sticker" ? "sticker" : "full";
      if (cloakState.mode === normalized) return;
      if (normalized !== "sticker" && isCanvasFullscreen) {
        setCanvasFullscreen(false);
      }
      cloakState.mode = normalized;
      const isSticker = normalized === "sticker";

      if (appShellEl) {
        appShellEl.classList.toggle("is-sticker-mode", isSticker);
      }
      if (modeFullBtn) {
        modeFullBtn.classList.toggle("is-active", !isSticker);
        modeFullBtn.setAttribute("aria-selected", isSticker ? "false" : "true");
      }
      if (modeStickerBtn) {
        modeStickerBtn.classList.toggle("is-active", isSticker);
        modeStickerBtn.setAttribute("aria-selected", isSticker ? "true" : "false");
      }
      if (stickerEditorCol) {
        stickerEditorCol.setAttribute("aria-hidden", isSticker ? "false" : "true");
      }
      if (importHiddenFolderBtn) {
        importHiddenFolderBtn.classList.toggle("is-hidden", isSticker);
      }
      if (resizeModeRow) {
        resizeModeRow.classList.toggle("is-hidden", isSticker);
      }
      if (phashCheckLabel) {
        phashCheckLabel.classList.toggle("is-hidden", isSticker);
      }
      if (hiddenMobileNote) {
        hiddenMobileNote.classList.toggle("is-hidden", isSticker);
      }
      if (hiddenFileInput) {
        if (isSticker) {
          hiddenFileInput.removeAttribute("multiple");
        } else {
          hiddenFileInput.setAttribute("multiple", "");
        }
      }

      if (isSticker) {
        if (coverSectionLabel) coverSectionLabel.textContent = "贴图";
        if (coverHelpPopover) {
          coverHelpPopover.textContent =
            "上传自定义透明底 PNG 贴图直接新增到画布，支持与上方预设贴图库自由混搭多种贴图";
        }
        if (coverPlaceholderTitle) coverPlaceholderTitle.textContent = "贴图";
        coverBox.setDefaultPlaceholder("导入拖入 贴图");

        if (hiddenSectionLabel) hiddenSectionLabel.textContent = "里层";
        if (hiddenHelpPopover) {
          hiddenHelpPopover.textContent =
            "贴图伪装模式下仅支持导入单张里层，合成的新表层与里层尺寸 1:1 保持一致";
        }
        if (hiddenPlaceholderTitle) hiddenPlaceholderTitle.textContent = "里层";
        hiddenBox.setDefaultPlaceholder("导入拖入 里层");

        if (protectionHelpPopover) {
          protectionHelpPopover.textContent =
            "贴图模式下仅对里层应用 AI 对抗噪点与随机哈希扰动（自动跳过 pHash 微裁切以防查看原图跳动）；取消勾选则跳过全部保护";
        }

        if (!cloakState.hiddenSingleFile && cloakState.hiddenBatchFiles.length > 0) {
          const firstFile = cloakState.hiddenBatchFiles[0];
          cloakState.hiddenBatchFiles = [];
          cloakState.hiddenBatchFolderName = "";
          loadSingleHiddenMedia(firstFile);
        } else if (cloakState.hiddenSingleFile) {
          refreshHiddenInputBoxPreview();
        }

        syncProtectionControls();
        syncFlashPhotoControls();
        syncAnimParamsControls();
        ensureStickerEditorSynced();
        setCloakStatus(
          "已切换至【贴图伪装（高级微调）】模式：导入里层后，可直接拖动或点击预设贴图自由混搭遮挡。",
          "info"
        );
      } else {
        if (coverSectionLabel) coverSectionLabel.textContent = "表层";
        if (coverHelpPopover) {
          coverHelpPopover.textContent =
            "请定期更换表层，长期使用同一表层伪装 r18 图会导致使用该表层就发不出";
        }
        if (coverPlaceholderTitle) coverPlaceholderTitle.textContent = "表层";
        coverBox.setDefaultPlaceholder("导入拖入 图片");

        if (hiddenSectionLabel) hiddenSectionLabel.textContent = "里层";
        if (hiddenHelpPopover) {
          hiddenHelpPopover.textContent = "支持多选图片、文件夹批量，或直接导入 GIF/APNG 动图与常见视频";
        }
        if (hiddenPlaceholderTitle) hiddenPlaceholderTitle.textContent = "里层";
        hiddenBox.setDefaultPlaceholder("支持多选、动图/视频导入");

        if (protectionHelpPopover) {
          protectionHelpPopover.textContent =
            "仅作用于里层与输出哈希（AI 对抗噪点、pHash 扰动、随机哈希扰动），不影响表层清晰度与体积；取消勾选则跳过全部保护";
        }

        if (cloakState.hiddenSingleFile) {
          refreshHiddenInputBoxPreview();
        }

        syncProtectionControls();
        syncFlashPhotoControls();
        syncAnimParamsControls();
        setCloakStatus("已切换至【整图伪装】模式，保留当前已导入图片。", "info");
      }
    }

    if (modeFullBtn) {
      modeFullBtn.addEventListener("click", function () {
        setCloakMode("full");
      });
    }
    if (modeStickerBtn) {
      modeStickerBtn.addEventListener("click", function () {
        setCloakMode("sticker");
      });
    }

    bindCardCollapseToggle(coverHintToggleBtn, coverHintBody);
    bindCardCollapseToggle(protectionToggleBtn, protectionBody);
    bindCardCollapseToggle(flashPhotoToggleBtn, flashPhotoBody);

    coverHintCheck.addEventListener("change", syncCoverHintControls);
    coverHintPosSelect.addEventListener("change", updateCoverHintSummary);
    coverHintFontSizeInput.addEventListener("change", function () {
      coverHintFontSizeInput.value = String(clampCoverHintFontSize(coverHintFontSizeInput.value));
      updateCoverHintSummary();
    });
    coverHintFontSizeInput.addEventListener("input", updateCoverHintSummary);
    coverHintTextInput.addEventListener("input", updateCoverHintSummary);

    protectionMasterCheck.addEventListener("change", function () {
      if (!isAnimatedHidden()) {
        savedProtectionMasterChecked = protectionMasterCheck.checked;
      }
      syncProtectionControls();
    });
    noiseLevelSelect.addEventListener("change", updateProtectionSummary);
    phashPerturbCheck.addEventListener("change", updateProtectionSummary);
    hashPerturbCheck.addEventListener("change", updateProtectionSummary);

    if (flashPhotoCheck) {
      flashPhotoCheck.addEventListener("change", function () {
        if (flashPhotoCheck.checked && flashPhotoBody && flashPhotoBody.classList.contains("is-collapsed")) {
          flashPhotoBody.classList.remove("is-collapsed");
          if (flashPhotoToggleBtn) {
            flashPhotoToggleBtn.setAttribute("aria-expanded", "true");
            flashPhotoToggleBtn.textContent = "收起 ▾";
          }
        }
        syncFlashPhotoControls();
      });
    }
    if (flashDurationInput) {
      flashDurationInput.addEventListener("change", function () {
        const clamped = clampFlashDurationMs(flashDurationInput.value);
        flashDurationInput.value = String(clamped);
        syncFlashPhotoControls();
      });
      flashDurationInput.addEventListener("input", function () {
        syncFlashPhotoControls();
      });
    }
    for (let i = 0; i < flashPresetBtns.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          if (btn.disabled || !flashDurationInput) return;
          const ms = clampFlashDurationMs(btn.getAttribute("data-flash-ms"));
          flashDurationInput.value = String(ms);
          syncFlashPhotoControls();
        });
      })(flashPresetBtns[i]);
    }

    if (videoStartSecInput) {
      videoStartSecInput.addEventListener("change", async function () {
        const media = cloakState.hiddenMedia;
        if (!media || media.kind !== "video") return;
        const maxStart = Math.max(0, Number((media.durationSec - 0.1).toFixed(1)));
        let val = Number(videoStartSecInput.value);
        if (!Number.isFinite(val) || val < 0) val = 0;
        if (val > maxStart) val = maxStart;
        videoStartSecInput.value = String(val);
        updateVideoDurationWarning();

        const targetFile = media.file;
        try {
          const probe = await probeVideoAndExtractFrame(targetFile, val);
          if (!cloakState.hiddenMedia || cloakState.hiddenMedia.file !== targetFile) return;
          cloakState.hiddenMedia.firstFrameDecoded = probe.firstFrameDecoded;
          cloakState.hiddenMedia.previewBlob = probe.previewBlob;
          cloakState.hiddenDecoded = probe.firstFrameDecoded;
          refreshHiddenInputBoxPreview();
          if (cloakState.mode === "sticker" && stickerEditor) {
            stickerEditor.setBaseDecoded(probe.firstFrameDecoded);
            syncStickerToolbarState();
          }
        } catch (_ignore) {}
      });
    }

    if (videoDurationSecInput) {
      videoDurationSecInput.addEventListener("change", function () {
        const maxDur = getVideoMaxAvailDuration();
        let val = Number(videoDurationSecInput.value);
        if (!Number.isFinite(val)) val = 3;
        val = Math.max(0.5, Math.min(maxDur, val));
        videoDurationSecInput.value = String(val);
        videoDurationComboCtrl.syncSelected();
        updateVideoDurationWarning();
      });
      videoDurationSecInput.addEventListener("input", function () {
        videoDurationComboCtrl.syncSelected();
        updateVideoDurationWarning();
      });
    }

    if (videoSpeedSelect) {
      videoSpeedSelect.addEventListener("change", updateVideoDurationWarning);
    }
    if (animMaxFpsInput) {
      animMaxFpsInput.addEventListener("change", function () {
        const defFps =
          cloakState.hiddenMedia && cloakState.hiddenMedia.kind === "video" ? 10 : 12;
        const clamped = clampCustomMaxFps(animMaxFpsInput.value, defFps);
        animMaxFpsInput.value = String(clamped);
        animMaxFpsComboCtrl.syncSelected();
        updateVideoDurationWarning();
      });
      animMaxFpsInput.addEventListener("input", function () {
        animMaxFpsComboCtrl.syncSelected();
        updateVideoDurationWarning();
      });
    }
    if (animCompressionSelect) {
      animCompressionSelect.addEventListener("change", syncAnimParamsControls);
    }

    syncCoverHintControls();
    syncProtectionControls();
    syncFlashPhotoControls();
    syncAnimParamsControls();

    function setCloakStatus(text, level) {
      cloakStatusBar.textContent = text;
      cloakStatusBar.setAttribute("data-level", level || "info");
    }

    function setCloakBusy(busy) {
      cloakState.isBusy = busy;
      generateBtn.disabled = busy;
      if (modeFullBtn) modeFullBtn.disabled = busy;
      if (modeStickerBtn) modeStickerBtn.disabled = busy;
      resizeModeSelect.disabled = busy;
      coverHintCheck.disabled = busy;
      syncCoverHintControls();
      protectionMasterCheck.disabled = busy;
      syncProtectionControls();
      syncFlashPhotoControls();
      syncAnimParamsControls();
      syncStickerToolbarState();
      syncCloakPreviewToggle();
      setPresetButtonsDisabled(busy);
      importHiddenFolderBtn.disabled = busy;
      if (SUPPORTS_DIR_PICKER) {
        chooseBatchExportDirBtn.disabled = busy;
        clearBatchExportDirBtn.disabled = busy;
      }
    }

    function onCoverSelected(file, selectOptions) {
      if (!isSupportedImageFile(file)) {
        setCloakStatus("不支持的图片格式：" + file.name, "error");
        return;
      }
      if (!selectOptions || !selectOptions.keepPresetSelection) {
        activePresetPath = null;
        updatePresetSelectionUI();
      }
      cloakState.coverFile = file;
      cloakState.coverDecoded = null;
      coverBox.setFilePreview(file, "");
      if (cloakState.mode === "sticker") {
        setCloakStatus("正在新增贴图：" + file.name + " ...", "info");
        decodeAndAddCustomCoverToEditor(file);
      } else {
        setCloakStatus("已加载表层：" + file.name, "info");
      }
    }

    function onHiddenSingleSelected(file) {
      if (!isSupportedHiddenFile(file)) {
        setCloakStatus("不支持的里层格式：" + file.name + "（支持静态图、GIF/APNG 动图及常见视频格式）", "error");
        return;
      }
      loadSingleHiddenMedia(file);
    }

    function onHiddenBatchSelected(folderName, files) {
      const valid = files.filter(function (f) {
        return isSupportedImageFile(f);
      });
      valid.sort(function (a, b) {
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

      if (valid.length === 0) {
        setCloakStatus("文件夹“" + folderName + "”中未找到支持的图片文件。", "warning");
        return;
      }
      if (cloakState.mode === "sticker") {
        onHiddenSingleSelected(valid[0]);
        return;
      }
      cloakState.hiddenLoadToken++;
      cloakState.hiddenSingleFile = null;
      cloakState.hiddenDecoded = null;
      cloakState.hiddenMedia = null;
      cloakState.hiddenBatchFiles = valid;
      cloakState.hiddenBatchFolderName = folderName;
      syncAnimParamsControls();
      syncFlashPhotoControls();
      syncProtectionControls();
      hiddenBox.setFolderBatchPreview(folderName, valid);
      setCloakStatus(
        "已进入批量模式：共加载 " + valid.length + " 张里层（来源：" + folderName + "）。",
        "info"
      );
    }

    bindDropAndClickZone(coverBox.el, coverFileInput, {
      allowFolder: false,
      onSingleFile: onCoverSelected,
      onInvalidDrop: function (msg) {
        setCloakStatus(msg, "warning");
      },
    });

    bindDropAndClickZone(hiddenBox.el, hiddenFileInput, {
      allowFolder: function () {
        return cloakState.mode === "full";
      },
      onSingleFile: onHiddenSingleSelected,
      onFolderFiles: onHiddenBatchSelected,
      onMultiFiles: function (files) {
        const valid = files.filter(function (f) {
          return isSupportedHiddenFile(f);
        });
        if (valid.length === 0) {
          setCloakStatus("所选文件中没有支持的图片或视频格式。", "warning");
          return;
        }
        if (cloakState.mode === "sticker" || valid.length === 1) {
          onHiddenSingleSelected(valid[0]);
        } else {
          const validImgs = valid.filter(function (f) {
            return isSupportedImageFile(f);
          });
          if (validImgs.length === 0) {
            onHiddenSingleSelected(valid[0]);
          } else {
            onHiddenBatchSelected("多选文件", validImgs);
          }
        }
      },
      onInvalidDrop: function (msg) {
        setCloakStatus(msg, "warning");
      },
    });

    importHiddenFolderBtn.addEventListener("click", function () {
      hiddenFolderInput.click();
    });

    hiddenFolderInput.addEventListener("change", function () {
      const files = Array.from(hiddenFolderInput.files || []);
      hiddenFolderInput.value = "";
      if (files.length === 0) return;
      const rel = files[0].webkitRelativePath || "";
      const folderName = rel.indexOf("/") > 0 ? rel.split("/")[0] : "已选文件夹";
      onHiddenBatchSelected(folderName, files);
    });

    chooseBatchExportDirBtn.addEventListener("click", async function () {
      try {
        const handle = await pickDirectorySafely();
        if (handle) {
          cloakState.exportDirHandle = handle;
          batchExportDirDisplay.value = handle.name;
          setCloakStatus(
            "已设置导出目录：" + handle.name + "（单图及批量生成完成后均会自动无覆盖保存至此目录）",
            "info"
          );
        }
      } catch (err) {
        setCloakStatus("选择目录失败：" + (err.message || err), "error");
      }
    });

    clearBatchExportDirBtn.addEventListener("click", function () {
      cloakState.exportDirHandle = null;
      batchExportDirDisplay.value = "";
    });

    function getCurrentCoverHintOptions() {
      const clampedSize = clampCoverHintFontSize(coverHintFontSizeInput.value);
      coverHintFontSizeInput.value = String(clampedSize);
      return {
        enabled: coverHintCheck.checked,
        position: coverHintPosSelect.value,
        text: coverHintTextInput.value,
        fontSize: clampedSize,
      };
    }

    function getCurrentProtectionOptions() {
      if (isAnimatedHidden() || !protectionMasterCheck.checked) {
        return {
          noiseLevel: "off",
          enablePhashPerturb: false,
          enableHashPerturb: false,
        };
      }
      const isSticker = cloakState.mode === "sticker";
      return {
        noiseLevel: noiseLevelSelect.value,
        // 贴图伪装模式下强制跳过 pHash 微裁切扰动，避免查看原图时画面微跳
        enablePhashPerturb: isSticker ? false : phashPerturbCheck.checked,
        enableHashPerturb: hashPerturbCheck.checked,
      };
    }

    function getCurrentFlashOptions() {
      const enabled = Boolean(
        flashPhotoCheck && flashPhotoCheck.checked && !isAnimatedHidden()
      );
      const ms = clampFlashDurationMs(flashDurationInput ? flashDurationInput.value : 500);
      if (flashDurationInput) flashDurationInput.value = String(ms);
      return { enabled: enabled, durationMs: ms };
    }

    function getCurrentAnimOptions() {
      const defFps =
        cloakState.hiddenMedia && cloakState.hiddenMedia.kind === "video" ? 10 : 12;
      const maxEdge = animMaxEdgeSelect ? Number(animMaxEdgeSelect.value) || 0 : 720;
      const maxFps = clampCustomMaxFps(animMaxFpsInput ? animMaxFpsInput.value : defFps, defFps);
      if (animMaxFpsInput) animMaxFpsInput.value = String(maxFps);
      const startSec = videoStartSecInput ? Math.max(0, Number(videoStartSecInput.value) || 0) : 0;
      const durationSec = videoDurationSecInput
        ? Math.max(0.5, Number(videoDurationSecInput.value) || 3)
        : 3;
      const speed = videoSpeedSelect ? Math.max(0.25, Number(videoSpeedSelect.value) || 1) : 1;
      const compressionMode = animCompressionSelect ? animCompressionSelect.value : "hd";
      const colorCount = animColorCountSelect ? Number(animColorCountSelect.value) || 128 : 128;
      return {
        maxEdge: maxEdge,
        maxFps: maxFps,
        startSec: startSec,
        durationSec: durationSec,
        speed: speed,
        compressionMode: compressionMode,
        colorCount: colorCount,
      };
    }

    async function prepareAnimatedHiddenFrames(media, animOpts) {
      if (media.kind === "video") {
        setCloakStatus("正在从视频逐帧截取画面...", "info");
        await yieldToUI();
        return extractVideoFrames(
          media.file,
          animOpts.startSec,
          animOpts.durationSec,
          animOpts.maxEdge,
          animOpts.maxFps,
          animOpts.speed,
          function (done, total) {
            setCloakStatus("正在截取视频帧 (" + done + "/" + total + ")...", "info");
          }
        );
      }

      const decimated = decimateFramesByMaxFps(media.decodedFrames, animOpts.maxFps);
      const dims = computeScaledDims(media.width, media.height, animOpts.maxEdge);
      const needScale = dims.width !== media.width || dims.height !== media.height;
      const frames = [];
      for (let i = 0; i < decimated.length; i++) {
        const rgba = needScale
          ? scaleRgbaToSize(decimated[i].rgba, media.width, media.height, dims.width, dims.height)
          : decimated[i].rgba;
        frames.push({ rgba: rgba, delayMs: decimated[i].delayMs });
        if (needScale && (i % 6 === 5 || i === decimated.length - 1)) {
          setCloakStatus(
            "正在缩放动态帧 (" + (i + 1) + "/" + decimated.length + ")...",
            "info"
          );
          await yieldToUI();
        }
      }
      return {
        width: dims.width,
        height: dims.height,
        frames: frames,
      };
    }

    generateBtn.addEventListener("click", async function () {
      if (cloakState.isBusy) return;

      const isStickerMode = cloakState.mode === "sticker";

      if (!isStickerMode && !cloakState.coverFile) {
        setCloakStatus("请先导入或拖入【表层】。", "warning");
        return;
      }

      if (isStickerMode) {
        if (!cloakState.hiddenSingleFile) {
          setCloakStatus("请先导入或拖入【里层】。", "warning");
          return;
        }
        if (!stickerEditor) {
          setCloakStatus("贴图画布尚未就绪，请刷新页面重试。", "error");
          return;
        }
        const coverHint = getCurrentCoverHintOptions();
        const protection = getCurrentProtectionOptions();
        const flashOpts = getCurrentFlashOptions();
        const animMedia = cloakState.hiddenMedia;
        setCloakBusy(true);
        try {
          await ensureStickerEditorSynced();
          if (!cloakState.hiddenDecoded) {
            setCloakStatus("里层解码未完成，请重新导入图片。", "warning");
            return;
          }
          if (stickerEditor.getCount() === 0) {
            setCloakStatus("画布中当前没有贴图，请先从预设贴图库选择或导入贴图。", "warning");
            return;
          }

          const hiddenFile = cloakState.hiddenSingleFile;
          const hiddenDecoded = cloakState.hiddenDecoded;
          const stem =
            ApngEngine.sanitizeStem(ApngEngine.getStem(hiddenFile.name)) + "_cloaked";
          const suggestedName = stem + ".png";

          if (animMedia) {
            const animOpts = getCurrentAnimOptions();
            const prepared = await prepareAnimatedHiddenFrames(animMedia, animOpts);
            setCloakStatus("正在按输出分辨率合成贴图静态表层...", "info");
            await yieldToUI();

            const composedCoverRgba = stickerEditor.composeHighResCoverRgba();
            const scaledCoverRgba = scaleRgbaToSize(
              composedCoverRgba,
              hiddenDecoded.width,
              hiddenDecoded.height,
              prepared.width,
              prepared.height
            );
            const finalCoverRgba = applyCoverHintWatermarkOnRgba(
              scaledCoverRgba,
              prepared.width,
              prepared.height,
              coverHint
            );

            const result = await taskRunner.runCloakAnimated({
              width: prepared.width,
              height: prepared.height,
              coverRgba: finalCoverRgba,
              hiddenFrames: prepared.frames,
              protection: protection,
              compressionMode: animOpts.compressionMode,
              colorCount: animOpts.colorCount,
              suggestedName: suggestedName,
              onProgress: function (done, total) {
                const modeTag =
                  animOpts.compressionMode === "extreme"
                    ? "极限压制(" + animOpts.colorCount + "色)"
                    : animOpts.compressionMode === "hd" || animOpts.compressionMode === "balanced"
                      ? "高清压制"
                      : "原画编码";
                setCloakStatus(
                  "正在" + modeTag + "动态贴图帧 (" + done + "/" + total + ")...",
                  "info"
                );
              },
            });

            const useDirWrite = Boolean(SUPPORTS_DIR_PICKER && cloakState.exportDirHandle);
            let finalName = result.suggestedName;
            let autoSavedMsg = "";
            if (useDirWrite) {
              finalName = await writeBytesToDirNoOverwrite(
                cloakState.exportDirHandle,
                stem,
                result.apngBytes,
                ".png"
              );
              autoSavedMsg =
                "，已自动无覆盖保存至目录：" + cloakState.exportDirHandle.name + "/" + finalName;
            }

            const sizeWarn =
              result.apngBytes.length > ANIM_SIZE_WARNING_BYTES
                ? "（文件超过 15 MB，建议调小最大边长或降低帧率以方便聊天发送）"
                : "";
            const caption =
              "动态贴图伪装 APNG (" +
              result.width +
              "×" +
              result.height +
              " · " +
              result.numFrames +
              " 帧 · " +
              formatKB(result.apngBytes.length) +
              ")";
            cloakResultBox.setResultWithFrames(
              result.apngBytes,
              result.coverPngBytes,
              null,
              finalName,
              caption,
              { isAnimated: true }
            );
            syncCloakPreviewToggle("cover");
            setCloakStatus(
              "动态贴图伪装生成成功！分辨率 " +
                result.width +
                "×" +
                result.height +
                "（" +
                result.numFrames +
                " 帧 · 约 " +
                formatKB(result.apngBytes.length) +
                "）" +
                (autoSavedMsg || "，切到“里层”可预览动效，点击“下载图片”保存。") +
                sizeWarn,
              sizeWarn ? "warning" : "success"
            );
            statsTracker.reportGenerated(1);
          } else {
            setCloakStatus(
              flashOpts.enabled
                ? "正在合成贴图限时闪照 APNG..."
                : "正在按里层高清分辨率合成贴图并封装 APNG...",
              "info"
            );
            await yieldToUI();

            const composedCoverRgba = stickerEditor.composeHighResCoverRgba();
            const finalCoverRgba = applyCoverHintWatermarkOnRgba(
              composedCoverRgba,
              hiddenDecoded.width,
              hiddenDecoded.height,
              coverHint
            );

            const result = flashOpts.enabled
              ? await taskRunner.runCloakFlash({
                  width: hiddenDecoded.width,
                  height: hiddenDecoded.height,
                  coverRgba: finalCoverRgba,
                  hiddenRgba: hiddenDecoded.data,
                  protection: protection,
                  flashDurationMs: flashOpts.durationMs,
                  suggestedName: suggestedName,
                })
              : await taskRunner.runCloak({
                  width: hiddenDecoded.width,
                  height: hiddenDecoded.height,
                  coverRgba: finalCoverRgba,
                  hiddenRgba: hiddenDecoded.data,
                  protection: protection,
                  suggestedName: suggestedName,
                });

            const useDirWrite = Boolean(SUPPORTS_DIR_PICKER && cloakState.exportDirHandle);
            let finalName = result.suggestedName;
            let autoSavedMsg = "";
            if (useDirWrite) {
              finalName = await writeBytesToDirNoOverwrite(
                cloakState.exportDirHandle,
                stem,
                result.apngBytes,
                ".png"
              );
              autoSavedMsg =
                "，已自动无覆盖保存至目录：" + cloakState.exportDirHandle.name + "/" + finalName;
            }

            const caption =
              (flashOpts.enabled ? "贴图限时闪照 (" + flashOpts.durationMs + "ms · " : "贴图伪装 APNG (") +
              result.width +
              "×" +
              result.height +
              " · " +
              formatKB(result.apngBytes.length) +
              ")";
            cloakResultBox.setResultWithFrames(
              result.apngBytes,
              result.coverPngBytes,
              result.hiddenPngBytes,
              finalName,
              caption,
              { isFlash: flashOpts.enabled }
            );
            syncCloakPreviewToggle("cover");
            setCloakStatus(
              (flashOpts.enabled
                ? "贴图限时闪照生成成功（里层显示 " + flashOpts.durationMs + "ms）！"
                : "贴图伪装生成成功！") +
                "分辨率 " +
                result.width +
                "×" +
                result.height +
                "（共 " +
                stickerEditor.getCount() +
                " 张贴纸 · 约 " +
                formatKB(result.apngBytes.length) +
                "）" +
                (autoSavedMsg ||
                  (flashOpts.enabled
                    ? "，切到“里层”或点“重播”可核对闪照时长。"
                    : "，点击右侧“下载图片”即可保存无损原图。")),
              "success"
            );
            statsTracker.reportGenerated(1);
          }
        } catch (err) {
          setCloakStatus("生成失败：" + (err && err.message ? err.message : err), "error");
        } finally {
          setCloakBusy(false);
        }
        return;
      }

      const isBatch = cloakState.hiddenBatchFiles.length > 0;
      if (!isBatch && !cloakState.hiddenSingleFile) {
        setCloakStatus("请先导入或拖入【里层】（或里层文件夹）。", "warning");
        return;
      }

      const resizeMode = resizeModeSelect.value;
      const coverHint = getCurrentCoverHintOptions();
      const protection = getCurrentProtectionOptions();
      const flashOpts = getCurrentFlashOptions();
      const animMedia = !isBatch ? cloakState.hiddenMedia : null;

      setCloakBusy(true);

      try {
        const coverDecoded = await decodeFileToRgba(cloakState.coverFile);

        if (!isBatch) {
          const hiddenFile = cloakState.hiddenSingleFile;
          const stem = ApngEngine.sanitizeStem(ApngEngine.getStem(hiddenFile.name)) + "_cloaked";
          const suggestedName = stem + ".png";

          if (animMedia) {
            const animOpts = getCurrentAnimOptions();
            const prepared = await prepareAnimatedHiddenFrames(animMedia, animOpts);
            setCloakStatus("正在对齐静态表层并准备编码动态里层...", "info");
            await yieldToUI();

            const alignedCoverRgba = alignCoverRgbaToTarget(
              coverDecoded,
              prepared.width,
              prepared.height,
              resizeMode
            );
            const finalCoverRgba = applyCoverHintWatermarkOnRgba(
              alignedCoverRgba,
              prepared.width,
              prepared.height,
              coverHint
            );

            const result = await taskRunner.runCloakAnimated({
              width: prepared.width,
              height: prepared.height,
              coverRgba: finalCoverRgba,
              hiddenFrames: prepared.frames,
              protection: protection,
              compressionMode: animOpts.compressionMode,
              colorCount: animOpts.colorCount,
              suggestedName: suggestedName,
              onProgress: function (done, total) {
                const modeTag =
                  animOpts.compressionMode === "extreme"
                    ? "极限压制(" + animOpts.colorCount + "色)"
                    : animOpts.compressionMode === "hd" || animOpts.compressionMode === "balanced"
                      ? "高清压制"
                      : "原画编码";
                setCloakStatus(
                  "正在" + modeTag + "动态伪装帧 (" + done + "/" + total + ")...",
                  "info"
                );
              },
            });

            const useDirWrite = Boolean(SUPPORTS_DIR_PICKER && cloakState.exportDirHandle);
            let finalName = result.suggestedName;
            let autoSavedMsg = "";
            if (useDirWrite) {
              finalName = await writeBytesToDirNoOverwrite(
                cloakState.exportDirHandle,
                stem,
                result.apngBytes,
                ".png"
              );
              autoSavedMsg =
                "，已自动无覆盖保存至目录：" + cloakState.exportDirHandle.name + "/" + finalName;
            }

            const sizeWarn =
              result.apngBytes.length > ANIM_SIZE_WARNING_BYTES
                ? "（文件超过 15 MB，建议调小最大边长或降低帧率以方便聊天发送）"
                : "";
            const caption =
              "动态伪装 APNG (" +
              result.width +
              "×" +
              result.height +
              " · " +
              result.numFrames +
              " 帧 · " +
              formatKB(result.apngBytes.length) +
              ")";
            cloakResultBox.setResultWithFrames(
              result.apngBytes,
              result.coverPngBytes,
              null,
              finalName,
              caption,
              { isAnimated: true }
            );
            syncCloakPreviewToggle("cover");
            setCloakStatus(
              "动态伪装生成成功！分辨率 " +
                result.width +
                "×" +
                result.height +
                "（" +
                result.numFrames +
                " 帧 · 约 " +
                formatKB(result.apngBytes.length) +
                "）" +
                (autoSavedMsg || "，切到“里层”可预览动效，点击“下载图片”保存。") +
                sizeWarn,
              sizeWarn ? "warning" : "success"
            );
            statsTracker.reportGenerated(1);
          } else {
            setCloakStatus(
              flashOpts.enabled ? "正在合成限时闪照 APNG..." : "正在合成 APNG 伪装图...",
              "info"
            );
            await yieldToUI();

            const hiddenDecoded = await decodeFileToRgba(hiddenFile);
            const alignedCoverRgba = alignCoverRgbaToTarget(
              coverDecoded,
              hiddenDecoded.width,
              hiddenDecoded.height,
              resizeMode
            );
            const finalCoverRgba = applyCoverHintWatermarkOnRgba(
              alignedCoverRgba,
              hiddenDecoded.width,
              hiddenDecoded.height,
              coverHint
            );

            const result = flashOpts.enabled
              ? await taskRunner.runCloakFlash({
                  width: hiddenDecoded.width,
                  height: hiddenDecoded.height,
                  coverRgba: finalCoverRgba,
                  hiddenRgba: hiddenDecoded.data,
                  protection: protection,
                  flashDurationMs: flashOpts.durationMs,
                  suggestedName: suggestedName,
                })
              : await taskRunner.runCloak({
                  width: hiddenDecoded.width,
                  height: hiddenDecoded.height,
                  coverRgba: finalCoverRgba,
                  hiddenRgba: hiddenDecoded.data,
                  protection: protection,
                  suggestedName: suggestedName,
                });

            const useDirWrite = Boolean(SUPPORTS_DIR_PICKER && cloakState.exportDirHandle);
            let finalName = result.suggestedName;
            let autoSavedMsg = "";
            if (useDirWrite) {
              finalName = await writeBytesToDirNoOverwrite(
                cloakState.exportDirHandle,
                stem,
                result.apngBytes,
                ".png"
              );
              autoSavedMsg =
                "，已自动无覆盖保存至目录：" + cloakState.exportDirHandle.name + "/" + finalName;
            }

            const caption =
              (flashOpts.enabled ? "限时闪照 (" + flashOpts.durationMs + "ms · " : "APNG 伪装图 (") +
              result.width +
              "×" +
              result.height +
              " · " +
              formatKB(result.apngBytes.length) +
              ")";
            cloakResultBox.setResultWithFrames(
              result.apngBytes,
              result.coverPngBytes,
              result.hiddenPngBytes,
              finalName,
              caption,
              { isFlash: flashOpts.enabled }
            );
            syncCloakPreviewToggle("cover");
            setCloakStatus(
              (flashOpts.enabled
                ? "限时闪照生成成功（里层显示 " + flashOpts.durationMs + "ms）！"
                : "生成成功！") +
                "分辨率 " +
                result.width +
                "×" +
                result.height +
                "（约 " +
                formatKB(result.apngBytes.length) +
                "）" +
                (autoSavedMsg ||
                  (flashOpts.enabled
                    ? "，切到“里层”或点“重播”可核对闪照时长。"
                    : "，点击右侧“下载图片”即可保存无损原图。")),
              "success"
            );
            statsTracker.reportGenerated(1);
          }
        } else {
          // 批量模式：已选目录则无覆盖直写本地目录；未选目录或不支持目录 API 则自动打包 .zip 下载
          const files = cloakState.hiddenBatchFiles.slice();
          const useDirWrite = Boolean(SUPPORTS_DIR_PICKER && cloakState.exportDirHandle);
          const zip = useDirWrite ? null : new root.JSZip();
          const usedZipNames = new Set();

          let succeeded = 0;
          let failed = 0;
          let firstPreview = null;

          for (let i = 0; i < files.length; i++) {
            const hf = files[i];
            setCloakStatus(
              (flashOpts.enabled ? "批量生成限时闪照中 (" : "批量生成中 (") +
                (i + 1) +
                "/" +
                files.length +
                ")：" +
                hf.name,
              "info"
            );
            await yieldToUI();

            try {
              const hiddenDecoded = await decodeFileToRgba(hf);
              const alignedCoverRgba = alignCoverRgbaToTarget(
                coverDecoded,
                hiddenDecoded.width,
                hiddenDecoded.height,
                resizeMode
              );
              const finalCoverRgba = applyCoverHintWatermarkOnRgba(
                alignedCoverRgba,
                hiddenDecoded.width,
                hiddenDecoded.height,
                coverHint
              );
              const stem = ApngEngine.sanitizeStem(ApngEngine.getStem(hf.name)) + "_cloaked";

              const res = flashOpts.enabled
                ? await taskRunner.runCloakFlash({
                    width: hiddenDecoded.width,
                    height: hiddenDecoded.height,
                    coverRgba: finalCoverRgba,
                    hiddenRgba: hiddenDecoded.data,
                    protection: protection,
                    flashDurationMs: flashOpts.durationMs,
                    suggestedName: stem + ".png",
                  })
                : await taskRunner.runCloak({
                    width: hiddenDecoded.width,
                    height: hiddenDecoded.height,
                    coverRgba: finalCoverRgba,
                    hiddenRgba: hiddenDecoded.data,
                    protection: protection,
                    suggestedName: stem + ".png",
                  });

              let savedName;
              if (useDirWrite) {
                savedName = await writeBytesToDirNoOverwrite(
                  cloakState.exportDirHandle,
                  stem,
                  res.apngBytes,
                  ".png"
                );
              } else {
                savedName = ApngEngine.allocateUniqueNameInSet(usedZipNames, stem, ".png");
                zip.file(savedName, res.apngBytes);
              }

              succeeded++;
              if (!firstPreview) {
                firstPreview = {
                  apngBytes: res.apngBytes,
                  coverPngBytes: res.coverPngBytes,
                  hiddenPngBytes: res.hiddenPngBytes,
                  width: res.width,
                  height: res.height,
                  suggestedName: savedName,
                };
              }
            } catch (_itemErr) {
              failed++;
            }
          }

          if (firstPreview) {
            cloakResultBox.setResultWithFrames(
              firstPreview.apngBytes,
              firstPreview.coverPngBytes,
              firstPreview.hiddenPngBytes,
              firstPreview.suggestedName,
              "首张预览：" +
                firstPreview.suggestedName +
                " (" +
                firstPreview.width +
                "×" +
                firstPreview.height +
                " · " +
                formatKB(firstPreview.apngBytes.length) +
                ")",
              { isFlash: flashOpts.enabled }
            );
            syncCloakPreviewToggle("cover");
          }

          let summaryMsg =
            (flashOpts.enabled ? "批量限时闪照完成：成功 " : "批量生成完成：成功 ") +
            succeeded +
            "/" +
            files.length +
            " 张";
          if (failed > 0) summaryMsg += "，失败 " + failed + " 张";

          if (!useDirWrite && succeeded > 0) {
            setCloakStatus("正在打包批量伪装图 ZIP...", "info");
            const zipBlob = await zip.generateAsync({ type: "blob" });
            const zipName = "apng_cloaked_batch_" + ApngEngine.formatDatetimeStem() + ".zip";
            triggerBlobDownload(zipBlob, zipName);
            summaryMsg += "（已自动打包下载 " + zipName + "）";
          } else if (useDirWrite && succeeded > 0) {
            summaryMsg += "（已无覆盖写入目录：" + cloakState.exportDirHandle.name + "）";
          }

          setCloakStatus(summaryMsg, failed === 0 && succeeded > 0 ? "success" : "warning");
          if (succeeded > 0) {
            statsTracker.reportGenerated(succeeded);
          }
        }
      } catch (err) {
        setCloakStatus("生成失败：" + (err && err.message ? err.message : err), "error");
      } finally {
        setCloakBusy(false);
      }
    });

    // ------------------------------------------------------------------------
    // 右侧面板：去伪装模块（独立 isBusy 锁）
    // ------------------------------------------------------------------------
    const uncloakState = {
      isBusy: false,
      saveDirHandle: null,
      lastAnimatedResult: null,
      lastAnimatedStem: "",
    };

    const uncloakInputBox = createInputPreviewBox(
      document.getElementById("uncloakInputBox"),
      "支持多选、文件夹导入"
    );
    const coverOutputBox = createOutputPreviewBox(
      document.getElementById("coverOutputBox"),
      document.getElementById("downloadCoverBtn"),
      "解析出的表层将显示在此\n（支持直接下载无损原图）"
    );
    const downloadHiddenBtn = document.getElementById("downloadHiddenBtn");
    const downloadHiddenBtnText = document.getElementById("downloadHiddenBtnText");
    const downloadHiddenApngBtn = document.getElementById("downloadHiddenApngBtn");
    const hiddenOutputBox = createOutputPreviewBox(
      document.getElementById("hiddenOutputBox"),
      downloadHiddenBtn,
      "解析出的里层将显示在此\n（支持直接下载无损原图）"
    );

    const uncloakFileInput = document.getElementById("uncloakFileInput");
    const uncloakFolderInput = document.getElementById("uncloakFolderInput");
    const importUncloakFolderBtn = document.getElementById("importUncloakFolderBtn");
    const uncloakSaveDirDisplay = document.getElementById("uncloakSaveDirDisplay");
    const chooseUncloakSaveDirBtn = document.getElementById("chooseUncloakSaveDirBtn");
    const clearUncloakSaveDirBtn = document.getElementById("clearUncloakSaveDirBtn");
    const namingRuleSelect = document.getElementById("namingRuleSelect");
    const autoSaveHiddenCheck = document.getElementById("autoSaveHiddenCheck");
    const autoSaveLabel = document.getElementById("autoSaveLabel");
    const uncloakStatusBar = document.getElementById("uncloakStatusBar");

    function setUncloakStatus(text, level) {
      uncloakStatusBar.textContent = text;
      uncloakStatusBar.setAttribute("data-level", level || "info");
    }

    function syncAutoSaveCheckboxState() {
      const canAutoSave = Boolean(SUPPORTS_DIR_PICKER && uncloakState.saveDirHandle);
      if (!canAutoSave) {
        autoSaveHiddenCheck.checked = false;
      }
      autoSaveHiddenCheck.disabled = !canAutoSave;
      autoSaveLabel.classList.toggle("is-disabled", !canAutoSave);
    }

    if (!SUPPORTS_DIR_PICKER) {
      chooseUncloakSaveDirBtn.disabled = true;
      clearUncloakSaveDirBtn.disabled = true;
      uncloakSaveDirDisplay.placeholder =
        "当前环境不支持直接写入目录；批量提取将自动打包 .zip 下载";
      const uncloakSaveDirRow = uncloakSaveDirDisplay.closest(".control-row");
      if (uncloakSaveDirRow) {
        uncloakSaveDirRow.classList.add("is-hidden");
      }
      if (autoSaveLabel) {
        autoSaveLabel.classList.add("is-hidden");
      }
    }
    syncAutoSaveCheckboxState();

    function setUncloakBusy(busy) {
      uncloakState.isBusy = busy;
      importUncloakFolderBtn.disabled = busy;
      namingRuleSelect.disabled = busy;
      if (downloadHiddenBtn) downloadHiddenBtn.disabled = busy;
      if (downloadHiddenApngBtn) downloadHiddenApngBtn.disabled = busy;
      if (SUPPORTS_DIR_PICKER) {
        chooseUncloakSaveDirBtn.disabled = busy;
        clearUncloakSaveDirBtn.disabled = busy;
      }
      if (busy) {
        autoSaveHiddenCheck.disabled = true;
      } else {
        syncAutoSaveCheckboxState();
      }
    }

    function clearUncloakOutputs() {
      uncloakState.lastAnimatedResult = null;
      uncloakState.lastAnimatedStem = "";
      hiddenOutputBox.setCustomDownloadHandler(null);
      if (downloadHiddenBtnText) downloadHiddenBtnText.textContent = "下载图片";
      if (downloadHiddenApngBtn) downloadHiddenApngBtn.classList.add("is-hidden");
      coverOutputBox.clear("");
      hiddenOutputBox.clear("");
    }

    async function exportCurrentAnimatedHiddenAsVideo() {
      if (uncloakState.isBusy || !uncloakState.lastAnimatedResult) return;
      const res = uncloakState.lastAnimatedResult;
      const stem = uncloakState.lastAnimatedStem || "extracted_hidden";
      setUncloakBusy(true);
      setUncloakStatus("正在准备导出动态里层视频...", "info");
      await yieldToUI();

      try {
        const videoRes = await exportApngBytesToVideo(res.hiddenBytes, function (done, total) {
          setUncloakStatus(
            "正在按原帧延迟录制导出视频 (" + done + "/" + total + ")...",
            "info"
          );
        });
        const outName = stem + videoRes.ext;
        triggerBlobDownload(videoRes.blob, outName);
        setUncloakStatus(
          "视频导出成功：" +
            outName +
            "（" +
            videoRes.label +
            " · " +
            videoRes.frameCount +
            " 帧 · 约 " +
            formatKB(videoRes.blob.size) +
            "）。",
          "success"
        );
      } catch (err) {
        setUncloakStatus(
          err && err.message ? err.message : "导出视频失败，请尝试点击「下载原 APNG」。",
          "error"
        );
      } finally {
        setUncloakBusy(false);
      }
    }

    if (downloadHiddenApngBtn) {
      downloadHiddenApngBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (uncloakState.isBusy || !uncloakState.lastAnimatedResult) return;
        const apngName = (uncloakState.lastAnimatedStem || "extracted_hidden") + ".png";
        triggerBytesDownload(uncloakState.lastAnimatedResult.hiddenBytes, apngName, "image/png");
      });
    }

    function displayUncloakResult(result) {
      const stem = ApngEngine.sanitizeStem(ApngEngine.getStem(result.sourceFilename));
      const coverName = stem + "_cover.png";
      const hiddenStem = ApngEngine.buildHiddenStem(
        result.sourceFilename,
        namingRuleSelect.value
      );
      const hiddenName = hiddenStem + ".png";

      coverOutputBox.setResultBytes(
        result.coverBytes,
        coverName,
        "表层 (" + result.coverSize[0] + "×" + result.coverSize[1] + ")"
      );

      let hiddenCaption = "里层 (" + result.hiddenSize[0] + "×" + result.hiddenSize[1] + ")";
      if (result.isFlash) {
        hiddenCaption =
          "里层 · 限时闪照提取 (" + result.hiddenSize[0] + "×" + result.hiddenSize[1] + ")";
      } else if (result.isAnimatedHidden) {
        hiddenCaption =
          "动态里层 (" +
          result.hiddenSize[0] +
          "×" +
          result.hiddenSize[1] +
          " · " +
          (result.hiddenFrameCount || result.frameCount) +
          " 帧)";
      }
      hiddenOutputBox.setResultBytes(result.hiddenBytes, hiddenName, hiddenCaption);

      if (result.isAnimatedHidden) {
        uncloakState.lastAnimatedResult = result;
        uncloakState.lastAnimatedStem = hiddenStem;
        if (downloadHiddenBtnText) {
          downloadHiddenBtnText.textContent = "导出视频（MP4/WebM）";
        }
        if (downloadHiddenApngBtn) {
          downloadHiddenApngBtn.classList.remove("is-hidden");
        }
        hiddenOutputBox.setCustomDownloadHandler(exportCurrentAnimatedHiddenAsVideo);
      } else {
        uncloakState.lastAnimatedResult = null;
        uncloakState.lastAnimatedStem = "";
        if (downloadHiddenBtnText) {
          downloadHiddenBtnText.textContent = "下载图片";
        }
        if (downloadHiddenApngBtn) {
          downloadHiddenApngBtn.classList.add("is-hidden");
        }
        hiddenOutputBox.setCustomDownloadHandler(null);
      }
    }

    async function handleSingleUncloakFile(file) {
      if (uncloakState.isBusy) {
        setUncloakStatus("正在处理上一项解析任务，请稍候...", "warning");
        return;
      }

      uncloakInputBox.setFilePreview(file, "");
      setUncloakStatus("正在解析：" + file.name + " ...", "info");
      setUncloakBusy(true);

      try {
        const rawBytes = new Uint8Array(await file.arrayBuffer());
        const result = await taskRunner.runUncloak(rawBytes, file.name);
        displayUncloakResult(result);

        let msg =
          "解析成功：检测到 " +
          result.frameCount +
          " 帧，已提取表层与里层（点击下方“下载图片”可保存无损原图）。";
        if (result.isFlash) {
          msg =
            "解析成功：识别为限时闪照（共 " +
            result.frameCount +
            " 帧），已精准提取静态表层与里层（不含第 2 帧表层副本）。";
        } else if (result.isAnimatedHidden) {
          msg =
            "解析成功：识别为动态里层（共 " +
            (result.hiddenFrameCount || result.frameCount) +
            " 帧动图），可点击「导出视频（MP4/WebM）」或「下载原 APNG」保存。";
        }

        if (
          SUPPORTS_DIR_PICKER &&
          uncloakState.saveDirHandle &&
          autoSaveHiddenCheck.checked
        ) {
          const stem = ApngEngine.buildHiddenStem(file.name, namingRuleSelect.value);
          const savedName = await writeBytesToDirNoOverwrite(
            uncloakState.saveDirHandle,
            stem,
            result.hiddenBytes,
            ".png"
          );
          msg += " 已自动保存里层：" + savedName;
        }

        setUncloakStatus(msg, "success");
      } catch (err) {
        clearUncloakOutputs();
        if (
          (err && err.code === "NOT_CLOAKED") ||
          (err && err.message === ApngEngine.NOT_CLOAKED_MESSAGE)
        ) {
          setUncloakStatus(ApngEngine.NOT_CLOAKED_MESSAGE, "error");
        } else {
          setUncloakStatus("解析失败：" + (err && err.message ? err.message : err), "error");
        }
      } finally {
        setUncloakBusy(false);
      }
    }

    async function handleBatchUncloakFiles(folderName, files) {
      if (uncloakState.isBusy) {
        setUncloakStatus("正在处理上一项解析任务，请稍候...", "warning");
        return;
      }

      const validFiles = files.filter(function (f) {
        return isSupportedImageFile(f);
      });
      validFiles.sort(function (a, b) {
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

      if (validFiles.length === 0) {
        setUncloakStatus("文件夹“" + folderName + "”中没有可检测的图片文件。", "warning");
        return;
      }

      uncloakInputBox.setFolderBatchPreview(folderName, validFiles);
      setUncloakBusy(true);

      const useDirWrite = Boolean(SUPPORTS_DIR_PICKER && uncloakState.saveDirHandle);
      const zip = useDirWrite ? null : new root.JSZip();
      const usedZipNames = new Set();
      const namingRule = namingRuleSelect.value;

      let succeeded = 0;
      let skipped = 0;
      let failed = 0;
      let lastResult = null;

      try {
        for (let i = 0; i < validFiles.length; i++) {
          const f = validFiles[i];
          setUncloakStatus(
            "静默批量提取中 (" + (i + 1) + "/" + validFiles.length + ")：" + f.name,
            "info"
          );
          await yieldToUI();

          try {
            const rawBytes = new Uint8Array(await f.arrayBuffer());
            const result = await taskRunner.runUncloak(rawBytes, f.name);
            const stem = ApngEngine.buildHiddenStem(f.name, namingRule);

            if (useDirWrite) {
              await writeBytesToDirNoOverwrite(
                uncloakState.saveDirHandle,
                stem,
                result.hiddenBytes,
                ".png"
              );
            } else {
              const uniqueName = ApngEngine.allocateUniqueNameInSet(
                usedZipNames,
                stem,
                ".png"
              );
              zip.file(uniqueName, result.hiddenBytes);
            }

            succeeded++;
            lastResult = result;
          } catch (err) {
            if (
              (err && err.code === "NOT_CLOAKED") ||
              (err && err.message === ApngEngine.NOT_CLOAKED_MESSAGE)
            ) {
              skipped++;
            } else {
              failed++;
            }
          }
        }

        if (lastResult) {
          displayUncloakResult(lastResult);
        } else {
          clearUncloakOutputs();
        }

        let msg =
          "静默批量提取完成：成功提取 " +
          succeeded +
          " 张，跳过非伪装图 " +
          skipped +
          " 张";
        if (failed > 0) msg += "，异常 " + failed + " 张";

        if (!useDirWrite && succeeded > 0) {
          setUncloakStatus("正在打包提取的里层 ZIP...", "info");
          const zipBlob = await zip.generateAsync({ type: "blob" });
          const zipName =
            "extracted_hidden_" + ApngEngine.formatDatetimeStem() + ".zip";
          triggerBlobDownload(zipBlob, zipName);
          msg += "（已自动打包下载 " + zipName + "）";
        } else if (useDirWrite && succeeded > 0) {
          msg += "（已无覆盖写入目录：" + uncloakState.saveDirHandle.name + "）";
        }

        setUncloakStatus(msg, succeeded > 0 ? "success" : "warning");
      } catch (err) {
        setUncloakStatus("批量提取失败：" + (err && err.message ? err.message : err), "error");
      } finally {
        setUncloakBusy(false);
      }
    }

    bindDropAndClickZone(uncloakInputBox.el, uncloakFileInput, {
      allowFolder: true,
      onSingleFile: handleSingleUncloakFile,
      onFolderFiles: handleBatchUncloakFiles,
      onMultiFiles: function (files) {
        if (files.length === 1) {
          handleSingleUncloakFile(files[0]);
        } else {
          handleBatchUncloakFiles("多选文件", files);
        }
      },
      onInvalidDrop: function (msg) {
        setUncloakStatus(msg, "warning");
      },
    });

    importUncloakFolderBtn.addEventListener("click", function () {
      uncloakFolderInput.click();
    });

    uncloakFolderInput.addEventListener("change", function () {
      const files = Array.from(uncloakFolderInput.files || []);
      uncloakFolderInput.value = "";
      if (files.length === 0) return;
      const rel = files[0].webkitRelativePath || "";
      const folderName = rel.indexOf("/") > 0 ? rel.split("/")[0] : "已选文件夹";
      handleBatchUncloakFiles(folderName, files);
    });

    chooseUncloakSaveDirBtn.addEventListener("click", async function () {
      try {
        const handle = await pickDirectorySafely();
        if (handle) {
          uncloakState.saveDirHandle = handle;
          uncloakSaveDirDisplay.value = handle.name;
          syncAutoSaveCheckboxState();
          setUncloakStatus("已设置保存路径：" + handle.name + "（现可勾选“自动保存里层”）", "info");
        }
      } catch (err) {
        setUncloakStatus("选择保存目录失败：" + (err.message || err), "error");
      }
    });

    clearUncloakSaveDirBtn.addEventListener("click", function () {
      uncloakState.saveDirHandle = null;
      uncloakSaveDirDisplay.value = "";
      syncAutoSaveCheckboxState();
    });

    // ------------------------------------------------------------------------
    // 原生 6 步交互式实操引导教程（首次访问自动弹出 + 标题栏「使用教程」随时重看）
    // ------------------------------------------------------------------------
    const openTourBtn = document.getElementById("openTourBtn");
    let tourBtnAttentionDelayTimer = 0;
    let tourBtnAttentionCleanupTimer = 0;
    let tourBtnAttentionListener = null;

    function playTourBtnAttentionNow() {
      if (!openTourBtn) return;
      if (tourBtnAttentionCleanupTimer) {
        clearTimeout(tourBtnAttentionCleanupTimer);
        tourBtnAttentionCleanupTimer = 0;
      }
      if (tourBtnAttentionListener) {
        openTourBtn.removeEventListener("animationend", tourBtnAttentionListener);
        tourBtnAttentionListener = null;
      }
      openTourBtn.classList.remove("is-tour-attention");
      void openTourBtn.offsetWidth;
      openTourBtn.classList.add("is-tour-attention");

      const cleanup = function (ev) {
        if (ev && (ev.target !== openTourBtn || ev.animationName !== "tourBtnBorderGlow")) return;
        openTourBtn.classList.remove("is-tour-attention");
        if (tourBtnAttentionListener) {
          openTourBtn.removeEventListener("animationend", tourBtnAttentionListener);
          tourBtnAttentionListener = null;
        }
        if (tourBtnAttentionCleanupTimer) {
          clearTimeout(tourBtnAttentionCleanupTimer);
          tourBtnAttentionCleanupTimer = 0;
        }
      };
      tourBtnAttentionListener = cleanup;
      openTourBtn.addEventListener("animationend", cleanup);
      tourBtnAttentionCleanupTimer = setTimeout(function () {
        cleanup(null);
      }, 1650);
    }

    function triggerTourBtnAttention(opts) {
      if (!openTourBtn) return;
      const cfg = opts || {};
      const ensureVisible = cfg.ensureVisible !== false;
      const modeRestored = Boolean(cfg.modeRestored);

      if (tourBtnAttentionDelayTimer) {
        clearTimeout(tourBtnAttentionDelayTimer);
        tourBtnAttentionDelayTimer = 0;
      }

      let needScroll = false;
      if (ensureVisible) {
        const rect = openTourBtn.getBoundingClientRect();
        const vh = window.innerHeight || document.documentElement.clientHeight || 640;
        const scrollY = window.scrollY || window.pageYOffset || 0;
        const isVisible = rect.top >= 12 && rect.bottom <= vh - 12;
        needScroll = !isVisible || scrollY > 40;
        if (needScroll) {
          try {
            window.scrollTo({ top: 0, behavior: "smooth" });
          } catch (_err) {
            window.scrollTo(0, 0);
          }
        }
      }

      const delay = typeof cfg.delayMs === "number"
        ? cfg.delayMs
        : needScroll
          ? 400
          : modeRestored
            ? 320
            : 90;

      tourBtnAttentionDelayTimer = setTimeout(function () {
        tourBtnAttentionDelayTimer = 0;
        if (guidedTour && guidedTour.isActive()) return;
        playTourBtnAttentionNow();
      }, delay);
    }

    let guidedTour = null;
    if (NS.Tour && typeof NS.Tour.create === "function") {
      guidedTour = NS.Tour.create({
        getMode: function () {
          return cloakState.mode;
        },
        setMode: function (mode) {
          setCloakMode(mode);
        },
        canStart: function () {
          return !cloakState.isBusy;
        },
        beforeStart: function () {
          if (isCanvasFullscreen) {
            setCanvasFullscreen(false);
          }
        },
        onClose: function (info) {
          // 无论完成、跳过还是按 Esc 退出教程，均滚回并轻盈提醒「使用教程」重看入口
          triggerTourBtnAttention({
            ensureVisible: true,
            modeRestored: Boolean(info && info.modeRestored),
          });
        },
      });
    }

    if (openTourBtn && guidedTour) {
      openTourBtn.addEventListener("click", function () {
        if (cloakState.isBusy) {
          setCloakStatus("当前正在生成处理，请稍候完成后再打开使用教程。", "warning");
          return;
        }
        guidedTour.start();
      });
    }

    if (guidedTour) {
      setTimeout(function () {
        if (cloakState.isBusy || isCanvasFullscreen) return;
        const autoStarted = guidedTour.startIfFirstVisit();
        if (!autoStarted) {
          // 已看过教程的老用户进站约 400ms 后轻盈提醒「使用教程」按钮 2 次
          triggerTourBtnAttention({
            ensureVisible: false,
            delayMs: 140,
          });
        }
      }, 260);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initApp);
  } else {
    initApp();
  }
})(window);
