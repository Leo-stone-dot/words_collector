const $ = (id) => document.getElementById(id);

let offset = 0;
let totalCount = 0;
const limit = 50;
let lastQueryKey = "";
let searchTimer = 0;
let loadSeq = 0;
let _retranslateRunning = false;
let _externalRefreshTimer = 0;
let _modelPollTimer = 0;

// Active rendered items map by `${kind}:${id}`
const loadedItems = new Map();
const selectedKeys = new Set();

function itemKey(kind, id) {
  return `${kind}:${id}`;
}

async function sendMessage(msg) {
  return await chrome.runtime.sendMessage(msg);
}

function formatTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "未知时间";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(
    d.getHours()
  ).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function safeIsoTime(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

function kindLabel(kind) {
  if (kind === "word") return "单词";
  if (kind === "sentence") return "句子";
  return kind;
}

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttr(s) {
  return escapeHtml(s).replaceAll("`", "&#096;");
}

async function speakText(text, audioUrl = "") {
  const trimmed = String(text || "").trim();
  const cleanAudio = String(audioUrl || "").trim();
  if (cleanAudio.startsWith("https://")) {
    try {
      const res = await sendMessage({ type: "PLAY_AUDIO", url: cleanAudio });
      if (res?.ok) return;
    } catch {
      // Fallback to Web Speech API
    }
  }
  if (!trimmed || typeof window.speechSynthesis === "undefined") {
    setStatus("当前浏览器不支持语音朗读");
    return;
  }
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(trimmed);
    utter.lang = /[\u4e00-\u9fff]/.test(trimmed) ? "zh-CN" : "en-US";
    utter.rate = 0.96;
    window.speechSynthesis.speak(utter);
  } catch {
    setStatus("无法启动语音朗读");
  }
}

function formatHighlightedHtml(sentence, targetWord) {
  const text = String(sentence || "");
  const target = String(targetWord || "").trim();
  if (!text) return "";
  if (!target) return escapeHtml(text);
  try {
    const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    const isAsciiWord = /^[a-zA-Z0-9_-]+$/.test(target);
    const patternStr = isAsciiWord
      ? `(?<![\\p{L}\\p{N}_])${escapedTarget}(?![\\p{L}\\p{N}_])`
      : escapedTarget;
    const re = new RegExp(patternStr, "giu");
    let out = "";
    let lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match.index > lastIndex) {
        out += escapeHtml(text.slice(lastIndex, match.index));
      }
      out += `<mark class="ctx-hl">${escapeHtml(match[0])}</mark>`;
      lastIndex = match.index + match[0].length;
      if (match[0].length === 0) break;
    }
    if (lastIndex < text.length) out += escapeHtml(text.slice(lastIndex));
    return out;
  } catch {
    return escapeHtml(text);
  }
}

function renderRichDetailsHtml(details, { compact = false } = {}) {
  if (!details || typeof details !== "object") return "";
  const blocks = [];

  if (Array.isArray(details.senses) && details.senses.length) {
    const rows = details.senses
      .slice(0, compact ? 3 : 4)
      .map((s) => {
        const pos = s.pos ? `<span class="entry-pos">${escapeHtml(s.pos)}</span>` : "";
        const zh = s.zh ? `<span class="entry-sense-zh">${escapeHtml(s.zh)}</span>` : "";
        const en = s.en ? `<span class="entry-sense-en">${s.zh ? " — " : ""}${escapeHtml(s.en)}</span>` : "";
        return `<div class="entry-sense-row">${pos}<span class="entry-sense-body">${zh}${en}</span></div>`;
      })
      .join("");
    blocks.push(`<div class="entry-senses">${rows}</div>`);
  }

  const metaItems = [];
  if (Array.isArray(details.collocations) && details.collocations.length) {
    metaItems.push(
      `<div class="entry-meta-row"><span class="entry-chip">搭配</span><span>${escapeHtml(details.collocations.join(" · "))}</span></div>`
    );
  }
  if (Array.isArray(details.synonyms) && details.synonyms.length) {
    metaItems.push(
      `<div class="entry-meta-row"><span class="entry-chip">近义</span><span>${escapeHtml(details.synonyms.join(", "))}</span></div>`
    );
  }
  if (details.forms) {
    metaItems.push(
      `<div class="entry-meta-row"><span class="entry-chip">词形</span><span>${escapeHtml(details.forms)}</span></div>`
    );
  }
  if (!compact && details.example) {
    metaItems.push(
      `<div class="entry-meta-row"><span class="entry-chip">例句</span><span>${escapeHtml(details.example)}</span></div>`
    );
  }
  if (metaItems.length) {
    blocks.push(`<div class="entry-meta-list">${metaItems.join("")}</div>`);
  }

  return blocks.join("");
}

function sourceParts(item) {
  const url = String(item.pageUrl || "");
  if (!url) return { title: "手动添加 / 未知来源", host: "", url: "" };
  try {
    const parsed = new URL(url);
    const safeUrl = parsed.protocol === "http:" || parsed.protocol === "https:" ? url : "";
    return {
      title: String(item.pageTitle || parsed.hostname || url),
      host: parsed.hostname || parsed.protocol.replace(":", ""),
      url: safeUrl
    };
  } catch {
    return { title: String(item.pageTitle || url), host: url, url: "" };
  }
}

function setStatus(text) {
  $("status").textContent = text || "";
}

// ---- Selection & Batch UI ----

function updateBatchBar() {
  const count = selectedKeys.size;
  const bar = $("batchBar");
  bar.hidden = count === 0;
  $("batchCount").textContent = `已选 ${count} 条`;

  const checkboxes = $("rows").querySelectorAll('input[data-select]');
  const allChecked = checkboxes.length > 0 && [...checkboxes].every((cb) => cb.checked);
  const someChecked = [...checkboxes].some((cb) => cb.checked);
  const selectAll = $("selectAll");
  selectAll.checked = allChecked;
  selectAll.indeterminate = !allChecked && someChecked;
}

function clearSelection() {
  selectedKeys.clear();
  for (const cb of $("rows").querySelectorAll('input[data-select]')) {
    cb.checked = false;
  }
  updateBatchBar();
}

// ---- Row rendering ----

function buildRowInnerHtml(item) {
  const key = itemKey(item.kind, item.id);
  const checkedAttr = selectedKeys.has(key) ? " checked" : "";
  const source = sourceParts(item);
  const translation = String(item.translation || "").trim();
  const note = String(item.note || "").trim();
  const context = String(item.context || "").trim();
  const details = item.details || null;

  const phoneticHtml = details?.phonetic
    ? `<div class="entry-phonetic">${escapeHtml(details.phonetic)}</div>`
    : "";
  const ctxMeaningHtml = details?.contextMeaning
    ? `<div class="entry-ctx-meaning"><span class="entry-ctx-badge">语境义</span>${escapeHtml(details.contextMeaning)}</div>`
    : "";
  const translationContent = translation
    ? `<div class="translation-text">${escapeHtml(translation)}</div>`
    : '<span class="translation-empty">待翻译</span>';
  const richDetailsHtml = renderRichDetailsHtml(details, { compact: true });
  const contextHtml = context
    ? `<div class="entry-context"><span class="entry-context-label">原句</span>${formatHighlightedHtml(context, item.text)}</div>`
    : "";
  const noteContent = note ? `<div class="entry-note">${escapeHtml(note)}</div>` : "";
  const sourceContent = source.url
    ? `<a class="source-link" href="${escapeAttr(source.url)}" target="_blank" rel="noreferrer">
        <span class="source-title">${escapeHtml(source.title)}</span>
        <span class="source-host">${escapeHtml(source.host)}</span>
      </a>`
    : `<span class="source-title muted">${escapeHtml(source.title)}</span>`;
  const isoTime = safeIsoTime(item.createdAt);
  const timeAttr = isoTime ? ` datetime="${escapeAttr(isoTime)}"` : "";
  const reviewText = item.reviewCount > 0 ? " · " + item.reviewCount + " 次复习" : "";
  const learningBadge = item.kind === "word" && (item.learningStatus !== "learning" || item.reviewCount > 0)
    ? '<span class="learning-badge learning-' + item.learningStatus + '" title="连续认识 ' + (item.knownStreak || 0) + ' 次">' +
      (item.learningStatus === "known" ? "已掌握 · 暂停标记" : item.learningStatus === "familiar" ? "已熟悉 · 弱化提示" : "学习中") +
      reviewText + "</span>"
    : "";
  const learningAction = item.kind !== "word"
    ? ""
    : item.learningStatus === "known"
      ? '<button class="row-btn" data-action="reset-learning" data-key="' + escapeAttr(key) + '" title="恢复常规网页提示">恢复提示</button>'
      : item.learningStatus === "familiar"
        ? '<button class="row-btn" data-action="master" data-key="' + escapeAttr(key) + '" title="已掌握并暂停网页标记">掌握</button>'
        : '<button class="row-btn" data-action="familiarize" data-key="' + escapeAttr(key) + '" title="标记为熟悉并减弱网页提示">标熟</button>';

  return `
    <td class="cell-check">
      <input class="checkbox" type="checkbox" data-select="${escapeAttr(key)}" aria-label="选择 ${escapeAttr(item.text)}"${checkedAttr} />
    </td>
    <td class="cell-kind" data-label="类型"><span class="tag ${escapeAttr(item.kind)}">${escapeHtml(kindLabel(item.kind))}</span></td>
    <td class="cell-text" data-label="原文">
      ${learningBadge}
      <div class="entry-text-row">
        <div class="entry-text-wrap">
          <div class="entry-text">${escapeHtml(item.text)}</div>
          ${phoneticHtml}
        </div>
        <button class="row-icon-btn" data-action="speak" data-key="${escapeAttr(key)}" type="button" title="朗读" aria-label="朗读 ${escapeAttr(item.text)}">🔊</button>
      </div>
    </td>
    <td class="cell-translation" data-label="翻译与笔记">
      ${ctxMeaningHtml}
      ${translationContent}
      ${richDetailsHtml}
      ${contextHtml}
      ${noteContent}
      <div class="provider">${escapeHtml(item.provider || "")}</div>
    </td>
    <td class="cell-source" data-label="来源">${sourceContent}</td>
    <td class="cell-time" data-label="收藏时间"><time${timeAttr}>${escapeHtml(formatTime(item.createdAt))}</time></td>
    <td class="cell-actions" data-label="操作">
      <div class="row-actions">
        ${learningAction}
        <button class="row-btn" data-action="edit" data-key="${escapeAttr(key)}" type="button" title="编辑释义与笔记">编辑</button>
        <button class="row-btn" data-action="retranslate" data-key="${escapeAttr(key)}" type="button" title="用本地 AI 重新翻译">重译</button>
        <button class="row-btn" data-action="copy" data-key="${escapeAttr(key)}" type="button" title="复制原文与翻译">复制</button>
        <button class="row-btn danger" data-action="delete" data-key="${escapeAttr(key)}" type="button" aria-label="删除 ${escapeAttr(item.text)}">删除</button>
      </div>
    </td>
  `;
}

