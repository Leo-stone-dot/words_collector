const $ = (id) => document.getElementById(id);

let _currentHost = "";
let _settings = {
  highlightingEnabled: true,
  quickBarEnabled: true,
  disabledHosts: [],
  autoRecommendEnabled: false,
  vocabSize: 0,
  recommendThreshold: 5000,
  minEncounters: 1
};
let _translatorState = "unsupported";
let _pendingCount = 0;

function setStatus(text) {
  $("status").textContent = text || "";
}

async function sendMessage(msg) {
  return await chrome.runtime.sendMessage(msg);
}

function updatePendingBanner() {
  const banner = $("pendingBanner");
  const label = $("pendingLabel");
  const btn = $("translatePending");
  if (_pendingCount > 0) {
    banner.hidden = false;
    label.textContent = `有 ${_pendingCount} 条尚未翻译`;
    btn.hidden = _translatorState !== "ready";
  } else {
    banner.hidden = true;
  }
}

async function refreshCounts() {
  const res = await sendMessage({ type: "GET_COUNTS" });
  if (!res?.ok) {
    $("wordCount").textContent = "—";
    $("sentenceCount").textContent = "—";
    setStatus("词库数量读取失败");
    return;
  }
  const { words, sentences, pending = 0 } = res.counts;
  $("wordCount").textContent = String(words);
  $("sentenceCount").textContent = String(sentences);
  _pendingCount = Number(pending) || 0;
  updatePendingBanner();
}

// ------- 页面设置（全局高亮 / 单站点高亮 / 划词浮条） -------

function renderSettings() {
  $("toggleHighlight").checked = _settings.highlightingEnabled !== false;
  $("toggleQuickBar").checked = _settings.quickBarEnabled !== false;
  $("toggleAutoRecommend").checked = _settings.autoRecommendEnabled === true;

  const vocabSmall = $("vocabSummarySmall");
  if (_settings.vocabSize > 0) {
    vocabSmall.textContent = `约 ${_settings.vocabSize.toLocaleString()} 词 · 标出 #${Number(_settings.recommendThreshold || _settings.vocabSize).toLocaleString()}+`;
    $("openVocabTest").textContent = "重测词汇量";
  } else {
    vocabSmall.textContent = "测词汇量后自动虚线标出生词";
    $("openVocabTest").textContent = "30 秒测词汇量";
  }

  const minSel = $("popupMinEncounters");
  minSel.hidden = !_settings.autoRecommendEnabled;
  minSel.value = String(_settings.minEncounters || 1);

  const siteRow = $("siteToggleRow");
  if (_currentHost) {
    siteRow.hidden = false;
    $("currentSiteHost").textContent = _currentHost;
    const sitePaused = _settings.disabledHosts.includes(_currentHost);
    $("toggleSiteHighlight").checked = !sitePaused;
    $("toggleSiteHighlight").disabled = _settings.highlightingEnabled === false;
  } else {
    siteRow.hidden = true;
  }
}

async function loadSettingsAndActiveHost() {
  const [settingsRes, tabs] = await Promise.all([
    sendMessage({ type: "GET_SETTINGS" }).catch(() => null),
    chrome.tabs?.query({ active: true, currentWindow: true }).catch(() => [])
  ]);
  if (settingsRes?.ok && settingsRes.settings) {
    _settings = settingsRes.settings;
  }
  const tabUrl = tabs?.[0]?.url || "";
  try {
    const parsed = new URL(tabUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      _currentHost = parsed.hostname.toLowerCase();
    }
  } catch {
    _currentHost = "";
  }
  renderSettings();
}

async function persistSettings(patch) {
  const res = await sendMessage({ type: "UPDATE_SETTINGS", settings: patch });
  if (res?.ok && res.settings) {
    _settings = res.settings;
    renderSettings();
  }
}

$("toggleHighlight").addEventListener("change", async (e) => {
  await persistSettings({ highlightingEnabled: e.target.checked });
  setStatus(e.target.checked ? "已开启网页高亮标记" : "已暂停网页高亮标记");
});

$("toggleQuickBar").addEventListener("change", async (e) => {
  await persistSettings({ quickBarEnabled: e.target.checked });
  setStatus(e.target.checked ? "已开启划词快捷浮条" : "已关闭划词快捷浮条");
});

$("toggleSiteHighlight").addEventListener("change", async (e) => {
  if (!_currentHost) return;
  const enabled = e.target.checked;
  const nextHosts = enabled
    ? _settings.disabledHosts.filter((h) => h !== _currentHost)
    : [...new Set([..._settings.disabledHosts, _currentHost])];
  await persistSettings({ disabledHosts: nextHosts });
  setStatus(enabled ? `已在 ${_currentHost} 恢复高亮` : `已在 ${_currentHost} 暂停高亮`);
});

