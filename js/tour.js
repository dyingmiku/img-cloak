/* ============================================================================
 * APNG 伪装与去伪装工具 v2.5 - 原生 6 步交互式实操引导引擎
 * 特点：
 *   - 零外部依赖，传统 IIFE 封装（window.APNGCloak.Tour），100% 兼容离线单文件与 file://
 *   - 通过独立的 data-tour 属性解耦定位，单一配置数组集中管理 6 步流程，缺失目标自动跳过不报错
 *   - SVG Mask 动态挖空遮罩 + 樱花粉高亮框 + 自动上下左右方向判断与箭头对齐
 *   - 原生兼容移动端 display: contents 重排布局、平滑滚动、resize/scroll 实时重算与严控横向防裁切
 *   - 自动记录并还原进入教程前的伪装模式（整图 / 贴图）
 * ============================================================================ */
(function (root) {
  "use strict";

  const NS = (root.APNGCloak = root.APNGCloak || {});

  const STORAGE_KEY = "apng_cloak_tour_done_v2_5";
  const CUTOUT_PAD = 6;
  const POPOVER_GAP = 14;
  const VIEWPORT_MARGIN = 12;
  const MODE_SWITCH_SETTLE_MS = 330;

  /**
   * 6 步实操引导单一配置数组（与页面坐标完全解耦，仅依赖 data-tour 语义标记）。
   */
  const TOUR_STEPS = [
    {
      id: "mode-switch",
      target: '[data-tour="mode-switch"]',
      title: "选择伪装方式",
      text: "整图伪装是用整张表图盖住里图；贴图伪装是用贴纸局部遮挡，点开原图贴纸消失。",
      media: [
        {
          assetKey: "full",
          fallbackSrc: "assets/demo_full.png?v=2.5",
          label: "整图伪装",
          alt: "整图伪装示意图",
        },
        {
          assetKey: "sticker",
          fallbackSrc: "assets/demo_sticker.png?v=2.5",
          label: "贴图伪装",
          alt: "贴图伪装示意图",
        },
      ],
      preferPlacement: "bottom",
    },
    {
      id: "full-inputs",
      target: '[data-tour="inputs"]',
      requiredMode: "full",
      title: "整图模式 · 导入图片",
      text: "放入表图和里图即可生成，里图支持多选或文件夹批量处理。",
      preferPlacement: "bottom",
    },
    {
      id: "sticker-workspace",
      target: '[data-tour="sticker-workspace"]',
      requiredMode: "sticker",
      title: "贴图模式 · 编辑画布",
      text: "挑选贴图和里图，在画布拖动、缩放或加白边（手机端可点「放大画布」精细调整），改完即可生成。",
      preferPlacement: "bottom",
    },
    {
      id: "controls",
      target: '[data-tour="controls"]',
      title: "参数与一键生成",
      text: "默认已是推荐配置，直接点「执行生成」即可；想调整表图提示字的大小位置，可在这里展开修改。",
      preferPlacement: "top",
    },
    {
      id: "preview",
      target: '[data-tour="preview"]',
      title: "预览核对与下载",
      text: "可切换核对表图/里图效果，务必点击「下载图片」保存，不要长按预览图。",
      preferPlacement: "bottom",
    },
    {
      id: "tips",
      target: null,
      title: "使用提醒",
      list: [
        "发 QQ 记得勾选「原图」",
        "高频用整图伪装发图，建议定期更换表图",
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
    const merged = [
      {
        left: sorted[0].left,
        top: sorted[0].top,
        right: sorted[0].right,
        bottom: sorted[0].bottom,
        width: sorted[0].width,
        height: sorted[0].height,
      },
    ];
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
        merged.push({
          left: cur.left,
          top: cur.top,
          right: cur.right,
          bottom: cur.bottom,
          width: cur.width,
          height: cur.height,
        });
      }
    }
    return merged;
  }

  function getTargetCutouts(selector) {
    if (!selector) return [];
    let el = null;
    try {
      el = document.querySelector(selector);
    } catch (_err) {
      return [];
    }
    if (!el) return [];
    const boxes = [];
    collectVisibleBoxes(el, boxes);
    if (boxes.length === 0) return [];
    const merged = mergeAdjacentBoxes(boxes);
    const vw = document.documentElement.clientWidth || root.innerWidth || 360;
    return merged.map(function (b) {
      const left = clamp(b.left - CUTOUT_PAD, 4, vw - 8);
      const right = clamp(b.right + CUTOUT_PAD, left + 8, vw - 4);
      const top = b.top - CUTOUT_PAD;
      const bottom = b.bottom + CUTOUT_PAD;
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

    let isActive = false;
    let currentIndex = -1;
    let savedInitialMode = "full";
    let stepToken = 0;
    let rafId = 0;
    let scrollSyncStopAt = 0;
    let settleTimerId = 0;

    // 延迟构建单一 DOM 根容器，不污染初始页面结构
    let rootEl = null;
    let maskEl = null;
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
      maskEl = document.createElementNS(svgNS, "mask");
      maskEl.setAttribute("id", "tourSpotlightMask");

      const baseWhite = document.createElementNS(svgNS, "rect");
      baseWhite.setAttribute("x", "0");
      baseWhite.setAttribute("y", "0");
      baseWhite.setAttribute("width", "100%");
      baseWhite.setAttribute("height", "100%");
      baseWhite.setAttribute("fill", "#FFFFFF");
      baseWhite.setAttribute("data-mask-base", "1");
      maskEl.appendChild(baseWhite);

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
        close(true);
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
          close(true);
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

    function clearCutouts() {
      if (maskEl) {
        const nodes = maskEl.querySelectorAll("rect:not([data-mask-base])");
        for (let i = 0; i < nodes.length; i++) {
          nodes[i].parentNode.removeChild(nodes[i]);
        }
      }
      if (ringsEl) {
        ringsEl.innerHTML = "";
      }
    }

    function renderCutouts(rects) {
      clearCutouts();
      if (!rects || rects.length === 0) return;
      const svgNS = "http://www.w3.org/2000/svg";
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        const cut = document.createElementNS(svgNS, "rect");
        cut.setAttribute("x", String(r.left));
        cut.setAttribute("y", String(r.top));
        cut.setAttribute("width", String(Math.max(0, r.width)));
        cut.setAttribute("height", String(Math.max(0, r.height)));
        cut.setAttribute("rx", "14");
        cut.setAttribute("ry", "14");
        cut.setAttribute("fill", "#000000");
        maskEl.appendChild(cut);

        const ring = document.createElement("div");
        ring.className = "tour-spotlight-ring";
        ring.style.left = r.left + "px";
        ring.style.top = r.top + "px";
        ring.style.width = Math.max(0, r.width) + "px";
        ring.style.height = Math.max(0, r.height) + "px";
        ringsEl.appendChild(ring);
      }
    }

    function renderStepContent(step, idx) {
      badgeEl.textContent = idx + 1 + "/" + TOUR_STEPS.length;
      titleEl.textContent = step.title || "";
      bodyEl.innerHTML = "";

      const hasMedia = Array.isArray(step.media) && step.media.length > 0;
      const isCentered = !step.target;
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
            schedulePositionUpdate();
          });
          stage.appendChild(img);

          const caption = document.createElement("figcaption");
          caption.className = "tour-media-label";
          caption.textContent = item.label || "";

          card.appendChild(stage);
          card.appendChild(caption);
          grid.appendChild(card);
        }
        bodyEl.appendChild(grid);
      }

      if (step.text) {
        const p = document.createElement("p");
        p.className = "tour-desc";
        p.textContent = step.text;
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
    }

    function positionPopoverCentered() {
      const vw = document.documentElement.clientWidth || root.innerWidth || 360;
      const vh = root.innerHeight || document.documentElement.clientHeight || 640;
      popoverEl.style.maxHeight = Math.max(220, vh - VIEWPORT_MARGIN * 2) + "px";
      const popRect = popoverEl.getBoundingClientRect();
      const left = clamp(Math.round((vw - popRect.width) / 2), VIEWPORT_MARGIN, vw - popRect.width - VIEWPORT_MARGIN);
      const top = clamp(Math.round((vh - popRect.height) / 2), VIEWPORT_MARGIN, vh - popRect.height - VIEWPORT_MARGIN);
      popoverEl.style.left = left + "px";
      popoverEl.style.top = top + "px";
      popoverEl.setAttribute("data-placement", "center");
      arrowEl.style.display = "none";
    }

    function positionPopoverForCutouts(step, cutouts) {
      const vw = document.documentElement.clientWidth || root.innerWidth || 360;
      const vh = root.innerHeight || document.documentElement.clientHeight || 640;
      popoverEl.style.maxHeight = Math.max(200, vh - VIEWPORT_MARGIN * 2) + "px";

      const popRect = popoverEl.getBoundingClientRect();
      const popW = popRect.width;
      const popH = popRect.height;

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
        for (let i = 0; i < cutouts.length; i++) {
          overlap += calcOverlapArea(box, cutouts[i]);
        }
        const shifted = Math.abs(left - rawLeft) + Math.abs(top - rawTop);
        const fitsInView =
          rawLeft >= VIEWPORT_MARGIN - 2 &&
          rawLeft + popW <= vw - VIEWPORT_MARGIN + 2 &&
          rawTop >= VIEWPORT_MARGIN - 2 &&
          rawTop + popH <= vh - VIEWPORT_MARGIN + 2;

        // 综合评分：优先不遮挡任何高亮目标、其次自然落在视口内、再次遵循推荐方向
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
      for (let i = 0; i < cutouts.length; i++) {
        const r = cutouts[i];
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

        // 宽屏且目标较窄/较高时支持右侧或左侧气泡，防止桌面矮屏裁切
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

      popoverEl.style.left = Math.round(best.left) + "px";
      popoverEl.style.top = Math.round(best.top) + "px";
      popoverEl.setAttribute("data-placement", best.placement);

      // 动态校准箭头位置使其精确指向高亮框中心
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

    function updateLayoutNow() {
      if (!isActive || currentIndex < 0 || currentIndex >= TOUR_STEPS.length) return;
      const step = TOUR_STEPS[currentIndex];
      if (!step.target) {
        clearCutouts();
        positionPopoverCentered();
        return;
      }
      const cutouts = getTargetCutouts(step.target);
      if (cutouts.length === 0) {
        clearCutouts();
        positionPopoverCentered();
        return;
      }
      renderCutouts(cutouts);
      positionPopoverForCutouts(step, cutouts);
    }

    function schedulePositionUpdate() {
      if (!isActive || rafId) return;
      rafId = root.requestAnimationFrame(function () {
        rafId = 0;
        updateLayoutNow();
        if (scrollSyncStopAt > Date.now()) {
          schedulePositionUpdate();
        }
      });
    }

    function scrollTargetIntoComfortView(cutouts) {
      if (!cutouts || cutouts.length === 0) return;
      const box = unionRects(cutouts);
      if (!box) return;

      const vh = root.innerHeight || document.documentElement.clientHeight || 640;
      const scrollY = root.scrollY || root.pageYOffset || 0;
      const docTop = box.top + scrollY;
      const docCenter = docTop + box.height / 2;

      let targetScrollY;
      if (box.height <= vh * 0.42) {
        // 较矮的目标稍微偏向视野中上方，给下方气泡留足空间（如第 1 步双示意图）
        targetScrollY = docTop - Math.max(72, Math.round(vh * 0.18));
      } else if (box.height <= vh * 0.88) {
        // 中等高度目标居中
        targetScrollY = docCenter - vh / 2;
      } else {
        // 超高组合目标居中显示，保证上下块都尽量在视野内
        targetScrollY = docCenter - vh / 2;
      }

      const maxScrollY = Math.max(0, document.documentElement.scrollHeight - vh);
      targetScrollY = clamp(Math.round(targetScrollY), 0, maxScrollY);

      if (Math.abs(targetScrollY - scrollY) > 6) {
        try {
          root.scrollTo({
            top: targetScrollY,
            behavior: prefersReducedMotion() ? "auto" : "smooth",
          });
        } catch (_err) {
          root.scrollTo(0, targetScrollY);
        }
        scrollSyncStopAt = Date.now() + (prefersReducedMotion() ? 60 : 520);
        schedulePositionUpdate();
      }
    }

    function goToStep(index, direction) {
      const dir = direction === -1 ? -1 : 1;
      if (index < 0 || index >= TOUR_STEPS.length) {
        close(true);
        return;
      }

      const token = ++stepToken;
      if (settleTimerId) {
        clearTimeout(settleTimerId);
        settleTimerId = 0;
      }

      const step = TOUR_STEPS[index];
      let switchedMode = false;
      if (step.requiredMode && getMode() !== step.requiredMode) {
        setMode(step.requiredMode);
        switchedMode = true;
      }

      const delay = switchedMode
        ? prefersReducedMotion()
          ? 40
          : MODE_SWITCH_SETTLE_MS
        : 0;

      const proceed = function () {
        if (!isActive || token !== stepToken) return;

        // 找不到目标（或目标不可见）时自动跳过当前步，绝不报错卡死
        if (step.target) {
          const cutouts = getTargetCutouts(step.target);
          if (cutouts.length === 0) {
            const nextIdx = index + dir;
            if (nextIdx >= 0 && nextIdx < TOUR_STEPS.length) {
              goToStep(nextIdx, dir);
            } else {
              close(true);
            }
            return;
          }
        }

        currentIndex = index;
        renderStepContent(step, index);

        if (step.target) {
          const cutouts = getTargetCutouts(step.target);
          scrollTargetIntoComfortView(cutouts);
        }

        updateLayoutNow();
        root.requestAnimationFrame(function () {
          if (!isActive || token !== stepToken) return;
          updateLayoutNow();
        });
      };

      if (delay > 0) {
        // 切换模式过渡期间暂时清空旧高亮框，避免残影漂移
        clearCutouts();
        settleTimerId = setTimeout(proceed, delay);
      } else {
        proceed();
      }
    }

    function onWindowResizeOrScroll() {
      if (!isActive) return;
      schedulePositionUpdate();
    }

    function onKeyDown(ev) {
      if (!isActive) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close(true);
      }
    }

    function start(force) {
      if (isActive) return false;
      if (!canStart()) return false;
      if (!force && safeReadSeenFlag()) return false;

      beforeStart();
      ensureDom();
      savedInitialMode = getMode() === "sticker" ? "sticker" : "full";
      isActive = true;
      currentIndex = -1;

      rootEl.classList.add("is-open");
      rootEl.setAttribute("aria-hidden", "false");

      root.addEventListener("resize", onWindowResizeOrScroll, { passive: true });
      root.addEventListener("scroll", onWindowResizeOrScroll, true);
      document.addEventListener("keydown", onKeyDown, true);

      goToStep(0, 1);
      try {
        popoverEl.focus({ preventScroll: true });
      } catch (_err) {
        // 忽略不支持 preventScroll 的旧内核
      }
      return true;
    }

    function close(markDone) {
      if (!isActive) return;
      isActive = false;
      stepToken++;
      scrollSyncStopAt = 0;

      if (settleTimerId) {
        clearTimeout(settleTimerId);
        settleTimerId = 0;
      }
      if (rafId) {
        root.cancelAnimationFrame(rafId);
        rafId = 0;
      }

      root.removeEventListener("resize", onWindowResizeOrScroll);
      root.removeEventListener("scroll", onWindowResizeOrScroll, true);
      document.removeEventListener("keydown", onKeyDown, true);

      clearCutouts();
      if (rootEl) {
        rootEl.classList.remove("is-open");
        rootEl.setAttribute("aria-hidden", "true");
      }

      if (markDone !== false) {
        safeWriteSeenFlag();
      }

      // 无论完整走完还是中途跳过，结束时自动恢复至进入教程前的模式
      if (getMode() !== savedInitialMode) {
        setMode(savedInitialMode);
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