function renderRow(item) {
  const tr = document.createElement("tr");
  tr.dataset.key = itemKey(item.kind, item.id);
  tr.innerHTML = buildRowInnerHtml(item);
  return tr;
}

function updateMetaAndEmptyState() {
  $("meta").textContent = `共 ${totalCount} 条，已显示 ${offset} 条`;
  document.querySelector(".hero").classList.toggle("hero--loaded", totalCount > 0);
  const isEmpty = totalCount === 0;
  $("entriesTable").hidden = isEmpty;
  $("emptyState").hidden = !isEmpty;
  if (isEmpty) {
    const hasFilter =
      Boolean($("q").value.trim()) ||
      $("kind").value !== "all" ||
      $("translationFilter").value !== "all";
    $("emptyTitle").textContent = hasFilter ? "没有找到匹配内容" : "还没有收藏内容";
    $("emptyDescription").textContent = hasFilter
      ? "试试更短的关键词，或切换筛选条件。"
      : "在网页中选中文本并点击快捷浮条、右键菜单或按 Alt+W / Alt+S，即可开始建立词库。";
  }
  $("loadMore").disabled = offset >= totalCount;
  $("loadMore").hidden = isEmpty || offset >= totalCount;
  updateBatchBar();
}

function currentQueryKey() {
  return JSON.stringify({
    q: $("q").value.trim(),
    kind: $("kind").value,
    translationFilter: $("translationFilter").value,
    sort: $("sort").value
  });
}

async function load({ reset }) {
  const seq = ++loadSeq;
  const q = $("q").value.trim();
  const kind = $("kind").value;
  const translationFilter = $("translationFilter").value;
  const sort = $("sort").value;
  const queryKey = currentQueryKey();

  if (reset || queryKey !== lastQueryKey) {
    offset = 0;
    loadedItems.clear();
    selectedKeys.clear();
    $("rows").innerHTML = "";
    lastQueryKey = queryKey;
  }

  $("loadMore").disabled = true;
  $("emptyState").hidden = true;
  setStatus("加载中…");
  const res = await sendMessage({
    type: "LIST_ENTRIES",
    kind,
    q,
    offset,
    limit,
    sort,
    translationFilter
  });
  if (seq !== loadSeq) return;
  if (!res?.ok) {
    setStatus(res?.error || "加载失败");
    $("loadMore").disabled = false;
    return;
  }

  const { items, total } = res;
  totalCount = total;
  const fragment = document.createDocumentFragment();
  for (const it of items) {
    loadedItems.set(itemKey(it.kind, it.id), it);
    fragment.appendChild(renderRow(it));
  }
  $("rows").appendChild(fragment);
  offset += items.length;
  setStatus("");
  updateMetaAndEmptyState();
}

// ---- Inline Model Readiness Banner ----

function stopModelPolling() {
  if (_modelPollTimer) {
    clearInterval(_modelPollTimer);
    _modelPollTimer = 0;
  }
}

async function refreshModelBanner() {
  const banner = $("modelBanner");
  const titleEl = $("modelBannerTitle");
  const textEl = $("modelBannerText");
  const progEl = $("modelBannerProgress");
  const actionBtn = $("modelBannerAction");

  let res;
  try {
    res = await sendMessage({ type: "TRANSLATOR_STATUS" });
  } catch (e) {
    res = { status: "error", error: String(e?.message || e) };
  }
  const st = res?.status || "unsupported";
  if (st === "ready") {
    banner.hidden = true;
    stopModelPolling();
    return;
  }

  banner.hidden = false;
  if (st === "loading") {
    const pct = Math.round((res?.progress?.progress || 0) * 100);
    titleEl.textContent = "正在准备本地翻译模型";
    textEl.textContent = res?.progress?.text || `加载进度 ${pct}%`;
    progEl.hidden = false;
    progEl.value = pct;
    actionBtn.hidden = true;
    if (!_modelPollTimer) {
      _modelPollTimer = setInterval(() => {
        refreshModelBanner().catch(() => {});
      }, 1000);
    }
  } else if (st === "unsupported") {
    stopModelPolling();
    titleEl.textContent = "浏览器不支持本地 AI 翻译";
    textEl.textContent = res?.error || "此浏览器不支持 WebGPU，但你仍可手动编辑与管理词库。";
    progEl.hidden = true;
    actionBtn.hidden = true;
  } else if (st === "error") {
    stopModelPolling();
    titleEl.textContent = "本地翻译模型出错";
    textEl.textContent = res?.error || "未知错误，请重试。";
    progEl.hidden = true;
    actionBtn.hidden = false;
    actionBtn.disabled = false;
    actionBtn.textContent = "重新尝试";
  } else {
    stopModelPolling();
    titleEl.textContent = st === "needs-download" ? "本地翻译模型尚未下载" : "本地翻译模型尚未加载";
    textEl.textContent =
      st === "needs-download"
        ? "首次使用需下载约 1GB Qwen 1.5B 模型，之后可完全离线翻译。"
        : "模型已缓存在本机，点击即可加载启用自动翻译。";
    progEl.hidden = true;
    actionBtn.hidden = false;
    actionBtn.disabled = false;
    actionBtn.textContent = st === "needs-download" ? "下载并初始化模型" : "加载翻译模型";
  }
}

$("modelBannerAction").addEventListener("click", async () => {
  $("modelBannerAction").disabled = true;
  $("modelBannerText").textContent = "正在启动翻译模型…";
  try {
    await sendMessage({ type: "TRANSLATOR_INIT" });
    await refreshModelBanner();
  } catch (e) {
    setStatus(String(e?.message || e));
    $("modelBannerAction").disabled = false;
  }
});

// ---- Undo Delete Toast ----

let _lastDeleted = null;
let _undoTimer = 0;

function hideUndoToast() {
  window.clearTimeout(_undoTimer);
  _lastDeleted = null;
  $("undoToast").hidden = true;
}

function showUndoToast(item) {
  window.clearTimeout(_undoTimer);
  _lastDeleted = item;
  const preview = item.text.length > 26 ? item.text.slice(0, 26) + "…" : item.text;
  $("undoText").textContent = `已删除「${preview}」`;
  $("undoToast").hidden = false;
  _undoTimer = window.setTimeout(hideUndoToast, 5500);
}

$("undoBtn").addEventListener("click", async () => {
  const item = _lastDeleted;
  hideUndoToast();
  if (!item) return;
  const res = await sendMessage({
    type: "ADD_ENTRY",
    kind: item.kind,
    text: item.text,
    translation: item.translation || "",
    provider: item.provider || "",
    note: item.note || "",
    context: item.context || "",
    details: item.details || null,
    pageUrl: item.pageUrl || "",
    pageTitle: item.pageTitle || "",
    startXPath: item.startXPath,
    startOffset: item.startOffset,
    endXPath: item.endXPath,
    endOffset: item.endOffset
  });
  if (res?.ok) {
    setStatus("已撤销删除。");
    await load({ reset: true });
  } else {
    setStatus(res?.error || "撤销失败");
  }
});

