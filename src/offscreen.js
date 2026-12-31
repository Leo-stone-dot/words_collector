/**
 * Offscreen document - hosts the WebLLM engine and pronunciation audio playback.
 * Bundled with esbuild: src/offscreen.js -> dist/offscreen.js
 */
import { CreateMLCEngine, hasModelInCache, prebuiltAppConfig } from "@mlc-ai/web-llm";

const MODEL_ID = "Qwen2.5-1.5B-Instruct-q4f16_1-MLC";
const CACHE_LIMIT = 200;

let _engine = null;
let _enginePromise = null;
let _engineAttemptId = 0;
let _initProgress = { progress: 0, text: "" };
let _lastError = "";
let _currentAudio = null;

// Session-level translation cache (LRU via Map insertion order)
const _translationCache = new Map();

// Serial async task queue (avoids concurrent WebGPU inference collisions)
const _queue = [];
let _queueRunning = false;

function _buildAppConfig({ useMirror = true } = {}) {
  const config = JSON.parse(JSON.stringify(prebuiltAppConfig));
  const entry = config.model_list.find((m) => m.model_id === MODEL_ID);
  if (entry && useMirror) {
    entry.model = entry.model.replace("https://huggingface.co/", "https://hf-mirror.com/");
    const m = entry.model_lib.match(
      /https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.*)/
    );
    if (m) {
      entry.model_lib = `https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}@${m[3]}/${m[4]}`;
    }
  }
  config.useIndexedDBCache = true;
  return config;
}

// 下载/编译超时检测：下载阶段 60s 无进度视为卡住，Shader 编译阶段放宽到 120s
let _stallWatchdog = 0;
let _lastProgress = -1;

const WORD_SYSTEM_PROMPT = [
  "You are a concise bilingual learner's dictionary.",
  "Given a word/phrase (and optionally a Context sentence), output structured labeled lines in plain text (NO markdown, NO quotes, NO extra commentary):",
  "MEANING: concise primary Chinese meaning with POS (e.g. 'adj. 短暂的，转瞬即逝的'; if input is Chinese, give concise English equivalent).",
  "CONTEXT: (ONLY if a Context sentence is provided) 1 short Chinese phrase explaining what this word means in that specific sentence.",
  "SENSES: up to 3 common meanings separated by ' | ' with POS prefix (e.g. 'adj. 短暂的，瞬息的 | n. 朝生暮死之物').",
  "COLLOCATIONS: up to 3 common collocations separated by '; ' (e.g. 'ephemeral beauty (短暂之美); ephemeral nature (短暂本质)').",
  "SYNONYMS: up to 4 single-word or short synonyms in the input language separated by ', '.",
  "FORMS: brief notable inflections or related forms if useful (e.g. '过去式 ran; 过去分词 run; 现在分词 running'), omit line if none.",
  "Rules:",
  "- Keep code identifiers/acronyms intact when no established translation exists.",
  "- Skip any optional line that has nothing meaningful to add; NEVER invent fake info."
].join("\n");

const SENTENCE_SYSTEM_PROMPT = [
  "You are a professional translator.",
  "Rules:",
  "1. If the input is English, translate it into natural, fluent Chinese.",
  "2. If the input is Chinese, translate it into natural, fluent English.",
  "3. Output ONLY the translation: no explanations, no notes, no quotes, no markdown.",
  "4. For technical terms, code identifiers, acronyms, and proper nouns: translate ONLY if a well-established Chinese equivalent exists; otherwise keep the original term intact and translate the surrounding text.",
  "5. Examples: 'llm-as-judge' keep as-is, 'prompt engineering' keep as-is, 'machine learning' -> 机器学习, 'attention mechanism' -> 注意力机制."
].join("\n");

