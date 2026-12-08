/* ============================================================================
 * APNG 伪装与去伪装工具 v1.4.2 - 前端交互与工作流控制器
 * 特点：
 *   - 传统 IIFE 封装（无 ES module，file:// 双击零报错）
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
    return (byteLen / 1024).toFixed(1) + " KB";
  }

  /**
   * 将离线内嵌的 Base64 Data URL 解码为标准 File 对象（绝不使用 fetch，确保 file:// 协议零跨域报错）。
   */
  function dataUrlToFile(dataUrl, filename, fallbackMime) {
    const commaIdx = dataUrl.indexOf(",");
    if (commaIdx < 0) {
      throw new Error("无效的 Data URL");
    }
    const header = dataUrl.slice(0, commaIdx);
    const base64Body = dataUrl.slice(commaIdx + 1);
    const mimeMatch = header.match(/data:([^;]+);base64/i);
    const mime = mimeMatch ? mimeMatch[1] : fallbackMime || "image/png";

    const binaryStr = atob(base64Body);
    const len = binaryStr.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }

    if (typeof File === "function") {
      try {
        return new File([bytes], filename, { type: mime });
      } catch (_e) {
        // 兼容极老浏览器不支持 File 构造器时回退 Blob
      }
    }
    const blob = new Blob([bytes], { type: mime });
    blob.name = filename;
    return blob;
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
   * 1:1 复刻 Python ImagePreprocessor.align_cover_to_hidden 的 4 种对齐策略（以里图尺寸为基准）。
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

    if (resizeMode === "white_center") {
      dstCtx.fillStyle = "#FFFFFF";
      dstCtx.fillRect(0, 0, targetW, targetH);
    } else if (resizeMode === "black_center") {
      dstCtx.fillStyle = "#000000";
      dstCtx.fillRect(0, 0, targetW, targetH);
    } else {
      dstCtx.clearRect(0, 0, targetW, targetH);
    }

    if (resizeMode === "stretch_fill") {
      dstCtx.drawImage(srcCanvas, 0, 0, targetW, targetH);
    } else {
      const scale = Math.min(targetW / cw, targetH / ch);
      const newW = Math.max(1, Math.round(cw * scale));
      const newH = Math.max(1, Math.round(ch * scale));
      const offsetX = Math.floor((targetW - newW) / 2);
      const offsetY = Math.floor((targetH - newH) / 2);
      dstCtx.drawImage(srcCanvas, 0, 0, cw, ch, offsetX, offsetY, newW, newH);
    }

    const outData = dstCtx.getImageData(0, 0, targetW, targetH);
    return new Uint8Array(outData.data.buffer);
  }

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
        "    if (msg.cmd === 'cloak') {",
        "      var res = self.APNGCloak.ApngEngine.composeFromRgba({",
        "        width: msg.width,",
        "        height: msg.height,",
        "        coverRgba: new Uint8Array(msg.coverBuffer),",
        "        hiddenRgba: new Uint8Array(msg.hiddenBuffer),",
        "        protection: msg.protection,",
        "        batchIndex: msg.batchIndex,",
        "        itemSalt: msg.itemSalt,",
        "        suggestedName: msg.suggestedName",
        "      });",
        "      self.postMessage({ id: msg.id, ok: true, result: {",
        "        apngBuffer: res.apngBytes.buffer,",
        "        width: res.width,",
        "        height: res.height,",
        "        suggestedName: res.suggestedName",
        "      }}, [res.apngBytes.buffer]);",
        "    } else if (msg.cmd === 'uncloak') {",
        "      var ures = self.APNGCloak.ApngEngine.uncloakBytes(new Uint8Array(msg.rawBuffer), msg.sourceFilename);",
        "      self.postMessage({ id: msg.id, ok: true, result: {",
        "        sourceFilename: ures.sourceFilename,",
        "        coverBuffer: ures.coverBytes.buffer,",
        "        hiddenBuffer: ures.hiddenBytes.buffer,",
        "        coverSize: ures.coverSize,",
        "        hiddenSize: ures.hiddenSize,",
        "        frameCount: ures.frameCount",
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
              batchIndex: params.batchIndex,
              itemSalt: params.itemSalt,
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
      const caption = "批量文件夹：" + folderName + "（共 " + count + " 张图片）";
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

    function clear() {
      revokeCurrent();
      imgEl.removeAttribute("src");
      boxEl.classList.remove("has-image");
      placeholderEl.textContent = defaultPlaceholder;
      captionEl.textContent = "";
      captionEl.classList.remove("visible");
    }

    return {
      el: boxEl,
      setFilePreview: setFilePreview,
      setFolderBatchPreview: setFolderBatchPreview,
      clear: clear,
    };
  }

  function createOutputPreviewBox(boxEl, downloadBtnEl, defaultPlaceholder) {
    const imgEl = boxEl.querySelector(".image-preview");
    const placeholderEl = boxEl.querySelector(".image-placeholder");
    const captionEl = boxEl.querySelector(".image-caption");
    let currentUrl = null;
    let rawBytes = null;
    let suggestedName = "output.png";

    function revokeCurrent() {
      if (currentUrl) {
        URL.revokeObjectURL(currentUrl);
        currentUrl = null;
      }
    }

    function setResultBytes(uint8Bytes, filename, caption) {
      revokeCurrent();
      rawBytes = uint8Bytes;
      suggestedName = filename || "output.png";

      const blob = new Blob([uint8Bytes], { type: "image/png" });
      const url = URL.createObjectURL(blob);
      currentUrl = url;

      imgEl.src = url;
      boxEl.classList.add("has-image", "has-result");
      captionEl.textContent = caption || suggestedName;
      captionEl.classList.add("visible");
    }

    function clear(customPlaceholder) {
      revokeCurrent();
      rawBytes = null;
      suggestedName = "output.png";
      imgEl.removeAttribute("src");
      boxEl.classList.remove("has-image", "has-result");
      placeholderEl.textContent =
        customPlaceholder !== undefined ? customPlaceholder : defaultPlaceholder;
      captionEl.textContent = "";
      captionEl.classList.remove("visible");
    }

    // 绝对不经 Canvas 重绘：直接将原始无损 Uint8Array 打包为 Blob 下载
    downloadBtnEl.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (!rawBytes) return;
      triggerBytesDownload(rawBytes, suggestedName, "image/png");
    });

    return {
      setResultBytes: setResultBytes,
      clear: clear,
      hasResult: function () {
        return rawBytes !== null;
      },
    };
  }

  // ---- 绑定通用输入框的点击、键盘与拖放（含文件夹 webkitGetAsEntry 支持） ----
  function bindDropAndClickZone(zoneEl, fileInputEl, options) {
    const allowFolder = Boolean(options.allowFolder);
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
      } else if (allowFolder && onMultiFiles) {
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
        if (!allowFolder) {
          if (onInvalidDrop) {
            onInvalidDrop("此区域仅支持拖入单张图片文件，不支持文件夹。");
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

      if (droppedFiles.length > 1 && allowFolder && onMultiFiles) {
        onMultiFiles(droppedFiles);
      } else {
        onSingleFile(droppedFiles[0]);
      }
    });
  }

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

    const taskRunner = createCoreTaskRunner();

    // 环境提示与 File System Access API 能力降级提示
    const envHintEl = document.getElementById("envHint");
    if (!SUPPORTS_DIR_PICKER) {
      envHintEl.textContent =
        "当前环境（file:// 或浏览器限制）不支持直接写入本地目录：目录选择与自动保存已禁用，批量处理将自动打包 .zip 下载";
      envHintEl.classList.add("is-fallback");
    }

    // ------------------------------------------------------------------------
    // 左侧面板：伪装模块（独立 isBusy 锁）
    // ------------------------------------------------------------------------
    const cloakState = {
      isBusy: false,
      coverFile: null,
      hiddenSingleFile: null,
      hiddenBatchFiles: [],
      hiddenBatchFolderName: "",
      exportDirHandle: null,
    };

    const coverBox = createInputPreviewBox(
      document.getElementById("coverInputBox"),
      "导入或拖入图片"
    );
    const hiddenBox = createInputPreviewBox(
      document.getElementById("hiddenInputBox"),
      "导入或拖入图片"
    );
    const cloakResultBox = createOutputPreviewBox(
      document.getElementById("cloakResultBox"),
      document.getElementById("downloadCloakBtn"),
      "点击“执行生成（预览）”\n生成后可点击下方按钮下载原图"
    );

    const coverFileInput = document.getElementById("coverFileInput");
    const hiddenFileInput = document.getElementById("hiddenFileInput");
    const hiddenFolderInput = document.getElementById("hiddenFolderInput");
    const importHiddenFolderBtn = document.getElementById("importHiddenFolderBtn");
    const resizeModeSelect = document.getElementById("resizeModeSelect");
    const noiseLevelSelect = document.getElementById("noiseLevelSelect");
    const phashPerturbCheck = document.getElementById("phashPerturbCheck");
    const hashPerturbCheck = document.getElementById("hashPerturbCheck");
    const randomSeedInput = document.getElementById("randomSeedInput");
    const batchExportDirDisplay = document.getElementById("batchExportDirDisplay");
    const chooseBatchExportDirBtn = document.getElementById("chooseBatchExportDirBtn");
    const clearBatchExportDirBtn = document.getElementById("clearBatchExportDirBtn");
    const generateBtn = document.getElementById("generateBtn");
    const cloakStatusBar = document.getElementById("cloakStatusBar");

    if (!SUPPORTS_DIR_PICKER) {
      chooseBatchExportDirBtn.disabled = true;
      clearBatchExportDirBtn.disabled = true;
      batchExportDirDisplay.placeholder =
        "当前环境不支持直接写入目录，批量处理将自动打包 .zip 下载";
    }

    function setCloakStatus(text, level) {
      cloakStatusBar.textContent = text;
      cloakStatusBar.setAttribute("data-level", level || "info");
    }

    function setCloakBusy(busy) {
      cloakState.isBusy = busy;
      generateBtn.disabled = busy;
      resizeModeSelect.disabled = busy;
      noiseLevelSelect.disabled = busy;
      phashPerturbCheck.disabled = busy;
      hashPerturbCheck.disabled = busy;
      randomSeedInput.disabled = busy;
      importHiddenFolderBtn.disabled = busy;
      if (SUPPORTS_DIR_PICKER) {
        chooseBatchExportDirBtn.disabled = busy;
        clearBatchExportDirBtn.disabled = busy;
      }
    }

    function onCoverSelected(file) {
      if (!ApngEngine.isSupportedImageName(file.name)) {
        setCloakStatus("不支持的表图格式：" + file.name, "error");
        return;
      }
      cloakState.coverFile = file;
      coverBox.setFilePreview(file, "");
      setCloakStatus("已加载表图：" + file.name, "info");
    }

    function onHiddenSingleSelected(file) {
      if (!ApngEngine.isSupportedImageName(file.name)) {
        setCloakStatus("不支持的里图格式：" + file.name, "error");
        return;
      }
      cloakState.hiddenSingleFile = file;
      cloakState.hiddenBatchFiles = [];
      cloakState.hiddenBatchFolderName = "";
      hiddenBox.setFilePreview(file, "单图模式");
      setCloakStatus("已加载单张里图：" + file.name, "info");
    }

    function onHiddenBatchSelected(folderName, files) {
      const valid = files.filter(function (f) {
        return ApngEngine.isSupportedImageName(f.name);
      });
      valid.sort(function (a, b) {
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

      if (valid.length === 0) {
        setCloakStatus("文件夹“" + folderName + "”中未找到支持的图片文件。", "warning");
        return;
      }
      cloakState.hiddenSingleFile = null;
      cloakState.hiddenBatchFiles = valid;
      cloakState.hiddenBatchFolderName = folderName;
      hiddenBox.setFolderBatchPreview(folderName, valid);
      setCloakStatus(
        "已进入批量模式：共加载 " + valid.length + " 张里图（文件夹：" + folderName + "）。",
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
      allowFolder: true,
      onSingleFile: onHiddenSingleSelected,
      onFolderFiles: onHiddenBatchSelected,
      onMultiFiles: function (files) {
        const valid = files.filter(function (f) {
          return ApngEngine.isSupportedImageName(f.name);
        });
        if (valid.length === 0) {
          setCloakStatus("拖入的文件中没有支持的图片格式。", "warning");
          return;
        }
        if (valid.length === 1) {
          onHiddenSingleSelected(valid[0]);
        } else {
          onHiddenBatchSelected("多选文件", valid);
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
          setCloakStatus("已设置批量导出目录：" + handle.name, "info");
        }
      } catch (err) {
        setCloakStatus("选择目录失败：" + (err.message || err), "error");
      }
    });

    clearBatchExportDirBtn.addEventListener("click", function () {
      cloakState.exportDirHandle = null;
      batchExportDirDisplay.value = "";
    });

    // v1.4.1：自动加载离线内嵌的默认表图 maskimg.png（用户可随时点击或拖入新图替换）
    (function loadEmbeddedDefaultCover() {
      const def = NS.DefaultCover;
      if (!def || !def.dataUrl) return;
      try {
        const fname = def.filename || "maskimg.png";
        const defaultFile = dataUrlToFile(def.dataUrl, fname, def.mimeType || "image/png");
        onCoverSelected(defaultFile);
        setCloakStatus(
          "已自动载入默认表图：" + fname + "（可随时点击或拖入新图片替换）。",
          "info"
        );
      } catch (_ignore) {
        // 静默回退至默认空白占位
      }
    })();

    function getCurrentProtectionOptions() {
      return {
        noiseLevel: noiseLevelSelect.value,
        enablePhashPerturb: phashPerturbCheck.checked,
        enableHashPerturb: hashPerturbCheck.checked,
        seedText: randomSeedInput.value.trim(),
      };
    }

    generateBtn.addEventListener("click", async function () {
      if (cloakState.isBusy) return;

      if (!cloakState.coverFile) {
        setCloakStatus("请先导入或拖入【表图】。", "warning");
        return;
      }

      const isBatch = cloakState.hiddenBatchFiles.length > 0;
      if (!isBatch && !cloakState.hiddenSingleFile) {
        setCloakStatus("请先导入或拖入【里图】（或里图文件夹）。", "warning");
        return;
      }

      const resizeMode = resizeModeSelect.value;
      const protection = getCurrentProtectionOptions();

      setCloakBusy(true);

      try {
        const coverDecoded = await decodeFileToRgba(cloakState.coverFile);

        if (!isBatch) {
          setCloakStatus("正在合成 APNG 伪装图...", "info");
          await yieldToUI();

          const hiddenFile = cloakState.hiddenSingleFile;
          const hiddenDecoded = await decodeFileToRgba(hiddenFile);
          const alignedCoverRgba = alignCoverRgbaToTarget(
            coverDecoded,
            hiddenDecoded.width,
            hiddenDecoded.height,
            resizeMode
          );
          const suggestedName =
            ApngEngine.sanitizeStem(ApngEngine.getStem(hiddenFile.name)) + "_cloaked.png";

          const result = await taskRunner.runCloak({
            width: hiddenDecoded.width,
            height: hiddenDecoded.height,
            coverRgba: alignedCoverRgba,
            hiddenRgba: hiddenDecoded.data,
            protection: protection,
            batchIndex: 0,
            itemSalt: "",
            suggestedName: suggestedName,
          });

          const caption =
            "APNG 伪装图 (" +
            result.width +
            "×" +
            result.height +
            " · " +
            formatKB(result.apngBytes.length) +
            ")";
          cloakResultBox.setResultBytes(result.apngBytes, result.suggestedName, caption);
          setCloakStatus(
            "生成成功！分辨率 " +
              result.width +
              "×" +
              result.height +
              "（约 " +
              formatKB(result.apngBytes.length) +
              "），点击右侧“下载图片”即可保存无损原图。",
            "success"
          );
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
              "批量生成中 (" + (i + 1) + "/" + files.length + ")：" + hf.name,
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
              const stem = ApngEngine.sanitizeStem(ApngEngine.getStem(hf.name)) + "_cloaked";

              const res = await taskRunner.runCloak({
                width: hiddenDecoded.width,
                height: hiddenDecoded.height,
                coverRgba: alignedCoverRgba,
                hiddenRgba: hiddenDecoded.data,
                protection: protection,
                batchIndex: i + 1,
                itemSalt: hf.name,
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
            cloakResultBox.setResultBytes(
              firstPreview.apngBytes,
              firstPreview.suggestedName,
              "首张预览：" +
                firstPreview.suggestedName +
                " (" +
                firstPreview.width +
                "×" +
                firstPreview.height +
                " · " +
                formatKB(firstPreview.apngBytes.length) +
                ")"
            );
          }

          let summaryMsg = "批量生成完成：成功 " + succeeded + "/" + files.length + " 张";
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
    };

    const uncloakInputBox = createInputPreviewBox(
      document.getElementById("uncloakInputBox"),
      "导入或拖入图片"
    );
    const coverOutputBox = createOutputPreviewBox(
      document.getElementById("coverOutputBox"),
      document.getElementById("downloadCoverBtn"),
      "解析出的表图将显示在此\n（支持直接下载无损原图）"
    );
    const hiddenOutputBox = createOutputPreviewBox(
      document.getElementById("hiddenOutputBox"),
      document.getElementById("downloadHiddenBtn"),
      "解析出的里图将显示在此\n（支持直接下载无损原图）"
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
    }
    syncAutoSaveCheckboxState();

    function setUncloakBusy(busy) {
      uncloakState.isBusy = busy;
      importUncloakFolderBtn.disabled = busy;
      namingRuleSelect.disabled = busy;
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
      coverOutputBox.clear("");
      hiddenOutputBox.clear("");
    }

    function displayUncloakResult(result) {
      const stem = ApngEngine.sanitizeStem(ApngEngine.getStem(result.sourceFilename));
      const coverName = stem + "_cover.png";
      const hiddenName =
        ApngEngine.buildHiddenStem(result.sourceFilename, namingRuleSelect.value) + ".png";

      coverOutputBox.setResultBytes(
        result.coverBytes,
        coverName,
        "表图 (" + result.coverSize[0] + "×" + result.coverSize[1] + ")"
      );
      hiddenOutputBox.setResultBytes(
        result.hiddenBytes,
        hiddenName,
        "里图 (" + result.hiddenSize[0] + "×" + result.hiddenSize[1] + ")"
      );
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
          " 帧，已提取表图与里图（点击下方“下载图片”可保存无损原图）。";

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
          msg += " 已自动保存里图：" + savedName;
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
        return ApngEngine.isSupportedImageName(f.name);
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
          setUncloakStatus("正在打包提取的里图 ZIP...", "info");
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
          setUncloakStatus("已设置保存路径：" + handle.name + "（现可勾选“自动保存里图”）", "info");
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
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initApp);
  } else {
    initApp();
  }
})(window);