// ---- Custom Confirm Dialog ----

function askConfirm(title, message, okText = "确定删除") {
  return new Promise((resolve) => {
    const dlg = $("confirmDialog");
    $("confirmTitle").textContent = title;
    $("confirmMessage").textContent = message;
    $("confirmOk").textContent = okText;

    const cleanup = (val) => {
      dlg.removeEventListener("cancel", onCancel);
      $("confirmClose").removeEventListener("click", onCancel);
      $("confirmCancel").removeEventListener("click", onCancel);
      $("confirmOk").removeEventListener("click", onOk);
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onCancel = (e) => {
      e?.preventDefault?.();
      cleanup(false);
    };
    const onOk = () => cleanup(true);

    dlg.addEventListener("cancel", onCancel);
    $("confirmClose").addEventListener("click", onCancel);
    $("confirmCancel").addEventListener("click", onCancel);
    $("confirmOk").addEventListener("click", onOk);
    dlg.showModal();
  });
}

// ---- Add / Edit Dialog ----

let _editingItem = null;

function syncContextFieldVisibility(kind) {
  $("entryContextField").hidden = kind !== "word";
}

function openEntryDialog(item = null) {
  _editingItem = item;
  const dlg = $("entryDialog");
  const effectiveKind = item?.kind || ($("kind").value === "sentence" ? "sentence" : "word");
  $("entryDialogTitle").textContent = item ? "编辑条目" : "手动添加条目";
  $("entryKindField").hidden = Boolean(item);
  $("entryKind").value = effectiveKind;
  $("entryText").value = item?.text || "";
  $("entryTranslation").value = item?.translation || "";
  $("entryContext").value = item?.context || "";
  $("entryNote").value = item?.note || "";
  syncContextFieldVisibility(effectiveKind);
  dlg.showModal();
  $("entryText").focus();
}

$("entryKind").addEventListener("change", (e) => {
  syncContextFieldVisibility(e.target.value);
});
$("entryDialogClose").addEventListener("click", () => $("entryDialog").close());
$("entryCancel").addEventListener("click", () => $("entryDialog").close());

$("entryForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("entryText").value.trim();
  const translation = $("entryTranslation").value.trim();
  const context = $("entryContext").value.trim();
  const note = $("entryNote").value.trim();
  if (!text) return;

  $("entrySave").disabled = true;
  try {
    if (_editingItem) {
      const provider =
        translation && translation !== (_editingItem.translation || "").trim()
          ? "手动编辑"
          : _editingItem.provider || "";
      const nextContext = _editingItem.kind === "word" ? context : "";
      const res = await sendMessage({
        type: "UPDATE_ENTRY",
        kind: _editingItem.kind,
        id: _editingItem.id,
        text,
        translation,
        provider,
        context: nextContext,
        note
      });
      if (!res?.ok) throw new Error(res?.error || "保存失败");
      const updated = { ..._editingItem, text, translation, provider, context: nextContext, note };
      const key = itemKey(updated.kind, updated.id);
      loadedItems.set(key, updated);
      const tr = $("rows").querySelector(`tr[data-key="${CSS.escape(key)}"]`);
      if (tr) tr.innerHTML = buildRowInnerHtml(updated);
      setStatus("已保存修改。");
    } else {
      const kind = $("entryKind").value === "sentence" ? "sentence" : "word";
      const nextContext = kind === "word" ? context : "";
      const res = await sendMessage({
        type: "ADD_ENTRY",
        kind,
        text,
        translation,
        provider: translation ? "手动添加" : "",
        context: nextContext,
        note,
        pageUrl: "",
        pageTitle: ""
      });
      if (!res?.ok) throw new Error(res?.error || "添加失败");
      const created = res.item;
      if (!translation && created?.id && window.WCTranslator?.translateEntry) {
        // 如果留空翻译且模型就绪，自动补全翻译与词典释义
        window.WCTranslator.translateEntry({ kind, id: created.id, text, context: nextContext }).catch(() => {});
      }
      setStatus(created?.duplicated ? "词库中已存在相同条目。" : "已添加到词库。");
      await load({ reset: true });
    }
    $("entryDialog").close();
  } catch (err) {
    setStatus(String(err?.message || err));
  } finally {
    $("entrySave").disabled = false;
  }
});

// ---- Table Events ----

$("selectAll").addEventListener("change", (e) => {
  const checked = e.target.checked;
  for (const cb of $("rows").querySelectorAll('input[data-select]')) {
    cb.checked = checked;
    const key = cb.dataset.select;
    if (checked) selectedKeys.add(key);
    else selectedKeys.delete(key);
  }
  updateBatchBar();
});

$("rows").addEventListener("change", (e) => {
  const cb = e.target?.closest?.('input[data-select]');
  if (!cb) return;
  const key = cb.dataset.select;
  if (cb.checked) selectedKeys.add(key);
  else selectedKeys.delete(key);
  updateBatchBar();
});

$("rows").addEventListener("click", async (e) => {
  const btn = e.target?.closest?.("button[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;
  const key = btn.dataset.key;
  const item = loadedItems.get(key);
  if (!item) return;

  if (action === "speak") {
    speakText(item.text, item.details?.audioUrl || "");
    return;
  }

  if (action === "copy") {
    const copyStr = item.translation ? `${item.text}\n${item.translation}` : item.text;
    try {
      await navigator.clipboard.writeText(copyStr);
      const prev = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1200);
    } catch {
      setStatus("复制失败");
    }
    return;
  }

  if (action === "edit") {
    openEntryDialog(item);
    return;
  }

  if (action === "familiarize" || action === "master" || action === "reset-learning") {
    const status = action === "familiarize" ? "familiar" : action === "master" ? "known" : "reset";
    btn.disabled = true;
    try {
      const res = await sendMessage({
        type: "SET_VOCAB_STATE",
        word: item.text,
        lemma: item.lemma || "",
        status
      });
      if (!res?.ok) throw new Error(res?.error || "更新学习状态失败");
      const updated = {
        ...item,
        learningStatus: res.learningStatus || "learning",
        masteryLevel: res.masteryLevel || 0,
        reviewCount: res.reviewCount || 0,
        knownStreak: res.knownStreak || 0,
        lastReviewedAt: res.lastReviewedAt || 0
      };
      loadedItems.set(key, updated);
      const tr = $("rows").querySelector(`tr[data-key="${CSS.escape(key)}"]`);
      if (tr) tr.innerHTML = buildRowInnerHtml(updated);
      setStatus(
        status === "known" ? "已标记为掌握，网页提示已暂停。" :
        status === "familiar" ? "已标记为熟悉，网页提示已减弱。" :
        "已恢复常规网页提示。"
      );
    } catch (error) {
      setStatus(String(error?.message || error));
    } finally {
      btn.disabled = false;
    }
    return;
  }

  if (action === "retranslate") {
    btn.disabled = true;
    const prevLabel = btn.textContent;
    btn.textContent = "翻译中…";
    try {
      const r = window.WCTranslator?.translateEntry
        ? await window.WCTranslator.translateEntry({
            kind: item.kind,
            id: item.id,
            text: item.text,
            context: item.context || ""
          })
        : { ok: false, provider: "内置翻译未加载", details: null };
      if (r?.ok && r.translation) {
        const updated = {
          ...item,
          translation: r.translation,
          provider: r.provider || "",
          details: r.details ?? item.details ?? null
        };
        loadedItems.set(key, updated);
        const tr = $("rows").querySelector(`tr[data-key="${CSS.escape(key)}"]`);
        if (tr) tr.innerHTML = buildRowInnerHtml(updated);
        setStatus("翻译已更新。");
      } else {
        if (r?.details) {
          const updated = { ...item, details: r.details };
          loadedItems.set(key, updated);
          const tr = $("rows").querySelector(`tr[data-key="${CSS.escape(key)}"]`);
          if (tr) tr.innerHTML = buildRowInnerHtml(updated);
        }
        setStatus(r?.provider || "翻译引擎尚未就绪，请先初始化模型。");
        await refreshModelBanner();
      }
    } finally {
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
    return;
  }

  if (action === "delete") {
    btn.disabled = true;
    const res = await sendMessage({ type: "DELETE_ENTRY", kind: item.kind, id: item.id });
    if (!res?.ok) {
      setStatus(res?.error || "删除失败");
      btn.disabled = false;
      return;
    }
    // Smooth in-place removal: preserves scroll position & loaded pages!
    const tr = $("rows").querySelector(`tr[data-key="${CSS.escape(key)}"]`);
    if (tr) tr.remove();
    loadedItems.delete(key);
    selectedKeys.delete(key);
    offset = Math.max(0, offset - 1);
    totalCount = Math.max(0, totalCount - 1);
    updateMetaAndEmptyState();
    showUndoToast(item);
  }
});

// ---- Batch Actions ----

$("batchClear").addEventListener("click", clearSelection);

$("batchDelete").addEventListener("click", async () => {
  const keys = [...selectedKeys];
  if (!keys.length) return;
  const ok = await askConfirm("批量删除", `确定要删除已选中的 ${keys.length} 条记录吗？此操作无法撤销。`);
  if (!ok) return;
  const items = keys
    .map((k) => loadedItems.get(k))
    .filter(Boolean)
    .map((x) => ({ kind: x.kind, id: x.id }));
  setStatus("正在批量删除…");
  const res = await sendMessage({ type: "BATCH_DELETE", items });
  if (!res?.ok) {
    setStatus(res?.error || "批量删除失败");
    return;
  }
  setStatus(`已删除 ${res.deleted || 0} 条记录。`);
  clearSelection();
  await load({ reset: true });
});

$("batchRetranslate").addEventListener("click", () => {
  const targets = [...selectedKeys].map((k) => loadedItems.get(k)).filter(Boolean);
  if (!targets.length) return;
  retranslateTargets(targets).catch((e) => {
    retranslateUI({ active: false });
    setStatus(String(e?.message || e));
  });
});

// ---- Filters & Controls ----

$("refresh").addEventListener("click", () => load({ reset: true }).catch((e) => setStatus(String(e?.message || e))));
$("loadMore").addEventListener("click", () => load({ reset: false }).catch((e) => setStatus(String(e?.message || e))));
$("q").addEventListener("input", () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => load({ reset: true }).catch((e) => setStatus(String(e?.message || e))), 220);
});
$("kind").addEventListener("change", () => load({ reset: true }).catch((e) => setStatus(String(e?.message || e))));
$("translationFilter").addEventListener("change", () =>
  load({ reset: true }).catch((e) => setStatus(String(e?.message || e)))
);
$("sort").addEventListener("change", () => load({ reset: true }).catch((e) => setStatus(String(e?.message || e))));
$("openAdd").addEventListener("click", () => openEntryDialog(null));

