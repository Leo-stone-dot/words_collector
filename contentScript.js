(() => {
  // 幂等守卫：manifest content_scripts 与 background 的 executeScript 兜底注入
  // 可能让本脚本在同一帧执行多次。若无守卫，会重复注册 onMessage 监听器，
  // 导致一次右键触发多次收藏（且随注入次数累积而放大）。
  if (window.__wcContentLoaded) return;
  window.__wcContentLoaded = true;

  const TIP_ID = "wc-tooltip";
  const TOAST_ID = "wc-toast";
  const QUICKBAR_ID = "wc-quickbar";
  const MARK_SELECTOR = ".wc-mark";
  const AUTO_MARK_SELECTOR = ".wc-auto-mark";
  const ANY_MARK_SELECTOR = ".wc-mark, .wc-auto-mark";
  const UI_SELECTOR = "#wc-tooltip, #wc-toast, #wc-quickbar";
  const EXCLUDED_SELECTOR =
    "head, title, script, style, noscript, template, textarea, input, select, option, svg, math, audio, video, canvas, iframe, object, [hidden], [inert], #wc-tooltip, #wc-toast, #wc-quickbar";
  const AUTO_EXCLUDED_SELECTOR =
    "code, pre, kbd, samp, var, nav, button, [role='navigation'], [role='menu'], [role='menubar'], [role='tablist']";

  let _settings = {
    highlightingEnabled: true,
    quickBarEnabled: true,
    disabledHosts: [],
    autoRecommendEnabled: false,
    recommendThreshold: 5000,
    minEncounters: 1
  };

  function isContextValid() {
    return !!(typeof chrome !== "undefined" && chrome?.runtime?.id);
  }

  function currentHost() {
    try {
      return (location.hostname || "").toLowerCase();
    } catch {
      return "";
    }
  }

  function isHighlightingActive() {
    if (_settings.highlightingEnabled === false) return false;
    const host = currentHost();
    if (host && Array.isArray(_settings.disabledHosts) && _settings.disabledHosts.includes(host)) {
      return false;
    }
    return true;
  }

  function isEditable(el) {
    if (!el) return false;
    const tag = (el.tagName || "").toLowerCase();
    return (
      tag === "input" ||
      tag === "textarea" ||
      el.isContentEditable ||
      !!el.closest?.('[contenteditable]:not([contenteditable="false"])')
    );
  }

  function isExcluded(el) {
    return !el || isEditable(el) || !!el.closest(EXCLUDED_SELECTOR);
  }

  function normalizeWordKey(text) {
    return String(text || "").trim().replace(/\s+/g, " ").toLowerCase();
  }

  function normalizeSpaces(text) {
    return String(text || "").trim().replace(/\s+/g, " ");
  }

  function getSelectionText() {
    const sel = window.getSelection?.();
    if (!sel || sel.rangeCount === 0) return { text: "", range: null };
    const text = sel.toString().trim();
    if (!text) return { text: "", range: null };
    const range = sel.getRangeAt(0);
    return { text, range };
  }

  // ---- Pronunciation (Dictionary Audio via Offscreen + Web Speech API fallback) ----

  async function speakText(text, audioUrl = "") {
    const trimmed = String(text || "").trim();
    const cleanAudio = String(audioUrl || "").trim();
    if (cleanAudio.startsWith("https://") && isContextValid()) {
      try {
        const res = await chrome.runtime.sendMessage({ type: "PLAY_AUDIO", url: cleanAudio });
        if (res?.ok) return;
      } catch {
        // Fallback to Web Speech API
      }
    }
    if (!trimmed || typeof window.speechSynthesis === "undefined") {
      showToast("当前浏览器不支持语音朗读");
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(trimmed);
      const hasCjk = /[\u4e00-\u9fff]/.test(trimmed);
      utter.lang = hasCjk ? "zh-CN" : "en-US";
      utter.rate = 0.96;
      window.speechSynthesis.speak(utter);
    } catch {
      showToast("无法启动语音朗读");
    }
  }

  // ---- XPath helpers ----

  function getNodeXPath(node) {
    if (!node) return "";
    if (node.nodeType === Node.DOCUMENT_NODE) return "/";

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

  // ---- Toast ----

  let _toastTimer = 0;
  let _toastHideTimer = 0;

  function showToast(text) {
    let toast = document.getElementById(TOAST_ID);
    if (!toast) {
      toast = document.createElement("div");
      toast.id = TOAST_ID;
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-live", "polite");
      document.documentElement.appendChild(toast);
    }
    window.clearTimeout(_toastTimer);
    window.clearTimeout(_toastHideTimer);
    toast.textContent = text;
    toast.style.display = "block";
    requestAnimationFrame(() => toast.classList.add("wc-toast-show"));
    _toastTimer = window.setTimeout(() => {
      toast.classList.remove("wc-toast-show");
      _toastHideTimer = window.setTimeout(() => {
        if (toast) toast.style.display = "none";
      }, 200);
    }, 2000);
  }

  // ---- Interactive Anchored Tooltip ----

  let _hoveredEl = null;
  let _tooltipSeq = 0;
  let _hideTipTimer = 0;
  let _pointerOverTip = false;
  let entriesByKey = new Map();

  function entryKey(kind, id) {
    return `${kind}:${id}`;
  }

  function getEntryForEl(el) {
    if (!el) return null;
    if (el.matches?.(AUTO_MARK_SELECTOR)) {
      const lemma = el.dataset.wcLemma || "";
      const word = el.dataset.wcWord || el.textContent || "";
      const preview = _recPreviewCache.get(lemma || word.toLowerCase()) || null;
      return {
        isRecommendation: true,
        lemma,
        text: word,
        pageCount: Number(el.dataset.wcPageCount || 1),
        rank: Number(el.dataset.wcRank || 0),
        translation: preview?.translation || "",
        provider: preview?.provider || "",
        details: preview?.details || null,
        context: el.dataset.wcContext || "",
        note: ""
      };
    }
    const kind = el.dataset.wcKind === "sentence" ? "sentence" : "word";
    const id = el.dataset.wcId;
    if (id != null && id !== "") {
      const cached = entriesByKey.get(entryKey(kind, id));
      if (cached) return cached;
    }
    return {
      id: id ? Number(id) : null,
      kind,
      text: el.dataset.wcText || el.textContent || "",
      translation: el.dataset.wcTranslation || "",
      provider: el.dataset.wcProvider || "",
      note: el.dataset.wcNote || "",
      context: "",
      details: null
    };
  }

  function fillHighlightedText(container, sentence, targetWord) {
    container.textContent = "";
    const text = String(sentence || "");
    const target = String(targetWord || "").trim();
    if (!text) return;
    if (!target) {
      container.appendChild(document.createTextNode(text));
      return;
    }
    try {
      const isAsciiWord = /^[a-zA-Z0-9_-]+$/.test(target);
      const patternStr = isAsciiWord
        ? `(?<![\\p{L}\\p{N}_])${escapeFlexPattern(target)}(?![\\p{L}\\p{N}_])`
        : escapeFlexPattern(target);
      const re = new RegExp(patternStr, "giu");
      let lastIndex = 0;
      let match;
      while ((match = re.exec(text)) !== null) {
        if (match.index > lastIndex) {
          container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        }
        const mark = document.createElement("mark");
        mark.className = "wc-ctx-hl";
        mark.textContent = match[0];
        container.appendChild(mark);
        lastIndex = match.index + match[0].length;
        if (match[0].length === 0) break;
      }
      if (lastIndex < text.length) {
        container.appendChild(document.createTextNode(text.slice(lastIndex)));
      }
    } catch {
      container.textContent = text;
    }
  }

  function cancelHideTooltip() {
    if (_hideTipTimer) {
      window.clearTimeout(_hideTipTimer);
      _hideTipTimer = 0;
    }
  }

  function hideTooltipImmediate() {
    cancelHideTooltip();
    _hoveredEl = null;
    _pointerOverTip = false;
    _tooltipSeq++;
    const tip = document.getElementById(TIP_ID);
    if (tip) tip.style.display = "none";
  }

  function scheduleHideTooltip() {
    cancelHideTooltip();
    _hideTipTimer = window.setTimeout(() => {
      if (!_pointerOverTip) hideTooltipImmediate();
    }, 180);
  }

  function ensureTooltip() {
    let tip = document.getElementById(TIP_ID);
    if (tip) return tip;
    tip = document.createElement("div");
    tip.id = TIP_ID;
    tip.setAttribute("role", "tooltip");
    tip.innerHTML = [
      '<div class="wc-rec-bar" hidden>',
      '  <span class="wc-rec-badge"></span>',
      '  <div class="wc-rec-actions">',
      '    <button type="button" class="wc-rec-btn wc-rec-btn-collect" data-wc-action="collect-rec">+ 收藏</button>',
      '    <button type="button" class="wc-rec-btn wc-rec-btn-known" data-wc-action="known-rec">✓ 已掌握</button>',
      '    <button type="button" class="wc-rec-btn wc-rec-btn-ignore" data-wc-action="ignore-rec">✕ 忽略</button>',
      "  </div>",
      "</div>",
      '<div class="wc-tip-head">',
      '  <div class="wc-tip-title-wrap">',
      '    <span class="wc-t"></span>',
      '    <span class="wc-phonetic"></span>',
      "  </div>",
      '  <div class="wc-tip-actions">',
      '    <button type="button" class="wc-tip-btn" data-wc-action="speak" title="朗读" aria-label="朗读">🔊</button>',
      '    <button type="button" class="wc-tip-btn" data-wc-action="familiar-word" title="标记为熟悉并减弱提示" aria-label="标记为熟悉">◐</button>',
      '    <button type="button" class="wc-tip-btn" data-wc-action="master-word" title="已掌握并暂停网页标记" aria-label="标记为已掌握">✓</button>',
      '    <button type="button" class="wc-tip-btn" data-wc-action="retranslate" title="重新翻译" aria-label="重新翻译">↻</button>',
      '    <button type="button" class="wc-tip-btn wc-tip-btn-danger" data-wc-action="delete" title="取消收藏" aria-label="取消收藏">×</button>',
      "  </div>",
      "</div>",
      '<div class="wc-ctx-meaning"></div>',
      '<div class="wc-tr"></div>',
      '<div class="wc-senses"></div>',
      '<div class="wc-meta-rows"></div>',
      '<div class="wc-context"></div>',
      '<div class="wc-note"></div>',
      '<div class="wc-s"></div>'
    ].join("");

    tip.addEventListener("mouseenter", () => {
      _pointerOverTip = true;
      cancelHideTooltip();
    });
    tip.addEventListener("mouseleave", () => {
      _pointerOverTip = false;
      scheduleHideTooltip();
    });
    tip.addEventListener("click", async (e) => {
      e.stopPropagation();
      const btn = e.target?.closest?.("button[data-wc-action]");
      if (!btn || !_hoveredEl) return;
      const action = btn.dataset.wcAction;
      const targetEl = _hoveredEl;
      const entry = getEntryForEl(targetEl);
      const text = entry?.text || targetEl.dataset.wcText || targetEl.textContent || "";
      const kind = targetEl.dataset.wcKind;
      const id = Number(targetEl.dataset.wcId);

      if (action === "speak") {
        speakText(text, entry?.details?.audioUrl || "");
        return;
      }

      if (action === "collect-rec") {
        if (!isContextValid()) return;
        btn.disabled = true;
        try {
          const recWord = entry?.text || text;
          const recContext = entry?.context || "";
          const added = await chrome.runtime.sendMessage({
            type: "ADD_ENTRY",
            kind: "word",
            text: recWord,
            translation: entry?.translation || "",
            provider: entry?.provider || "",
            details: entry?.details || null,
            context: recContext,
            pageUrl: location.href,
            pageTitle: document.title || ""
          });
          if (!added?.ok) throw new Error(added?.error || "收藏失败");
          hideTooltipImmediate();
          unwrapAutoMarksForLemma(entry?.lemma || recWord.toLowerCase());
          requestRefresh({ force: true });
          showToast("已加入单词库");
          if (!added.item?.translation && added.item?.id && window.WCTranslator?.translateEntry) {
            window.WCTranslator.translateEntry({
              kind: "word",
              id: added.item.id,
              text: recWord,
              context: recContext
            }).catch(() => {});
          }
        } catch (err) {
          showToast("收藏失败：" + String(err?.message || err));
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (action === "known-rec" || action === "ignore-rec") {
        if (!isContextValid()) return;
        btn.disabled = true;
        const status = action === "known-rec" ? "known" : "ignored";
        try {
          const res = await chrome.runtime.sendMessage({
            type: "SET_VOCAB_STATE",
            word: entry?.text || text,
            lemma: entry?.lemma || "",
            status
          });
          if (res?.ok) {
            hideTooltipImmediate();
            unwrapAutoMarksForLemma(entry?.lemma || (entry?.text || text).toLowerCase());
            showToast(status === "known" ? "已标记为「已掌握」" : "已忽略，不再自动推荐");
          } else {
            showToast(res?.error || "操作失败");
          }
        } catch {
          showToast("操作失败");
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (action === "familiar-word" || action === "master-word") {
        if (!isContextValid() || kind !== "word") return;
        btn.disabled = true;
        const resetFamiliar = action === "familiar-word" && entry?.learningStatus === "familiar";
        const status = action === "master-word" ? "known" : resetFamiliar ? "reset" : "familiar";
        try {
          const res = await chrome.runtime.sendMessage({
            type: "SET_VOCAB_STATE",
            word: entry?.text || text,
            lemma: entry?.lemma || "",
            status
          });
          if (!res?.ok) throw new Error(res?.error || "操作失败");
          hideTooltipImmediate();
          requestRefresh({ force: true });
          showToast(status === "known" ? "已掌握，网页标记已暂停；可在管理页恢复" : status === "reset" ? "已恢复常规提示" : "已标记为熟悉，网页提示已减弱");
        } catch (error) {
          showToast(String(error?.message || error));
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (action === "retranslate") {
        if (!isContextValid() || !id || (kind !== "word" && kind !== "sentence")) return;
        btn.disabled = true;
        updateTooltipContent({
          ...entry,
          text,
          translation: "正在翻译…",
          provider: "WebLLM"
        });
        try {
          const result = window.WCTranslator?.translateEntry
            ? await window.WCTranslator.translateEntry({
                kind,
                id,
                text,
                context: entry?.context || ""
              })
            : { ok: false, provider: "内置翻译未加载", details: null };
          if (result?.translation) {
            const nextEntry = {
              ...entry,
              id,
              kind,
              text,
              translation: result.translation,
              provider: result.provider || "",
              details: result.details ?? entry?.details ?? null
            };
            entriesByKey.set(entryKey(kind, id), nextEntry);
            updateAllMarksForEntry(kind, id, {
              translation: nextEntry.translation,
              provider: nextEntry.provider
            });
            if (_hoveredEl === targetEl) {
              updateTooltipContent(nextEntry);
              positionTooltipToAnchor(tip, targetEl);
            }
          } else {
            const errProvider = result?.provider || "翻译未就绪";
            if (_hoveredEl === targetEl) {
              const nextEntry = {
                ...entry,
                details: result?.details ?? entry?.details ?? null,
                provider: errProvider
              };
              if (result?.details) entriesByKey.set(entryKey(kind, id), nextEntry);
              updateTooltipContent(nextEntry);
            }
            showToast(errProvider);
          }
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (action === "delete") {
        if (!isContextValid() || !id || (kind !== "word" && kind !== "sentence")) return;
        btn.disabled = true;
        try {
          const res = await chrome.runtime.sendMessage({ type: "DELETE_ENTRY", kind, id });
          if (res?.ok) {
            hideTooltipImmediate();
            showToast("已从词库移除");
          } else {
            showToast(res?.error || "移除失败");
          }
        } catch {
          showToast("移除失败");
        } finally {
          btn.disabled = false;
        }
      }
    });

    document.documentElement.appendChild(tip);
    return tip;
  }

  function updateTooltipContent(item) {
    const tip = ensureTooltip();
    const text = String(item?.text || "");
    const details = item?.details || null;
    const isRec = item?.isRecommendation === true;

    const recBar = tip.querySelector(".wc-rec-bar");
    if (recBar) {
      recBar.hidden = !isRec;
      if (isRec) {
        const badge = recBar.querySelector(".wc-rec-badge");
        const pc = Math.max(1, Number(item?.pageCount || 1));
        badge.textContent = pc >= 2 ? `已在 ${pc} 个页面遇见` : "推荐生词 · 首次遇见";
        badge.classList.toggle("wc-rec-badge-hot", pc >= 2);
      }
    }
    const retranslateBtn = tip.querySelector('button[data-wc-action="retranslate"]');
    const deleteBtn = tip.querySelector('button[data-wc-action="delete"]');
    const familiarBtn = tip.querySelector('button[data-wc-action="familiar-word"]');
    const masterBtn = tip.querySelector('button[data-wc-action="master-word"]');
    if (retranslateBtn) retranslateBtn.hidden = isRec;
    if (deleteBtn) deleteBtn.hidden = isRec;
    const canTrackWord = !isRec && item?.kind === "word";
    if (familiarBtn) {
      familiarBtn.hidden = !canTrackWord;
      const isFamiliar = item?.learningStatus === "familiar";
      familiarBtn.textContent = isFamiliar ? "↺" : "◐";
      familiarBtn.title = isFamiliar ? "恢复常规提示" : "标记为熟悉并减弱提示";
    }
    if (masterBtn) masterBtn.hidden = !canTrackWord;

    tip.querySelector(".wc-t").textContent = text;
    const phoneticEl = tip.querySelector(".wc-phonetic");
    if (phoneticEl) phoneticEl.textContent = details?.phonetic || "";

    const ctxMeaningEl = tip.querySelector(".wc-ctx-meaning");
    if (ctxMeaningEl) {
      ctxMeaningEl.textContent = "";
      if (details?.contextMeaning) {
        const badge = document.createElement("span");
        badge.className = "wc-ctx-badge";
        badge.textContent = "语境义";
        ctxMeaningEl.appendChild(badge);
        ctxMeaningEl.appendChild(document.createTextNode(details.contextMeaning));
      }
    }

    tip.querySelector(".wc-tr").textContent = item?.translation || "（暂无翻译）";

    const sensesEl = tip.querySelector(".wc-senses");
    if (sensesEl) {
      sensesEl.textContent = "";
      if (Array.isArray(details?.senses) && details.senses.length) {
        for (const s of details.senses.slice(0, 4)) {
          const row = document.createElement("div");
          row.className = "wc-sense-row";
          if (s.pos) {
            const posEl = document.createElement("span");
            posEl.className = "wc-pos";
            posEl.textContent = s.pos;
            row.appendChild(posEl);
          }
          const bodyEl = document.createElement("span");
          bodyEl.className = "wc-sense-body";
          if (s.zh) {
            const zhEl = document.createElement("span");
            zhEl.className = "wc-sense-zh";
            zhEl.textContent = s.zh;
            bodyEl.appendChild(zhEl);
          }
          if (s.en) {
            const enEl = document.createElement("span");
            enEl.className = "wc-sense-en";
            enEl.textContent = s.zh ? ` — ${s.en}` : s.en;
            bodyEl.appendChild(enEl);
          }
          row.appendChild(bodyEl);
          sensesEl.appendChild(row);
        }
      }
    }

    const metaEl = tip.querySelector(".wc-meta-rows");
    if (metaEl) {
      metaEl.textContent = "";
      const addMetaRow = (label, value) => {
        if (!value) return;
        const row = document.createElement("div");
        row.className = "wc-meta-row";
        const tag = document.createElement("span");
        tag.className = "wc-meta-chip";
        tag.textContent = label;
        const val = document.createElement("span");
        val.className = "wc-meta-val";
        val.textContent = value;
        row.appendChild(tag);
        row.appendChild(val);
        metaEl.appendChild(row);
      };
      if (Array.isArray(details?.collocations) && details.collocations.length) {
        addMetaRow("搭配", details.collocations.join(" · "));
      }
      if (Array.isArray(details?.synonyms) && details.synonyms.length) {
        addMetaRow("近义", details.synonyms.join(", "));
      }
      if (details?.forms) {
        addMetaRow("词形", details.forms);
      }
    }

    const contextEl = tip.querySelector(".wc-context");
    if (contextEl) {
      contextEl.textContent = "";
      if (item?.context) {
        const lbl = document.createElement("div");
        lbl.className = "wc-context-label";
        lbl.textContent = "来源原句";
        const quote = document.createElement("div");
        quote.className = "wc-context-quote";
        fillHighlightedText(quote, item.context, text);
        contextEl.appendChild(lbl);
        contextEl.appendChild(quote);
      }
    }

    const noteEl = tip.querySelector(".wc-note");
    if (noteEl) noteEl.textContent = item?.note || "";
    tip.querySelector(".wc-s").textContent = item?.provider || "";
  }

  function positionTooltipToAnchor(tip, anchorEl, fallbackClient) {
    const pad = 10;
    const gap = 8;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const tipRect = tip.getBoundingClientRect();

    let anchorRect = null;
    if (anchorEl?.isConnected) {
      const r = anchorEl.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) anchorRect = r;
    }

    let left;
    let top;
    if (anchorRect) {
      left = anchorRect.left;
      top = anchorRect.bottom + gap;
      if (top + tipRect.height > vh - pad) {
        const above = anchorRect.top - tipRect.height - gap;
        top = above >= pad ? above : Math.max(pad, vh - tipRect.height - pad);
      }
    } else {
      const cx = fallbackClient?.clientX ?? pad;
      const cy = fallbackClient?.clientY ?? pad;
      left = cx + 10;
      top = cy + 14;
      if (top + tipRect.height > vh - pad) {
        top = Math.max(pad, cy - tipRect.height - 14);
      }
    }

    if (left + tipRect.width > vw - pad) {
      left = Math.max(pad, vw - tipRect.width - pad);
    }
    left = Math.max(pad, left);
    top = Math.max(pad, top);

    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function placeTooltip(anchorEl, fallbackClient, item) {
    const tip = ensureTooltip();
    updateTooltipContent(item);
    tip.style.visibility = "hidden";
    tip.style.display = "block";
    positionTooltipToAnchor(tip, anchorEl, fallbackClient);
    tip.style.visibility = "";
  }

  // ---- Selection Quick-Action Bar ----

  let _quickbarTimer = 0;

  function suggestKind(text) {
    const trimmed = String(text || "").trim();
    if (/[\n.!?。！？;；]/.test(trimmed)) return "sentence";
    const wordsCount = trimmed.split(/\s+/).filter(Boolean).length;
    if (wordsCount > 3) return "sentence";
    if (/[\u4e00-\u9fff]/.test(trimmed) && trimmed.length > 10) return "sentence";
    return "word";
  }

  function hideQuickBar() {
    window.clearTimeout(_quickbarTimer);
    const bar = document.getElementById(QUICKBAR_ID);
    if (bar) bar.style.display = "none";
  }

  function ensureQuickBar() {
    let bar = document.getElementById(QUICKBAR_ID);
    if (bar) return bar;
    bar = document.createElement("div");
    bar.id = QUICKBAR_ID;
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Words Collector 快捷收藏");
    bar.innerHTML = [
      '<button type="button" class="wc-qb-btn" data-wc-qb="word">收单词</button>',
      '<button type="button" class="wc-qb-btn" data-wc-qb="sentence">收句子</button>',
      '<button type="button" class="wc-qb-btn wc-qb-icon" data-wc-qb="speak" title="朗读选中文本" aria-label="朗读">🔊</button>'
    ].join("");

    // Prevent mousedown from collapsing the user's current text selection.
    bar.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    bar.addEventListener("click", (e) => {
      e.stopPropagation();
      const btn = e.target?.closest?.("button[data-wc-qb]");
      if (!btn) return;
      const action = btn.dataset.wcQb;
      const { text } = getSelectionText();
      hideQuickBar();
      if (!text) return;
      if (action === "speak") {
        speakText(text);
      } else if (action === "word" || action === "sentence") {
        addSelection(action, text);
      }
    });

    document.documentElement.appendChild(bar);
    return bar;
  }

  function showQuickBarForSelection() {
    if (!_settings.quickBarEnabled || !isContextValid()) {
      hideQuickBar();
      return;
    }
    const { text, range } = getSelectionText();
    if (!text || text.length > 2000 || !range) {
      hideQuickBar();
      return;
    }
    const anchor = range.commonAncestorContainer;
    const el = anchor?.nodeType === Node.ELEMENT_NODE ? anchor : anchor?.parentElement;
    if (!el || isExcluded(el)) {
      hideQuickBar();
      return;
    }

    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideQuickBar();
      return;
    }

    const bar = ensureQuickBar();
    const suggested = suggestKind(text);
    const wordBtn = bar.querySelector('[data-wc-qb="word"]');
    const sentBtn = bar.querySelector('[data-wc-qb="sentence"]');
    if (wordBtn) wordBtn.classList.toggle("wc-qb-primary", suggested === "word");
    if (sentBtn) sentBtn.classList.toggle("wc-qb-primary", suggested === "sentence");

    bar.style.visibility = "hidden";
    bar.style.display = "inline-flex";
    const barRect = bar.getBoundingClientRect();
    const pad = 10;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;

    let left = rect.left + rect.width / 2 - barRect.width / 2;
    left = Math.max(pad, Math.min(vw - barRect.width - pad, left));

    let top = rect.top - barRect.height - 10;
    if (top < pad) {
      top = Math.min(vh - barRect.height - pad, rect.bottom + 10);
    }

    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(top)}px`;
    bar.style.visibility = "";
  }

  document.addEventListener("mouseup", (e) => {
    if (e.button !== 0) return;
    if (e.target?.closest?.(UI_SELECTOR)) return;
    window.clearTimeout(_quickbarTimer);
    _quickbarTimer = window.setTimeout(showQuickBarForSelection, 40);
  });

  document.addEventListener("mousedown", (e) => {
    if (e.target?.closest?.(UI_SELECTOR)) return;
    hideQuickBar();
  });

  document.addEventListener("selectionchange", () => {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed) hideQuickBar();
  });

  window.addEventListener(
    "scroll",
    () => {
      hideQuickBar();
      if (_hoveredEl && !_pointerOverTip) {
        const tip = document.getElementById(TIP_ID);
        if (tip && tip.style.display === "block") {
          positionTooltipToAnchor(tip, _hoveredEl);
        }
      }
    },
    { passive: true, capture: true }
  );

  // ---- Translation helpers ----

  const _hoverTranslateInFlight = new Map();

  function updateAllMarksForEntry(kind, id, { translation, provider, note }) {
    const selector = `${MARK_SELECTOR}[data-wc-kind='${kind}'][data-wc-id='${CSS.escape(String(id))}']`;
    const marks = document.querySelectorAll(selector);
    for (const s of marks) {
      if (translation !== undefined) s.dataset.wcTranslation = translation;
      if (provider !== undefined) s.dataset.wcProvider = provider;
      if (note !== undefined) s.dataset.wcNote = note;
    }
  }

  async function ensureTranslationForEl(el) {
    const existing = (el.dataset.wcTranslation || "").trim();
    if (existing) return { translation: existing, provider: el.dataset.wcProvider || "" };
    const text = (el.dataset.wcText || el.textContent || "").trim();
    if (!text) return { translation: "", provider: "" };
    if (text.length > 2000) return { translation: "", provider: "文本过长，跳过翻译" };

    const kind = el.dataset.wcKind === "sentence" ? "sentence" : "word";
    const id = Number(el.dataset.wcId);
    const key = `${kind}:${Number.isFinite(id) ? id : text}`;
    if (_hoverTranslateInFlight.has(key)) return await _hoverTranslateInFlight.get(key);

    const p = (async () => {
      const entry = getEntryForEl(el);
      const context = entry?.context || "";
      let result;
      if (Number.isInteger(id) && id > 0 && window.WCTranslator?.translateEntry) {
        result = await window.WCTranslator.translateEntry({ kind, id, text, context });
      } else if (window.WCTranslator?.translate) {
        result = await window.WCTranslator.translate(text, kind, context);
      } else {
        result = { translation: "", provider: "内置翻译未加载", details: null };
      }

      const translation = String(result?.translation || "").trim();
      const provider = String(result?.provider || "");
      const details = result?.details ?? entry?.details ?? null;

      if (Number.isInteger(id) && id > 0) {
        const nextEntry = {
          ...entry,
          id,
          kind,
          text,
          translation: translation || el.dataset.wcTranslation || "",
          provider: result?.pending ? (el.dataset.wcProvider || provider || "翻译待处理") : provider,
          details
        };
        entriesByKey.set(entryKey(kind, id), nextEntry);
        updateAllMarksForEntry(kind, id, {
          translation: nextEntry.translation,
          provider: nextEntry.provider
        });
      } else {
        el.dataset.wcTranslation = translation;
        el.dataset.wcProvider = provider;
      }

      return { translation, provider, details };
    })().finally(() => {
      _hoverTranslateInFlight.delete(key);
    });

    _hoverTranslateInFlight.set(key, p);
    return await p;
  }

  // ---- Collection & Marking ----

  const ABBREV_END_RE = /(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|sr|jr|u\.s|u\.k|no|fig|vol|approx)\.$/i;

  function isSentenceBreak(str, idx) {
    const ch = str[idx];
    if (ch === "\n" || ch === "。" || ch === "！" || ch === "？" || ch === "；") return true;
    if (ch === "!" || ch === "?" || ch === ";") return true;
    if (ch === ".") {
      const prev = str[idx - 1] || "";
      const next = str[idx + 1] || "";
      // Decimal numbers or domain names (e.g. 3.14, node.js)
      if (/\d/.test(prev) && /\d/.test(next)) return false;
      if (/[a-zA-Z0-9]/.test(prev) && /[a-zA-Z0-9]/.test(next)) return false;
      const tail = str.slice(Math.max(0, idx - 12), idx + 1);
      if (ABBREV_END_RE.test(tail)) return false;
      return true;
    }
    return false;
  }

  function captureContextSentence(range, selectedText) {
    if (!range) return "";
    try {
      const anchor = range.commonAncestorContainer;
      const anchorEl = anchor?.nodeType === Node.ELEMENT_NODE ? anchor : anchor?.parentElement;
      const block = textBlock(anchorEl, null);
      if (!block || isExcluded(block)) return "";

      const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (node.nodeType === Node.ELEMENT_NODE && isExcluded(node)) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      });

      let buf = "";
      let selStart = -1;
      let selEnd = -1;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (
            node !== block &&
            (node.tagName === "BR" || !["inline", "contents"].includes(getDisplay(node, null))) &&
            buf &&
            !/\s$/.test(buf)
          ) {
            buf += "\n";
          }
          continue;
        }
        const val = node.nodeValue || "";
        if (!val) continue;
        const base = buf.length;
        buf += val;

        if (node === range.startContainer) {
          selStart = base + range.startOffset;
        } else if (selStart === -1 && range.intersectsNode(node)) {
          selStart = base;
        }
        if (node === range.endContainer) {
          selEnd = base + range.endOffset;
        } else if (range.intersectsNode(node)) {
          selEnd = base + val.length;
        }
      }

      if (!buf) return "";
      if (selStart < 0 || selEnd < selStart) {
        const idx = buf.toLowerCase().indexOf(String(selectedText || "").trim().toLowerCase());
        if (idx === -1) return "";
        selStart = idx;
        selEnd = idx + String(selectedText || "").trim().length;
      }

      let start = selStart;
      while (start > 0) {
        if (isSentenceBreak(buf, start - 1)) break;
        start--;
      }
      let end = selEnd;
      while (end < buf.length) {
        if (isSentenceBreak(buf, end)) {
          if (buf[end] !== "\n") end++;
          break;
        }
        end++;
      }

      let rawSlice = buf.slice(start, end);
      let relStart = selStart - start;
      let relEnd = selEnd - start;

      // Collapse whitespace while keeping approximate relative window if too long
      if (rawSlice.length > 340) {
        let winStart = Math.max(0, relStart - 130);
        let winEnd = Math.min(rawSlice.length, relEnd + 130);
        while (winStart > 0 && !/\s/.test(rawSlice[winStart - 1])) winStart--;
        while (winEnd < rawSlice.length && !/\s/.test(rawSlice[winEnd])) winEnd++;
        const prefix = winStart > 0 ? "…" : "";
        const suffix = winEnd < rawSlice.length ? "…" : "";
        rawSlice = prefix + rawSlice.slice(winStart, winEnd).trim() + suffix;
      }

      const sentence = rawSlice.replace(/\s+/g, " ").trim();
      if (!sentence) return "";
      if (normalizeWordKey(sentence) === normalizeWordKey(selectedText)) return "";
      return sentence.slice(0, 500);
    } catch {
      return "";
    }
  }

  function captureReplayInfo(range) {
    if (!range) return {};
    return {
      startXPath: getNodeXPath(range.startContainer),
      startOffset: range.startOffset,
      endXPath: getNodeXPath(range.endContainer),
      endOffset: range.endOffset
    };
  }

  async function addEntry(kind, text, replayInfo, context = "") {
    const pageUrl = location.href;
    const pageTitle = document.title || "";
    const res = await chrome.runtime.sendMessage({
      type: "ADD_ENTRY",
      kind,
      text,
      context,
      pageUrl,
      pageTitle,
      ...(replayInfo || {})
    });
    if (!res?.ok) throw new Error(res?.error || "收藏失败");
    return res.item;
  }

  function applyMarkDataset(span, item) {
    if (item.id != null) span.dataset.wcId = String(item.id);
    span.dataset.wcKind = item.kind;
    span.dataset.wcText = item.text;
    span.dataset.wcLearning = item.learningStatus || "learning";
    span.classList.toggle("wc-mark-familiar", item.kind === "word" && item.learningStatus === "familiar");
    span.dataset.wcTranslation = item.translation || "";
    span.dataset.wcProvider = item.provider || "";
    span.dataset.wcNote = item.note || "";
  }

  function collectTextSegments(range) {
    if (
      range.startContainer === range.endContainer &&
      range.startContainer.nodeType === Node.TEXT_NODE
    ) {
      const parent = range.startContainer.parentElement;
      if (isExcluded(parent) || parent.closest(MARK_SELECTOR)) return [];
      if (range.startOffset >= range.endOffset) return [];
      return [{ node: range.startContainer, start: range.startOffset, end: range.endOffset }];
    }
    const anchor = range.commonAncestorContainer;
    const rootEl = anchor.nodeType === Node.ELEMENT_NODE ? anchor : anchor.parentElement;
    if (!rootEl) return [];
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || node.nodeValue.trim().length === 0) return NodeFilter.FILTER_REJECT;
        if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (isExcluded(parent) || parent.closest(MARK_SELECTOR)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const segs = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.nodeValue.length;
      if (start < end) segs.push({ node, start, end });
    }
    return segs;
  }

  function markRange(range, item) {
    const anchorNode = range?.commonAncestorContainer;
    const el = anchorNode?.nodeType === 1 ? anchorNode : anchorNode?.parentElement;
    if (isEditable(el)) return [];

    const segs = collectTextSegments(range);
    const spans = [];
    for (let i = segs.length - 1; i >= 0; i--) {
      const { node, start, end } = segs[i];
      const r = document.createRange();
      try {
        r.setStart(node, start);
        r.setEnd(node, end);
        const span = document.createElement("span");
        span.className = "wc-mark";
        applyMarkDataset(span, item);
        span.appendChild(r.extractContents());
        r.insertNode(span);
        spans.push(span);
      } catch {
        // 单个片段失败不影响其它片段
      }
    }
    return spans;
  }

  function unwrapMark(span) {
    const parent = span.parentNode;
    if (!parent) return;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
    parent.normalize?.();
  }

  function unwrapAllMarks() {
    observer.disconnect();
    try {
      const marks = document.querySelectorAll(ANY_MARK_SELECTOR);
      for (const span of marks) unwrapMark(span);
    } finally {
      if (isContextValid()) observer.observe(document.documentElement, observeOptions);
    }
  }

  function unwrapAllAutoMarks() {
    observer.disconnect();
    try {
      const marks = document.querySelectorAll(AUTO_MARK_SELECTOR);
      for (const span of marks) unwrapMark(span);
    } finally {
      if (isContextValid()) observer.observe(document.documentElement, observeOptions);
    }
  }

  function unwrapAutoMarksForLemma(lemma) {
    if (!lemma) return;
    observer.disconnect();
    try {
      const marks = document.querySelectorAll(`${AUTO_MARK_SELECTOR}[data-wc-lemma='${CSS.escape(String(lemma))}']`);
      for (const span of marks) unwrapMark(span);
    } finally {
      if (isContextValid()) observer.observe(document.documentElement, observeOptions);
    }
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideTooltipImmediate();
      hideQuickBar();
    }
  });

  async function addSelection(kind, selectionText) {
    hideQuickBar();
    const sel = getSelectionText();
    const text = (selectionText || sel.text || "").trim();
    if (!text) {
      showToast("请先选中要收藏的文本");
      return;
    }
    const label = kind === "word" ? "单词库" : "句子库";

    let replayInfo = {};
    let context = "";
    const range = sel.range?.cloneRange();
    if (sel.range && sel.text && normalizeSpaces(sel.text) === normalizeSpaces(text)) {
      replayInfo = captureReplayInfo(sel.range);
      if (kind === "word") {
        context = captureContextSentence(sel.range, text);
      }
    }

    let item;
    try {
      item = await addEntry(kind, text, replayInfo, context);
    } catch (err) {
      console.warn("Words Collector:", err);
      showToast(`收藏失败：${String(err?.message || err)}`);
      return;
    }
    if (item?.id != null) {
      entriesByKey.set(entryKey(kind, item.id), item);
    }

    if (
      isHighlightingActive() &&
      kind === "sentence" &&
      range &&
      normalizeSpaces(range.toString()) === normalizeSpaces(text)
    ) {
      observer.disconnect();
      try {
        markRange(range, item);
      } finally {
        if (isContextValid()) observer.observe(document.documentElement, observeOptions);
      }
    }
    requestRefresh({ force: true });

    const needsTranslation = !String(item?.translation || "").trim();
    let addedMsg = item?.duplicated ? `已在${label}中` : `已加入${label}`;
    if (needsTranslation) {
      const st = window.WCTranslator ? await window.WCTranslator.status() : "unsupported";
      if (st === "needs-download") addedMsg += "（翻译模型未下载，点击插件图标安装）";
      else if (st === "needs-init") addedMsg += "（翻译模型未加载，点击插件图标启用）";
      else if (st === "loading") addedMsg += "（翻译模型加载中…）";
      else if (st === "error") addedMsg += "（翻译引擎出错，点击插件图标查看）";
      else if (st === "unsupported") addedMsg += "（此浏览器不支持本地翻译）";
    }
    showToast(addedMsg);

    // 异步补全翻译与词典释义：新收藏条目或之前未翻译的重复条目都尝试补全。
    if (needsTranslation && item?.id != null) {
      (async () => {
        const result = window.WCTranslator?.translateEntry
          ? await window.WCTranslator.translateEntry({ kind, id: item.id, text, context: item.context || context })
          : { translation: "", provider: "内置翻译未加载", details: null };
        const { translation, provider, details } = result;
        const prev = entriesByKey.get(entryKey(kind, item.id)) || item;
        entriesByKey.set(entryKey(kind, item.id), {
          ...prev,
          translation: translation || prev.translation || "",
          provider: result?.pending ? (prev.provider || "翻译待处理") : (provider || ""),
          details: details ?? prev.details ?? null
        });
        updateAllMarksForEntry(kind, item.id, {
          translation: translation || undefined,
          provider: result?.pending ? (item.provider || "翻译待处理") : (provider || "")
        });
      })().catch((e) => console.warn("Words Collector translate:", e));
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "CONTEXT_ADD" && (msg.kind === "word" || msg.kind === "sentence")) {
      addSelection(msg.kind, msg.selectionText);
    } else if (msg?.type === "SHOW_TOAST" && msg.text) {
      showToast(String(msg.text));
    }
  });

  const _recPreviewCache = new Map();
  const _recPreviewInFlight = new Map();

  async function ensurePreviewForAutoMark(el) {
    const lemma = el.dataset.wcLemma || "";
    const word = el.dataset.wcWord || el.textContent || "";
    const context = el.dataset.wcContext || "";
    const key = lemma || word.toLowerCase();
    if (_recPreviewCache.has(key)) return _recPreviewCache.get(key);
    if (_recPreviewInFlight.has(key)) return await _recPreviewInFlight.get(key);

    const p = (async () => {
      try {
        const res = await chrome.runtime.sendMessage({ type: "LOOKUP_PREVIEW", word, context });
        const preview = {
          translation: res?.translation || "",
          provider: res?.provider || "",
          details: res?.details || null
        };
        _recPreviewCache.set(key, preview);
        return preview;
      } catch {
        return { translation: "", provider: "", details: null };
      }
    })().finally(() => {
      _recPreviewInFlight.delete(key);
    });
    _recPreviewInFlight.set(key, p);
    return await p;
  }

  // ---- Hover tooltip events ----

  document.addEventListener(
    "mouseover",
    async (e) => {
      const el = e.target?.closest?.(ANY_MARK_SELECTOR);
      if (!el) return;
      cancelHideTooltip();
      if (_hoveredEl === el) return;
      _hoveredEl = el;
      const seq = ++_tooltipSeq;
      const fallbackClient = { clientX: e.clientX, clientY: e.clientY };
      const initialEntry = getEntryForEl(el);
      if (initialEntry.isRecommendation && !initialEntry.translation && !initialEntry.details) {
        placeTooltip(el, fallbackClient, { ...initialEntry, translation: "正在查询释义…" });
      } else {
        placeTooltip(el, fallbackClient, initialEntry);
      }
      if (!isContextValid()) return;

      if (initialEntry.isRecommendation) {
        const preview = await ensurePreviewForAutoMark(el);
        if (_hoveredEl !== el || seq !== _tooltipSeq) return;
        const tip = document.getElementById(TIP_ID);
        if (tip && tip.style.display === "block") {
          placeTooltip(el, fallbackClient, {
            ...initialEntry,
            translation: preview.translation,
            provider: preview.provider,
            details: preview.details
          });
        }
        return;
      }

      const { translation, provider, details } = await ensureTranslationForEl(el);
      if (_hoveredEl !== el || seq !== _tooltipSeq) return;
      const tip = document.getElementById(TIP_ID);
      if (tip && tip.style.display === "block") {
        const latest = getEntryForEl(el);
        placeTooltip(el, fallbackClient, {
          ...latest,
          translation,
          provider,
          details: details ?? latest?.details ?? null
        });
      }
    },
    true
  );

  document.addEventListener(
    "mouseout",
    (e) => {
      const el = e.target?.closest?.(ANY_MARK_SELECTOR);
      if (!el) return;
      const related = e.relatedTarget;
      if (related && (el.contains(related) || related.closest?.(ANY_MARK_SELECTOR) === el || related.closest?.(`#${TIP_ID}`))) {
        return;
      }
      scheduleHideTooltip();
    },
    true
  );

  // ---- Highlighting engine (zero-flicker incremental sync + time-budgeted rAF) ----

  function markSelector(item) {
    return `${MARK_SELECTOR}[data-wc-kind='${item.kind}'][data-wc-id='${CSS.escape(String(item.id))}']`;
  }

  function tryReplayRangeMark(item) {
    if (!item.startXPath || !item.endXPath) return false;
    const startNode = getNodeByXPath(item.startXPath);
    const endNode = getNodeByXPath(item.endXPath);
    if (!startNode || !endNode) return false;
    try {
      const r = document.createRange();
      r.setStart(startNode, Number(item.startOffset || 0));
      r.setEnd(endNode, Number(item.endOffset || 0));
      if (normalizeSpaces(r.toString()) !== normalizeSpaces(item.text)) return false;
      return markRange(r, item).length > 0;
    } catch {
      return false;
    }
  }

  function escapePattern(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function escapeFlexPattern(text) {
    return escapePattern(text).replace(/\s+/g, "\\s+");
  }

  function getDisplay(el, cache) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return "";
    if (cache?.has(el)) return cache.get(el);
    const display = getComputedStyle(el).display;
    cache?.set(el, display);
    return display;
  }

  function textBlock(element, displayCache) {
    let el = element;
    while (el?.parentElement && el !== document.body) {
      const display = getDisplay(el, displayCache);
      if (display !== "inline" && display !== "contents") break;
      el = el.parentElement;
    }
    return el;
  }

  function* textRuns(root, displayCache) {
    let gap = false;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (
          node.nodeType === Node.ELEMENT_NODE &&
          (isExcluded(node) || node.matches(MARK_SELECTOR))
        ) {
          gap = true;
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let parts = [];
    let text = "";
    let block = null;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const nextBlock = node.nodeType === Node.TEXT_NODE ? textBlock(node.parentElement, displayCache) : null;
      const boundary =
        node.nodeType === Node.ELEMENT_NODE &&
        (node.tagName === "BR" || !["inline", "contents"].includes(getDisplay(node, displayCache)));
      if (gap || boundary || (nextBlock && block && nextBlock !== block)) {
        if (parts.length) yield { text, parts };
        parts = [];
        text = "";
      }
      gap = false;
      if (node.nodeType !== Node.TEXT_NODE || !node.nodeValue) continue;
      block = nextBlock;
      parts.push({ node, start: text.length, end: text.length + node.nodeValue.length });
      text += node.nodeValue;
    }
    if (parts.length) yield { text, parts };
  }

  function markTextMatch(run, match, item) {
    const start = match.index;
    const end = start + match[0].length;
    const first = run.parts.find((part) => part.end > start);
    const last = run.parts.find((part) => part.end >= end);
    if (!first?.node.isConnected || !last?.node.isConnected) return;
    try {
      const range = document.createRange();
      range.setStart(first.node, start - first.start);
      range.setEnd(last.node, end - last.start);
      if (range.toString() === match[0]) {
        for (const span of markRange(range, item)) span.dataset.wcMatchedText = match[0];
      }
    } catch {
      // 页面可能在两个绘制批次之间替换节点，新的 DOM 变更会再次排入扫描。
    }
  }

  let sentences = [];
  let sentencesById = new Map();
  let wordsByText = new Map();
  let wordPattern = null;
  let loadedUrl = "";
  let loadedRevision = null;
  let wasHighlightingActive = true;
  let generation = 0;
  let refreshTimer = 0;
  let requestId = 0;
  let applying = false;
  const pendingRoots = new Map(); // root -> { unwrapExisting: boolean }
  const observer = new MutationObserver(handleMutations);
  const observeOptions = { subtree: true, childList: true, characterData: true };

  function teardownIfInvalidated() {
    if (isContextValid()) return false;
    observer.disconnect();
    clearTimeout(refreshTimer);
    hideQuickBar();
    hideTooltipImmediate();
    return true;
  }

  function requestRefresh({ force = false } = {}) {
    if (teardownIfInvalidated()) return;
    if (force) loadedRevision = null;
    requestId++;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshMarks, 30);
  }

  function syncExistingMarksInPlace(prevWordKeys, nextWordsByText, nextSentencesById) {
    const addedKeys = [];
    for (const k of nextWordsByText.keys()) {
      if (!prevWordKeys.has(k)) addedKeys.push(k);
    }

    // 如果新加入的词组包含某个旧词（例如已有 "machine"，新加 "machine learning"），
    // 需要解包受影响的旧词以便长词组能完整命中。
    const supersededKeys = new Set();
    if (addedKeys.length) {
      for (const oldKey of prevWordKeys) {
        if (!nextWordsByText.has(oldKey)) continue;
        for (const newKey of addedKeys) {
          if (newKey.length > oldKey.length && newKey.includes(oldKey)) {
            supersededKeys.add(oldKey);
            break;
          }
        }
      }
    }

    let unwrappedAny = false;
    observer.disconnect();
    try {
      const existingMarks = document.querySelectorAll(MARK_SELECTOR);
      for (const span of existingMarks) {
        const kind = span.dataset.wcKind;
        if (kind === "word") {
          const key = normalizeWordKey(span.dataset.wcMatchedText || span.dataset.wcText || span.textContent);
          const item = nextWordsByText.get(key);
          if (!item || supersededKeys.has(key)) {
            if (_hoveredEl === span) hideTooltipImmediate();
            unwrapMark(span);
            unwrappedAny = true;
          } else {
            applyMarkDataset(span, item);
          }
        } else if (kind === "sentence") {
          const item = nextSentencesById.get(String(span.dataset.wcId));
          if (!item) {
            if (_hoveredEl === span) hideTooltipImmediate();
            unwrapMark(span);
            unwrappedAny = true;
          } else {
            applyMarkDataset(span, item);
          }
        }
      }
    } finally {
      if (isContextValid()) observer.observe(document.documentElement, observeOptions);
    }

    // 如果当前正悬停在某个已更新的标记上，实时刷新 tooltip 内容。
    if (_hoveredEl?.isConnected) {
      const tip = document.getElementById(TIP_ID);
      if (tip && tip.style.display === "block") {
        updateTooltipContent(getEntryForEl(_hoveredEl));
        positionTooltipToAnchor(tip, _hoveredEl);
      }
    }

    let hasUnrenderedSentence = false;
    for (const s of nextSentencesById.values()) {
      if (!document.querySelector(markSelector(s))) {
        hasUnrenderedSentence = true;
        break;
      }
    }

    return {
      needsScan: addedKeys.length > 0 || unwrappedAny || hasUnrenderedSentence
    };
  }

  async function refreshMarks() {
    if (teardownIfInvalidated()) return;
    const id = requestId;
    const url = location.href;
    try {
      const stored = await chrome.storage.local.get(["wcSettings", "wcEntriesRevision"]);
      if (id !== requestId) return;

      const rawSettings = stored?.wcSettings;
      const prevAutoSig = `${_settings.autoRecommendEnabled}:${_settings.recommendThreshold}:${_settings.minEncounters}`;
      _settings = {
        highlightingEnabled: rawSettings?.highlightingEnabled !== false,
        quickBarEnabled: rawSettings?.quickBarEnabled !== false,
        disabledHosts: Array.isArray(rawSettings?.disabledHosts) ? rawSettings.disabledHosts : [],
        autoRecommendEnabled: rawSettings?.autoRecommendEnabled === true,
        recommendThreshold: Number(rawSettings?.recommendThreshold || 5000),
        minEncounters: Number(rawSettings?.minEncounters || 1)
      };
      const nextAutoSig = `${_settings.autoRecommendEnabled}:${_settings.recommendThreshold}:${_settings.minEncounters}`;
      const autoSettingsChanged = prevAutoSig !== nextAutoSig;
      if (!_settings.quickBarEnabled) hideQuickBar();
      if (!_settings.autoRecommendEnabled) unwrapAllAutoMarks();

      const nowActive = isHighlightingActive();
      const rev = stored?.wcEntriesRevision ?? "__init__";

      if (!nowActive) {
        if (wasHighlightingActive) {
          pendingRoots.clear();
          work = null;
          hideTooltipImmediate();
          unwrapAllMarks();
        }
        wasHighlightingActive = false;
        loadedUrl = url;
        loadedRevision = rev;
        return;
      }

      const reEnabled = !wasHighlightingActive && nowActive;
      wasHighlightingActive = true;

      // URL、修订号与推荐设置均未变化且已经加载过时，无需任何 IPC 或 DOM 重扫
      if (!reEnabled && !autoSettingsChanged && loadedUrl === url && loadedRevision === rev) {
        return;
      }

      const res = await chrome.runtime.sendMessage({ type: "LIST_MARK_ENTRIES", pageUrl: url });
      if (!res?.ok) throw new Error(res?.error || "无法读取词库");
      if (id !== requestId || url !== location.href) {
        if (url !== location.href) requestRefresh({ force: true });
        return;
      }

      const prevWordKeys = new Set(wordsByText.keys());
      const urlChanged = loadedUrl && loadedUrl !== url;
      loadedUrl = url;
      loadedRevision = rev;

      entriesByKey = new Map();
      for (const item of res.items) {
        if (item.id != null) entriesByKey.set(entryKey(item.kind, item.id), item);
      }

      sentences = res.items.filter((item) => item.kind === "sentence");
      sentencesById = new Map(sentences.map((s) => [String(s.id), s]));

      wordsByText = new Map();
      // 相同单词可有多个来源，只标记一次，优先使用已有释义/详情的记录。
      const words = res.items
        .filter((item) => item.kind === "word")
        .sort(
          (a, b) =>
            Number(!!b.translation) - Number(!!a.translation) ||
            Number(!!b.details) - Number(!!a.details) ||
            Number(!!b.context) - Number(!!a.context) ||
            b.createdAt - a.createdAt
        );
      for (const item of words) {
        const forms = Array.isArray(item.forms) && item.forms.length ? item.forms : [item.text];
        for (const form of [item.text, ...forms]) {
          const key = normalizeWordKey(form);
          if (key && !wordsByText.has(key)) wordsByText.set(key, item);
        }
      }

      const wordChar = "[\\p{L}\\p{N}\\p{M}_]";
      const nonCjkWordChar =
        /^(?=[\p{L}\p{N}\p{M}_])[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
      const patterns = [...wordsByText.keys()]
        .sort((a, b) => b.length - a.length)
        .map((text) => {
          const chars = [...text];
          const firstChar = chars[0] || "";
          const lastChar = chars[chars.length - 1] || "";
          const left = nonCjkWordChar.test(firstChar) ? `(?<!${wordChar})` : "";
          const right = nonCjkWordChar.test(lastChar) ? `(?!${wordChar})` : "";
          return left + escapeFlexPattern(text) + right;
        });
      wordPattern = patterns.length ? new RegExp(patterns.join("|"), "giu") : null;

      generation++;

      if (!document.body) return;
      if (reEnabled || urlChanged || prevWordKeys.size === 0) {
        syncExistingMarksInPlace(prevWordKeys, wordsByText, sentencesById);
        if (wordPattern || sentences.length) {
          queueRoot(document.body, null, { unwrapExisting: false });
        }
      } else {
        const { needsScan } = syncExistingMarksInPlace(prevWordKeys, wordsByText, sentencesById);
        if (needsScan && (wordPattern || sentences.length)) {
          queueRoot(document.body, null, { unwrapExisting: false });
        }
      }

      if (_settings.autoRecommendEnabled) {
        scheduleAutoRecommendScan();
      }
    } catch (error) {
      if (String(error?.message || error).includes("Extension context invalidated")) {
        teardownIfInvalidated();
        return;
      }
      console.warn("Words Collector highlights:", error);
    }
  }

  function queueRoot(node, displayCache, { unwrapExisting = true } = {}) {
    if (!isHighlightingActive()) return;
    let root = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
    if (!root?.isConnected || isExcluded(root)) return;
    root = textBlock(root.closest(MARK_SELECTOR)?.parentElement || root, displayCache);
    for (const [pending, opts] of pendingRoots.entries()) {
      if (pending === root) {
        opts.unwrapExisting = opts.unwrapExisting || unwrapExisting;
        return;
      }
      if (pending.contains(root)) {
        if (unwrapExisting) opts.unwrapExisting = true;
        return;
      }
      if (root.contains(pending)) {
        unwrapExisting = unwrapExisting || opts.unwrapExisting;
        pendingRoots.delete(pending);
      }
    }
    pendingRoots.set(root, { unwrapExisting });
    if (!applying) {
      applying = true;
      requestAnimationFrame(applyPending);
    }
  }

  function isUiMutationTarget(target) {
    const el = target?.nodeType === Node.ELEMENT_NODE ? target : target?.parentElement;
    return !!el?.closest?.(UI_SELECTOR);
  }

  function handleMutations(records) {
    if (teardownIfInvalidated()) return;
    if (loadedUrl && loadedUrl !== location.href) requestRefresh({ force: true });
    if (!isHighlightingActive()) return;
    const hasManualMarks = Boolean(wordPattern || sentences.length);
    const hasAuto = _settings.autoRecommendEnabled === true;
    if (!hasManualMarks && !hasAuto) return;
    const displayCache = new WeakMap();
    let sawContentMutation = false;
    for (const record of records) {
      if (isUiMutationTarget(record.target)) continue;
      if (
        record.type === "childList" &&
        [...record.addedNodes, ...record.removedNodes].every(
          (node) => node.nodeType === Node.ELEMENT_NODE && node.matches(UI_SELECTOR)
        )
      ) {
        continue;
      }
      sawContentMutation = true;
      if (hasManualMarks) {
        queueRoot(record.target, displayCache, { unwrapExisting: true });
      }
    }
    if (sawContentMutation && hasAuto) {
      scheduleAutoRecommendScan(600);
    }
  }

  function* applyRoot(root, displayCache, { unwrapExisting }) {
    if (unwrapExisting) {
      for (const span of root.querySelectorAll(MARK_SELECTOR)) {
        unwrapMark(span);
        yield;
      }
    }
    for (const item of sentences) {
      if (document.querySelector(markSelector(item))) continue;
      if (!tryReplayRangeMark(item)) {
        const pattern = new RegExp(escapeFlexPattern(item.text.trim()), "g");
        for (const run of textRuns(root, displayCache)) {
          const match = pattern.exec(run.text);
          pattern.lastIndex = 0;
          if (match) {
            markTextMatch(run, match, item);
            break;
          }
          yield;
        }
      }
      yield;
    }
    if (!wordPattern) return;
    for (const run of textRuns(root, displayCache)) {
      const matches = [...run.text.matchAll(wordPattern)];
      for (let i = matches.length - 1; i >= 0; i--) {
        const match = matches[i];
        const item = wordsByText.get(normalizeWordKey(match[0]));
        if (item) markTextMatch(run, match, item);
        yield;
      }
      yield;
    }
  }

  let work = null;
  let workGeneration = 0;

  function applyPending() {
    if (teardownIfInvalidated() || !isHighlightingActive()) {
      applying = false;
      work = null;
      pendingRoots.clear();
      return;
    }
    handleMutations(observer.takeRecords());
    observer.disconnect();
    const frameDisplayCache = new WeakMap();
    const frameStart = performance.now();
    try {
      if (workGeneration !== generation) work = null;
      let steps = 0;
      while (steps < 120) {
        if (!work) {
          const nextEntry = pendingRoots.entries().next().value;
          if (!nextEntry) break;
          const [root, opts] = nextEntry;
          pendingRoots.delete(root);
          if (!root.isConnected || isExcluded(root)) continue;
          work = applyRoot(root, frameDisplayCache, opts);
          workGeneration = generation;
        }
        if (work.next().done) work = null;
        steps++;
        if (steps >= 8 && performance.now() - frameStart >= 8) break;
      }
    } catch (error) {
      work = null;
      console.warn("Words Collector marking:", error);
    } finally {
      if (isContextValid()) {
        observer.observe(document.documentElement, observeOptions);
        if (work || pendingRoots.size) requestAnimationFrame(applyPending);
        else applying = false;
      } else {
        applying = false;
      }
    }
  }

  // ---- Smart Auto-Recommendation Engine ----

  let _autoScanTimer = 0;
  let _autoScanSeq = 0;

  function scheduleAutoRecommendScan(delayMs = 180) {
    clearTimeout(_autoScanTimer);
    _autoScanTimer = setTimeout(() => {
      runAutoRecommendScan().catch((e) => console.warn("Words Collector auto-recommend:", e));
    }, delayMs);
  }

  function isMidSentenceCapitalized(text, matchIndex, word) {
    if (!/^[A-Z][a-z]+$/.test(word)) return false;
    const before = text.slice(0, matchIndex).trimEnd();
    if (!before) return false; // Start of block
    const lastChar = before[before.length - 1];
    // After sentence-ending punctuation or opening quotes/brackets, capitalization is normal
    if (/[.!?。！？;；:\n"“'(（\[]/.test(lastChar)) return false;
    return true;
  }

  function extractSentenceAroundOffset(text, start, end) {
    let s = start;
    while (s > 0 && !isSentenceBreak(text, s - 1)) s--;
    let e = end;
    while (e < text.length) {
      if (isSentenceBreak(text, e)) {
        if (text[e] !== "\n") e++;
        break;
      }
      e++;
    }
    const out = text.slice(s, e).replace(/\s+/g, " ").trim();
    if (out.length > 320) return out.slice(0, 320) + "…";
    return out;
  }

  function collectPageCandidateWords() {
    const candidates = new Map(); // lower -> { word, context }
    const displayCache = new WeakMap();
    const wordRe = /\b[A-Za-z]{3,20}\b/g;

    for (const run of textRuns(document.body, displayCache)) {
      const firstParent = run.parts[0]?.node?.parentElement;
      if (firstParent?.closest?.(AUTO_EXCLUDED_SELECTOR)) continue;
      wordRe.lastIndex = 0;
      let m;
      while ((m = wordRe.exec(run.text)) !== null) {
        const raw = m[0];
        // Skip ALL CAPS acronyms and camelCase/PascalCase code identifiers
        if (raw === raw.toUpperCase()) continue;
        if (/[a-z][A-Z]/.test(raw)) continue;
        if (isMidSentenceCapitalized(run.text, m.index, raw)) continue;
        const lower = raw.toLowerCase();
        if (wordsByText.has(lower)) continue;
        if (!candidates.has(lower)) {
          const ctx = extractSentenceAroundOffset(run.text, m.index, m.index + raw.length);
          candidates.set(lower, { word: raw, context: ctx.toLowerCase() === lower ? "" : ctx });
          if (candidates.size >= 3000) return [...candidates.values()];
        }
      }
    }
    return [...candidates.values()];
  }

  async function runAutoRecommendScan() {
    if (teardownIfInvalidated() || !isHighlightingActive() || !_settings.autoRecommendEnabled || !document.body) {
      return;
    }
    const seq = ++_autoScanSeq;
    const candidates = collectPageCandidateWords();
    if (!candidates.length) {
      unwrapAllAutoMarks();
      return;
    }

    const res = await chrome.runtime.sendMessage({
      type: "ANALYZE_PAGE_WORDS",
      pageUrl: location.href,
      pageTitle: document.title || "",
      words: candidates
    });
    if (seq !== _autoScanSeq || !res?.ok || !res.enabled) return;

    const recs = Array.isArray(res.recommendations) ? res.recommendations : [];
    const recBySurface = new Map();
    const activeLemmas = new Set();
    for (const r of recs) {
      activeLemmas.add(r.lemma);
      for (const sf of r.surfaceForms || [r.word.toLowerCase()]) {
        recBySurface.set(sf.toLowerCase(), r);
      }
    }

    // Remove stale auto-marks no longer recommended (e.g. collected/known/ignored or threshold raised)
    observer.disconnect();
    const alreadyMarkedLemmas = new Set();
    try {
      for (const span of document.querySelectorAll(AUTO_MARK_SELECTOR)) {
        const lem = span.dataset.wcLemma;
        if (!activeLemmas.has(lem)) {
          if (_hoveredEl === span) hideTooltipImmediate();
          unwrapMark(span);
        } else {
          const rec = recs.find((x) => x.lemma === lem);
          if (rec) span.dataset.wcPageCount = String(rec.pageCount || 1);
          alreadyMarkedLemmas.add(lem);
        }
      }

      if (!recBySurface.size) return;

      const patterns = [...recBySurface.keys()]
        .sort((a, b) => b.length - a.length)
        .map((w) => `(?<![\\p{L}\\p{N}_])${escapePattern(w)}(?![\\p{L}\\p{N}_])`);
      const autoRe = new RegExp(patterns.join("|"), "giu");
      const displayCache = new WeakMap();

      for (const run of textRuns(document.body, displayCache)) {
        const firstParent = run.parts[0]?.node?.parentElement;
        if (firstParent?.closest?.(AUTO_EXCLUDED_SELECTOR)) continue;
        const matches = [...run.text.matchAll(autoRe)];
        // Collect first unseen lemma matches in this run, apply from right to left
        const toWrap = [];
        for (const m of matches) {
          const raw = m[0];
          if (raw === raw.toUpperCase() || /[a-z][A-Z]/.test(raw)) continue;
          if (isMidSentenceCapitalized(run.text, m.index, raw)) continue;
          const rec = recBySurface.get(raw.toLowerCase());
          if (!rec || alreadyMarkedLemmas.has(rec.lemma)) continue;
          alreadyMarkedLemmas.add(rec.lemma);
          toWrap.push({ match: m, rec });
        }
        for (let i = toWrap.length - 1; i >= 0; i--) {
          const { match, rec } = toWrap[i];
          const start = match.index;
          const end = start + match[0].length;
          const first = run.parts.find((p) => p.end > start);
          const last = run.parts.find((p) => p.end >= end);
          if (!first?.node.isConnected || !last?.node.isConnected) continue;
          try {
            const r = document.createRange();
            r.setStart(first.node, start - first.start);
            r.setEnd(last.node, end - last.start);
            if (r.toString() !== match[0]) continue;
            const segs = collectTextSegments(r);
            const ctx = extractSentenceAroundOffset(run.text, start, end);
            for (let j = segs.length - 1; j >= 0; j--) {
              const seg = segs[j];
              const sr = document.createRange();
              sr.setStart(seg.node, seg.start);
              sr.setEnd(seg.node, seg.end);
              const span = document.createElement("span");
              span.className = "wc-auto-mark";
              span.dataset.wcLemma = rec.lemma;
              span.dataset.wcWord = match[0];
              span.dataset.wcPageCount = String(rec.pageCount || 1);
              span.dataset.wcRank = String(rec.rank || 0);
              span.dataset.wcContext = ctx.toLowerCase() === match[0].toLowerCase() ? "" : ctx;
              span.appendChild(sr.extractContents());
              sr.insertNode(span);
            }
          } catch {
            // ignore detached node race
          }
        }
      }
    } finally {
      if (isContextValid()) observer.observe(document.documentElement, observeOptions);
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.wcEntriesRevision || changes.wcSettings) {
      requestRefresh();
    }
    if (changes.wcEncountersRevision) {
      scheduleAutoRecommendScan();
    }
  });
  window.addEventListener("pageshow", () => requestRefresh());
  window.addEventListener("popstate", () => requestRefresh());
  window.addEventListener("hashchange", () => requestRefresh());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") requestRefresh();
  });
  observer.observe(document.documentElement, observeOptions);
  requestRefresh({ force: true });
})();