$("toggleAutoRecommend").addEventListener("change", async (e) => {
  const enabled = e.target.checked;
  await persistSettings({ autoRecommendEnabled: enabled });
  setStatus(enabled ? "已开启网页智能生词推荐" : "已关闭智能生词推荐");
});

$("popupMinEncounters").addEventListener("change", async (e) => {
  const minEncounters = Number(e.target.value || 1);
  await persistSettings({ minEncounters });
  setStatus(`已设置为至少在 ${minEncounters} 页出现才自动标记`);
});

$("openVocabTest").addEventListener("click", () => openManagerWithHash("vocab-test"));
$("openEncounters").addEventListener("click", () => openManagerWithHash("encounters"));

// ------- WebLLM 翻译引擎状态与初始化 -------

const STATUS_LABELS = {
  "unsupported": "此浏览器不支持 WebGPU，无法使用本地翻译。",
  "needs-download": "首次使用需下载约 1GB 模型，之后可离线翻译。",
  "needs-init": "模型已保存在本机，加载后即可翻译。",
  "loading": "正在准备本地翻译模型…",
  "ready": "已就绪，新收藏的内容会自动翻译。",
  "error": "翻译引擎出错"
};

const STATUS_CLASS = {
  "unsupported": "unsupported",
  "needs-download": "downloadable",
  "needs-init": "downloadable",
  "loading": "downloadable",
  "ready": "ready",
  "error": "unsupported"
};

let _pollTimer = 0;

function setModelCardReady(ready) {
  document.querySelector(".model-card").classList.toggle("model-card--ready", ready);
}

function setTranslatorProgress(pct) {
  const value = Math.max(0, Math.min(100, Number(pct) || 0));
  $("translatorProgressBar").value = value;
  $("translatorProgressBar").textContent = `${value}%`;
  $("translatorProgressValue").textContent = `${value}%`;
}

async function checkTranslator() {
  const statusEl = $("translatorStatus");
  const initBtn = $("initTranslator");
  const retryBtn = $("retryTranslator");
  const progressWrap = $("translatorProgress");
  const errorWrap = $("translatorError");

  if (!window.WCTranslator) {
    _translatorState = "unsupported";
    statusEl.textContent = "翻译组件未加载。";
    statusEl.className = "translator-status unsupported";
    initBtn.hidden = true;
    retryBtn.hidden = true;
    updatePendingBanner();
    return;
  }

  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: "TRANSLATOR_STATUS" });
  } catch (e) {
    res = { status: "error", error: String(e?.message || e) };
  }
  const st = res?.status || "unsupported";
  _translatorState = st;
  const progress = res?.progress || { progress: 0, text: "" };
  const errMsg = res?.error || "";

  statusEl.className = "translator-status " + (STATUS_CLASS[st] || "unsupported");

  if (st === "ready") {
    statusEl.textContent = STATUS_LABELS.ready;
    initBtn.hidden = true;
    retryBtn.hidden = true;
    progressWrap.hidden = true;
    errorWrap.hidden = true;
    setModelCardReady(true);
    _stopPolling();
  } else if (st === "loading") {
    statusEl.textContent = progress.text || "模型加载中…";
    initBtn.hidden = true;
    retryBtn.hidden = true;
    progressWrap.hidden = false;
    errorWrap.hidden = true;
    setModelCardReady(false);
    const pct = Math.round((progress.progress || 0) * 100);
    setTranslatorProgress(pct);
    _startPolling();
  } else if (st === "error") {
    statusEl.textContent = "错误：" + (errMsg || STATUS_LABELS.error);
    initBtn.hidden = true;
    retryBtn.hidden = false;
    progressWrap.hidden = true;
    errorWrap.hidden = false;
    errorWrap.textContent = errMsg || "未知错误，请重试";
    setModelCardReady(false);
    _stopPolling();
  } else if (st === "unsupported") {
    statusEl.textContent = errMsg || STATUS_LABELS.unsupported;
    initBtn.hidden = true;
    retryBtn.hidden = true;
    progressWrap.hidden = true;
    errorWrap.hidden = true;
    setModelCardReady(false);
    _stopPolling();
  } else {
    statusEl.textContent = STATUS_LABELS[st] || "未知状态：" + st;
    initBtn.hidden = false;
    retryBtn.hidden = true;
    initBtn.disabled = false;
    initBtn.textContent = st === "needs-download" ? "下载并初始化翻译模型" : "加载翻译模型";
    progressWrap.hidden = true;
    errorWrap.hidden = true;
    setModelCardReady(false);
    _stopPolling();
  }
  updatePendingBanner();
}

