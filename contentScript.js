(() => {
  const FLOAT_ID = "wc-floatbar";
  const TIP_ID = "wc-tooltip";
  const MARK_SELECTOR = ".wc-mark";

  function isEditable(el) {
    if (!el) return false;
    const tag = (el.tagName || "").toLowerCase();
    return (
      tag === "input" ||
      tag === "textarea" ||
      el.isContentEditable ||
      el.closest?.("[contenteditable='true']")
    );
  }

  function getSelectionText() {
    const sel = window.getSelection?.();
    if (!sel || sel.rangeCount === 0) return { text: "", range: null };
    const text = sel.toString().trim();
    if (!text) return { text: "", range: null };
    const range = sel.getRangeAt(0);
    return { text, range };
  }

  function getNodeXPath(node) {
    // 返回可用于 document.evaluate 的 XPath。用于尽量稳定地重放 Range。
    if (!node) return "";
    if (node.nodeType === Node.DOCUMENT_NODE) return "/";

    // Text node: 记录为 parent 的 text()[n]
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentNode;
      if (!parent) return "";
      const parentPath = getNodeXPath(parent);
      let idx = 0;
      for (let i = 0; i < parent.childNodes.length; i++) {
        const c = parent.childNodes[i];
        if (c.nodeType === Node.TEXT_NODE) idx++;
        if (c === node) break;
      }
      return `${parentPath}/text()[${idx}]`;
    }

    // Element node
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node;
      if (el === document.documentElement) return "/html";
      const parent = el.parentNode;
      if (!parent) return "";

      const tag = el.tagName.toLowerCase();
      let idx = 0;
      for (let i = 0; i < parent.childNodes.length; i++) {
        const c = parent.childNodes[i];
        if (c.nodeType === Node.ELEMENT_NODE && c.tagName.toLowerCase() === tag) idx++;
        if (c === el) break;
      }
      return `${getNodeXPath(parent)}/${tag}[${idx}]`;
    }

    return "";
  }

  function getNodeByXPath(xpath) {
    if (!xpath) return null;
    try {
      const r = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
      return r.singleNodeValue || null;
    } catch {
      return null;
    }
  }

  function ensureFloatbar() {
    let bar = document.getElementById(FLOAT_ID);
    if (bar) return bar;
    bar = document.createElement("div");
    bar.id = FLOAT_ID;
    bar.innerHTML = `
      <button data-kind="word" type="button">加入单词库</button>
      <button data-kind="sentence" type="button">加入句子库</button>
      <span class="wc-hint">Esc 隐藏</span>
    `;
    document.documentElement.appendChild(bar);
    return bar;
  }

  function ensureTooltip() {
    let tip = document.getElementById(TIP_ID);
    if (tip) return tip;
    tip = document.createElement("div");
    tip.id = TIP_ID;
    tip.innerHTML = `<div class="wc-t"></div><div class="wc-tr"></div><div class="wc-s"></div>`;
    document.documentElement.appendChild(tip);
    return tip;
  }

  function showFloatbarAt(rect) {
    const bar = ensureFloatbar();
    const top = Math.max(0, window.scrollY + rect.top - 44);
    const left = Math.max(0, window.scrollX + rect.left);
    bar.style.top = `${top}px`;
    bar.style.left = `${left}px`;
    bar.style.display = "flex";
  }

  function hideFloatbar() {
    const bar = document.getElementById(FLOAT_ID);
    if (bar) bar.style.display = "none";
  }

  function hideTooltip() {
    const tip = document.getElementById(TIP_ID);
    if (tip) tip.style.display = "none";
  }

  function placeTooltip(e, title, translation, source) {
    const tip = ensureTooltip();
    tip.querySelector(".wc-t").textContent = title;
    tip.querySelector(".wc-tr").textContent = translation || "（暂无翻译）";
    tip.querySelector(".wc-s").textContent = source || "";
    const x = e.pageX + 12;
    const y = e.pageY + 14;
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
    tip.style.display = "block";
  }

  const _hoverTranslateInFlight = new Map();

  async function ensureTranslationForEl(el) {
    const existing = (el.dataset.wcTranslation || "").trim();
    if (existing) return { translation: existing, provider: el.dataset.wcProvider || "" };
    const text = (el.dataset.wcText || el.textContent || "").trim();
    if (!text) return { translation: "", provider: "" };
    if (text.length > 2000) return { translation: "", provider: "文本过长，跳过翻译" };

    const key = el.dataset.wcId || text;
    if (_hoverTranslateInFlight.has(key)) return await _hoverTranslateInFlight.get(key);
    const p = (async () => {
      const res = await chrome.runtime.sendMessage({ type: "TRANSLATE", text });
      if (!res?.ok) return { translation: "", provider: res?.error || "翻译失败" };
      el.dataset.wcTranslation = res.translation || "";
      el.dataset.wcProvider = res.provider || "";
      return { translation: res.translation || "", provider: res.provider || "" };
    })().finally(() => {
      _hoverTranslateInFlight.delete(key);
    });
    _hoverTranslateInFlight.set(key, p);
    return await p;
  }

  async function addEntry(kind, text, range) {
    const pageUrl = location.href;
    const pageTitle = document.title || "";
    const extra = {};
    if (kind === "sentence" && range) {
      extra.startXPath = getNodeXPath(range.startContainer);
      extra.startOffset = range.startOffset;
      extra.endXPath = getNodeXPath(range.endContainer);
      extra.endOffset = range.endOffset;
    }
    const res = await chrome.runtime.sendMessage({
      type: "ADD_ENTRY",
      kind,
      text,
      pageUrl,
      pageTitle,
      ...extra
    });
    if (!res?.ok) throw new Error(res?.error || "收藏失败");
    return res.item;
  }

  function underlineRange(range, item) {
    // 尽量不破坏可编辑区域
    const anchorNode = range?.commonAncestorContainer;
    const el = anchorNode?.nodeType === 1 ? anchorNode : anchorNode?.parentElement;
    if (isEditable(el)) return null;

    const span = document.createElement("span");
    span.className = "wc-mark";
    span.dataset.wcId = String(item.id);
    span.dataset.wcKind = item.kind;
    span.dataset.wcText = item.text;
    span.dataset.wcTranslation = item.translation || "";
    span.dataset.wcProvider = item.provider || "";
    try {
      const frag = range.extractContents();
      span.appendChild(frag);
      range.insertNode(span);
      return span;
    } catch {
      return null;
    }
  }

  function selectionClientRect(range) {
    const rect = range.getBoundingClientRect?.();
    if (rect && rect.width && rect.height) return rect;
    const rects = range.getClientRects?.();
    if (rects && rects.length) return rects[0];
    return null;
  }

  // 主交互：选择后展示浮动按钮
  document.addEventListener(
    "mouseup",
    () => {
      window.setTimeout(() => {
        const bar = document.getElementById(FLOAT_ID);
        if (bar && bar.contains(document.activeElement)) return;
        const sel = window.getSelection?.();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
          hideFloatbar();
          return;
        }
        const { text, range } = getSelectionText();
        if (!text || !range) {
          hideFloatbar();
          return;
        }
        const rect = selectionClientRect(range);
        if (!rect) {
          hideFloatbar();
          return;
        }
        showFloatbarAt(rect);
      }, 0);
    },
    true
  );

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideFloatbar();
      hideTooltip();
    }
  });

  // 点击浮动按钮收藏
  ensureFloatbar().addEventListener("click", async (e) => {
    const btn = e.target?.closest?.("button[data-kind]");
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();

    const kind = btn.dataset.kind;
    const { text, range } = getSelectionText();
    if (!text || !range) return;

    btn.disabled = true;
    btn.textContent = "处理中…";
    try {
      const item = await addEntry(kind, text, range);
      underlineRange(range, item);
      hideFloatbar();
    } catch (err) {
      // 失败时给一个轻提示
      console.warn("Words Collector:", err);
      btn.textContent = "失败";
      window.setTimeout(() => {
        btn.textContent = kind === "word" ? "加入单词库" : "加入句子库";
      }, 900);
    } finally {
      btn.disabled = false;
      btn.textContent = kind === "word" ? "加入单词库" : "加入句子库";
    }
  });

  // Hover 显示释义
  document.addEventListener(
    "mouseover",
    async (e) => {
      const el = e.target?.closest?.(MARK_SELECTOR);
      if (!el) return;
      const text = el.dataset.wcText || el.textContent || "";
      placeTooltip(e, text, el.dataset.wcTranslation || "", el.dataset.wcProvider || "");
      // 如未拿到翻译，则异步补全并刷新 tooltip
      const { translation, provider } = await ensureTranslationForEl(el);
      const tip = document.getElementById(TIP_ID);
      if (tip && tip.style.display === "block") {
        placeTooltip(e, text, translation, provider);
      }
    },
    true
  );

  document.addEventListener(
    "mousemove",
    (e) => {
      const tip = document.getElementById(TIP_ID);
      if (!tip || tip.style.display !== "block") return;
      // 跟随鼠标轻微移动
      tip.style.left = `${e.pageX + 12}px`;
      tip.style.top = `${e.pageY + 14}px`;
    },
    true
  );

  document.addEventListener(
    "mouseout",
    (e) => {
      const el = e.target?.closest?.(MARK_SELECTOR);
      if (!el) return;
      hideTooltip();
    },
    true
  );

  function tryReplayRangeMark(item) {
    if (item.kind !== "sentence") return false;
    if (!item.startXPath || !item.endXPath) return false;
    const startNode = getNodeByXPath(item.startXPath);
    const endNode = getNodeByXPath(item.endXPath);
    if (!startNode || !endNode) return false;
    try {
      const r = document.createRange();
      r.setStart(startNode, Math.max(0, Number(item.startOffset || 0)));
      r.setEnd(endNode, Math.max(0, Number(item.endOffset || 0)));
      // 避免重复包裹
      const ancestor = r.commonAncestorContainer?.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer?.parentElement;
      if (ancestor?.closest?.(MARK_SELECTOR)) return false;
      const el = underlineRange(r, item);
      return Boolean(el);
    } catch {
      return false;
    }
  }

  function tryReplayByText(item, max = 20) {
    // 兜底：在单个 text node 内寻找完全匹配。跨节点的选区可能无法命中。
    const text = String(item.text || "").trim();
    if (!text) return 0;
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest?.(MARK_SELECTOR)) return NodeFilter.FILTER_REJECT;
        if (isEditable(parent)) return NodeFilter.FILTER_REJECT;
        if (!node.nodeValue || node.nodeValue.trim().length === 0) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let count = 0;
    while (walker.nextNode() && count < max) {
      const node = walker.currentNode;
      const idx = node.nodeValue.indexOf(text);
      if (idx < 0) continue;
      try {
        const r = document.createRange();
        r.setStart(node, idx);
        r.setEnd(node, idx + text.length);
        const el = underlineRange(r, item);
        if (el) count++;
      } catch {
        // ignore
      }
    }
    return count;
  }

  async function replaySentenceMarksForPage() {
    // 对于 SPA / 懒加载内容：先拉取一次该页句子，再在 DOM 变化时反复尝试重放
    const state = (window.__wc_sentenceReplayState ||= {
      items: null,
      applied: new Set(),
      fetching: false,
      scheduled: false,
      observer: null,
      stopAt: 0
    });

    async function fetchItemsOnce() {
      if (state.items) return state.items;
      if (state.fetching) return state.items || [];
      state.fetching = true;
      try {
        const res = await chrome.runtime.sendMessage({
          type: "LIST_PAGE_ENTRIES",
          kind: "sentence",
          pageUrl: location.href,
          limit: 200
        });
        if (!res?.ok) {
          state.items = [];
          return state.items;
        }
        state.items = res.items || [];
        return state.items;
      } catch {
        state.items = [];
        return state.items;
      } finally {
        state.fetching = false;
      }
    }

    function applyOnce() {
      if (!state.items?.length) return;
      for (const it of state.items) {
        const id = String(it.id);
        if (state.applied.has(id)) continue;
        // 如果页面上已经有对应 id 的 mark（例如单页应用未刷新），跳过
        if (document.querySelector(`${MARK_SELECTOR}[data-wc-id='${CSS.escape(id)}']`)) {
          state.applied.add(id);
          continue;
        }
        if (tryReplayRangeMark(it) || tryReplayByText(it, 1) > 0) {
          state.applied.add(id);
        }
      }
    }

    function scheduleApply() {
      if (state.scheduled) return;
      state.scheduled = true;
      window.setTimeout(() => {
        state.scheduled = false;
        // 超时后停止重试，避免常驻性能开销
        if (state.stopAt && Date.now() > state.stopAt) {
          state.observer?.disconnect?.();
          state.observer = null;
          return;
        }
        applyOnce();
      }, 250);
    }

    await fetchItemsOnce();
    applyOnce();

    if (!state.observer) {
      state.stopAt = Date.now() + 20000; // 20s 内随 DOM 变化重试
      state.observer = new MutationObserver(() => scheduleApply());
      state.observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true
      });
    }
  }

  // 页面加载后重放句子标记（保持“已加入句子库”的波浪线提示）
  replaySentenceMarksForPage();

  // 点击页面其他区域隐藏浮条
  document.addEventListener(
    "mousedown",
    (e) => {
      const bar = document.getElementById(FLOAT_ID);
      if (bar && bar.contains(e.target)) return;
      hideFloatbar();
    },
    true
  );
})();