const POS_MAP = new Map([
  ["noun", "n."],
  ["n", "n."],
  ["n.", "n."],
  ["verb", "v."],
  ["v", "v."],
  ["v.", "v."],
  ["vt", "vt."],
  ["vt.", "vt."],
  ["vi", "vi."],
  ["vi.", "vi."],
  ["adjective", "adj."],
  ["adj", "adj."],
  ["adj.", "adj."],
  ["adverb", "adv."],
  ["adv", "adv."],
  ["adv.", "adv."],
  ["preposition", "prep."],
  ["prep", "prep."],
  ["prep.", "prep."],
  ["conjunction", "conj."],
  ["conj", "conj."],
  ["conj.", "conj."],
  ["pronoun", "pron."],
  ["pron", "pron."],
  ["pron.", "pron."],
  ["interjection", "interj."],
  ["interj", "interj."],
  ["interj.", "interj."],
  ["phrase", "phr."],
  ["phr", "phr."],
  ["phr.", "phr."]
]);

function _cleanTranslationOutput(raw) {
  let out = String(raw || "").trim();
  out = out.replace(/^(?:Translation|Translated|翻译|释义)\s*[:：]\s*/i, "");
  if (
    (out.startsWith('"') && out.endsWith('"')) ||
    (out.startsWith("'") && out.endsWith("'")) ||
    (out.startsWith("「") && out.endsWith("」"))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function _stripLineValue(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^\*+|\*+$/g, "").replace(/^`|`$/g, "").trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  if (/^(?:none|n\/a|nil|无|暂无)$/i.test(s)) return "";
  return s;
}

function _normalizePosPrefix(posRaw) {
  const key = String(posRaw || "").trim().toLowerCase();
  return POS_MAP.get(key) || (key ? key : "");
}

function _parseSenseItem(segment) {
  const cleaned = _stripLineValue(segment);
  if (!cleaned) return null;
  const m = cleaned.match(/^([a-zA-Z]+\.?)\s+(.+)$/);
  if (m) {
    const normPos = _normalizePosPrefix(m[1]);
    if (POS_MAP.has(m[1].toLowerCase())) {
      return { pos: normPos, zh: m[2].trim(), en: "" };
    }
  }
  return { pos: "", zh: cleaned, en: "" };
}

function _dedupeList(arr, maxCount) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const val = _stripLineValue(item);
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= maxCount) break;
  }
  return out;
}

function _parseWordCard(rawText, hasContext) {
  const text = String(rawText || "").trim();
  if (!text) return { translation: "", details: null };

  const fields = {
    meaning: "",
    context: "",
    senses: "",
    collocations: "",
    synonyms: "",
    forms: ""
  };

  let matchedAnyLabel = false;
  let currentKey = "";
  const labelRe = /^(?:\*\*)?\s*(MEANING|CONTEXT|SENSES|COLLOCATIONS|SYNONYMS|FORMS)\s*(?:\*\*)?\s*[:：]\s*(.*)$/i;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(labelRe);
    if (m) {
      matchedAnyLabel = true;
      currentKey = m[1].toLowerCase();
      const val = _stripLineValue(m[2]);
      if (val) {
        fields[currentKey] = fields[currentKey] ? `${fields[currentKey]} ${val}` : val;
      }
    } else if (currentKey) {
      const cont = _stripLineValue(line.replace(/^[-•*]\s*/, ""));
      if (cont) {
        fields[currentKey] = fields[currentKey] ? `${fields[currentKey]} ${cont}` : cont;
      }
    }
  }

  if (!matchedAnyLabel || (!fields.meaning && !fields.senses)) {
    return { translation: _cleanTranslationOutput(text), details: null };
  }

  const senses = [];
  if (fields.senses) {
    for (const seg of fields.senses.split(/\s*\|\s*/)) {
      const parsed = _parseSenseItem(seg);
      if (parsed && senses.length < 3) senses.push(parsed);
    }
  }

  let primaryTranslation = _stripLineValue(fields.meaning);
  if (!primaryTranslation && senses.length) {
    primaryTranslation = senses.map((s) => (s.pos ? `${s.pos} ${s.zh}` : s.zh)).join("；");
  }

  const contextMeaning = hasContext ? _stripLineValue(fields.context) : "";
  const collocations = fields.collocations
    ? _dedupeList(fields.collocations.split(/\s*[;；]\s*/), 3)
    : [];
  const synonyms = fields.synonyms
    ? _dedupeList(fields.synonyms.split(/\s*[,，、]\s*/), 4)
    : [];
  const forms = _stripLineValue(fields.forms);

  const hasDetails =
    Boolean(contextMeaning) ||
    senses.length > 0 ||
    collocations.length > 0 ||
    synonyms.length > 0 ||
    Boolean(forms);

  return {
    translation: primaryTranslation,
    details: hasDetails
      ? {
          contextMeaning,
          senses,
          collocations,
          synonyms,
          forms
        }
      : null
  };
}