// ---- Export JSON / CSV & Import JSON ----

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$("export").addEventListener("click", async () => {
  setStatus("正在导出 JSON…");
  $("export").disabled = true;
  try {
    const res = await sendMessage({ type: "EXPORT_ALL" });
    if (!res?.ok) throw new Error(res?.error || "导出失败");
    const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: "application/json" });
    downloadBlob(blob, `words_collector_export_${new Date().toISOString().slice(0, 10)}.json`);
    setStatus("JSON 备份已开始下载。");
  } catch (e) {
    setStatus(String(e?.message || e));
  } finally {
    $("export").disabled = false;
  }
});

function csvCell(val) {
  const s = String(val ?? "");
  return `"${s.replaceAll('"', '""')}"`;
}

$("exportCsv").addEventListener("click", async () => {
  setStatus("正在导出 CSV…");
  $("exportCsv").disabled = true;
  try {
    const res = await sendMessage({ type: "EXPORT_ALL" });
    if (!res?.ok) throw new Error(res?.error || "导出失败");
    const all = [
      ...res.data.words.map((x) => ({ ...x, kind: "word" })),
      ...res.data.sentences.map((x) => ({ ...x, kind: "sentence" }))
    ].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    const header = ["类型", "原文", "音标", "翻译", "所在原句", "笔记", "来源标题", "来源链接", "收藏时间"];
    const lines = [header.map(csvCell).join(",")];
    for (const it of all) {
      lines.push(
        [
          kindLabel(it.kind),
          it.text,
          it.details?.phonetic || "",
          it.translation || "",
          it.context || "",
          it.note || "",
          it.pageTitle || "",
          it.pageUrl || "",
          formatTime(it.createdAt)
        ]
          .map(csvCell)
          .join(",")
      );
    }
    // UTF-8 BOM for seamless Excel & Anki import
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    downloadBlob(blob, `words_collector_${new Date().toISOString().slice(0, 10)}.csv`);
    setStatus("CSV 文件已开始下载（支持 Excel / Anki 导入）。");
  } catch (e) {
    setStatus(String(e?.message || e));
  } finally {
    $("exportCsv").disabled = false;
  }
});

$("importBtn").addEventListener("click", () => {
  $("importFile").value = "";
  $("importFile").click();
});

$("importFile").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  setStatus("正在导入 JSON…");
  try {
    const raw = await file.text();
    const parsed = JSON.parse(raw);
    const res = await sendMessage({ type: "IMPORT_ENTRIES", data: parsed });
    if (!res?.ok) throw new Error(res?.error || "导入失败");
    setStatus(
      `导入完成：新增 ${res.imported || 0} 条，跳过重复 ${res.skipped || 0} 条${
        res.invalid ? `，忽略无效 ${res.invalid} 条` : ""
      }。`
    );
    await load({ reset: true });
  } catch (err) {
    setStatus("导入失败：" + String(err?.message || err));
  }
});

// ---- Batch Retranslate ----

let _retranslateAbort = false;

function retranslateUI({ active, text, pct }) {
  const bar = $("retranslateBar");
  bar.hidden = !active;
  if (text != null) $("retranslateText").textContent = text;
  if (pct != null) {
    const value = Math.max(0, Math.min(100, Number(pct) || 0));
    $("retranslateProgress").value = value;
    $("retranslateProgress").textContent = `${value}%`;
  }
  $("retranslate").disabled = active;
  $("retranslateScope").disabled = active;
  $("batchRetranslate").disabled = active;
}

async function retranslateTargets(targets) {
  const st = window.WCTranslator ? await window.WCTranslator.status() : "unsupported";
  if (st !== "ready") {
    await refreshModelBanner();
    const msg =
      st === "unsupported"
        ? "翻译引擎不可用（此浏览器不支持 WebGPU）"
        : st === "needs-download"
          ? "翻译模型未下载，请点击上方横幅中的「下载并初始化模型」"
          : st === "needs-init"
            ? "翻译模型已缓存但未加载，请点击上方横幅中的「加载翻译模型」"
            : st === "loading"
              ? "翻译模型正在加载中，请稍后再试"
              : "翻译引擎未就绪，请先初始化模型后再试";
    setStatus(msg);
    return;
  }

  if (!targets.length) {
    setStatus("没有需要翻译的条目。");
    return;
  }

  _retranslateAbort = false;
  _retranslateRunning = true;
  retranslateUI({ active: true, text: `准备翻译 ${targets.length} 条…`, pct: 0 });

  let done = 0;
  let ok = 0;
  let failed = 0;
  try {
    for (const it of targets) {
      if (_retranslateAbort) break;
      const text = String(it.text || "").trim();
      let succeeded = false;
      if (text && text.length <= 2000) {
        try {
          const r = await sendMessage({
            type: "TRANSLATE_ENTRY",
            kind: it.kind,
            id: it.id,
            text,
            context: it.context || "",
            notify: false
          });
          if (r?.ok) succeeded = true;
        } catch {
          succeeded = false;
        }
      }
      if (succeeded) ok++;
      else failed++;
      done++;
      retranslateUI({
        active: true,
        text: `翻译中 ${done}/${targets.length}（成功 ${ok}，失败 ${failed}）`,
        pct: Math.round((done / targets.length) * 100)
      });
    }
    if (ok > 0) {
      await sendMessage({ type: "NOTIFY_ENTRIES_CHANGED" }).catch(() => {});
    }
  } finally {
    _retranslateRunning = false;
    retranslateUI({ active: false });
  }
  setStatus(
    _retranslateAbort
      ? `已停止。已更新 ${ok} 条，失败 ${failed} 条。`
      : `完成：更新 ${ok} 条，失败 ${failed} 条。`
  );
  await load({ reset: true });
}

async function retranslateAll() {
  const onlyMissing = $("retranslateScope").value !== "all";
  const res = await sendMessage({ type: "EXPORT_ALL" });
  if (!res?.ok) {
    setStatus(res?.error || "读取条目失败");
    return;
  }
  const all = [
    ...res.data.words.map((x) => ({ ...x, kind: "word" })),
    ...res.data.sentences.map((x) => ({ ...x, kind: "sentence" }))
  ];
  const targets = onlyMissing ? all.filter((x) => !String(x.translation || "").trim()) : all;
  if (!targets.length) {
    setStatus(onlyMissing ? "没有缺少翻译的条目。" : "没有可翻译的条目。");
    return;
  }
  await retranslateTargets(targets);
}

$("retranslate").addEventListener("click", () => {
  retranslateAll().catch((e) => {
    retranslateUI({ active: false });
    setStatus(String(e?.message || e));
  });
});

$("retranslateCancel").addEventListener("click", () => {
  _retranslateAbort = true;
});

// ---- Flashcard Study Mode ----

