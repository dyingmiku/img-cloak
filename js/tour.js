/* ============================================================================
 * APNG 伪装与去伪装工具 v2.6.1 - 原生 6 步交互式实操引导引擎
 * 特点：
 *   - 零外部依赖，传统 IIFE 封装（window.APNGCloak.Tour），100% 兼容离线单文件与 file://
 *   - 通过独立的 data-tour 属性解耦定位，单一配置数组集中管理 6 步流程，缺失目标自动跳过不报错
 *   - 自研 rAF 缓动滚动（easeInOutCubic，动态时长 260~420ms），最后一帧精确衔接淡入亮框
 *   - 远距离切换先柔和淡出（140ms）再滚屏、滚完柔和淡入（180ms），杜绝黑闪与漂移
 *   - 同屏目标（含手机端完整可见的相邻步骤）不滚不隐，直接 60fps 滑移变形
 *   - 防手机地址栏伸缩 resize 抖动（滚屏期间及结束后 150ms 内屏蔽纯纵向微抖动）
 *   - GPU 合成加速：开启教程时挂 body.is-tour-open 暂关毛玻璃，气泡与高亮环走 translate3d
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = (root.APNGCloak = root.APNGCloak || {});

  const STORAGE_KEY = "apng_cloak_tour_done_v2_5";
  const CUTOUT_PAD = 6;
  const SECONDARY_PAD = 3;
  const POPOVER_GAP = 14;
  const VIEWPORT_MARGIN = 12;
  const MODE_SWITCH_SETTLE_MS = 330;
  const GLIDE_TWEEN_MS = 280;
  const FADE_OUT_MS = 140;
  const SCROLL_MIN_MS = 260;
  const SCROLL_MAX_MS = 420;
  const RESIZE_GUARD_MS = 150;
  const MOBILE_LAYOUT_MAX_WIDTH = 640;

  /**
   * 6 步实操引导单一配置数组（与页面坐标完全解耦，仅依赖语义标记；
   * 手机端 <=640px 优先应用 mobileTarget / mobileText，确保自上而下单块连续顺滑滚屏）。
   */
  const TOUR_STEPS = [
    {
      id: "mode-switch",
      target: '[data-tour="mode-switch"]',
      title: "选择伪装方式",
      media: [
        {
          assetKey: "full",
          fallbackSrc: "assets/demo_full.png?v=2.6.1",
          label: "整图伪装",
          desc: "用表层整张盖住里层",
          alt: "整图伪装示意图",
        },
        {
          assetKey: "sticker",
          fallbackSrc: "assets/demo_sticker.png?v=2.6.1",
          label: "贴图伪装",
          desc: "用贴图局部盖住里层",
          alt: "贴图伪装示意图",
        },
      ],
      preferPlacement: "bottom",
    },
    {
      id: "full-inputs",
      target: '[data-tour="inputs"]',
      secondaryTarget: '[data-tour="mode-full-btn"]',
      requiredMode: "full",
      title: "整图伪装",
      text: "放入表层和里层即可生成，里层支持多选、文件夹批量以及 GIF/视频导入。",
      preferPlacement: "bottom",
    },
    {
      id: "sticker-workspace",
      target: '[data-tour="sticker-workspace"]',
      mobileTarget: ".section-header-editor, .sticker-canvas-wrap, .sticker-toolbar",
      secondaryTarget: '[data-tour="mode-sticker-btn"]',
      requiredMode: "sticker",
      title: "贴图伪装",
      text: "选择完里层，可挑选多张贴图，在画布内编辑（可点「放大画布」精细调整）。",
      preferPlacement: "bottom",
    },
    {
      id: "controls",
      target: '[data-tour="controls"]',
      mobileTarget: ".cloak-action-block",
      title: "参数与一键生成",
      text: "默认已是推荐配置，直接点「执行生成」即可；想调整表层提示字的大小位置，可在这里展开修改。",
      mobileText: "默认已是推荐配置，直接点「执行生成」即可；想改表层提示字或防护参数，可在下方预览区下面展开设置。",
      preferPlacement: "top",
    },
    {
      id: "preview",
      target: '[data-tour="preview"]',
      title: "预览核对与下载",
      text: "可切换核对表层/里层效果，务必点击「下载图片」保存，不要长按预览图。",
      preferPlacement: "bottom",
    },
    {
      id: "tips",
      target: null,
      title: "使用提醒",
      list: [
        "发 QQ 记得勾选「原图」",
        "高频用整图伪装发图，建议定期更换表层",
        "「去伪装模块」支持批量还原伪装图",
      ],
      footnote: "全部图像均在本地处理，随时可点「使用教程」重看",
    },
  ];

  function safeReadSeenFlag() {
    try {
      return Boolean(root.localStorage && root.localStorage.getItem(STORAGE_KEY) === "1");
    } catch (_err) {
      return false;
    }
  }

  function safeWriteSeenFlag() {
    try {
      if (root.localStorage) {
        root.localStorage.setItem(STORAGE_KEY, "1");
      }
    } catch (_err) {
      // 无痕模式或受限环境下静默兜底
    }
  }

  function prefersReducedMotion() {
    try {
      return Boolean(
        root.matchMedia && root.matchMedia("(prefers-reduced-motion: reduce)").matches
      );
    } catch (_err) {
      return false;
    }
  }

  function resolveDemoSrc(item) {
    const assets = root.TOUR_DEMO_ASSETS;
    if (assets && item.assetKey && typeof assets[item.assetKey] === "string" && assets[item.assetKey]) {
      return assets[item.assetKey];
    }
    return item.fallbackSrc;
  }

  function clamp(v, minV, maxV) {
    if (maxV < minV) return minV;
    return Math.max(minV, Math.min(maxV, v));
  }

  function easeOutCubic(t) {
    const inv = 1 - clamp(t, 0, 1);
    return 1 - inv * inv * inv;
  }

  function easeInOutCubic(t) {
    const x = clamp(t, 0, 1);
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  }

  function nowMs() {
    return root.performance && typeof root.performance.now === "function"
      ? root.performance.now()
      : Date.now();
  }

  function instantScrollToY(y) {
    try {
      root.scrollTo({ top: y, behavior: "auto" });
    } catch (_err) {
      root.scrollTo(0, y);
    }
  }

  function cloneRect(r) {
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
  }

  function isElementHidden(el) {
    if (!el || el.nodeType !== 1) return true;
    if (el.classList && el.classList.contains("is-hidden")) return true;
    if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return true;
    const style = root.getComputedStyle ? root.getComputedStyle(el) : null;
    if (!style) return false;
    if (style.display === "none" || style.visibility === "hidden") return true;
    if (parseFloat(style.opacity) === 0) return true;
    return false;
  }

  /**
   * 递归收集目标元素的可视矩形：
   * - 普通盒模型直接返回其自身 getBoundingClientRect()
   * - 当移动端样式使用 display: contents 解包重排时，自动向下收集可见子块，
   *   并将垂直间距 <= 28px 的相邻子块合并为紧凑的整体高亮区域。
   */
  function collectVisibleBoxes(el, out) {
    if (isElementHidden(el)) return;
    const style = root.getComputedStyle ? root.getComputedStyle(el) : null;
    if (style && style.display === "contents") {
      const children = el.children || [];
      for (let i = 0; i < children.length; i++) {
        collectVisibleBoxes(children[i], out);
      }
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width >= 4 && r.height >= 4) {
      out.push({
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      });
    }
  }

  function mergeAdjacentBoxes(boxes) {
    if (boxes.length <= 1) return boxes;
    const sorted = boxes.slice().sort(function (a, b) {
      return a.top - b.top || a.left - b.left;
    });
    const merged = [cloneRect(sorted[0])];
    for (let i = 1; i < sorted.length; i++) {
      const cur = sorted[i];
      const prev = merged[merged.length - 1];
      const vGap = cur.top - prev.bottom;
      const hOverlap = Math.min(prev.right, cur.right) - Math.max(prev.left, cur.left);
      if (vGap <= 28 && hOverlap > -40) {
        prev.left = Math.min(prev.left, cur.left);
        prev.top = Math.min(prev.top, cur.top);
        prev.right = Math.max(prev.right, cur.right);
        prev.bottom = Math.max(prev.bottom, cur.bottom);
        prev.width = prev.right - prev.left;
        prev.height = prev.bottom - prev.top;
      } else {
        merged.push(cloneRect(cur));
      }
    }
    return merged;
  }

  function isMobileTourLayout() {
    const vw = document.documentElement.clientWidth || root.innerWidth || 360;
    return vw <= MOBILE_LAYOUT_MAX_WIDTH;
  }

  function resolveStepTarget(step) {
    if (!step) return null;
    if (isMobileTourLayout() && step.mobileTarget) {
      return step.mobileTarget;
    }
    return step.target || null;
  }

  function resolveStepText(step) {
    if (!step) return "";
    if (isMobileTourLayout() && typeof step.mobileText === "string") {
      return step.mobileText;
    }
    return step.text || "";
  }

  function getTargetCutouts(targetSpec, pad) {
    if (!targetSpec) return [];
    const selectors = Array.isArray(targetSpec) ? targetSpec : [targetSpec];
    const isMultiSelector =
      Array.isArray(targetSpec) ||
      (typeof targetSpec === "string" && targetSpec.indexOf(",") >= 0);

    const matchedEls = [];
    for (let s = 0; s < selectors.length; s++) {
      const sel = selectors[s];
      if (!sel || typeof sel !== "string") continue;
      let nodeList = null;
      try {
        nodeList = document.querySelectorAll(sel);
      } catch (_err) {
        continue;
      }
      for (let i = 0; i < nodeList.length; i++) {
        if (matchedEls.indexOf(nodeList[i]) === -1) {
          matchedEls.push(nodeList[i]);
        }
      }
    }

    if (matchedEls.length === 0) return [];
    const boxes = [];
    for (let i = 0; i < matchedEls.length; i++) {
      collectVisibleBoxes(matchedEls[i], boxes);
    }
    if (boxes.length === 0) return [];

    // 多选择器组合（逗号分隔或数组）强制合并为单个连续高亮矩形框
    const merged = isMultiSelector ? [unionRects(boxes)] : mergeAdjacentBoxes(boxes);
    const vw = document.documentElement.clientWidth || root.innerWidth || 360;
    const p = typeof pad === "number" ? pad : CUTOUT_PAD;
    return merged.map(function (b) {
      const left = clamp(b.left - p, 4, vw - 8);
      const right = clamp(b.right + p, left + 8, vw - 4);
      const top = b.top - p;
      const bottom = b.bottom + p;
      return {
        left: left,
        top: top,
        right: right,
        bottom: bottom,
        width: right - left,
        height: bottom - top,
      };
    });
  }

  function getVisibleSecondaryCutouts(selector) {
    const rects = getTargetCutouts(selector, SECONDARY_PAD);
    if (rects.length === 0) return [];
    const vh = root.innerHeight || document.documentElement.clientHeight || 640;
    return rects.filter(function (r) {
      return r.bottom > 6 && r.top < vh - 6;
    });
  }

  function unionRects(rects) {
    if (!rects || rects.length === 0) return null;
    let left = rects[0].left;
    let top = rects[0].top;
    let right = rects[0].right;
    let bottom = rects[0].bottom;
    for (let i = 1; i < rects.length; i++) {
      left = Math.min(left, rects[i].left);
      top = Math.min(top, rects[i].top);
      right = Math.max(right, rects[i].right);
      bottom = Math.max(bottom, rects[i].bottom);
    }
    return {
      left: left,
      top: top,
      right: right,
      bottom: bottom,
      width: right - left,
      height: bottom - top,
    };
  }

  function calcOverlapArea(a, b) {
    const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return ox * oy;
  }

  function createTour(options) {
    const opts = options || {};
    const getMode = typeof opts.getMode === "function" ? opts.getMode : function () { return "full"; };
    const setMode = typeof opts.setMode === "function" ? opts.setMode : function () {};
    const canStart = typeof opts.canStart === "function" ? opts.canStart : function () { return true; };
    const beforeStart = typeof opts.beforeStart === "function" ? opts.beforeStart : function () {};
    const onComplete = typeof opts.onComplete === "function" ? opts.onComplete : null;
    const onClose = typeof opts.onClose === "function" ? opts.onClose : null;

    let isActive = false;
    let currentIndex = -1;
    let savedInitialMode = "full";
    let stepToken = 0;
    let rafId = 0;
    let tweenRafId = 0;
    let scrollAnimRafId = 0;
    let fadeTimerId = 0;
    let settleTimerId = 0;
    let instantRestoreTimerId = 0;
    let isTransitioningScroll = false;
    let ignoreResizeUntil = 0;
    let lastViewportWidth = 0;
    let stageHidden = false;
    let activePrimaryRects = [];

    // 延迟构建单一 DOM 根容器，不污染初始页面结构
    let rootEl = null;
    let maskCutoutsGroup = null;
    let ringsEl = null;
    let popoverEl = null;
    let arrowEl = null;
    let badgeEl = null;
    let titleEl = null;
    let bodyEl = null;
    let dotsEl = null;
    let skipBtn = null;
    let prevBtn = null;
    let nextBtn = null;

    function ensureDom() {
      if (rootEl) return;

      const svgNS = "http://www.w3.org/2000/svg";
      rootEl = document.createElement("div");
      rootEl.id = "tourRoot";
      rootEl.className = "tour-root";
      rootEl.setAttribute("role", "dialog");
      rootEl.setAttribute("aria-modal", "true");
      rootEl.setAttribute("aria-hidden", "true");
      rootEl.setAttribute("aria-labelledby", "tourStepTitle");

      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("class", "tour-backdrop-svg");
      svg.setAttribute("aria-hidden", "true");

      const defs = document.createElementNS(svgNS, "defs");
      const maskEl = document.createElementNS(svgNS, "mask");
      maskEl.setAttribute("id", "tourSpotlightMask");

      const baseWhite = document.createElementNS(svgNS, "rect");
      baseWhite.setAttribute("x", "0");
      baseWhite.setAttribute("y", "0");
      baseWhite.setAttribute("width", "100%");
      baseWhite.setAttribute("height", "100%");
      baseWhite.setAttribute("fill", "#FFFFFF");
      maskEl.appendChild(baseWhite);

      maskCutoutsGroup = document.createElementNS(svgNS, "g");
      maskCutoutsGroup.setAttribute("class", "tour-mask-cutouts");
      maskEl.appendChild(maskCutoutsGroup);

      defs.appendChild(maskEl);
      svg.appendChild(defs);

      const dimRect = document.createElementNS(svgNS, "rect");
      dimRect.setAttribute("class", "tour-backdrop-rect");
      dimRect.setAttribute("x", "0");
      dimRect.setAttribute("y", "0");
      dimRect.setAttribute("width", "100%");
      dimRect.setAttribute("height", "100%");
      dimRect.setAttribute("mask", "url(#tourSpotlightMask)");
      svg.appendChild(dimRect);

      ringsEl = document.createElement("div");
      ringsEl.className = "tour-rings-layer";
      ringsEl.setAttribute("aria-hidden", "true");

      popoverEl = document.createElement("div");
      popoverEl.className = "tour-popover";
      popoverEl.tabIndex = -1;

      arrowEl = document.createElement("span");
      arrowEl.className = "tour-arrow";
      arrowEl.setAttribute("aria-hidden", "true");
      popoverEl.appendChild(arrowEl);

      const header = document.createElement("div");
      header.className = "tour-header";

      const titleGroup = document.createElement("div");
      titleGroup.className = "tour-title-group";

      badgeEl = document.createElement("span");
      badgeEl.className = "tour-step-badge";
      titleGroup.appendChild(badgeEl);

      titleEl = document.createElement("h3");
      titleEl.id = "tourStepTitle";
      titleEl.className = "tour-title";
      titleGroup.appendChild(titleEl);

      skipBtn = document.createElement("button");
      skipBtn.type = "button";
      skipBtn.className = "tour-skip-btn";
      skipBtn.textContent = "跳过教程";
      skipBtn.addEventListener("click", function () {
        close(true, { completed: false, reason: "skip" });
      });

      header.appendChild(titleGroup);
      header.appendChild(skipBtn);
      popoverEl.appendChild(header);

      bodyEl = document.createElement("div");
      bodyEl.className = "tour-body";
      popoverEl.appendChild(bodyEl);

      const footer = document.createElement("div");
      footer.className = "tour-footer";

      dotsEl = document.createElement("div");
      dotsEl.className = "tour-dots";
      dotsEl.setAttribute("aria-hidden", "true");
      for (let i = 0; i < TOUR_STEPS.length; i++) {
        const dot = document.createElement("span");
        dot.className = "tour-dot";
        dotsEl.appendChild(dot);
      }

      const actions = document.createElement("div");
      actions.className = "tour-nav-actions";

      prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "tour-btn-prev";
      prevBtn.textContent = "上一步";
      prevBtn.addEventListener("click", function () {
        if (!isActive || currentIndex <= 0) return;
        goToStep(currentIndex - 1, -1);
      });

      nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "tour-btn-next";
      nextBtn.textContent = "下一步";
      nextBtn.addEventListener("click", function () {
        if (!isActive) return;
        if (currentIndex >= TOUR_STEPS.length - 1) {
          close(true, { completed: true, reason: "complete" });
        } else {
          goToStep(currentIndex + 1, 1);
        }
      });

      actions.appendChild(prevBtn);
      actions.appendChild(nextBtn);
      footer.appendChild(dotsEl);
      footer.appendChild(actions);
      popoverEl.appendChild(footer);

      rootEl.appendChild(svg);
      rootEl.appendChild(ringsEl);
      rootEl.appendChild(popoverEl);
      document.body.appendChild(rootEl);
    }

    function cancelCutoutTween() {
      if (tweenRafId) {
        root.cancelAnimationFrame(tweenRafId);
        tweenRafId = 0;
      }
    }

    function cancelScrollAnim() {
      if (scrollAnimRafId) {
        root.cancelAnimationFrame(scrollAnimRafId);
        scrollAnimRafId = 0;
      }
      if (fadeTimerId) {
        clearTimeout(fadeTimerId);
        fadeTimerId = 0;
      }
      isTransitioningScroll = false;
    }

    function setStageHidden(hidden) {
      const next = Boolean(hidden);
      stageHidden = next;
      if (maskCutoutsGroup) {
        if (next) {
          maskCutoutsGroup.classList.add("is-stage-hidden");
        } else {
          maskCutoutsGroup.classList.remove("is-stage-hidden");
        }
      }
      if (ringsEl) {
        ringsEl.classList.toggle("is-stage-hidden", next);
      }
      if (popoverEl) {
        popoverEl.classList.toggle("is-stage-hidden", next);
      }
    }

    function setPopoverInstant(instant) {
      if (!popoverEl) return;
      popoverEl.classList.toggle("is-instant", Boolean(instant));
    }

    function setPopoverCoords(x, y) {
      if (!popoverEl) return;
      popoverEl.style.setProperty("--tour-x", Math.round(x) + "px");
      popoverEl.style.setProperty("--tour-y", Math.round(y) + "px");
    }

    function clearCutouts() {
      if (maskCutoutsGroup) {
        while (maskCutoutsGroup.firstChild) {
          maskCutoutsGroup.removeChild(maskCutoutsGroup.firstChild);
        }
      }
      if (ringsEl) {
        ringsEl.innerHTML = "";
      }
      activePrimaryRects = [];
    }

    function applyRectToNodes(cut, ring, rect, radius, ringClassName, secondaryKey) {
      const w = Math.max(0, rect.width);
      const h = Math.max(0, rect.height);
      cut.setAttribute("x", rect.left.toFixed(2));
      cut.setAttribute("y", rect.top.toFixed(2));
      cut.setAttribute("width", w.toFixed(2));
      cut.setAttribute("height", h.toFixed(2));
      cut.setAttribute("rx", String(radius));
      cut.setAttribute("ry", String(radius));

      const prevClass = ring.className;
      const prevKey = ring.getAttribute("data-secondary-key") || "";
      const nextKey = secondaryKey || "";
      if (prevClass !== ringClassName) {
        ring.className = ringClassName;
      }
      if (ringClassName === "tour-secondary-ring") {
        ring.setAttribute("data-secondary-key", nextKey);
        if (prevClass !== ringClassName || (nextKey && prevKey && prevKey !== nextKey)) {
          ring.classList.remove("is-secondary-entering");
          void ring.offsetWidth;
          ring.classList.add("is-secondary-entering");
        }
      } else {
        ring.removeAttribute("data-secondary-key");
      }

      ring.style.transform =
        "translate3d(" + rect.left.toFixed(2) + "px, " + rect.top.toFixed(2) + "px, 0)";
      ring.style.width = w.toFixed(2) + "px";
      ring.style.height = h.toFixed(2) + "px";
    }

    function renderCutoutsImmediate(primaryRects, secondaryRects, secondaryKey) {
      const svgNS = "http://www.w3.org/2000/svg";
      const pList = primaryRects || [];
      const sList = secondaryRects || [];
      const total = pList.length + sList.length;

      const existingCuts = maskCutoutsGroup
        ? Array.prototype.slice.call(maskCutoutsGroup.children)
        : [];
      const existingRings = ringsEl
        ? Array.prototype.slice.call(ringsEl.children)
        : [];

      while (existingCuts.length > total) {
        const node = existingCuts.pop();
        if (node && node.parentNode) node.parentNode.removeChild(node);
      }
      while (existingRings.length > total) {
        const node = existingRings.pop();
        if (node && node.parentNode) node.parentNode.removeChild(node);
      }

      while (existingCuts.length < total) {
        const cut = document.createElementNS(svgNS, "rect");
        cut.setAttribute("fill", "#000000");
        maskCutoutsGroup.appendChild(cut);
        existingCuts.push(cut);
      }
      while (existingRings.length < total) {
        const ring = document.createElement("div");
        ringsEl.appendChild(ring);
        existingRings.push(ring);
      }

      let idx = 0;
      for (let i = 0; i < pList.length; i++, idx++) {
        applyRectToNodes(existingCuts[idx], existingRings[idx], pList[i], 14, "tour-spotlight-ring", "");
      }
      for (let i = 0; i < sList.length; i++, idx++) {
        applyRectToNodes(
          existingCuts[idx],
          existingRings[idx],
          sList[i],
          11,
          "tour-secondary-ring",
          secondaryKey || ""
        );
      }
      activePrimaryRects = pList.map(cloneRect);
    }

    /**
     * 同屏/近距离步骤切换时，使用 rAF 逐帧同步插值 SVG Mask 挖空与高亮环位置/尺寸，
     * 杜绝暗色挖空与樱花粉边框不同步的问题。
     */
    function animatePrimaryCutouts(fromRects, toRects, secondaryRects, token, secondaryKey) {
      cancelCutoutTween();
      if (
        prefersReducedMotion() ||
        !fromRects ||
        !toRects ||
        fromRects.length !== 1 ||
        toRects.length !== 1
      ) {
        renderCutoutsImmediate(toRects, secondaryRects, secondaryKey);
        return;
      }

      const startRect = cloneRect(fromRects[0]);
      const endRect = cloneRect(toRects[0]);
      const startTime = nowMs();

      function tick(now) {
        if (!isActive || token !== stepToken) {
          tweenRafId = 0;
          return;
        }
        const tRaw = (now - startTime) / GLIDE_TWEEN_MS;
        const p = easeOutCubic(tRaw);
        const cur = {
          left: startRect.left + (endRect.left - startRect.left) * p,
          top: startRect.top + (endRect.top - startRect.top) * p,
          width: startRect.width + (endRect.width - startRect.width) * p,
          height: startRect.height + (endRect.height - startRect.height) * p,
        };
        cur.right = cur.left + cur.width;
        cur.bottom = cur.top + cur.height;
        renderCutoutsImmediate([cur], secondaryRects, secondaryKey);

        if (tRaw < 1) {
          tweenRafId = root.requestAnimationFrame(tick);
        } else {
          tweenRafId = 0;
          renderCutoutsImmediate([endRect], secondaryRects, secondaryKey);
        }
      }

      tweenRafId = root.requestAnimationFrame(tick);
    }

    function renderStepContent(step, idx) {
      badgeEl.textContent = idx + 1 + "/" + TOUR_STEPS.length;
      titleEl.textContent = step.title || "";
      bodyEl.innerHTML = "";

      const hasMedia = Array.isArray(step.media) && step.media.length > 0;
      const isCentered = !resolveStepTarget(step);
      popoverEl.classList.toggle("is-media-step", hasMedia);
      popoverEl.classList.toggle("is-centered", isCentered);

      if (hasMedia) {
        const grid = document.createElement("div");
        grid.className = "tour-media-grid";
        for (let i = 0; i < step.media.length; i++) {
          const item = step.media[i];
          const card = document.createElement("figure");
          card.className = "tour-media-card";

          const stage = document.createElement("div");
          stage.className = "tour-media-stage";

          const img = document.createElement("img");
          img.src = resolveDemoSrc(item);
          img.alt = item.alt || item.label || "";
          img.draggable = false;
          img.addEventListener("load", function () {
            if (!isTransitioningScroll) {
              schedulePositionUpdate(true);
            }
          });
          stage.appendChild(img);

          const captionWrap = document.createElement("figcaption");
          captionWrap.className = "tour-media-caption";

          const label = document.createElement("span");
          label.className = "tour-media-label";
          label.textContent = item.label || "";
          captionWrap.appendChild(label);

          if (item.desc) {
            const desc = document.createElement("span");
            desc.className = "tour-media-desc";
            desc.textContent = item.desc;
            captionWrap.appendChild(desc);
          }

          card.appendChild(stage);
          card.appendChild(captionWrap);
          grid.appendChild(card);
        }
        bodyEl.appendChild(grid);
      }

      const resolvedText = resolveStepText(step);
      if (resolvedText) {
        const p = document.createElement("p");
        p.className = "tour-desc";
        p.textContent = resolvedText;
        bodyEl.appendChild(p);
      }

      if (Array.isArray(step.list) && step.list.length > 0) {
        const ul = document.createElement("ul");
        ul.className = "tour-tip-list";
        for (let i = 0; i < step.list.length; i++) {
          const li = document.createElement("li");
          li.textContent = step.list[i];
          ul.appendChild(li);
        }
        bodyEl.appendChild(ul);
      }

      if (step.footnote) {
        const foot = document.createElement("p");
        foot.className = "tour-footnote";
        foot.textContent = step.footnote;
        bodyEl.appendChild(foot);
      }

      const dots = dotsEl.children;
      for (let i = 0; i < dots.length; i++) {
        dots[i].classList.toggle("is-active", i === idx);
        dots[i].classList.toggle("is-passed", i < idx);
      }

      prevBtn.style.display = idx === 0 ? "none" : "";
      nextBtn.textContent = idx === TOUR_STEPS.length - 1 ? "开始使用" : "下一步";

      // 同屏切换步骤时为正文区施加轻量上浮淡入（160ms），弱化高/矮卡片高度突变感
      if (!stageHidden && !prefersReducedMotion()) {
        bodyEl.classList.remove("is-body-entering");
        void bodyEl.offsetWidth;
        bodyEl.classList.add("is-body-entering");
      } else {
        bodyEl.classList.remove("is-body-entering");
      }
    }

    function positionPopoverCentered() {
      const vw = document.documentElement.clientWidth || root.innerWidth || 360;
      const vh = root.innerHeight || document.documentElement.clientHeight || 640;
      popoverEl.style.maxHeight = Math.max(220, vh - VIEWPORT_MARGIN * 2) + "px";
      const popW = popoverEl.offsetWidth || popoverEl.getBoundingClientRect().width;
      const popH = popoverEl.offsetHeight || popoverEl.getBoundingClientRect().height;
      const left = clamp(Math.round((vw - popW) / 2), VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
      const top = clamp(Math.round((vh - popH) / 2), VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN);
      setPopoverCoords(left, top);
      popoverEl.setAttribute("data-placement", "center");
      arrowEl.style.display = "none";
    }

    function positionPopoverForCutouts(step, primaryCutouts, secondaryCutouts) {
      const vw = document.documentElement.clientWidth || root.innerWidth || 360;
      const vh = root.innerHeight || document.documentElement.clientHeight || 640;
      popoverEl.style.maxHeight = Math.max(200, vh - VIEWPORT_MARGIN * 2) + "px";

      const popW = popoverEl.offsetWidth || popoverEl.getBoundingClientRect().width;
      const popH = popoverEl.offsetHeight || popoverEl.getBoundingClientRect().height;
      const allProtectedRects = primaryCutouts.concat(secondaryCutouts || []);

      const candidates = [];

      function pushCandidate(placement, anchor, rawLeft, rawTop, priorityBias) {
        const left = clamp(rawLeft, VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
        const top = clamp(rawTop, VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN);
        const box = {
          left: left,
          top: top,
          right: left + popW,
          bottom: top + popH,
        };
        let overlap = 0;
        for (let i = 0; i < allProtectedRects.length; i++) {
          overlap += calcOverlapArea(box, allProtectedRects[i]);
        }
        const shifted = Math.abs(left - rawLeft) + Math.abs(top - rawTop);
        const fitsInView =
          rawLeft >= VIEWPORT_MARGIN - 2 &&
          rawLeft + popW <= vw - VIEWPORT_MARGIN + 2 &&
          rawTop >= VIEWPORT_MARGIN - 2 &&
          rawTop + popH <= vh - VIEWPORT_MARGIN + 2;

        // 综合评分：优先不遮挡任何主/次高亮目标、其次自然落在视口内、再次遵循推荐方向
        const score =
          overlap * 100 +
          (fitsInView ? 0 : 8000) +
          shifted * 8 +
          priorityBias;

        candidates.push({
          placement: placement,
          anchor: anchor,
          left: left,
          top: top,
          score: score,
        });
      }

      const preferBottom = step.preferPlacement !== "top";
      for (let i = 0; i < primaryCutouts.length; i++) {
        const r = primaryCutouts[i];
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const anchorPenalty = i === 0 ? 0 : 40;

        pushCandidate(
          "bottom",
          r,
          cx - popW / 2,
          r.bottom + POPOVER_GAP,
          (preferBottom ? 0 : 90) + anchorPenalty
        );
        pushCandidate(
          "top",
          r,
          cx - popW / 2,
          r.top - POPOVER_GAP - popH,
          (preferBottom ? 90 : 0) + anchorPenalty
        );

        if (vw >= 860) {
          pushCandidate("right", r, r.right + POPOVER_GAP, cy - popH / 2, 160 + anchorPenalty);
          pushCandidate("left", r, r.left - POPOVER_GAP - popW, cy - popH / 2, 180 + anchorPenalty);
        }
      }

      candidates.sort(function (a, b) {
        return a.score - b.score;
      });
      const best = candidates[0];
      if (!best) {
        positionPopoverCentered();
        return;
      }

      setPopoverCoords(best.left, best.top);
      popoverEl.setAttribute("data-placement", best.placement);

      arrowEl.style.display = "block";
      arrowEl.style.left = "";
      arrowEl.style.top = "";
      arrowEl.style.right = "";
      arrowEl.style.bottom = "";

      if (best.placement === "bottom" || best.placement === "top") {
        const anchorCenterX = best.anchor.left + best.anchor.width / 2;
        const arrowX = clamp(anchorCenterX - best.left, 24, Math.max(24, popW - 24));
        arrowEl.style.left = Math.round(arrowX) + "px";
      } else {
        const anchorCenterY = best.anchor.top + best.anchor.height / 2;
        const arrowY = clamp(anchorCenterY - best.top, 24, Math.max(24, popH - 24));
        arrowEl.style.top = Math.round(arrowY) + "px";
      }
    }

    function updateLayoutNow(instantPopover) {
      if (!isActive || isTransitioningScroll || currentIndex < 0 || currentIndex >= TOUR_STEPS.length) {
        return;
      }
      if (instantPopover) {
        setPopoverInstant(true);
      }
      const step = TOUR_STEPS[currentIndex];
      const stepTarget = resolveStepTarget(step);
      if (!stepTarget) {
        clearCutouts();
        positionPopoverCentered();
        return;
      }
      const primaryCutouts = getTargetCutouts(stepTarget, CUTOUT_PAD);
      if (primaryCutouts.length === 0) {
        clearCutouts();
        positionPopoverCentered();
        return;
      }
      const secondaryCutouts = step.secondaryTarget
        ? getVisibleSecondaryCutouts(step.secondaryTarget)
        : [];
      renderCutoutsImmediate(primaryCutouts, secondaryCutouts, step.secondaryTarget || "");
      positionPopoverForCutouts(step, primaryCutouts, secondaryCutouts);
    }

    function schedulePositionUpdate(instantPopover) {
      if (!isActive || isTransitioningScroll || rafId) return;
      if (instantPopover) {
        cancelCutoutTween();
        setPopoverInstant(true);
        if (instantRestoreTimerId) {
          clearTimeout(instantRestoreTimerId);
        }
        instantRestoreTimerId = setTimeout(function () {
          instantRestoreTimerId = 0;
          if (isActive && !isTransitioningScroll) {
            setPopoverInstant(false);
          }
        }, 120);
      }
      rafId = root.requestAnimationFrame(function () {
        rafId = 0;
        updateLayoutNow(Boolean(instantPopover));
      });
    }

    function computeComfortScrollY(cutouts) {
      const scrollY = root.scrollY || root.pageYOffset || 0;
      if (!cutouts || cutouts.length === 0) return scrollY;
      const box = unionRects(cutouts);
      if (!box) return scrollY;

      const vw = document.documentElement.clientWidth || root.innerWidth || 360;
      const vh = root.innerHeight || document.documentElement.clientHeight || 640;

      // 目标已完整在当前视口内时（桌面 16px 余量、手机 6px 余量），直接保持当前滚动位置，走 60fps 滑移变形
      const pad = vw > 768 ? 16 : 6;
      if (box.top >= pad && box.bottom <= vh - pad) {
        return scrollY;
      }

      const docTop = box.top + scrollY;
      const docCenter = docTop + box.height / 2;

      let targetScrollY;
      if (box.height <= vh * 0.42) {
        // 较矮目标偏向视野中上方，给下方气泡留足展示空间
        targetScrollY = docTop - Math.max(72, Math.round(vh * 0.16));
      } else {
        targetScrollY = docCenter - vh / 2;
      }

      const maxScrollY = Math.max(0, document.documentElement.scrollHeight - vh);
      return clamp(Math.round(targetScrollY), 0, maxScrollY);
    }

    function shouldScrollFirstThenReveal(cutouts, targetScrollY, switchedMode, isInitialOpen) {
      const scrollY = root.scrollY || root.pageYOffset || 0;
      const scrollDelta = Math.abs(targetScrollY - scrollY);
      const vw = document.documentElement.clientWidth || root.innerWidth || 360;
      const vh = root.innerHeight || document.documentElement.clientHeight || 640;
      const isCompactViewport = vw <= 768;

      if (isCompactViewport) {
        if (switchedMode) return true;
        const mobileBox = unionRects(cutouts);
        // 手机端目标已完整在视口内时严格不滚动、不隐藏，直接走 60fps 同屏滑移变形
        if (mobileBox && mobileBox.top >= 6 && mobileBox.bottom <= vh - 6 && scrollDelta <= 4) {
          return false;
        }
        if (isInitialOpen) return scrollDelta > 20;
        return scrollDelta > 20;
      }

      // 桌面端（vw > 768）：仅在目标确实超出视口且需较大幅度滚动（>160px）时才先隐后滚再淡入
      if (isInitialOpen) {
        return scrollDelta > 160;
      }
      const box = unionRects(cutouts);
      if (box && (box.top < 16 || box.bottom > vh - 16) && scrollDelta > 160) {
        return true;
      }
      return false;
    }

    /**
     * 自研可控 rAF 缓动滚动（easeInOutCubic，按滚动距离动态计算 260~420ms 时长）：
     * - 滚完的最后一帧精确落位并衔接淡入亮框，彻底消除提前弹窗漂移与滚完傻等
     * - 滚动期间及结束后 150ms 内屏蔽手机浏览器地址栏伸缩导致的微小 resize 抖动
     */
    function animateScrollTo(targetScrollY, token, onDone) {
      if (scrollAnimRafId) {
        root.cancelAnimationFrame(scrollAnimRafId);
        scrollAnimRafId = 0;
      }
      const startY = root.scrollY || root.pageYOffset || 0;
      const delta = targetScrollY - startY;
      const dist = Math.abs(delta);

      if (dist <= 3 || prefersReducedMotion()) {
        if (dist > 1) {
          instantScrollToY(targetScrollY);
        }
        ignoreResizeUntil = Date.now() + RESIZE_GUARD_MS;
        isTransitioningScroll = false;
        onDone();
        return;
      }

      const duration = clamp(
        Math.round(SCROLL_MIN_MS + (dist / 900) * (SCROLL_MAX_MS - SCROLL_MIN_MS)),
        SCROLL_MIN_MS,
        SCROLL_MAX_MS
      );
      const startTime = nowMs();

      function tick(now) {
        if (!isActive || token !== stepToken) {
          scrollAnimRafId = 0;
          isTransitioningScroll = false;
          return;
        }
        const elapsed = now - startTime;
        const t = clamp(elapsed / duration, 0, 1);
        const nextY = t >= 1 ? targetScrollY : Math.round(startY + delta * easeInOutCubic(t));
        instantScrollToY(nextY);

        if (t < 1) {
          scrollAnimRafId = root.requestAnimationFrame(tick);
        } else {
          scrollAnimRafId = 0;
          ignoreResizeUntil = Date.now() + RESIZE_GUARD_MS;
          isTransitioningScroll = false;
          // 最后一帧精确落位，立即衔接淡入亮框
          onDone();
        }
      }

      scrollAnimRafId = root.requestAnimationFrame(tick);
    }

    function fadeOutThenScrollAndReveal(targetScrollY, step, index, token) {
      cancelScrollAnim();
      isTransitioningScroll = true;

      const startScroll = function () {
        if (!isActive || token !== stepToken) return;
        clearCutouts();
        animateScrollTo(targetScrollY, token, function () {
          revealAfterScroll(step, index, token);
        });
      };

      // 若当前处于可见状态，先柔和淡出高亮环、遮罩挖空与气泡（140ms）再滚屏，杜绝黑闪
      if (!stageHidden && !prefersReducedMotion()) {
        setStageHidden(true);
        fadeTimerId = setTimeout(function () {
          fadeTimerId = 0;
          startScroll();
        }, FADE_OUT_MS);
      } else {
        setStageHidden(true);
        startScroll();
      }
    }

    function revealAfterScroll(step, index, token) {
      if (!isActive || token !== stepToken) return;

      const stepTarget = resolveStepTarget(step);
      const primaryCutouts = stepTarget ? getTargetCutouts(stepTarget, CUTOUT_PAD) : [];
      const secondaryCutouts = step.secondaryTarget
        ? getVisibleSecondaryCutouts(step.secondaryTarget)
        : [];

      currentIndex = index;
      renderStepContent(step, index);

      // 隐藏状态下先瞬时摆放到准确坐标并提交布局，再恢复过渡并柔和淡入（180ms）
      setPopoverInstant(true);
      if (stepTarget && primaryCutouts.length > 0) {
        renderCutoutsImmediate(primaryCutouts, secondaryCutouts, step.secondaryTarget || "");
        positionPopoverForCutouts(step, primaryCutouts, secondaryCutouts);
      } else {
        clearCutouts();
        positionPopoverCentered();
      }
      void popoverEl.offsetWidth;

      setPopoverInstant(false);
      setStageHidden(false);
    }

    function goToStep(index, direction) {
      const dir = direction === -1 ? -1 : 1;
      if (index < 0 || index >= TOUR_STEPS.length) {
        close(true, { completed: true });
        return;
      }

      const token = ++stepToken;
      cancelCutoutTween();
      cancelScrollAnim();
      if (settleTimerId) {
        clearTimeout(settleTimerId);
        settleTimerId = 0;
      }

      const step = TOUR_STEPS[index];
      const wasInitialOpen = currentIndex < 0;
      const prevPrimaryRects = activePrimaryRects.slice();
      let switchedMode = false;

      if (step.requiredMode && getMode() !== step.requiredMode) {
        setMode(step.requiredMode);
        switchedMode = true;
      }

      const modeWaitMs = switchedMode
        ? prefersReducedMotion()
          ? 40
          : MODE_SWITCH_SETTLE_MS
        : 0;

      const proceed = function () {
        if (!isActive || token !== stepToken) return;

        // 第 6 步（无目标居中卡片）：柔和消隐高亮框并平滑居中展示
        const stepTarget = resolveStepTarget(step);
        if (!stepTarget) {
          currentIndex = index;
          clearCutouts();
          renderStepContent(step, index);
          if (wasInitialOpen || stageHidden) {
            setPopoverInstant(true);
            positionPopoverCentered();
            void popoverEl.offsetWidth;
            setPopoverInstant(false);
            setStageHidden(false);
          } else {
            setPopoverInstant(false);
            positionPopoverCentered();
            setStageHidden(false);
          }
          return;
        }

        // 找不到目标（或目标不可见）时自动跳过当前步，绝不报错卡死
        const primaryCutouts = getTargetCutouts(stepTarget, CUTOUT_PAD);
        if (primaryCutouts.length === 0) {
          const nextIdx = index + dir;
          if (nextIdx >= 0 && nextIdx < TOUR_STEPS.length) {
            goToStep(nextIdx, dir);
          } else {
            close(true, { completed: true });
          }
          return;
        }

        const targetScrollY = computeComfortScrollY(primaryCutouts);
        const scrollThenReveal = shouldScrollFirstThenReveal(
          primaryCutouts,
          targetScrollY,
          switchedMode,
          wasInitialOpen
        );

        if (scrollThenReveal) {
          fadeOutThenScrollAndReveal(targetScrollY, step, index, token);
          return;
        }

        // 同屏/近距离步骤切换：60fps 丝滑插值变形高亮框 + GPU 气泡平滑滑移
        const secondaryCutouts = step.secondaryTarget
          ? getVisibleSecondaryCutouts(step.secondaryTarget)
          : [];

        currentIndex = index;
        renderStepContent(step, index);

        if (wasInitialOpen || stageHidden) {
          setPopoverInstant(true);
          renderCutoutsImmediate(primaryCutouts, secondaryCutouts, step.secondaryTarget || "");
          positionPopoverForCutouts(step, primaryCutouts, secondaryCutouts);
          void popoverEl.offsetWidth;
          setPopoverInstant(false);
          setStageHidden(false);
        } else {
          setPopoverInstant(false);
          setStageHidden(false);
          positionPopoverForCutouts(step, primaryCutouts, secondaryCutouts);
          animatePrimaryCutouts(
            prevPrimaryRects,
            primaryCutouts,
            secondaryCutouts,
            token,
            step.secondaryTarget || ""
          );
        }
      };

      if (modeWaitMs > 0) {
        const vw = document.documentElement.clientWidth || root.innerWidth || 360;
        if (vw <= 768) {
          // 手机端切模式先柔和淡出（不硬清遮罩防黑闪），等布局展开后再滚屏并精准淡入
          isTransitioningScroll = true;
          setStageHidden(true);
        }
        // 桌面端保留原高亮与 prevPrimaryRects，待布局展开完毕后直接平滑插值滑移至目标区域
        settleTimerId = setTimeout(function () {
          settleTimerId = 0;
          isTransitioningScroll = false;
          proceed();
        }, modeWaitMs);
      } else {
        proceed();
      }
    }

    function onWindowScroll() {
      if (!isActive || isTransitioningScroll) return;
      schedulePositionUpdate(true);
    }

    function onWindowResize() {
      if (!isActive || isTransitioningScroll) return;
      const curVw = document.documentElement.clientWidth || root.innerWidth || 360;
      // 滚屏结束后 150ms 内忽略手机地址栏收起/展开引起的纯纵向微小 resize 抖动
      if (Date.now() < ignoreResizeUntil && Math.abs(curVw - lastViewportWidth) < 4) {
        return;
      }
      lastViewportWidth = curVw;
      schedulePositionUpdate(true);
    }

    function onKeyDown(ev) {
      if (!isActive) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close(true, { completed: false, reason: "esc" });
      }
    }

    function start(force) {
      if (isActive) return false;
      if (!canStart()) return false;
      if (!force && safeReadSeenFlag()) return false;

      beforeStart();
      ensureDom();
      savedInitialMode = getMode() === "sticker" ? "sticker" : "full";
      lastViewportWidth = document.documentElement.clientWidth || root.innerWidth || 360;
      ignoreResizeUntil = 0;
      isActive = true;
      currentIndex = -1;

      if (document.body) {
        document.body.classList.add("is-tour-open");
      }
      setStageHidden(true);
      rootEl.classList.add("is-open");
      rootEl.setAttribute("aria-hidden", "false");

      root.addEventListener("resize", onWindowResize, { passive: true });
      root.addEventListener("scroll", onWindowScroll, true);
      document.addEventListener("keydown", onKeyDown, true);

      goToStep(0, 1);
      try {
        popoverEl.focus({ preventScroll: true });
      } catch (_err) {
        // 忽略不支持 preventScroll 的旧内核
      }
      return true;
    }

    function close(markDone, closeOpts) {
      if (!isActive) return;
      const completed = Boolean(closeOpts && closeOpts.completed);
      const reason = (closeOpts && closeOpts.reason) || (completed ? "complete" : "close");
      isActive = false;
      stepToken++;
      cancelCutoutTween();
      cancelScrollAnim();

      if (settleTimerId) {
        clearTimeout(settleTimerId);
        settleTimerId = 0;
      }
      if (instantRestoreTimerId) {
        clearTimeout(instantRestoreTimerId);
        instantRestoreTimerId = 0;
      }
      if (rafId) {
        root.cancelAnimationFrame(rafId);
        rafId = 0;
      }

      root.removeEventListener("resize", onWindowResize);
      root.removeEventListener("scroll", onWindowScroll, true);
      document.removeEventListener("keydown", onKeyDown, true);

      clearCutouts();
      setStageHidden(false);
      setPopoverInstant(false);
      if (rootEl) {
        rootEl.classList.remove("is-open");
        rootEl.setAttribute("aria-hidden", "true");
      }
      if (document.body) {
        document.body.classList.remove("is-tour-open");
      }

      if (markDone !== false) {
        safeWriteSeenFlag();
      }

      // 无论完整走完还是中途跳过，结束时自动恢复至进入教程前的模式
      let modeRestored = false;
      if (getMode() !== savedInitialMode) {
        setMode(savedInitialMode);
        modeRestored = true;
      }

      const exitInfo = {
        reason: reason,
        completed: completed,
        modeRestored: modeRestored,
      };
      if (onClose) {
        onClose(exitInfo);
      } else if (completed && onComplete) {
        onComplete(exitInfo);
      }
    }

    return {
      start: function () {
        return start(true);
      },
      startIfFirstVisit: function () {
        return start(false);
      },
      close: close,
      isActive: function () {
        return isActive;
      },
      steps: TOUR_STEPS,
    };
  }

  NS.Tour = {
    STORAGE_KEY: STORAGE_KEY,
    STEPS: TOUR_STEPS,
    create: createTour,
  };
})(window);