function _cacheGet(key) {
  if (!_translationCache.has(key)) return null;
  const val = _translationCache.get(key);
  _translationCache.delete(key);
  _translationCache.set(key, val);
  return val;
}

function _cacheSet(key, value) {
  if (_translationCache.has(key)) _translationCache.delete(key);
  _translationCache.set(key, value);
  if (_translationCache.size > CACHE_LIMIT) {
    const oldest = _translationCache.keys().next().value;
    _translationCache.delete(oldest);
  }
}

function _resetStallWatchdog() {
  clearTimeout(_stallWatchdog);
  _stallWatchdog = 0;
  _lastProgress = -1;
}

function _startStallWatchdog(attemptId, progress) {
  clearTimeout(_stallWatchdog);
  _lastProgress = progress;
  const timeoutMs = progress >= 1 ? 120000 : 60000;
  _stallWatchdog = setTimeout(() => {
    if (attemptId !== _engineAttemptId) return;
    if (_lastProgress >= 0 && _initProgress.progress <= _lastProgress) {
      _engineAttemptId++;
      _lastError =
        progress >= 1
          ? "模型初始化超时，请重试或重启浏览器"
          : "模型下载卡住，请检查网络或重启浏览器重试";
      _engine = null;
      _enginePromise = null;
      _lastProgress = -1;
    }
  }, timeoutMs);
}

async function _checkWebGPU() {
  if (typeof navigator === "undefined" || !navigator.gpu) {
    return { supported: false, error: "此浏览器不支持 WebGPU，无法使用本地翻译模型" };
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      return { supported: false, error: "未检测到可用的 WebGPU 适配器，请检查浏览器硬件加速设置" };
    }
    return { supported: true, error: "" };
  } catch (e) {
    return { supported: false, error: "WebGPU 检测失败：" + String(e?.message || e) };
  }
}

async function _isCachedInAnySource() {
  try {
    if (await hasModelInCache(MODEL_ID, _buildAppConfig({ useMirror: true }))) {
      return { cached: true, useMirror: true };
    }
  } catch {
    // ignore
  }
  try {
    if (await hasModelInCache(MODEL_ID, _buildAppConfig({ useMirror: false }))) {
      return { cached: true, useMirror: false };
    }
  } catch {
    // ignore
  }
  return { cached: false, useMirror: true };
}

async function _createEngineWithConfig(attemptId, appConfig, cached, labelPrefix) {
  _initProgress = {
    progress: 0,
    text: cached ? "正在加载本地模型…" : labelPrefix || "正在准备下载模型…"
  };
  _startStallWatchdog(attemptId, 0);

  return await CreateMLCEngine(MODEL_ID, {
    initProgressCallback(report) {
      if (attemptId !== _engineAttemptId) return;
      const rawProgress = Number(report.progress || 0);
      const pct = Math.round(rawProgress * 100);
      let text;
      if (rawProgress >= 1) {
        text = "正在编译初始化本地模型…";
      } else if (cached) {
        text = `正在加载模型… ${pct}%`;
      } else {
        text = `${labelPrefix || "正在下载模型"}… ${pct}%`;
      }
      _initProgress = { progress: rawProgress, text };
      if (rawProgress !== _lastProgress) {
        _startStallWatchdog(attemptId, rawProgress);
      }
    },
    appConfig
  });
}