let _studyDeck = [];
let _studyIndex = 0;
let _studyRevealed = false;
let _studyReviewedCount = 0;

function renderStudyCard() {
  if (!_studyDeck.length) return;
  const item = _studyDeck[_studyIndex];
  const details = item.details || null;
  $("studyCounter").textContent = `${_studyIndex + 1} / ${_studyDeck.length}`;
  const tag = $("studyKindTag");
  tag.className = `tag ${item.kind}`;
  tag.textContent = kindLabel(item.kind);
  $("studyFront").textContent = item.text;

  const phoneticEl = $("studyPhonetic");
  phoneticEl.textContent = details?.phonetic || "";
  phoneticEl.hidden = !phoneticEl.textContent;

  const ctxEl = $("studyContext");
  if (item.context) {
    ctxEl.innerHTML = `<span class="entry-context-label">原句语境</span>${formatHighlightedHtml(item.context, item.text)}`;
    ctxEl.hidden = false;
  } else {
    ctxEl.innerHTML = "";
    ctxEl.hidden = true;
  }

  const ctxMeaningEl = $("studyCtxMeaning");
  if (details?.contextMeaning) {
    ctxMeaningEl.innerHTML = `<span class="entry-ctx-badge">语境义</span>${escapeHtml(details.contextMeaning)}`;
    ctxMeaningEl.hidden = false;
  } else {
    ctxMeaningEl.innerHTML = "";
    ctxMeaningEl.hidden = true;
  }

  $("studyTranslation").textContent = String(item.translation || "").trim() || "（暂无翻译）";

  const richEl = $("studyRichDetails");
  const richHtml = renderRichDetailsHtml(details, { compact: false });
  richEl.innerHTML = richHtml;
  richEl.hidden = !richHtml;

  const noteEl = $("studyNote");
  noteEl.textContent = String(item.note || "").trim();
  noteEl.hidden = !noteEl.textContent;
  const src = sourceParts(item);
  $("studySource").textContent = src.host ? `来源：${src.title} (${src.host})` : "";
  $("studyBack").hidden = !_studyRevealed;
  $("studyReveal").hidden = _studyRevealed;
  $("studyRating").hidden = !(_studyRevealed && item.kind === "word");
  for (const btn of document.querySelectorAll("[data-study-rating]")) btn.disabled = false;
  $("studyPrev").disabled = _studyIndex <= 0;
  $("studyNext").textContent = _studyIndex >= _studyDeck.length - 1 ? "完成复习" : "下一条 →";
}

function shuffleStudyDeck() {
  for (let i = _studyDeck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [_studyDeck[i], _studyDeck[j]] = [_studyDeck[j], _studyDeck[i]];
  }
  _studyIndex = 0;
  _studyRevealed = false;
  renderStudyCard();
}

async function openStudyMode() {
  const kind = $("kind").value;
  const res = await sendMessage({ type: "EXPORT_ALL" });
  if (!res?.ok) {
    setStatus(res?.error || "无法读取词库");
    return;
  }
  let deck = [];
  if (kind === "word") deck = res.data.words.map((x) => ({ ...x, kind: "word" }));
  else if (kind === "sentence") deck = res.data.sentences.map((x) => ({ ...x, kind: "sentence" }));
  else {
    deck = [
      ...res.data.words.map((x) => ({ ...x, kind: "word" })),
      ...res.data.sentences.map((x) => ({ ...x, kind: "sentence" }))
    ].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }
  if (!deck.length) {
    setStatus("当前词库为空，先收藏一些单词或句子再复习吧。");
    return;
  }
  _studyDeck = deck;
  _studyIndex = 0;
  _studyRevealed = false;
  _studyReviewedCount = 0;
  renderStudyCard();
  $("studyDialog").showModal();
  $("studyStage").focus();
}

$("openStudy").addEventListener("click", () => openStudyMode().catch((e) => setStatus(String(e?.message || e))));
$("studyClose").addEventListener("click", () => $("studyDialog").close());
$("studyShuffle").addEventListener("click", shuffleStudyDeck);
$("studySpeak").addEventListener("click", () => {
  const item = _studyDeck[_studyIndex];
  if (item) speakText(item.text, item.details?.audioUrl || "");
});
$("studyReveal").addEventListener("click", () => {
  _studyRevealed = true;
  renderStudyCard();
});
$("studyPrev").addEventListener("click", () => {
  if (_studyIndex > 0) {
    _studyIndex--;
    _studyRevealed = false;
    renderStudyCard();
  }
});
$("studyNext").addEventListener("click", () => {
  if (_studyIndex < _studyDeck.length - 1) {
    _studyIndex++;
    _studyRevealed = false;
    renderStudyCard();
  } else {
    $("studyDialog").close();
    setStatus(`已完成 ${_studyDeck.length} 条闪卡复习，记录 ${_studyReviewedCount} 次学习反馈。`);
  }
});

$("studyRating").addEventListener("click", async (e) => {
  const btn = e.target?.closest?.("button[data-study-rating]");
  const item = _studyDeck[_studyIndex];
  if (!btn || !item || item.kind !== "word") return;
  const rating = btn.dataset.studyRating;
  for (const ratingBtn of document.querySelectorAll("[data-study-rating]")) ratingBtn.disabled = true;
  try {
    const res = await sendMessage({
      type: "REVIEW_WORD",
      word: item.text,
      lemma: item.lemma || "",
      rating
    });
    if (!res?.ok) throw new Error(res?.error || "记录复习结果失败");
    _studyReviewedCount++;
    if (_studyIndex < _studyDeck.length - 1) {
      _studyIndex++;
      _studyRevealed = false;
      renderStudyCard();
    } else {
      $("studyDialog").close();
      setStatus(`已完成复习，并记录 ${_studyReviewedCount} 次学习反馈。`);
    }
  } catch (error) {
    setStatus(String(error?.message || error));
    for (const ratingBtn of document.querySelectorAll("[data-study-rating]")) ratingBtn.disabled = false;
  }
});

$("studyDialog").addEventListener("keydown", (e) => {
  if (!$("studyDialog").open) return;
  if (e.key === " " || e.key === "Enter") {
    if (e.target.tagName === "BUTTON") return;
    e.preventDefault();
    _studyRevealed = !_studyRevealed;
    renderStudyCard();
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    $("studyNext").click();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    $("studyPrev").click();
  } else if (e.key === "s" || e.key === "S") {
    e.preventDefault();
    $("studySpeak").click();
  }
});

// ---- View Tabs (Library vs High-Frequency Encounters) ----

let _activeView = "library";
let _vocabSettings = null;
let _encountersCache = [];

function switchView(view) {
  _activeView = view === "encounters" ? "encounters" : "library";
  $("libraryView").hidden = _activeView !== "library";
  $("encountersView").hidden = _activeView !== "encounters";
  $("tabLibrary").classList.toggle("active", _activeView === "library");
  $("tabEncounters").classList.toggle("active", _activeView === "encounters");
  if ((location.hash || "").toLowerCase() === "#vocab-test") {
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  }
  if (_activeView === "encounters") {
    loadVocabProfileAndEncounters().catch((e) => setStatus(String(e?.message || e)));
  }
}

$("tabLibrary").addEventListener("click", () => switchView("library"));
$("tabEncounters").addEventListener("click", () => switchView("encounters"));

function renderVocabProfile(settings) {
  _vocabSettings = settings;
  if (!settings) return;
  if (settings.vocabSize > 0) {
    $("profileSummary").textContent = `估算词汇量约 ${settings.vocabSize.toLocaleString()} 词 · ${settings.vocabLevelLabel || ""}`;
    $("profileSub").textContent = settings.autoRecommendEnabled
      ? `智能生词推荐已开启：将自动虚线标记词频排名 > ${settings.recommendThreshold.toLocaleString()} 且在 ≥${settings.minEncounters} 个页面出现的生词。`
      : "智能生词推荐当前已关闭，可在弹窗中随时重新开启。";
  } else {
    $("profileSummary").textContent = "尚未评估词汇量";
    $("profileSub").textContent = "完成 30 秒词汇量快测，系统将在浏览英文网页时自动标记超纲词，并按遇见页数帮你筛选高价值生词。";
  }
  $("profileMinEncounters").value = String(settings.minEncounters || 1);
  $("profileThreshold").value = String(settings.recommendThreshold || 5000);
  $("profileThresholdVal").textContent = Number(settings.recommendThreshold || 5000).toLocaleString();
}