let _pollFailCount = 0;

function _startPolling() {
  if (_pollTimer) return;
  _pollFailCount = 0;
  _pollTimer = setInterval(async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: "TRANSLATOR_STATUS" });
      const st = res?.status;
      if (!st) return;
      _pollFailCount = 0;
      _translatorState = st;

      if (st === "ready") {
        _stopPolling();
        await checkTranslator();
        await refreshCounts();
        return;
      }
      if (st === "loading") {
        const progress = res?.progress || { progress: 0, text: "" };
        const pct = Math.round((progress.progress || 0) * 100);
        setTranslatorProgress(pct);
        $("translatorStatus").textContent = progress.text || "模型加载中…";
        $("translatorProgress").hidden = false;
      } else {
        _stopPolling();
        await checkTranslator();
      }
    } catch {
      _pollFailCount++;
      if (_pollFailCount >= 3) {
        _stopPolling();
        checkTranslator().catch(() => {});
      }
    }
  }, 1000);
}

function _stopPolling() {
  if (_pollTimer) {
    clearInterval(_pollTimer);
    _pollTimer = 0;
  }
}

async function initTranslator() {
  const initBtn = $("initTranslator");
  const retryBtn = $("retryTranslator");
  const progressWrap = $("translatorProgress");
  const statusEl = $("translatorStatus");
  const errorWrap = $("translatorError");

  initBtn.disabled = true;
  retryBtn.hidden = true;
  progressWrap.hidden = false;
  setModelCardReady(false);
  setTranslatorProgress(0);
  statusEl.textContent = "正在启动翻译模型…";
  statusEl.className = "translator-status downloadable";
  errorWrap.hidden = true;

  try {
    await chrome.runtime.sendMessage({ type: "TRANSLATOR_INIT" });
    _startPolling();
  } catch (e) {
    statusEl.textContent = "初始化失败：" + String(e?.message || e);
    statusEl.className = "translator-status unsupported";
    progressWrap.hidden = true;
    initBtn.disabled = false;
    retryBtn.hidden = false;
  }
}

// Listen for ready broadcast from offscreen
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "_WC_TRANSLATOR_READY") {
    _stopPolling();
    checkTranslator().catch(() => {});
    refreshCounts().catch(() => {});
  }
});

$("initTranslator").addEventListener("click", () => {
  initTranslator().catch((e) => setStatus(String(e?.message || e)));
});

$("retryTranslator").addEventListener("click", () => {
  initTranslator().catch((e) => setStatus(String(e?.message || e)));
});

$("translatePending").addEventListener("click", async () => {
  const btn = $("translatePending");
  btn.disabled = true;
  btn.textContent = "翻译中…";
  setStatus("正在后台补全缺失翻译…");
  try {
    const res = await sendMessage({ type: "TRANSLATE_PENDING", includeFailed: true });
    if (!res?.ok) throw new Error(res?.error || "补全失败");
    setStatus(`已补全 ${res.updated || 0} 条${res.failed ? `，失败 ${res.failed} 条` : ""}。`);
    await refreshCounts();
  } catch (e) {
    setStatus(String(e?.message || e));
  } finally {
    btn.disabled = false;
    btn.textContent = "立即补全";
  }
});

async function openManagerWithHash(hash) {
  const url = chrome.runtime.getURL(`manager.html${hash ? `#${hash}` : ""}`);
  if (chrome.tabs?.create) {
    await chrome.tabs.create({ url });
  } else {
    await chrome.runtime.openOptionsPage();
  }
}

$("openWords").addEventListener("click", () => openManagerWithHash("word"));
$("openSentences").addEventListener("click", () => openManagerWithHash("sentence"));
$("openManager").addEventListener("click", () => openManagerWithHash(""));

$("exportAll").addEventListener("click", async () => {
  setStatus("正在导出…");
  $("exportAll").disabled = true;
  try {
    const res = await sendMessage({ type: "EXPORT_ALL" });
    if (!res?.ok) throw new Error(res?.error || "导出失败");
    const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `words_collector_export_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus("已开始下载。");
  } catch (e) {
    setStatus(String(e?.message || e));
  } finally {
    $("exportAll").disabled = false;
  }
});

loadSettingsAndActiveHost().catch(() => {});
refreshCounts().catch((e) => setStatus(String(e?.message || e)));
checkTranslator().catch((e) => setStatus(String(e?.message || e)));