async function _getEngine() {
  if (_engine) return _engine;
  if (_enginePromise) return await _enginePromise;

  const gpu = await _checkWebGPU();
  if (!gpu.supported) {
    _lastError = gpu.error;
    throw new Error(gpu.error);
  }

  _lastError = "";
  const attemptId = ++_engineAttemptId;
  const cacheInfo = await _isCachedInAnySource();

  const initTask = (async () => {
    const primaryConfig = _buildAppConfig({ useMirror: cacheInfo.useMirror });
    try {
      return await _createEngineWithConfig(attemptId, primaryConfig, cacheInfo.cached, "正在下载模型");
    } catch (firstErr) {
      const firstMsg = String(firstErr?.message || firstErr);
      // 仅在未缓存且镜像网络失败时，自动回退到 HuggingFace 官方源重试一次
      const isNetworkLike =
        !cacheInfo.cached &&
        cacheInfo.useMirror &&
        attemptId === _engineAttemptId &&
        !firstMsg.includes("WebGPU") &&
        !firstMsg.includes("quota") &&
        !firstMsg.includes("storage");
      if (!isNetworkLike) throw firstErr;

      const fallbackConfig = _buildAppConfig({ useMirror: false });
      return await _createEngineWithConfig(
        attemptId,
        fallbackConfig,
        false,
        "镜像不可达，切换官方源下载"
      );
    }
  })();

  _enginePromise = initTask;

  try {
    const engine = await initTask;
    if (attemptId !== _engineAttemptId) {
      try {
        await engine.unload?.();
      } catch {
        // ignore
      }
      throw new Error(_lastError || "模型初始化已超时中止");
    }
    _resetStallWatchdog();
    _engine = engine;
    return _engine;
  } catch (e) {
    if (attemptId === _engineAttemptId) {
      _resetStallWatchdog();
      _engine = null;
      _enginePromise = null;
      const msg = String(e?.message || e);
      if (msg.includes("WebGPU")) _lastError = "此浏览器不支持 WebGPU，无法使用本地翻译模型";
      else if (msg.includes("quota") || msg.includes("storage")) _lastError = "存储空间不足，请清理浏览器缓存后重试";
      else if (msg.includes("not found") || msg.includes("404")) _lastError = "模型文件找不到，请检查网络或反馈给开发者";
      else _lastError = "模型下载失败：" + msg;
    }
    throw e;
  }
}

async function _getStatusSnapshot() {
  if (_engine) return { status: "ready" };
  if (_enginePromise) return { status: "loading", progress: _initProgress };
  const gpu = await _checkWebGPU();
  if (!gpu.supported) return { status: "unsupported", error: gpu.error };
  if (_lastError) return { status: "error", error: _lastError };
  const { cached } = await _isCachedInAnySource();
  return { status: cached ? "needs-init" : "needs-download" };
}

async function _runTranslate(text, kind, context = "") {
  const effectiveKind = kind === "word" || kind === "sentence"
    ? kind
    : text.length <= 40 && !/[.!?。！？\n]/.test(text)
      ? "word"
      : "sentence";
  const cleanContext = effectiveKind === "word" ? String(context || "").trim().slice(0, 500) : "";

  const cacheKey = `${effectiveKind}:${text}:${cleanContext}`;
  const cached = _cacheGet(cacheKey);
  if (cached) return cached;

  if (!_engine) {
    const st = await _getStatusSnapshot();
    const providerMsg =
      st.status === "needs-download"
        ? "翻译模型未下载，请在插件弹窗或管理页初始化"
        : st.status === "needs-init"
          ? "翻译模型未加载，请在插件弹窗或管理页启用"
          : st.status === "loading"
            ? "翻译模型正在加载中…"
            : st.error || "翻译引擎不可用";
    return { translation: "", provider: providerMsg, details: null, pending: true, status: st.status };
  }

  const systemPrompt = effectiveKind === "word" ? WORD_SYSTEM_PROMPT : SENTENCE_SYSTEM_PROMPT;
  const userContent =
    effectiveKind === "word"
      ? cleanContext
        ? `Word: ${text}\nContext sentence: ${cleanContext}`
        : `Word: ${text}`
      : text;
  const maxTokens =
    effectiveKind === "word"
      ? 280
      : Math.min(1024, Math.max(192, Math.ceil(text.length * 2.5)));

  const reply = await _engine.chat.completions.create({
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent }
    ],
    stream: false,
    max_tokens: maxTokens,
    temperature: 0.1
  });

  const rawContent = reply.choices?.[0]?.message?.content || "";
  let translation = "";
  let details = null;
  if (effectiveKind === "word") {
    const parsed = _parseWordCard(rawContent, Boolean(cleanContext));
    translation = parsed.translation;
    details = parsed.details;
  } else {
    translation = _cleanTranslationOutput(rawContent);
  }

  if (!translation) return { translation: "", provider: "WebLLM 返回了空翻译", details: null };
  const result = { translation, provider: "WebLLM (Qwen2.5-1.5B)", details };
  _cacheSet(cacheKey, result);
  return result;
}