function renderEncounterList(items) {
  _encountersCache = items;
  const listEl = $("encounterList");
  const emptyEl = $("encounterEmpty");
  listEl.innerHTML = "";

  if (!items.length) {
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  const frag = document.createDocumentFragment();
  for (const it of items) {
    const row = document.createElement("div");
    row.className = "encounter-item";
    row.dataset.lemma = it.lemma;
    const hotClass = (it.pageCount || 1) >= 3 ? " encounter-badge-hot" : "";
    const ctxHtml = it.sampleContext
      ? `<div class="encounter-ctx">${formatHighlightedHtml(it.sampleContext, it.sampleWord || it.lemma)}</div>`
      : "";
    const srcTitle = it.lastPageTitle ? `<span class="encounter-src">最近见于：${escapeHtml(it.lastPageTitle)}</span>` : "";
    row.innerHTML = `
      <div class="encounter-main">
        <div class="encounter-head">
          <strong class="encounter-word">${escapeHtml(it.sampleWord || it.lemma)}</strong>
          <span class="encounter-badge${hotClass}">已在 ${it.pageCount || 1} 个页面遇见</span>
          <span class="encounter-rank">难度 #${Number(it.rank || 0).toLocaleString()}</span>
          <button class="row-icon-btn" data-enc-action="speak" data-lemma="${escapeAttr(it.lemma)}" type="button" title="朗读">🔊</button>
        </div>
        ${ctxHtml}
        ${srcTitle}
      </div>
      <div class="encounter-actions">
        <button class="btn accent" data-enc-action="collect" data-lemma="${escapeAttr(it.lemma)}" type="button">+ 收藏</button>
        <button class="btn ghost" data-enc-action="known" data-lemma="${escapeAttr(it.lemma)}" type="button">✓ 已掌握</button>
        <button class="btn ghost" data-enc-action="ignore" data-lemma="${escapeAttr(it.lemma)}" type="button">✕ 忽略</button>
      </div>
    `;
    frag.appendChild(row);
  }
  listEl.appendChild(frag);
}

async function loadVocabProfileAndEncounters() {
  const minPages = Number($("encounterMinFilter").value || 1);
  const [settingsRes, encRes] = await Promise.all([
    sendMessage({ type: "GET_SETTINGS" }),
    sendMessage({ type: "LIST_ENCOUNTERS", limit: 100, minPages })
  ]);
  if (settingsRes?.ok) renderVocabProfile(settingsRes.settings);
  if (encRes?.ok) {
    renderEncounterList(encRes.items || []);
    const badge = $("encounterTabCount");
    badge.textContent = String(encRes.total || 0);
    badge.hidden = !(encRes.total > 0);
  }
}

$("encounterMinFilter").addEventListener("change", () => {
  loadVocabProfileAndEncounters().catch((e) => setStatus(String(e?.message || e)));
});

function encounterRectInfo(el) {
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  return {
    x: Math.round(rect.x), y: Math.round(rect.y),
    width: Math.round(rect.width), height: Math.round(rect.height),
    display: style.display, visibility: style.visibility, opacity: style.opacity
  };
}

function getEncounterUiDiagnostics() {
  const rows = [...document.querySelectorAll("#encounterList .encounter-item")];
  return {
    url: location.href.replace(/#.*$/, ""),
    viewport: { width: innerWidth, height: innerHeight },
    activeView: _activeView,
    minPagesFilter: $("encounterMinFilter").value,
    listHidden: $("encountersView").hidden,
    emptyHidden: $("encounterEmpty").hidden,
    rowCount: rows.length,
    rowsWithoutActions: rows.filter((row) => !row.querySelector(".encounter-actions")).length,
    listRect: encounterRectInfo($("encounterList")),
    rows: rows.slice(0, 100).map((row) => ({
      lemma: row.dataset.lemma || "",
      row: encounterRectInfo(row),
      actions: encounterRectInfo(row.querySelector(".encounter-actions")),
      buttonCount: row.querySelectorAll("button[data-enc-action]").length,
      buttons: [...row.querySelectorAll("button[data-enc-action]")].map((btn) => ({
        action: btn.dataset.encAction,
        hidden: btn.hidden,
        rect: encounterRectInfo(btn)
      }))
    }))
  };
}

async function getEncounterDebugPayload() {
  const res = await sendMessage({ type: "GET_ENCOUNTER_DIAGNOSTICS" });
  if (!res?.ok) throw new Error(res?.error || "读取诊断数据失败");
  return { ...res, ui: getEncounterUiDiagnostics() };
}

async function getDebugSnapshotPayload() {
  const res = await sendMessage({ type: "GET_DEBUG_SNAPSHOT" });
  if (!res?.ok) throw new Error(res?.error || "读取运行快照失败");
  return { ...res, ui: getEncounterUiDiagnostics() };
}

async function getLibraryDebugPayload() {
  const res = await sendMessage({ type: "ANALYZE_LIBRARY_REPAIR" });
  if (!res?.ok) throw new Error(res?.error || "读取词库诊断失败");
  return { ...res, ui: getEncounterUiDiagnostics() };
}

async function refreshDebug() {
  const scope = $("debugScope").value;
  $("debugSummary").textContent = "正在读取…";
  try {
    if (scope === "encounters") {
      const data = await getEncounterDebugPayload();
      const zeroSize = data.ui.rows.filter((row) => !row.actions?.width || !row.actions?.height).length;
      $("debugSummary").textContent =
        "原始遇见 " + data.rawEncounters.length + "，符合当前筛选 " + data.listedTotal +
        "，收藏词 " + data.words.length + "，学习状态 " + data.states.length +
        "；难度门槛 " + data.settings.recommendThreshold +
        "。DOM 行 " + data.ui.rowCount + "，缺少按钮组 " + data.ui.rowsWithoutActions +
        "，按钮组尺寸为 0 " + zeroSize + "。";
      const sample = {
        ...data,
        rawEncounters: data.rawEncounters.slice(0, 50),
        listedEncounters: data.listedEncounters.slice(0, 50)
      };
      $("debugOutput").textContent = JSON.stringify(sample, null, 2);
    } else if (scope === "library") {
      const data = await getLibraryDebugPayload();
      $("debugSummary").textContent =
        "单词 " + data.totalWords + "，缺词形字段 " + data.missingMetadata +
        "，重复组 " + data.duplicateGroups.length + "，可清理冗余 " + data.redundantCount + "。";
      const sample = {
        ...data,
        duplicateGroups: data.duplicateGroups.slice(0, 30).map((group) => ({
          ...group,
          items: group.items.slice(0, 10)
        }))
      };
      $("debugOutput").textContent = JSON.stringify(sample, null, 2);
    } else {
      const data = await getDebugSnapshotPayload();
      $("debugSummary").textContent =
        "版本 " + data.version + "，DB v" + data.dbVersion + "，单词 " + data.counts.words +
        "，句子 " + data.counts.sentences + "，遇见 " + data.counts.encounters +
        "，known " + data.counts.known + "，ignored " + data.counts.ignored +
        "；重复组 " + data.repair.duplicateGroups.length + "。";
      $("debugOutput").textContent = JSON.stringify(data, null, 2);
    }
  } catch (error) {
    $("debugSummary").textContent = String(error?.message || error);
  }
}

if (__WC_DEV__) {
  window.WC_DEBUG = {
    snapshot: getDebugSnapshotPayload,
    library: getLibraryDebugPayload,
    encounters: getEncounterDebugPayload,
    settings: () => sendMessage({ type: "GET_SETTINGS" }),
    counts: () => sendMessage({ type: "GET_COUNTS" }),
    ui: getEncounterUiDiagnostics
  };
  $("openDebug").hidden = false;
  $("openDebug").addEventListener("click", () => {
    if (!$("debugDialog").open) $("debugDialog").showModal();
    refreshDebug();
  });
  $("debugRefresh").addEventListener("click", refreshDebug);
  $("debugScope").addEventListener("change", refreshDebug);
  $("debugClose").addEventListener("click", () => $("debugDialog").close());
  $("debugCloseX").addEventListener("click", () => $("debugDialog").close());
} else {
  $("openDebug").remove();
  $("debugDialog").remove();
}

$("profileMinEncounters").addEventListener("change", async (e) => {
  const minEncounters = Number(e.target.value || 1);
  const res = await sendMessage({ type: "UPDATE_SETTINGS", settings: { minEncounters } });
  if (res?.ok) {
    renderVocabProfile(res.settings);
    setStatus(`已更新：至少在 ${minEncounters} 个页面出现才自动标记。`);
  }
});

$("profileThreshold").addEventListener("input", (e) => {
  $("profileThresholdVal").textContent = Number(e.target.value).toLocaleString();
});

$("profileThreshold").addEventListener("change", async (e) => {
  const recommendThreshold = Number(e.target.value || 5000);
  const res = await sendMessage({ type: "UPDATE_SETTINGS", settings: { recommendThreshold } });
  if (res?.ok) {
    renderVocabProfile(res.settings);
    setStatus(`已更新生词难度门槛为 ${recommendThreshold.toLocaleString()} 词以上。`);
  }
});

$("encounterList").addEventListener("click", async (e) => {
  const btn = e.target?.closest?.("button[data-enc-action]");
  if (!btn) return;
  const action = btn.dataset.encAction;
  const lemma = btn.dataset.lemma;
  const item = _encountersCache.find((x) => x.lemma === lemma);
  if (!item) return;

  if (action === "speak") {
    speakText(item.sampleWord || item.lemma);
    return;
  }

  btn.disabled = true;
  try {
    if (action === "collect") {
      const res = await sendMessage({
        type: "ADD_ENTRY",
        kind: "word",
        text: item.sampleWord || item.lemma,
        context: item.sampleContext || "",
        pageUrl: item.lastPageUrl || "",
        pageTitle: item.lastPageTitle || ""
      });
      if (!res?.ok) throw new Error(res?.error || "收藏失败");
      if (res.item?.id && !res.item.translation && window.WCTranslator?.translateEntry) {
        window.WCTranslator.translateEntry({
          kind: "word",
          id: res.item.id,
          text: res.item.text,
          context: res.item.context || ""
        }).catch(() => {});
      }
      setStatus(`已将「${item.sampleWord || item.lemma}」加入单词库。`);
    } else if (action === "known" || action === "ignore") {
      const status = action === "known" ? "known" : "ignored";
      const res = await sendMessage({ type: "SET_VOCAB_STATE", word: item.sampleWord || item.lemma, lemma: item.lemma, status });
      if (!res?.ok) throw new Error(res?.error || "操作失败");
      setStatus(status === "known" ? `已将「${item.sampleWord || item.lemma}」标记为已掌握。` : `已忽略「${item.sampleWord || item.lemma}」。`);
    }
    await loadVocabProfileAndEncounters();
  } catch (err) {
    setStatus(String(err?.message || err));
  } finally {
    btn.disabled = false;
  }
});

// ---- Scientific Two-Stage Adaptive Vocabulary Test ----

let _vocabCurrentItem = null;
let _vocabHistory = [];
let _vocabStage2Plan = null;
let _vocabLastResult = null;
let _vocabBusy = false;

function setVocabButtonsDisabled(disabled) {
  $("vocabAnsUnknown").disabled = disabled;
  $("vocabAnsVague").disabled = disabled;
  $("vocabAnsKnown").disabled = disabled;
}

function renderVocabItem(item) {
  _vocabCurrentItem = item;
  $("vocabTestProgressText").textContent = `第 ${item.index + 1} / ${item.total} 题`;
  $("vocabTestStageLabel").textContent = item.stageLabel || "";
  $("vocabTestBar").max = item.total;
  $("vocabTestBar").value = item.index;
  $("vocabTestBand").textContent = item.bandLabel || "评估中";
  $("vocabTestWord").textContent = item.word;
}

async function fetchAndShowNextVocabItem() {
  const res = await sendMessage({
    type: "NEXT_VOCAB_ITEM",
    history: _vocabHistory,
    stage2Plan: _vocabStage2Plan
  });
  if (!res?.ok) throw new Error(res?.error || "无法加载测试题目");
  if (res.stage2Plan) _vocabStage2Plan = res.stage2Plan;
  if (res.done) return true;
  renderVocabItem(res);
  return false;
}

async function startVocabTest() {
  _vocabCurrentItem = null;
  _vocabHistory = [];
  _vocabStage2Plan = null;
  _vocabLastResult = null;
  _vocabBusy = false;

  setVocabButtonsDisabled(false);
  $("vocabTestStage").hidden = false;
  $("vocabTestResult").hidden = true;
  await fetchAndShowNextVocabItem();
  if (!$("vocabTestDialog").open) $("vocabTestDialog").showModal();
}

async function answerVocabQuestion(choice) {
  if (_vocabBusy || !_vocabCurrentItem) return;
  _vocabBusy = true;
  setVocabButtonsDisabled(true);

  try {
    _vocabHistory.push({
      word: _vocabCurrentItem.word,
      rank: _vocabCurrentItem.rank,
      isPseudo: Boolean(_vocabCurrentItem.isPseudo),
      choice
    });

    const isDone = await fetchAndShowNextVocabItem();
    if (!isDone) return;

    $("vocabTestBar").value = _vocabHistory.length;
    $("vocabTestProgressText").textContent = "正在拟合词汇边界曲线…";

    const res = await sendMessage({
      type: "SUBMIT_VOCAB_TEST",
      answers: _vocabHistory,
      enableAutoRecommend: true,
      apply: false
    });
    if (!res?.ok) {
      setStatus(res?.error || "计算词汇量失败");
      return;
    }

    const r = res.result;
    _vocabLastResult = r;
    renderVocabProfile(res.settings);

    $("vocabResultNumber").textContent = `约 ${r.estimatedVocab.toLocaleString()} 词 · 参考误差 ±${r.margin.toLocaleString()}`;
    $("vocabResultLevel").textContent = r.levelLabel;
    $("vocabResultThreshold").textContent = `建议网页标词起点：第 ${r.recommendThreshold.toLocaleString()} 词起（已保留 12% 模糊区缓冲）`;

    const confBox = $("vocabConfidenceBox");
    confBox.className = `vocab-confidence-box conf-${r.confidence === "高" ? "high" : r.confidence === "中" ? "mid" : "low"}`;
    $("vocabConfidenceTitle").textContent = `拟词校验可信度：${r.confidence}（识破 ${r.pseudoCorrect}/${r.pseudoTotal} 个拟词）`;
    $("vocabConfidenceNote").textContent = r.confidenceNote;

    $("vocabBreakdown").innerHTML = (r.breakdown || [])
      .map(
        (b) => `
      <div class="vb-row">
        <span class="vb-label">${escapeHtml(b.label)} · ${b.tested ? `${b.tested} 题` : "曲线推定"}</span>
        <div class="vb-track"><div class="vb-fill${b.estimated ? " vb-fill-est" : ""}" style="width:${b.ratio}%"></div></div>
        <span class="vb-val">${b.ratio}%${b.estimated ? "*" : ""}</span>
      </div>`
      )
      .join("");

    const unkBox = $("vocabUnknownBox");
    const unkChips = $("vocabUnknownChips");
    if (Array.isArray(r.unknownWords) && r.unknownWords.length) {
      unkBox.hidden = false;
      $("vocabCollectUnknowns").disabled = false;
      $("vocabCollectUnknowns").textContent = `一键全部加入词库 (${r.unknownWords.length})`;
      unkChips.innerHTML = r.unknownWords
        .map((u) => `<span class="unk-chip">${escapeHtml(u.word)}</span>`)
        .join("");
    } else {
      unkBox.hidden = true;
    }

    $("vocabTestProgressText").textContent = "评估完成";
    $("vocabEnableAuto").checked = true;
    $("vocabTestStage").hidden = true;
    $("vocabTestResult").hidden = false;
  } finally {
    _vocabBusy = false;
    setVocabButtonsDisabled(false);
  }
}

$("openVocabTest").addEventListener("click", () => startVocabTest().catch((e) => setStatus(String(e?.message || e))));
$("retakeVocabTest").addEventListener("click", () => startVocabTest().catch((e) => setStatus(String(e?.message || e))));
$("vocabRetryBtn").addEventListener("click", () => startVocabTest().catch((e) => setStatus(String(e?.message || e))));
$("vocabTestClose").addEventListener("click", () => $("vocabTestDialog").close());
$("vocabTestSpeak").addEventListener("click", () => {
  if (_vocabCurrentItem?.word) speakText(_vocabCurrentItem.word);
});
$("vocabAnsUnknown").addEventListener("click", () => answerVocabQuestion("unknown"));
$("vocabAnsVague").addEventListener("click", () => answerVocabQuestion("vague"));
$("vocabAnsKnown").addEventListener("click", () => answerVocabQuestion("known"));

$("vocabCollectUnknowns").addEventListener("click", async () => {
  const list = _vocabLastResult?.unknownWords || [];
  if (!list.length) return;
  const btn = $("vocabCollectUnknowns");
  btn.disabled = true;
  btn.textContent = "正在加入…";
  let addedCount = 0;
  for (const u of list) {
    try {
      const res = await sendMessage({
        type: "ADD_ENTRY",
        kind: "word",
        text: u.word,
        pageUrl: "",
        pageTitle: "词汇量评估"
      });
      if (res?.ok && !res.item?.duplicated) addedCount++;
    } catch {
      // ignore individual failures
    }
  }
  btn.textContent = `已加入 ${addedCount} 词`;
  await load({ reset: true });
});

$("vocabApplyBtn").addEventListener("click", async () => {
  const enable = $("vocabEnableAuto").checked;
  const btn = $("vocabApplyBtn");
  btn.disabled = true;
  try {
    let settings;
    if (_vocabLastResult && _vocabHistory.length) {
      const res = await sendMessage({
        type: "SUBMIT_VOCAB_TEST",
        answers: _vocabHistory,
        enableAutoRecommend: enable,
        apply: true
      });
      if (!res?.ok) throw new Error(res?.error || "保存词汇量结果失败");
      settings = res.settings;
    } else {
      const res = await sendMessage({ type: "UPDATE_SETTINGS", settings: { autoRecommendEnabled: enable } });
      if (!res?.ok) throw new Error(res?.error || "保存设置失败");
      settings = res.settings;
    }
    renderVocabProfile(settings);
    $("vocabTestDialog").close();
    setStatus(
      enable
        ? `已设置词汇量基准（约 ${_vocabLastResult?.estimatedVocab?.toLocaleString() || ""} 词）并开启智能生词推荐！`
        : "已保存词汇量评估结果。"
    );
  } catch (error) {
    setStatus(String(error?.message || error));
  } finally {
    btn.disabled = false;
  }
});

$("vocabTestDialog").addEventListener("keydown", (e) => {
  if (!$("vocabTestDialog").open || $("vocabTestStage").hidden) return;
  if (e.key === "ArrowLeft" || e.key === "1") {
    e.preventDefault();
    answerVocabQuestion("unknown");
  } else if (e.key === "ArrowDown" || e.key === "2") {
    e.preventDefault();
    answerVocabQuestion("vague");
  } else if (e.key === "ArrowRight" || e.key === "3") {
    e.preventDefault();
    answerVocabQuestion("known");
  } else if (e.key === "s" || e.key === "S") {
    e.preventDefault();
    $("vocabTestSpeak").click();
  }
});

// ---- External sync & Hash deep-linking ----

let _repairReport = null;

function repairEntryHtml(item, groupIndex, isDefaultKeeper) {
  const translation = String(item.translation || "暂无翻译").slice(0, 140);
  const source = item.pageTitle || item.pageUrl || "无来源页面";
  return '<label class="repair-entry">' +
    '<input type="radio" name="repair-keep-' + groupIndex + '" data-repair-keep data-group-index="' + groupIndex +
      '" value="' + Number(item.id) + '"' + (isDefaultKeeper ? " checked" : "") + ' />' +
    '<span class="repair-entry-main">' +
      '<span class="repair-entry-text">' + escapeHtml(item.text) + '</span>' +
      '<span class="repair-entry-translation"> — ' + escapeHtml(translation) + '</span>' +
      '<span class="repair-entry-source">' + escapeHtml(source) + ' · ' + escapeHtml(formatTime(item.createdAt)) + '</span>' +
    '</span>' +
  '</label>';
}

function renderRepairReport(report) {
  _repairReport = report;
  $("repairSummary").textContent = report.totalWords
    ? "共检查 " + report.totalWords + " 个单词；发现 " + report.duplicateGroups.length + " 组重复，可清理 " +
      report.redundantCount + " 条冗余记录；" + report.missingMetadata + " 条缺少词形字段。"
    : "词库中还没有单词。";

  const metadataBtn = $("repairMetadata");
  metadataBtn.hidden = !report.missingMetadata;
  metadataBtn.textContent = "补齐 " + report.missingMetadata + " 条词形字段";
  $("repairUndo").hidden = !report.lastRepair;
  if (report.lastRepair) {
    $("repairUndo").textContent = "撤销上次合并（恢复 " + report.lastRepair.deletedCount + " 条）";
  }
  $("repairMerge").disabled = report.duplicateGroups.length === 0;

  const groupsEl = $("repairGroups");
  if (!report.duplicateGroups.length) {
    groupsEl.innerHTML = '<p class="repair-intro">没有需要合并的重复词组。</p>';
    return;
  }
  groupsEl.innerHTML = report.duplicateGroups.map((group, groupIndex) => {
    const forms = group.surfaceForms.map(escapeHtml).join(" / ");
    const kindLabel = group.exact ? "完全重复" : "单复数 / 时态等词形重复";
    return '<section class="repair-group" data-group-index="' + groupIndex + '">' +
      '<label class="repair-group-head">' +
        '<input type="checkbox" data-repair-select checked />' +
        '<span>' + forms + '</span>' +
        '<span class="repair-group-meta">' + kindLabel + " · " + group.items.length + " 条</span>" +
      '</label>' +
      group.items.map((item, itemIndex) => repairEntryHtml(item, groupIndex, itemIndex === 0)).join("") +
    '</section>';
  }).join("");
}

async function loadRepairReport() {
  $("repairSummary").textContent = "正在检查…";
  $("repairGroups").innerHTML = "";
  const res = await sendMessage({ type: "ANALYZE_LIBRARY_REPAIR" });
  if (!res?.ok) throw new Error(res?.error || "词库检查失败");
  renderRepairReport(res);
}

$("openRepair").addEventListener("click", async () => {
  if (!$("repairDialog").open) $("repairDialog").showModal();
  try {
    await loadRepairReport();
  } catch (error) {
    $("repairSummary").textContent = String(error?.message || error);
  }
});

$("repairClose").addEventListener("click", () => $("repairDialog").close());
$("repairCloseX").addEventListener("click", () => $("repairDialog").close());

$("repairMetadata").addEventListener("click", async () => {
  const res = await sendMessage({ type: "REPAIR_WORD_METADATA" });
  if (!res?.ok) {
    setStatus(res?.error || "词形字段修复失败");
    return;
  }
  setStatus("已补齐 " + res.repaired + " 条词形字段。");
  await loadRepairReport();
  await load({ reset: true });
});

$("repairMerge").addEventListener("click", async () => {
  const keepIds = [];
  for (const group of document.querySelectorAll(".repair-group")) {
    if (!group.querySelector("[data-repair-select]")?.checked) continue;
    const selected = group.querySelector("[data-repair-keep]:checked");
    if (selected) keepIds.push(Number(selected.value));
  }
  if (!keepIds.length) {
    setStatus("请至少选择一组，并指定要保留的词条。");
    return;
  }
  const ok = await askConfirm(
    "合并重复词条",
    "将合并所选的 " + keepIds.length + " 组重复记录。系统会先保存撤销快照，被合并条目的来源和语境也会保留。",
    "合并"
  );
  if (!ok) return;
  const res = await sendMessage({ type: "MERGE_DUPLICATE_GROUPS", keepIds });
  if (!res?.ok) {
    setStatus(res?.error || "合并失败");
    return;
  }
  setStatus("已合并 " + res.mergedGroups + " 组，清理 " + res.deletedCount + " 条重复记录。");
  clearSelection();
  await loadRepairReport();
  await load({ reset: true });
});

$("repairUndo").addEventListener("click", async () => {
  const ok = await askConfirm("撤销上次合并", "将恢复上次合并删除的词条，并还原保留条目的合并前内容。", "恢复");
  if (!ok) return;
  const res = await sendMessage({ type: "UNDO_LIBRARY_REPAIR" });
  if (!res?.ok) {
    setStatus(res?.error || "撤销失败");
    return;
  }
  setStatus("已恢复 " + res.restored + " 条记录。");
  await loadRepairReport();
  await load({ reset: true });
});

let _encounterRefreshTimer = 0;

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes.wcEntriesRevision && !_retranslateRunning) {
    window.clearTimeout(_externalRefreshTimer);
    _externalRefreshTimer = window.setTimeout(() => {
      load({ reset: true }).catch((e) => setStatus(String(e?.message || e)));
      if (_activeView === "encounters") {
        loadVocabProfileAndEncounters().catch(() => {});
      }
    }, 200);
  }
  if (area === "local" && changes.wcEncountersRevision) {
    window.clearTimeout(_encounterRefreshTimer);
    _encounterRefreshTimer = window.setTimeout(() => {
      if (_activeView === "encounters") {
        loadVocabProfileAndEncounters().catch(() => {});
      } else {
        refreshEncounterBadge().catch(() => {});
      }
    }, 200);
  }
});

async function refreshEncounterBadge() {
  const res = await sendMessage({ type: "LIST_ENCOUNTERS", limit: 1, minPages: 1 });
  if (!res?.ok) return;
  const badge = $("encounterTabCount");
  if (res.total > 0) {
    badge.textContent = String(res.total);
    badge.hidden = false;
  } else {
    badge.textContent = "";
    badge.hidden = true;
  }
}

chrome.runtime?.onMessage?.addListener((msg) => {
  if (msg?.type === "_WC_TRANSLATOR_READY") {
    refreshModelBanner().catch(() => {});
  }
});

function applyHashFilter() {
  const hash = (location.hash || "").replace("#", "").toLowerCase();
  if (hash === "word" || hash === "sentence") {
    $("kind").value = hash;
  } else if (hash === "encounters") {
    switchView("encounters");
  } else if (__WC_DEV__ && hash === "debug") {
    window.setTimeout(() => $("openDebug").click(), 100);
  } else if (hash === "vocab-test") {
    // 消费一次性锚点，避免刷新页面时反复弹出词汇量评估弹窗
    history.replaceState(null, "", `${location.pathname}${location.search}`);
    startVocabTest().catch(() => {});
  }
}

window.addEventListener("hashchange", applyHashFilter);
applyHashFilter();
load({ reset: true }).catch((e) => setStatus(String(e?.message || e)));
refreshModelBanner().catch(() => {});
refreshEncounterBadge().catch(() => {});