async function _drainQueue() {
  if (_queueRunning) return;
  _queueRunning = true;
  try {
    while (_queue.length > 0) {
      const task = _queue.shift();
      try {
        task.resolve(await _runTranslate(task.text, task.kind, task.context));
      } catch (err) {
        task.reject(err);
      }
    }
  } finally {
    _queueRunning = false;
  }
}

function translateText(text, kind, context = "") {
  return new Promise((resolve, reject) => {
    _queue.push({ text, kind, context, resolve, reject });
    _drainQueue();
  });
}

// ---- Message handlers ----

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // UI/content messages are routed through the service worker. Only answer
  // explicitly targeted relays so a single request has a single responder.
  if (msg?._wcTarget !== "offscreen") return;

  const type = msg?.type;

  if (type === "TRANSLATE") {
    const text = String(msg.text || "").trim();
    if (!text) {
      sendResponse({ translation: "", provider: "", details: null });
      return;
    }
    (async () => {
      try {
        sendResponse(await translateText(text, msg.kind, msg.context || ""));
      } catch (e) {
        const errMsg = String(e?.message || e);
        if (errMsg.includes("WebGPU")) {
          sendResponse({ translation: "", provider: "此浏览器不支持 WebGPU，无法翻译", details: null });
        } else {
          sendResponse({ translation: "", provider: "翻译失败：" + errMsg, details: null });
        }
      }
    })();
    return true;
  }

  if (type === "PLAY_AUDIO") {
    const url = String(msg.url || "").trim();
    if (!url.startsWith("https://")) {
      sendResponse({ ok: false, error: "invalid audio url" });
      return;
    }
    (async () => {
      try {
        if (_currentAudio) {
          _currentAudio.pause();
          _currentAudio.src = "";
          _currentAudio = null;
        }
        const audio = new Audio(url);
        _currentAudio = audio;
        await audio.play();
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  }

  if (type === "TRANSLATOR_STATUS") {
    (async () => {
      try {
        sendResponse(await _getStatusSnapshot());
      } catch (e) {
        sendResponse({ status: "error", error: "检查模型状态失败：" + String(e?.message || e) });
      }
    })();
    return true;
  }

  if (type === "TRANSLATOR_INIT") {
    (async () => {
      try {
        await _getEngine();
        await chrome.runtime.sendMessage({ type: "_WC_TRANSLATOR_READY" });
      } catch {
        // Status polling exposes the detailed initialization error.
      }
    })();
    sendResponse({ ok: true, started: true });
    return;
  }
});

// 自动初始化：offscreen 文档创建时，若模型已缓存则自动加载到内存，
// 避免每次重载扩展都需要手动点击"加载翻译模型"。
(async function _autoInit() {
  try {
    const gpu = await _checkWebGPU();
    if (!gpu.supported) return;
    const { cached } = await _isCachedInAnySource();
    if (!cached) return; // 模型未下载，等待用户手动触发
    await _getEngine();
    await chrome.runtime.sendMessage({ type: "_WC_TRANSLATOR_READY" });
  } catch {
    // 自动加载失败时静默忽略，用户可手动初始化
  }
})();
