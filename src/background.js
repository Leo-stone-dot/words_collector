/**
 * Words Collector - Service Worker (bundled with esbuild).
 *
 * Handles: database, context menus, keyboard shortcuts, settings,
 * and message relay to the offscreen document hosting WebLLM.
 */
import Dexie from "dexie";
import {
  ADAPTIVE_TOTAL_ITEMS,
  analyzeEnglishWord,
  getLevelLabel,
  getInflectionalLemma,
  getNextAdaptiveItem,
  getWordForms,
  scoreAdaptiveTest
} from "./vocabEngine.js";

// ---- Database ----

const db = new Dexie("words_collector");
const PENDING_TRANSLATION_PROVIDER = "翻译待处理";

const DEFAULT_SETTINGS = {
  highlightingEnabled: true,
  quickBarEnabled: true,
  disabledHosts: [],
  autoRecommendEnabled: false,
  vocabSize: 0,
  vocabLevelLabel: "",
  recommendThreshold: 5000,
  minEncounters: 1,
  vocabTestedAt: 0
};

db.version(1).stores({
  entries: "++id, kind, createdAt, [kind+createdAt], text, pageUrl"
});

db.version(2)
  .stores({
    entries: "++id, kind, createdAt, [kind+createdAt], text, pageUrl",
    words: "++id, createdAt, text, pageUrl",
    sentences: "++id, createdAt, text, pageUrl"
  })
  .upgrade(async (tx) => {
    const legacy = tx.table("entries");
    const words = tx.table("words");
    const sentences = tx.table("sentences");
    const all = await legacy.toArray();
    if (!all.length) return;
    const toWord = [];
    const toSentence = [];
    for (const it of all) {
      const base = {
        text: it.text,
        translation: it.translation || "",
        provider: it.provider || "",
        pageUrl: it.pageUrl || "",
        pageTitle: it.pageTitle || "",
        createdAt: it.createdAt || Date.now()
      };
      if (it.kind === "sentence") toSentence.push(base);
      else toWord.push(base);
    }
    if (toWord.length) await words.bulkAdd(toWord);
    if (toSentence.length) await sentences.bulkAdd(toSentence);
    await legacy.clear();
  });

function toPageKey(urlStr) {
  try {
    const u = new URL(String(urlStr || ""));
    return u.origin + u.pathname;
  } catch {
    return "";
  }
}

function toEncounterPageKey(urlStr) {
  try {
    const u = new URL(String(urlStr || ""));
    u.hash = "";
    // Query strings often select different content; keep them for encounter
    // identity while still ignoring SPA hash navigation and parameter order.
    const params = [...u.searchParams].sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv));
    u.search = "";
    const search = params.length ? `?${new URLSearchParams(params).toString()}` : "";
    return `${u.origin}${u.pathname}${search}`;
  } catch {
    return "";
  }
}

function normalizeMatchText(text, kind) {
  const collapsed = String(text || "").trim().replace(/\s+/g, " ");
  return kind === "word" ? collapsed.toLowerCase() : collapsed;
}

const DICT_POS_MAP = {
  noun: "n.",
  verb: "v.",
  adjective: "adj.",
  adverb: "adv.",
  preposition: "prep.",
  conjunction: "conj.",
  pronoun: "pron.",
  interjection: "interj.",
  determiner: "det.",
  exclamation: "excl."
};

function normalizePos(pos) {
  const raw = String(pos || "").trim().toLowerCase();
  if (!raw) return "";
  return DICT_POS_MAP[raw] || (raw.endsWith(".") ? raw : raw + ".");
}

function sanitizeDetails(raw) {
  if (!raw || typeof raw !== "object") return null;
  const phonetic = String(raw.phonetic || "").trim().slice(0, 80);
  const audioRaw = String(raw.audioUrl || "").trim();
  const audioUrl = audioRaw.startsWith("https://") ? audioRaw.slice(0, 400) : "";
  const contextMeaning = String(raw.contextMeaning || "").trim().slice(0, 240);
  const forms = String(raw.forms || "").trim().slice(0, 200);
  const example = String(raw.example || "").trim().slice(0, 260);

  const senses = [];
  if (Array.isArray(raw.senses)) {
    for (const s of raw.senses) {
      if (!s || typeof s !== "object") continue;
      const pos = normalizePos(s.pos || "");
      const zh = String(s.zh || "").trim().slice(0, 200);
      const en = String(s.en || "").trim().slice(0, 260);
      if (!zh && !en) continue;
      senses.push({ pos, zh, en });
      if (senses.length >= 4) break;
    }
  }

  const dedupeStrings = (list, limit, maxLen) => {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const v of list) {
      const s = String(v || "").trim().slice(0, maxLen);
      if (!s) continue;
      const k = s.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(s);
      if (out.length >= limit) break;
    }
    return out;
  };

  const collocations = dedupeStrings(raw.collocations, 4, 120);
  const synonyms = dedupeStrings(raw.synonyms, 6, 60);

  if (
    !phonetic &&
    !audioUrl &&
    !contextMeaning &&
    !senses.length &&
    !collocations.length &&
    !synonyms.length &&
    !forms &&
    !example
  ) {
    return null;
  }

  return {
    phonetic,
    audioUrl,
    contextMeaning,
    senses,
    collocations,
    synonyms,
    forms,
    example
  };
}

function mergeWordDetails(existingRaw, dictRaw, llmRaw) {
  const ex = sanitizeDetails(existingRaw) || {};
  const di = sanitizeDetails(dictRaw) || {};
  const ll = sanitizeDetails(llmRaw) || {};

  const phonetic = di.phonetic || ex.phonetic || "";
  const audioUrl = di.audioUrl || ex.audioUrl || "";
  const contextMeaning = ll.contextMeaning !== undefined ? ll.contextMeaning : ex.contextMeaning || "";
  const forms = ll.forms || ex.forms || "";
  const example = di.example || ex.example || "";

  // Merge senses: pair Chinese senses (from LLM or existing) with English senses (from dictionary) by POS
  const zhSenses = (ll.senses?.length ? ll.senses : ex.senses || []).map((s) => ({
    pos: s.pos || "",
    zh: s.zh || "",
    en: s.en || ""
  }));
  const enSenses = (di.senses || []).map((s) => ({
    pos: s.pos || "",
    zh: "",
    en: s.en || ""
  }));

  const mergedSenses = [];
  const usedEn = new Set();

  for (const zs of zhSenses) {
    let matchedEn = zs.en || "";
    if (!matchedEn && zs.pos) {
      const idx = enSenses.findIndex((es, i) => !usedEn.has(i) && es.pos === zs.pos && es.en);
      if (idx !== -1) {
        usedEn.add(idx);
        matchedEn = enSenses[idx].en;
      }
    }
    mergedSenses.push({ pos: zs.pos, zh: zs.zh, en: matchedEn });
  }

  for (let i = 0; i < enSenses.length && mergedSenses.length < 4; i++) {
    if (usedEn.has(i)) continue;
    const es = enSenses[i];
    const alreadyPos = es.pos && mergedSenses.find((ms) => ms.pos === es.pos && !ms.en);
    if (alreadyPos) {
      alreadyPos.en = es.en;
    } else {
      mergedSenses.push(es);
    }
  }

  const collocations = ll.collocations?.length ? ll.collocations : ex.collocations || [];
  const synPool = [...(ll.synonyms || []), ...(di.synonyms || []), ...(ex.synonyms || [])];
  const synSeen = new Set();
  const synonyms = [];
  for (const s of synPool) {
    const k = s.toLowerCase();
    if (!synSeen.has(k)) {
      synSeen.add(k);
      synonyms.push(s);
      if (synonyms.length >= 6) break;
    }
  }

  return sanitizeDetails({
    phonetic,
    audioUrl,
    contextMeaning,
    senses: mergedSenses.slice(0, 4),
    collocations,
    synonyms,
    forms,
    example
  });
}

const _dictCache = new Map();
const DICT_CACHE_LIMIT = 200;

async function fetchDictionaryData(word) {
  const trimmed = String(word || "").trim();
  if (!/^[a-zA-Z]+(?:[-'][a-zA-Z]+)*$/.test(trimmed) || trimmed.length < 2 || trimmed.length > 40) {
    return null;
  }
  const key = trimmed.toLowerCase();
  if (_dictCache.has(key)) {
    const cached = _dictCache.get(key);
    _dictCache.delete(key);
    _dictCache.set(key, cached);
    return cached;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(key)}`, {
      signal: controller.signal
    });
    if (!res.ok) return null;
    const payload = await res.json();
    if (!Array.isArray(payload) || !payload.length) return null;

    let phonetic = "";
    let audioUrl = "";
    const senses = [];
    const synonyms = [];
    const synSeen = new Set();
    let example = "";

    for (const entry of payload) {
      if (!phonetic && typeof entry.phonetic === "string" && entry.phonetic.trim()) {
        phonetic = entry.phonetic.trim();
      }
      if (Array.isArray(entry.phonetics)) {
        for (const p of entry.phonetics) {
          if (!phonetic && typeof p?.text === "string" && p.text.trim()) {
            phonetic = p.text.trim();
          }
          const rawAudio = typeof p?.audio === "string" ? p.audio.trim() : "";
          if (rawAudio.startsWith("https://")) {
            if (!audioUrl || (rawAudio.includes("-us.mp3") && !audioUrl.includes("-us.mp3"))) {
              audioUrl = rawAudio;
            }
          }
        }
      }
      if (Array.isArray(entry.meanings)) {
        for (const m of entry.meanings) {
          const pos = normalizePos(m?.partOfSpeech);
          if (Array.isArray(m?.synonyms)) {
            for (const syn of m.synonyms) {
              const s = String(syn || "").trim();
              if (s && !synSeen.has(s.toLowerCase()) && synonyms.length < 5) {
                synSeen.add(s.toLowerCase());
                synonyms.push(s);
              }
            }
          }
          if (Array.isArray(m?.definitions)) {
            for (const d of m.definitions) {
              if (senses.length < 3 && typeof d?.definition === "string" && d.definition.trim()) {
                // Only add first definition per meaning if possible, or up to 3 total
                if (!senses.some((x) => x.pos === pos)) {
                  senses.push({ pos, zh: "", en: d.definition.trim().slice(0, 220) });
                }
              }
              if (!example && typeof d?.example === "string" && d.example.trim() && d.example.trim().length <= 220) {
                example = d.example.trim();
              }
              if (Array.isArray(d?.synonyms)) {
                for (const syn of d.synonyms) {
                  const s = String(syn || "").trim();
                  if (s && !synSeen.has(s.toLowerCase()) && synonyms.length < 5) {
                    synSeen.add(s.toLowerCase());
                    synonyms.push(s);
                  }
                }
              }
            }
          }
        }
      }
    }

    const parsed = sanitizeDetails({ phonetic, audioUrl, senses, synonyms, example });
    if (_dictCache.size >= DICT_CACHE_LIMIT) {
      const oldest = _dictCache.keys().next().value;
      _dictCache.delete(oldest);
    }
    _dictCache.set(key, parsed);
    return parsed;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

db.version(3)
  .stores({
    entries: "++id, kind, createdAt, [kind+createdAt], text, pageUrl",
    words: "++id, createdAt, text, pageUrl, pageKey",
    sentences: "++id, createdAt, text, pageUrl, pageKey"
  })
  .upgrade(async (tx) => {
    const words = tx.table("words");
    const sentences = tx.table("sentences");
    const [wAll, sAll] = await Promise.all([words.toArray(), sentences.toArray()]);
    await Promise.all([
      words.bulkPut(wAll.map((x) => ({ ...x, pageKey: x.pageKey || toPageKey(x.pageUrl) }))),
      sentences.bulkPut(sAll.map((x) => ({ ...x, pageKey: x.pageKey || toPageKey(x.pageUrl) })))
    ]);
  });

db.version(4).stores({
  entries: "++id, kind, createdAt, [kind+createdAt], text, pageUrl",
  words: "++id, createdAt, text, pageUrl, pageKey",
  sentences: "++id, createdAt, text, pageUrl, pageKey",
  vocabStates: "lemma, status, updatedAt",
  encounters: "lemma, pageCount, totalCount, lastSeenAt, rank"
});

db.version(5).stores({
  entries: "++id, kind, createdAt, [kind+createdAt], text, pageUrl",
  words: "++id, createdAt, text, pageUrl, pageKey, lemma, morphLemma",
  sentences: "++id, createdAt, text, pageUrl, pageKey",
  vocabStates: "lemma, status, updatedAt",
  encounters: "lemma, pageCount, totalCount, lastSeenAt, rank"
}).upgrade(async (tx) => {
  await tx.table("words").toCollection().modify((item) => {
    item.lemma = analyzeEnglishWord(item.text).lemma || "";
    item.morphLemma = getInflectionalLemma(item.text);
  });
});

db.version(6).stores({
  entries: "++id, kind, createdAt, [kind+createdAt], text, pageUrl",
  words: "++id, createdAt, text, pageUrl, pageKey, lemma, morphLemma",
  sentences: "++id, createdAt, text, pageUrl, pageKey",
  vocabStates: "lemma, status, updatedAt",
  encounters: "lemma, pageCount, totalCount, lastSeenAt, rank",
  repairBackups: "++id, createdAt"
});

async function getSettings() {
  try {
    const { wcSettings } = await chrome.storage.local.get("wcSettings");
    const vocabSize = Number.isFinite(Number(wcSettings?.vocabSize)) ? Math.max(0, Math.round(Number(wcSettings.vocabSize))) : 0;
    const recommendThreshold = Number.isFinite(Number(wcSettings?.recommendThreshold))
      ? Math.max(500, Math.min(20000, Math.round(Number(wcSettings.recommendThreshold))))
      : vocabSize > 0
        ? vocabSize
        : DEFAULT_SETTINGS.recommendThreshold;
    const minEncounters = Number.isFinite(Number(wcSettings?.minEncounters))
      ? Math.max(1, Math.min(10, Math.round(Number(wcSettings.minEncounters))))
      : 1;
    return {
      highlightingEnabled: wcSettings?.highlightingEnabled !== false,
      quickBarEnabled: wcSettings?.quickBarEnabled !== false,
      disabledHosts: Array.isArray(wcSettings?.disabledHosts)
        ? wcSettings.disabledHosts.filter((h) => typeof h === "string" && h)
        : [],
      autoRecommendEnabled: wcSettings?.autoRecommendEnabled === true,
      vocabSize,
      vocabLevelLabel: String(wcSettings?.vocabLevelLabel || (vocabSize > 0 ? getLevelLabel(vocabSize) : "")),
      recommendThreshold,
      minEncounters,
      vocabTestedAt: Number(wcSettings?.vocabTestedAt || 0)
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

async function saveSettings(patch) {
  const current = await getSettings();
  const nextVocabSize =
    patch?.vocabSize !== undefined && Number.isFinite(Number(patch.vocabSize))
      ? Math.max(0, Math.min(20000, Math.round(Number(patch.vocabSize))))
      : current.vocabSize;
  const nextThreshold =
    patch?.recommendThreshold !== undefined && Number.isFinite(Number(patch.recommendThreshold))
      ? Math.max(500, Math.min(20000, Math.round(Number(patch.recommendThreshold))))
      : current.recommendThreshold;
  const nextMinEncounters =
    patch?.minEncounters !== undefined && Number.isFinite(Number(patch.minEncounters))
      ? Math.max(1, Math.min(10, Math.round(Number(patch.minEncounters))))
      : current.minEncounters;

  const next = {
    highlightingEnabled:
      typeof patch?.highlightingEnabled === "boolean"
        ? patch.highlightingEnabled
        : current.highlightingEnabled,
    quickBarEnabled:
      typeof patch?.quickBarEnabled === "boolean"
        ? patch.quickBarEnabled
        : current.quickBarEnabled,
    disabledHosts: Array.isArray(patch?.disabledHosts)
      ? [...new Set(patch.disabledHosts.filter((h) => typeof h === "string" && h.trim()).map((h) => h.trim().toLowerCase()))]
      : current.disabledHosts,
    autoRecommendEnabled:
      typeof patch?.autoRecommendEnabled === "boolean"
        ? patch.autoRecommendEnabled
        : current.autoRecommendEnabled,
    vocabSize: nextVocabSize,
    vocabLevelLabel:
      patch?.vocabLevelLabel !== undefined
        ? String(patch.vocabLevelLabel || "")
        : nextVocabSize > 0
          ? getLevelLabel(nextVocabSize)
          : current.vocabLevelLabel,
    recommendThreshold: nextThreshold,
    minEncounters: nextMinEncounters,
    vocabTestedAt:
      patch?.vocabTestedAt !== undefined && Number.isFinite(Number(patch.vocabTestedAt))
        ? Number(patch.vocabTestedAt)
        : current.vocabTestedAt
  };
  await chrome.storage.local.set({ wcSettings: next });
  return next;
}

function learningInfoFromState(state) {
  const status = state?.status === "known" || state?.status === "familiar" ? state.status : "learning";
  return {
    learningStatus: status,
    masteryLevel: status === "known" ? 2 : status === "familiar" ? 1 : 0,
    reviewCount: Math.max(0, Number(state?.reviewCount) || 0),
    knownStreak: Math.max(0, Number(state?.knownStreak) || 0),
    lastReviewedAt: Number(state?.lastReviewedAt) || 0
  };
}

async function attachLearningStates(items) {
  const words = items.filter((item) => item.kind === "word");
  const lemmas = [...new Set(words.map((item) => item.lemma || analyzeEnglishWord(item.text).lemma).filter(Boolean))];
  const states = lemmas.length ? await db.vocabStates.bulkGet(lemmas) : [];
  const stateByLemma = new Map();
  for (let i = 0; i < lemmas.length; i++) stateByLemma.set(lemmas[i], states[i]);

  return items.map((item) => {
    if (item.kind !== "word") return item;
    const lemma = item.lemma || analyzeEnglishWord(item.text).lemma;
    return { ...item, ...learningInfoFromState(stateByLemma.get(lemma)) };
  });
}

async function notifyEntriesChanged() {
  // IndexedDB 没有跨 content script 的变更事件；持久化一个修订号通知所有已打开页面。
  try {
    await chrome.storage.local.set({ wcEntriesRevision: crypto.randomUUID() });
  } catch (error) {
    console.warn("[WC] could not notify entry changes:", error);
  }
}

async function notifyEncountersChanged() {
  try {
    await chrome.storage.local.set({ wcEncountersRevision: crypto.randomUUID() });
  } catch (error) {
    console.warn("[WC] could not notify encounter changes:", error);
  }
}

async function addEntry(msg) {
  const {
    kind, text, pageUrl, pageTitle, translation, provider, note, context, details,
    startXPath, startOffset, endXPath, endOffset
  } = msg || {};
  const trimmed = String(text || "").trim();
  if (!trimmed) throw new Error("text empty");
  if (trimmed.length > 2000) throw new Error("text too long (>2000)");
  if (kind !== "word" && kind !== "sentence") throw new Error("invalid kind");

  const now = Date.now();
  const resolvedPageUrl = String(pageUrl || "");
  const pageKey = toPageKey(resolvedPageUrl);
  const resolvedTranslation = String(translation || "").trim();
  const resolvedContext = kind === "word" ? String(context || "").trim().slice(0, 500) : "";
  const resolvedDetails = sanitizeDetails(details);
  const wordLemma = kind === "word" ? analyzeEnglishWord(trimmed).lemma || "" : "";
  const morphLemma = kind === "word" ? getInflectionalLemma(trimmed) : "";
  const item = {
    kind,
    text: trimmed,
    translation: resolvedTranslation,
    provider: String(provider || (resolvedTranslation ? "" : PENDING_TRANSLATION_PROVIDER)),
    note: String(note || "").trim(),
    context: resolvedContext,
    details: resolvedDetails,
    pageUrl: resolvedPageUrl,
    pageKey,
    pageTitle: String(pageTitle || ""),
    lemma: wordLemma,
    morphLemma,
    createdAt: now
  };

  if (startXPath && endXPath) {
    item.startXPath = String(startXPath);
    item.endXPath = String(endXPath);
    if (Number.isFinite(Number(startOffset))) item.startOffset = Number(startOffset);
    if (Number.isFinite(Number(endOffset))) item.endOffset = Number(endOffset);
  }

  const table = kind === "sentence" ? db.sentences : db.words;
  const targetNorm = normalizeMatchText(item.text, kind);
  const targetMorph = kind === "word" ? morphLemma : "";
  let patchedExisting = false;
  const result = await db.transaction("rw", table, async () => {
    const exists = await table
      .where("pageUrl")
      .equals(item.pageUrl)
      .filter((x) => {
        if (normalizeMatchText(x.text, kind) === targetNorm) return true;
        if (!targetMorph || kind !== "word") return false;
        return (x.morphLemma || getInflectionalLemma(x.text)) === targetMorph;
      })
      .first();
    if (exists) {
      if (resolvedContext && !exists.context) {
        await table.update(exists.id, { context: resolvedContext });
        exists.context = resolvedContext;
        patchedExisting = true;
      }
      return { ...exists, kind, duplicated: true };
    }
    const { kind: _, ...payload } = item;
    const id = await table.add(payload);
    return { ...item, id };
  });
  if (kind === "word") {
    // 收藏后清理遇见雷达与熟词/忽略状态（同时清理原始词形与规范词元，兼容历史记录）
    const rawLower = trimmed.toLowerCase();
    const { lemma } = analyzeEnglishWord(trimmed);
    const keys = [...new Set([rawLower, lemma].filter(Boolean))];
    if (keys.length) {
      await Promise.all([
        db.encounters.bulkDelete(keys).catch(() => {}),
        db.vocabStates.bulkDelete(keys).catch(() => {})
      ]);
    }
  }
  if (!result.duplicated || patchedExisting) await notifyEntriesChanged();
  return result;
}

async function updateTranslation({ kind, id, translation, provider, details, notify = true }) {
  const numId = Number(id);
  if (!Number.isFinite(numId)) throw new Error("invalid id");
  if (kind !== "word" && kind !== "sentence") throw new Error("invalid kind");
  const table = kind === "sentence" ? db.sentences : db.words;
  const existing = await table.get(numId);
  if (!existing) throw new Error("entry not found");

  const patch = {
    translation: String(translation || ""),
    provider: String(provider || "")
  };
  if (details !== undefined) {
    patch.details = mergeWordDetails(existing.details, null, details);
  }
  await table.update(numId, patch);
  if (notify !== false) await notifyEntriesChanged();
  return { id: numId, kind, details: patch.details ?? existing.details ?? null };
}

async function updateEntry({ kind, id, text, translation, provider, note, context, details, notify = true }) {
  const numId = Number(id);
  if (!Number.isFinite(numId)) throw new Error("invalid id");
  if (kind !== "word" && kind !== "sentence") throw new Error("invalid kind");
  const table = kind === "sentence" ? db.sentences : db.words;
  const patch = {};
  if (text !== undefined) {
    const trimmed = String(text || "").trim();
    if (!trimmed) throw new Error("text empty");
    if (trimmed.length > 2000) throw new Error("text too long (>2000)");
    patch.text = trimmed;
  }
  if (translation !== undefined) patch.translation = String(translation || "").trim();
  if (provider !== undefined) patch.provider = String(provider || "").trim();
  if (note !== undefined) patch.note = String(note || "").trim();
  if (context !== undefined) patch.context = String(context || "").trim().slice(0, 500);
  if (details !== undefined) patch.details = sanitizeDetails(details);
  if (Object.keys(patch).length === 0) return { id: numId, kind };

  const updated = await table.update(numId, patch);
  if (updated !== 1) throw new Error("entry not found");
  if (notify !== false) await notifyEntriesChanged();
  return { id: numId, kind };
}

async function listEntries({ kind, q, offset, limit, sort = "newest", translationFilter = "all" }) {
  const query = String(q || "").trim().toLowerCase();
  const hasTranslation = (x) => Boolean(String(x.translation || "").trim());

  const matchesFilter = (x) => {
    if (translationFilter === "translated" && !hasTranslation(x)) return false;
    if (translationFilter === "untranslated" && hasTranslation(x)) return false;
    if (!query) return true;
    const d = x.details;
    return (
      String(x.text || "").toLowerCase().includes(query) ||
      String(x.morphLemma || "").toLowerCase().includes(query) ||
      String(x.translation || "").toLowerCase().includes(query) ||
      String(x.note || "").toLowerCase().includes(query) ||
      String(x.context || "").toLowerCase().includes(query) ||
      String(x.pageTitle || "").toLowerCase().includes(query) ||
      Boolean(d?.contextMeaning && d.contextMeaning.toLowerCase().includes(query)) ||
      Boolean(Array.isArray(d?.synonyms) && d.synonyms.some((s) => s.toLowerCase().includes(query))) ||
      Boolean(Array.isArray(d?.collocations) && d.collocations.some((c) => c.toLowerCase().includes(query)))
    );
  };

  function compareEntries(a, b) {
    if (sort === "oldest") {
      return (a.createdAt || 0) - (b.createdAt || 0);
    }
    if (sort === "alpha") {
      return String(a.text || "").localeCompare(String(b.text || ""), undefined, { sensitivity: "base" });
    }
    if (sort === "untranslated") {
      const diff = Number(hasTranslation(a)) - Number(hasTranslation(b));
      if (diff !== 0) return diff;
      return (b.createdAt || 0) - (a.createdAt || 0);
    }
    return (b.createdAt || 0) - (a.createdAt || 0);
  }

  // Fast path: default newest sort without translation filter and single table
  const useFastIndex = sort === "newest" && translationFilter === "all";

  async function listFromTableFast(table, k) {
    let col = table.orderBy("createdAt").reverse();
    if (query) col = col.filter(matchesFilter);
    const total = await col.count();
    const chunk = await col.limit(offset + limit).toArray();
    return { total, items: chunk.map((x) => ({ ...x, kind: k })) };
  }

  if (useFastIndex) {
    if (kind === "word") {
      const r = await listFromTableFast(db.words, "word");
      const items = r.items.slice(offset, offset + limit);
      return { total: r.total, items: await attachLearningStates(items) };
    }
    if (kind === "sentence") {
      const r = await listFromTableFast(db.sentences, "sentence");
      return { total: r.total, items: r.items.slice(offset, offset + limit) };
    }
    const [w, s] = await Promise.all([
      listFromTableFast(db.words, "word"),
      listFromTableFast(db.sentences, "sentence")
    ]);
    const merged = [...w.items, ...s.items].sort(compareEntries);
    const items = merged.slice(offset, offset + limit);
    return { total: w.total + s.total, items: await attachLearningStates(items) };
  }

  const tables =
    kind === "word"
      ? [[db.words, "word"]]
      : kind === "sentence"
        ? [[db.sentences, "sentence"]]
        : [[db.words, "word"], [db.sentences, "sentence"]];

  const buckets = await Promise.all(
    tables.map(async ([table, k]) => {
      const rows = await table.filter(matchesFilter).toArray();
      return rows.map((x) => ({ ...x, kind: k }));
    })
  );
  const all = buckets.flat().sort(compareEntries);
  const items = all.slice(offset, offset + limit);
  return { total: all.length, items: await attachLearningStates(items) };
}

async function listMarkEntries({ pageUrl }) {
  const url = String(pageUrl || "");
  const pageKey = toPageKey(url);
  // 单词属于整个词库，来源 URL 只用于溯源；句子仍在来源页面恢复。
  const [words, sentences] = await Promise.all([
    db.words.toArray(),
    pageKey ? db.sentences.where("pageKey").equals(pageKey).toArray() : []
  ]);
  const enrichedWords = await attachLearningStates(words.map((x) => ({ ...x, kind: "word" })));
  const visibleWords = enrichedWords
    .filter((x) => x.learningStatus !== "known")
    .map((x) => ({ ...x, forms: getWordForms(x.text) }));
  return {
    items: [
      ...visibleWords,
      ...sentences.map((x) => ({ ...x, kind: "sentence" }))
    ]
  };
}

async function deleteEntry(kind, id) {
  const table = kind === "sentence" ? db.sentences : db.words;
  await table.delete(id);
  await notifyEntriesChanged();
}

async function batchDelete(items) {
  if (!Array.isArray(items) || !items.length) return { deleted: 0 };
  const wordIds = [];
  const sentenceIds = [];
  for (const it of items) {
    const id = Number(it?.id);
    if (!Number.isFinite(id)) continue;
    if (it?.kind === "sentence") sentenceIds.push(id);
    else if (it?.kind === "word") wordIds.push(id);
  }
  await db.transaction("rw", db.words, db.sentences, async () => {
    if (wordIds.length) await db.words.bulkDelete(wordIds);
    if (sentenceIds.length) await db.sentences.bulkDelete(sentenceIds);
  });
  const deleted = wordIds.length + sentenceIds.length;
  if (deleted > 0) await notifyEntriesChanged();
  return { deleted };
}

async function importEntries(data) {
  if (!data || typeof data !== "object") throw new Error("导入文件格式无效");
  const rawWords = Array.isArray(data.words) ? data.words : [];
  const rawSentences = Array.isArray(data.sentences) ? data.sentences : [];

  let imported = 0;
  let skipped = 0;
  let invalid = 0;

  async function importIntoTable(table, rawList, kind) {
    if (!rawList.length) return;
    const existing = await table.toArray();
    const seen = new Set();
    for (const x of existing) {
      const pageUrl = x.pageUrl || "";
      seen.add(`${normalizeMatchText(x.text, kind)}\0${pageUrl}`);
      if (kind === "word") {
        seen.add(`${x.morphLemma || getInflectionalLemma(x.text)}\0${pageUrl}`);
      }
    }
    const toAdd = [];
    for (const raw of rawList) {
      const text = String(raw?.text || "").trim();
      if (!text || text.length > 2000) {
        invalid++;
        continue;
      }
      const pageUrl = String(raw?.pageUrl || "");
      const dedupKey = `${normalizeMatchText(text, kind)}\0${pageUrl}`;
      const morphKey = kind === "word" ? `${getInflectionalLemma(text)}\0${pageUrl}` : "";
      if (seen.has(dedupKey) || (morphKey && seen.has(morphKey))) {
        skipped++;
        continue;
      }
      seen.add(dedupKey);
      if (morphKey) seen.add(morphKey);
      const translation = String(raw?.translation || "").trim();
      const entry = {
        text,
        translation,
        provider: String(raw?.provider || (translation ? "" : PENDING_TRANSLATION_PROVIDER)),
        note: String(raw?.note || "").trim(),
        context: kind === "word" ? String(raw?.context || "").trim().slice(0, 500) : "",
        details: sanitizeDetails(raw?.details),
        pageUrl,
        pageKey: toPageKey(pageUrl),
        pageTitle: String(raw?.pageTitle || ""),
        lemma: kind === "word" ? analyzeEnglishWord(text).lemma || "" : "",
        morphLemma: kind === "word" ? getInflectionalLemma(text) : "",
        createdAt: Number.isFinite(Number(raw?.createdAt)) ? Number(raw.createdAt) : Date.now()
      };
      if (raw?.startXPath && raw?.endXPath) {
        entry.startXPath = String(raw.startXPath);
        entry.endXPath = String(raw.endXPath);
        if (Number.isFinite(Number(raw.startOffset))) entry.startOffset = Number(raw.startOffset);
        if (Number.isFinite(Number(raw.endOffset))) entry.endOffset = Number(raw.endOffset);
      }
      toAdd.push(entry);
    }
    if (toAdd.length) {
      await table.bulkAdd(toAdd);
      imported += toAdd.length;
    }
  }

  await db.transaction("rw", db.words, db.sentences, async () => {
    await importIntoTable(db.words, rawWords, "word");
    await importIntoTable(db.sentences, rawSentences, "sentence");
  });

  if (imported > 0) await notifyEntriesChanged();
  return { imported, skipped, invalid };
}

async function exportAll() {
  const [words, sentences] = await Promise.all([db.words.toArray(), db.sentences.toArray()]);
  words.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  sentences.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { version: 3, exportedAt: Date.now(), words, sentences };
}

function repairGroupKey(word) {
  return String(
    word.morphLemma ||
    getInflectionalLemma(word.text) ||
    normalizeMatchText(word.text, "word")
  ).toLowerCase();
}

function repairKeeperScore(word) {
  return (
    (String(word.translation || "").trim() ? 8 : 0) +
    (word.details ? 4 : 0) +
    (String(word.context || "").trim() ? 2 : 0) +
    (String(word.note || "").trim() ? 1 : 0) +
    Math.min(1, (Number(word.createdAt) || 0) / 1e15)
  );
}

async function analyzeLibraryRepair() {
  const words = await db.words.toArray();
  const groupsByKey = new Map();
  let missingMetadata = 0;

  for (const word of words) {
    if (!word.lemma || !word.morphLemma) missingMetadata++;
    const key = repairGroupKey(word);
    if (!groupsByKey.has(key)) groupsByKey.set(key, []);
    groupsByKey.get(key).push(word);
  }

  const duplicateGroups = [];
  for (const [key, items] of groupsByKey) {
    if (items.length < 2) continue;
    items.sort((a, b) => repairKeeperScore(b) - repairKeeperScore(a) || (b.createdAt || 0) - (a.createdAt || 0));
    const exact = new Set(items.map((item) => normalizeMatchText(item.text, "word"))).size === 1;
    duplicateGroups.push({
      key,
      exact,
      surfaceForms: [...new Set(items.map((item) => item.text))],
      items
    });
  }
  duplicateGroups.sort((a, b) => b.items.length - a.items.length || a.key.localeCompare(b.key));

  const lastBackup = await db.repairBackups.orderBy("createdAt").reverse().first();
  return {
    totalWords: words.length,
    missingMetadata,
    duplicateGroups,
    duplicateEntryCount: duplicateGroups.reduce((sum, group) => sum + group.items.length, 0),
    redundantCount: duplicateGroups.reduce((sum, group) => sum + group.items.length - 1, 0),
    lastRepair: lastBackup ? {
      id: lastBackup.id,
      createdAt: lastBackup.createdAt,
      deletedCount: lastBackup.deletedWords?.length || 0
    } : null
  };
}

async function repairWordMetadata() {
  const words = await db.words.toArray();
  const toUpdate = [];
  for (const word of words) {
    const lemma = analyzeEnglishWord(word.text).lemma || "";
    const morphLemma = getInflectionalLemma(word.text);
    if (word.lemma !== lemma || word.morphLemma !== morphLemma) {
      toUpdate.push({ ...word, lemma, morphLemma });
    }
  }
  if (toUpdate.length) await db.words.bulkPut(toUpdate);
  if (toUpdate.length) await notifyEntriesChanged();
  return { repaired: toUpdate.length };
}

async function mergeDuplicateGroups(keepIds) {
  const requestedIds = [...new Set((Array.isArray(keepIds) ? keepIds : []).map(Number).filter(Number.isInteger))];
  if (!requestedIds.length) throw new Error("请选择要保留的词条");

  let result = { mergedGroups: 0, deletedCount: 0, backupId: null };
  await db.transaction("rw", db.words, db.repairBackups, async () => {
    const allWords = await db.words.toArray();
    const byId = new Map(allWords.map((word) => [word.id, word]));
    const plans = [];
    const deletedWords = [];
    const keepersBefore = [];
    const seenKeys = new Set();

    for (const keepId of requestedIds) {
      const keeper = byId.get(keepId);
      if (!keeper) throw new Error("要保留的词条不存在，请重新预检");
      const key = repairGroupKey(keeper);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const group = allWords.filter((word) => repairGroupKey(word) === key);
      if (group.length < 2) continue;
      const deleted = group.filter((word) => word.id !== keepId);
      const merged = { ...keeper };
      const alternateSources = Array.isArray(keeper.alternateSources) ? [...keeper.alternateSources] : [];

      for (const old of deleted) {
        if (!merged.translation && old.translation) merged.translation = old.translation;
        if (!merged.details && old.details) merged.details = old.details;
        if (!merged.context && old.context) merged.context = old.context;
        if (!merged.note && old.note) merged.note = old.note;
        if (!merged.provider && old.provider) merged.provider = old.provider;
        if (old.pageUrl || old.context || old.pageTitle) {
          alternateSources.push({
            pageUrl: old.pageUrl || "",
            pageTitle: old.pageTitle || "",
            context: old.context || "",
            createdAt: old.createdAt || 0
          });
        }
      }

      const sourceKeys = new Set();
      merged.alternateSources = alternateSources.filter((source) => {
        const sourceKey = [source.pageUrl, source.pageTitle, source.context, source.createdAt].join("\0");
        if (sourceKeys.has(sourceKey)) return false;
        sourceKeys.add(sourceKey);
        return true;
      }).slice(-50);
      merged.lemma = keeper.lemma || analyzeEnglishWord(keeper.text).lemma || "";
      merged.morphLemma = keeper.morphLemma || getInflectionalLemma(keeper.text);

      keepersBefore.push({ ...keeper });
      deletedWords.push(...deleted);
      plans.push({ keeper: merged, deleteIds: deleted.map((word) => word.id) });
    }

    if (!plans.length) return;
    const backupId = await db.repairBackups.add({
      createdAt: Date.now(),
      deletedWords,
      keepersBefore
    });
    for (const plan of plans) {
      await db.words.put(plan.keeper);
      await db.words.bulkDelete(plan.deleteIds);
    }
    result = { mergedGroups: plans.length, deletedCount: deletedWords.length, backupId };
  });

  if (result.deletedCount) await notifyEntriesChanged();
  return result;
}

async function undoLastLibraryRepair() {
  const backup = await db.repairBackups.orderBy("createdAt").reverse().first();
  if (!backup) throw new Error("没有可撤销的合并");
  let restored = 0;
  await db.transaction("rw", db.words, db.repairBackups, async () => {
    for (const word of backup.deletedWords || []) {
      if (await db.words.get(word.id)) throw new Error("撤销会覆盖后来新增的同 ID 记录，已停止");
    }
    if (backup.deletedWords?.length) await db.words.bulkPut(backup.deletedWords);
    if (backup.keepersBefore?.length) await db.words.bulkPut(backup.keepersBefore);
    await db.repairBackups.delete(backup.id);
    restored = backup.deletedWords?.length || 0;
  });
  await notifyEntriesChanged();
  return { restored };
}

async function getCounts() {
  const [words, sentences, pendingWords, pendingSentences, knownCount, ignoredCount, encounterCount] = await Promise.all([
    db.words.count(),
    db.sentences.count(),
    db.words.filter((item) => !String(item.translation || "").trim()).count(),
    db.sentences.filter((item) => !String(item.translation || "").trim()).count(),
    db.vocabStates.where("status").equals("known").count(),
    db.vocabStates.where("status").equals("ignored").count(),
    db.encounters.count()
  ]);
  return {
    words,
    sentences,
    pending: pendingWords + pendingSentences,
    known: knownCount,
    ignored: ignoredCount,
    encounters: encounterCount
  };
}

function diagnosticEncounter(item) {
  return {
    lemma: item.lemma || "",
    sampleWord: item.sampleWord || "",
    rank: Number(item.rank) || 0,
    pageCount: Number(item.pageCount) || 0,
    totalCount: Number(item.totalCount) || 0,
    lastSeenAt: Number(item.lastSeenAt) || 0,
    pageKeyCount: Array.isArray(item.pageKeys) ? item.pageKeys.length : 0,
    hasContext: Boolean(item.sampleContext),
    hasPageTitle: Boolean(item.lastPageTitle)
  };
}

async function getEncounterDiagnostics() {
  const [settings, words, states, encounters, listed, counts] = await Promise.all([
    getSettings(),
    db.words.toArray(),
    db.vocabStates.toArray(),
    db.encounters.toArray(),
    listEncounters({ limit: 5000, minPages: 1 }),
    getCounts()
  ]);
  return {
    generatedAt: new Date().toISOString(),
    dbVersion: db.verno,
    settings,
    counts,
    words: words.map((word) => ({
      id: word.id,
      text: word.text,
      lemma: word.lemma || "",
      morphLemma: word.morphLemma || "",
      createdAt: word.createdAt || 0,
      hasTranslation: Boolean(word.translation),
      hasDetails: Boolean(word.details),
      hasContext: Boolean(word.context)
    })),
    states: states.map((state) => ({
      lemma: state.lemma,
      status: state.status,
      masteryLevel: state.masteryLevel || 0,
      reviewCount: state.reviewCount || 0,
      knownStreak: state.knownStreak || 0,
      updatedAt: state.updatedAt || 0,
      lastReviewedAt: state.lastReviewedAt || 0
    })),
    rawEncounters: encounters.map(diagnosticEncounter),
    listedTotal: listed.total,
    listedEncounters: listed.items.map(diagnosticEncounter)
  };
}

async function getDebugSnapshot() {
  const [settings, counts, repair] = await Promise.all([
    getSettings(),
    getCounts(),
    analyzeLibraryRepair()
  ]);
  return {
    generatedAt: new Date().toISOString(),
    version: chrome.runtime.getManifest().version,
    dbVersion: db.verno,
    settings,
    counts,
    repair: {
      totalWords: repair.totalWords,
      missingMetadata: repair.missingMetadata,
      duplicateGroups: repair.duplicateGroups.map((group) => ({
        key: group.key,
        exact: group.exact,
        surfaceForms: group.surfaceForms,
        count: group.items.length
      })),
      redundantCount: repair.redundantCount
    }
  };
}

if (__WC_DEV__) {
  globalThis.WC_DEBUG = {
    ping: () => ({ ok: true, version: chrome.runtime.getManifest().version, dev: true }),
    snapshot: getDebugSnapshot,
    settings: getSettings,
    counts: getCounts,
    library: analyzeLibraryRepair,
    encounters: getEncounterDiagnostics
  };
}

// ---- Adaptive Vocabulary Test, States & Personal Encounter Tracking ----

function validateVocabTestAnswers(answers) {
  if (!Array.isArray(answers) || answers.length !== ADAPTIVE_TOTAL_ITEMS) {
    throw new Error(`词汇量测试需要完成全部 ${ADAPTIVE_TOTAL_ITEMS} 题`);
  }
  const validChoices = new Set(["known", "vague", "unknown"]);
  let pseudoCount = 0;
  for (const answer of answers) {
    if (!answer || typeof answer.word !== "string" || !answer.word.trim()) {
      throw new Error("词汇量测试包含无效题目");
    }
    if (!validChoices.has(answer.choice)) {
      throw new Error("词汇量测试包含无效作答");
    }
    if (answer.isPseudo) {
      pseudoCount++;
    } else if (!Number.isFinite(Number(answer.rank)) || Number(answer.rank) <= 0) {
      throw new Error("词汇量测试题目缺少有效词频");
    }
  }
  if (pseudoCount !== 6) throw new Error("词汇量测试的拟词校验数据不完整");
}

async function submitVocabTest({ answers, enableAutoRecommend = true, apply = true }) {
  validateVocabTestAnswers(answers);
  const result = scoreAdaptiveTest(answers);
  if (!apply) {
    return { result, settings: await getSettings(), applied: false };
  }
  const settings = await saveSettings({
    vocabSize: result.estimatedVocab,
    vocabLevelLabel: result.levelLabel,
    recommendThreshold: result.recommendThreshold || result.estimatedVocab,
    autoRecommendEnabled: enableAutoRecommend !== false,
    vocabTestedAt: Date.now()
  });

  // Record real words answered "known" above threshold into vocabStates so they aren't immediately flagged
  const now = Date.now();
  const knownRows = [];
  for (const ans of answers || []) {
    if (ans?.isPseudo || !ans?.word) continue;
    if (ans.choice !== "known" && ans.known !== true) continue;
    const { lemma, rank } = analyzeEnglishWord(ans.word);
    if (lemma && rank > (result.recommendThreshold || result.estimatedVocab)) {
      knownRows.push({ lemma, status: "known", updatedAt: now });
    }
  }
  if (knownRows.length) {
    await db.vocabStates.bulkPut(knownRows);
  }
  return { result, settings };
}

function resolveVocabLemma(rawLemma, word) {
  const rawKey = String(rawLemma || "").trim().toLowerCase();
  const wordKey = String(word || "").trim().toLowerCase();
  if (!rawKey && !wordKey) throw new Error("word empty");

  const a1 = rawKey ? analyzeEnglishWord(rawKey).lemma : "";
  const a2 = wordKey ? analyzeEnglishWord(wordKey).lemma : "";
  const canonicalKey = a2 || a1 || rawKey || wordKey;
  if (!canonicalKey) throw new Error("invalid word");
  return { rawKey, wordKey, a1, a2, canonicalKey };
}

async function setVocabState({ word, lemma: rawLemma, status }) {
  const { rawKey, wordKey, a1, a2, canonicalKey } = resolveVocabLemma(rawLemma, word);
  const keysToClean = [...new Set([rawKey, wordKey, a1, a2, canonicalKey].filter(Boolean))];
  let savedState = null;

  if (status === "reset") {
    await db.vocabStates.bulkDelete(keysToClean);
  } else if (status === "known" || status === "ignored" || status === "familiar") {
    await db.transaction("rw", db.vocabStates, db.encounters, async () => {
      const prev = await db.vocabStates.get(canonicalKey);
      savedState = {
        ...prev,
        lemma: canonicalKey,
        status,
        masteryLevel: status === "known" ? 2 : status === "familiar" ? 1 : Math.max(0, Number(prev?.masteryLevel) || 0),
        updatedAt: Date.now()
      };
      await db.vocabStates.put(savedState);
      if (status === "known" || status === "ignored") {
        await db.encounters.bulkDelete(keysToClean);
      }
    });
  } else {
    throw new Error("invalid vocab status");
  }
  await notifyEntriesChanged();
  return { lemma: canonicalKey, status, ...learningInfoFromState(savedState) };
}

async function recordVocabReview({ word, lemma: rawLemma, rating }) {
  if (!["unknown", "vague", "known"].includes(rating)) throw new Error("invalid review rating");
  const { canonicalKey } = resolveVocabLemma(rawLemma, word);
  const now = Date.now();
  let savedState = null;

  await db.transaction("rw", db.vocabStates, async () => {
    const prev = await db.vocabStates.get(canonicalKey);
    const reviewCount = (Number(prev?.reviewCount) || 0) + 1;
    const knownStreak = rating === "known" ? (Number(prev?.knownStreak) || 0) + 1 : 0;
    const previousLevel = Math.max(0, Number(prev?.masteryLevel) || 0);
    let level = previousLevel;
    if (rating === "unknown") level = 0;
    else if (rating === "vague") level = 1;
    else level = Math.min(2, previousLevel + 1);
    const status = level >= 2 ? "known" : level === 1 ? "familiar" : "learning";

    savedState = {
      ...prev,
      lemma: canonicalKey,
      status,
      masteryLevel: level,
      reviewCount,
      knownStreak,
      lastRating: rating,
      firstReviewedAt: Number(prev?.firstReviewedAt) || now,
      lastReviewedAt: now,
      updatedAt: now
    };
    await db.vocabStates.put(savedState);
  });

  await notifyEntriesChanged();
  return { lemma: canonicalKey, ...learningInfoFromState(savedState) };
}

async function listVocabStates({ status, limit = 100 } = {}) {
  let col = status === "known" || status === "ignored"
    ? db.vocabStates.where("status").equals(status)
    : db.vocabStates.toCollection();
  const all = await col.toArray();
  all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { total: all.length, items: all.slice(0, limit) };
}

async function listEncounters({ limit = 80, minPages = 1, q = "" } = {}) {
  const query = String(q || "").trim().toLowerCase();
  const [settings, encounters, collectedWords, states] = await Promise.all([
    getSettings(),
    db.encounters.toArray(),
    db.words.toArray(),
    db.vocabStates.toArray()
  ]);

  const collectedSet = new Set();
  for (const w of collectedWords) {
    const lower = normalizeMatchText(w.text, "word");
    if (lower) collectedSet.add(lower);
    const { lemma } = analyzeEnglishWord(w.text);
    if (lemma) collectedSet.add(lemma);
  }
  const stateSet = new Set();
  for (const s of states) {
    if (s.status !== "known" && s.status !== "ignored") continue;
    if (s.lemma) {
      stateSet.add(s.lemma);
      const { lemma: canon } = analyzeEnglishWord(s.lemma);
      if (canon) stateSet.add(canon);
    }
  }

  const threshold = settings.recommendThreshold;
  const staleKeys = [];
  const mergedByCanon = new Map();

  for (const e of encounters) {
    const rawKey = String(e.lemma || "").trim().toLowerCase();
    const sampleLower = String(e.sampleWord || "").trim().toLowerCase();
    const analyzed = analyzeEnglishWord(e.sampleWord || e.lemma);
    const canon = analyzed.lemma || rawKey;

    // 清理旧版本规则残留的熟词/派生词或已收藏/已标记词条
    const isCollectedOrStated =
      collectedSet.has(rawKey) ||
      collectedSet.has(canon) ||
      (sampleLower && collectedSet.has(sampleLower)) ||
      stateSet.has(rawKey) ||
      stateSet.has(canon);

    if (isCollectedOrStated) {
      if (rawKey) staleKeys.push(rawKey);
      continue;
    }
    // Threshold and analyzer coverage control visibility only. Retain the raw
    // encounter history so lowering the threshold can restore it.
    if (!analyzed.rank || analyzed.rank <= threshold) continue;

    const normalized = { ...e, rank: analyzed.rank };
    const existing = mergedByCanon.get(canon);
    if (!existing) {
      mergedByCanon.set(canon, normalized);
    } else if (
      (normalized.pageCount || 0) > (existing.pageCount || 0) ||
      (normalized.totalCount || 0) > (existing.totalCount || 0)
    ) {
      mergedByCanon.set(canon, {
        ...normalized,
        pageCount: Math.max(normalized.pageCount || 0, existing.pageCount || 0),
        totalCount: Math.max(normalized.totalCount || 0, existing.totalCount || 0)
      });
    }
  }

  if (staleKeys.length) {
    db.encounters.bulkDelete(staleKeys).catch(() => {});
  }

  const filtered = [...mergedByCanon.values()].filter((e) => {
    if ((e.pageCount || 0) < minPages) return false;
    if (query) {
      return (
        String(e.lemma || "").includes(query) ||
        String(e.sampleWord || "").toLowerCase().includes(query) ||
        String(e.sampleContext || "").toLowerCase().includes(query)
      );
    }
    return true;
  });

  filtered.sort(
    (a, b) =>
      (b.pageCount || 0) - (a.pageCount || 0) ||
      (b.totalCount || 0) - (a.totalCount || 0) ||
      (b.lastSeenAt || 0) - (a.lastSeenAt || 0)
  );
  return { total: filtered.length, items: filtered.slice(0, limit) };
}

async function analyzePageWords({ pageUrl, pageTitle, senderTabUrl, senderTabTitle, words }) {
  const settings = await getSettings();
  if (!settings.autoRecommendEnabled) {
    return { enabled: false, minEncounters: settings.minEncounters, recommendations: [] };
  }
  const list = Array.isArray(words) ? words : [];
  if (!list.length) {
    return { enabled: true, minEncounters: settings.minEncounters, recommendations: [] };
  }

  const topLevelSenderUrl = /^(https?|file):/i.test(String(senderTabUrl || "")) ? String(senderTabUrl) : "";
  const effectivePageUrl = topLevelSenderUrl || String(pageUrl || "");
  const effectivePageTitle = String((topLevelSenderUrl && senderTabTitle) || pageTitle || "");
  const pageKey = toEncounterPageKey(effectivePageUrl) || String(effectivePageUrl || "").slice(0, 500);
  const threshold = settings.recommendThreshold;

  // Deduplicate incoming page words by lemma
  const byLemma = new Map();
  for (const entry of list.slice(0, 3000)) {
    const raw = typeof entry === "string" ? entry : entry?.word;
    const context = typeof entry === "object" ? String(entry?.context || "").trim().slice(0, 320) : "";
    const { lemma, rank } = analyzeEnglishWord(raw);
    if (!lemma || rank <= threshold) continue;
    if (!byLemma.has(lemma)) {
      byLemma.set(lemma, {
        lemma,
        sampleWord: String(raw || lemma).trim(),
        rank,
        context,
        surfaceForms: new Set([String(raw || lemma).trim().toLowerCase()])
      });
    } else {
      byLemma.get(lemma).surfaceForms.add(String(raw || lemma).trim().toLowerCase());
    }
  }

  if (!byLemma.size) {
    return { enabled: true, minEncounters: settings.minEncounters, recommendations: [] };
  }

  const candidateLemmas = [...byLemma.keys()];
  const [collectedWords, existingStates] = await Promise.all([
    db.words.toArray(),
    db.vocabStates.bulkGet(candidateLemmas)
  ]);

  const collectedSet = new Set();
  for (const w of collectedWords) {
    const lower = normalizeMatchText(w.text, "word");
    if (lower) collectedSet.add(lower);
    const { lemma } = analyzeEnglishWord(w.text);
    if (lemma) collectedSet.add(lemma);
  }

  const stateMap = new Map();
  for (let i = 0; i < candidateLemmas.length; i++) {
    if (existingStates[i]) stateMap.set(candidateLemmas[i], existingStates[i]);
  }
  const now = Date.now();
  const recommendations = [];
  let encountersChanged = false;

  // Read-modify-write must stay in one rw transaction. Otherwise concurrent
  // tabs/frames can both derive the same next count and overwrite each other.
  await db.transaction("rw", db.encounters, async () => {
    const existingEncounters = await db.encounters.bulkGet(candidateLemmas);
    const encMap = new Map();
    for (let i = 0; i < candidateLemmas.length; i++) {
      if (existingEncounters[i]) encMap.set(candidateLemmas[i], existingEncounters[i]);
    }

    const toPut = [];
    for (const [lemma, info] of byLemma.entries()) {
      const state = stateMap.get(lemma);
      if (collectedSet.has(lemma) || state?.status === "known" || state?.status === "ignored") continue;

      const prev = encMap.get(lemma);
      const hadPageKeys = Array.isArray(prev?.pageKeys);
      const prevKeys = new Set(hadPageKeys ? prev.pageKeys : []);
      const priorTrackedCount = prevKeys.size;
      const previousCount = Math.max(0, Number(prev?.pageCount) || 0);
      const isNewPage = !!pageKey && !prevKeys.has(pageKey);
      // Records from the pre-pageKeys implementation already represent an
      // unknown set of pages. Adopt the current page without counting it twice.
      const adoptLegacyPage = !!prev && previousCount > 0 && !hadPageKeys && !!pageKey;
      if (isNewPage || adoptLegacyPage) prevKeys.add(pageKey);

      let pageCount;
      let totalCount;
      if (!prev) {
        pageCount = 1;
        totalCount = 1;
        encountersChanged = true;
      } else if (adoptLegacyPage) {
        pageCount = Math.max(1, previousCount);
        totalCount = Math.max(Number(prev.totalCount) || 0, pageCount);
      } else {
        pageCount = previousCount + (isNewPage ? 1 : 0);
        if (!pageCount) pageCount = Math.max(1, priorTrackedCount);
        totalCount = Math.max(
          (Number(prev.totalCount) || 0) + (isNewPage ? 1 : 0),
          pageCount
        );
        if (isNewPage) encountersChanged = true;
      }

      const record = {
        lemma,
        sampleWord: prev?.sampleWord || info.sampleWord,
        rank: info.rank,
        // Keep every identity: truncating this set makes later unique pages
        // indistinguishable from revisits and freezes pageCount.
        pageKeys: [...prevKeys],
        pageCount,
        totalCount,
        sampleContext: info.context || prev?.sampleContext || "",
        lastPageTitle: effectivePageTitle || prev?.lastPageTitle || "",
        lastPageUrl: effectivePageUrl || prev?.lastPageUrl || "",
        lastSeenAt: now
      };
      if (!prev || isNewPage || adoptLegacyPage || (!prev.sampleContext && info.context)) {
        toPut.push(record);
      }

      if (pageCount >= settings.minEncounters) {
        recommendations.push({
          lemma,
          word: info.sampleWord,
          surfaceForms: [...info.surfaceForms],
          rank: info.rank,
          pageCount,
          totalCount
        });
      }
    }

    if (toPut.length) await db.encounters.bulkPut(toPut);
  });

  // Cap total stored encounters to keep IndexedDB lean (keep highest-value / most recent 2000)
  const encTotal = await db.encounters.count();
  if (encTotal > 2500) {
    const allEnc = await db.encounters.toArray();
    allEnc.sort((a, b) => (a.pageCount || 0) - (b.pageCount || 0) || (a.lastSeenAt || 0) - (b.lastSeenAt || 0));
    const trimKeys = allEnc.slice(0, encTotal - 2000).map((x) => x.lemma);
    if (trimKeys.length) await db.encounters.bulkDelete(trimKeys);
  }

  if (encountersChanged) await notifyEncountersChanged();

  return {
    enabled: true,
    minEncounters: settings.minEncounters,
    recommendations
  };
}

async function lookupPreview({ word, context = "" }) {
  const trimmed = String(word || "").trim();
  if (!trimmed) return { ok: false, translation: "", provider: "", details: null };
  const [dictData, llmRes] = await Promise.all([
    fetchDictionaryData(trimmed),
    sendToOffscreen({ type: "TRANSLATE", text: trimmed, kind: "word", context: String(context || "").trim() }).catch(() => ({
      translation: "",
      provider: "",
      details: null,
      pending: true
    }))
  ]);
  const mergedDetails = mergeWordDetails(null, dictData, llmRes?.details);
  const translation = String(llmRes?.translation || "").trim();
  let provider = String(llmRes?.provider || "");
  if (dictData && provider.includes("WebLLM")) provider = "词典 + WebLLM";
  else if (dictData && !translation) provider = "词典释义（本地 AI 未就绪）";
  return {
    ok: Boolean(translation || mergedDetails),
    translation,
    provider,
    details: mergedDetails,
    pending: llmRes?.pending === true
  };
}

// ---- Offscreen lifecycle ----

let _creatingOffscreen = null;

async function ensureOffscreen() {
  if (!chrome.offscreen) return;
  if (_creatingOffscreen) {
    await _creatingOffscreen;
    return;
  }
  _creatingOffscreen = (async () => {
    try {
      const existing = await chrome.offscreen.hasDocument?.();
      if (existing) return;
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["WORKERS", "AUDIO_PLAYBACK"],
        justification: "Host WebLLM translation client (WebGPU) and pronunciation audio playback"
      });
    } catch (e) {
      const msg = String(e?.message || e);
      if (!msg.includes("single offscreen")) {
        console.warn("[WC] ensureOffscreen failed:", msg);
      }
    }
  })();
  try {
    await _creatingOffscreen;
  } finally {
    _creatingOffscreen = null;
  }
}

async function sendToOffscreen(msg) {
  await ensureOffscreen();
  const payload = { ...msg, _wcTarget: "offscreen" };
  try {
    return await chrome.runtime.sendMessage(payload);
  } catch (e) {
    const errMsg = String(e?.message || e);
    if (errMsg.includes("Receiving end does not exist") || errMsg.includes("Could not establish connection")) {
      await ensureOffscreen();
      return await chrome.runtime.sendMessage(payload);
    }
    throw e;
  }
}

async function translateAndPersistEntry({ kind, id, text, context, notify = true }) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId < 1) throw new Error("invalid id");
  if (kind !== "word" && kind !== "sentence") throw new Error("invalid kind");
  const trimmed = String(text || "").trim();
  if (!trimmed) throw new Error("text empty");
  if (trimmed.length > 2000) throw new Error("text too long (>2000)");

  const table = kind === "sentence" ? db.sentences : db.words;
  const existing = await table.get(numId);
  const effectiveContext = kind === "word" ? String(context ?? existing?.context ?? "").trim() : "";

  const [dictData, result] = await Promise.all([
    kind === "word" ? fetchDictionaryData(trimmed) : Promise.resolve(null),
    sendToOffscreen({ type: "TRANSLATE", text: trimmed, kind, context: effectiveContext })
  ]);

  const mergedDetails =
    kind === "word" ? mergeWordDetails(existing?.details, dictData, result?.details) : null;

  if (result?.pending) {
    if (existing && mergedDetails) {
      await table.update(numId, { details: mergedDetails });
      if (notify !== false) await notifyEntriesChanged();
    }
    return {
      ok: false,
      pending: true,
      status: result.status || "unsupported",
      error: result.provider || "翻译引擎尚未就绪",
      details: mergedDetails
    };
  }

  const translation = String(result?.translation || "").trim();
  let provider = String(result?.provider || "");
  if (!translation) {
    if (existing) {
      const failPatch = {
        translation: "",
        provider: provider || "翻译失败"
      };
      if (mergedDetails) failPatch.details = mergedDetails;
      await table.update(numId, failPatch);
      if (notify !== false) await notifyEntriesChanged();
    }
    return { ok: false, pending: false, error: provider || "翻译失败", details: mergedDetails };
  }

  if (dictData && provider.includes("WebLLM")) {
    provider = "词典 + WebLLM";
  }

  if (existing) {
    await table.update(numId, {
      translation,
      provider,
      ...(mergedDetails ? { details: mergedDetails } : {})
    });
    if (notify !== false) await notifyEntriesChanged();
  }
  return { ok: true, kind, id: numId, translation, provider, details: mergedDetails };
}

let _translatingPendingPromise = null;

async function translatePendingEntries({ includeFailed = false } = {}) {
  if (_translatingPendingPromise) return await _translatingPendingPromise;

  _translatingPendingPromise = (async () => {
    const status = await sendToOffscreen({ type: "TRANSLATOR_STATUS" });
    if (status?.status !== "ready") {
      return { total: 0, updated: 0, failed: 0, skipped: true };
    }

    const matchPending = (item) => {
      if (String(item.translation || "").trim()) return false;
      return includeFailed || item.provider === PENDING_TRANSLATION_PROVIDER || !item.provider;
    };

    const [words, sentences] = await Promise.all([
      db.words.filter(matchPending).toArray(),
      db.sentences.filter(matchPending).toArray()
    ]);
    const pending = [
      ...words.map((item) => ({ ...item, kind: "word" })),
      ...sentences.map((item) => ({ ...item, kind: "sentence" }))
    ].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    let updated = 0;
    let failed = 0;
    for (const item of pending) {
      try {
        const result = await translateAndPersistEntry({ ...item, notify: false });
        if (result.ok) updated++;
        else if (result.pending) break;
        else failed++;
      } catch (e) {
        failed++;
        try {
          await updateTranslation({
            kind: item.kind,
            id: item.id,
            translation: "",
            provider: "翻译失败：" + String(e?.message || e),
            notify: false
          });
        } catch {
          // The entry may have been deleted while the translation was running.
        }
      }
    }
    if (updated > 0) await notifyEntriesChanged();
    return { total: pending.length, updated, failed };
  })();

  try {
    return await _translatingPendingPromise;
  } finally {
    _translatingPendingPromise = null;
  }
}

// ---- Badge helper ----

async function flashBadge(tabId, text, color) {
  try {
    const target = tabId != null ? { tabId } : {};
    await chrome.action.setBadgeBackgroundColor({ ...target, color });
    await chrome.action.setBadgeText({ ...target, text });
    setTimeout(async () => {
      try {
        await chrome.action.setBadgeText({ ...target, text: "" });
      } catch {
        // Tab may have closed.
      }
    }, 2200);
  } catch {
    // Ignore badge errors on closed/restricted tabs.
  }
}

// ---- Inject + send helper ----

async function dispatchCollectToTab(tabId, payload, frameId) {
  const sendOpts = frameId != null ? { frameId } : undefined;
  try {
    await chrome.tabs.sendMessage(tabId, payload, sendOpts);
    return true;
  } catch {
    try {
      const target = frameId != null ? { tabId, frameIds: [frameId] } : { tabId };
      await chrome.scripting.insertCSS({ target, files: ["contentStyle.css"] });
      await chrome.scripting.executeScript({ target, files: ["translator.js", "contentScript.js"] });
      await chrome.tabs.sendMessage(tabId, payload, sendOpts);
      return true;
    } catch (error) {
      console.warn("[WC] collect selection failed:", error);
      await flashBadge(tabId, "!", "#b42318");
      return false;
    }
  }
}

// ---- Context menus ----

const MENU_WORD = "wc-add-word";
const MENU_SENTENCE = "wc-add-sentence";

function removeAllContextMenus() {
  return new Promise((resolve, reject) => {
    chrome.contextMenus.removeAll(() => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

function createContextMenu(options) {
  return new Promise((resolve, reject) => {
    chrome.contextMenus.create(options, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

async function setupContextMenus() {
  if (!chrome.contextMenus) return;
  await removeAllContextMenus();
  await createContextMenu({
    id: MENU_WORD,
    title: '加入单词库："%s"',
    contexts: ["selection"]
  });
  await createContextMenu({
    id: MENU_SENTENCE,
    title: '加入句子库："%s"',
    contexts: ["selection"]
  });
}

chrome.runtime.onInstalled.addListener(() => {
  (async () => {
    try {
      await setupContextMenus();
    } catch (e) {
      console.error("[WC] context menu setup failed:", String(e?.message || e));
    }
    await ensureOffscreen();
  })();
});

chrome.runtime.onStartup?.addListener(() => {
  ensureOffscreen();
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  const kind = info.menuItemId === MENU_SENTENCE ? "sentence" : info.menuItemId === MENU_WORD ? "word" : null;
  if (!kind) return;
  const payload = { type: "CONTEXT_ADD", kind, selectionText: info.selectionText || "" };
  const frameId = info.frameId ?? 0;
  dispatchCollectToTab(tab.id, payload, frameId);
});

// ---- Keyboard shortcuts ----

chrome.commands?.onCommand.addListener((command) => {
  (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return;

      if (command === "collect-word" || command === "collect-sentence") {
        const kind = command === "collect-sentence" ? "sentence" : "word";
        await dispatchCollectToTab(tab.id, { type: "CONTEXT_ADD", kind, selectionText: "" }, 0);
        return;
      }

      if (command === "toggle-highlight") {
        const current = await getSettings();
        const next = await saveSettings({ highlightingEnabled: !current.highlightingEnabled });
        await flashBadge(tab.id, next.highlightingEnabled ? "ON" : "OFF", next.highlightingEnabled ? "#18794e" : "#667085");
        try {
          await chrome.tabs.sendMessage(tab.id, {
            type: "SHOW_TOAST",
            text: next.highlightingEnabled ? "已开启页面词库高亮" : "已暂停页面词库高亮"
          });
        } catch {
          // Content script may not be active on chrome:// tabs.
        }
      }
    } catch (error) {
      console.warn("[WC] command failed:", command, error);
    }
  })();
});

// ---- Message handlers ----

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const type = msg?.type;

  // Only the offscreen document handles targeted relay messages. Without this
  // guard, both the service worker and offscreen document can race to answer.
  if (msg?._wcTarget === "offscreen") return;

  if (type === "_WC_TRANSLATOR_READY") {
    (async () => {
      try {
        sendResponse({ ok: true, ...(await translatePendingEntries()) });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  }

  // Forward translation and audio playback requests to offscreen
  if (type === "TRANSLATE" || type === "TRANSLATOR_STATUS" || type === "TRANSLATOR_INIT" || type === "PLAY_AUDIO") {
    (async () => {
      try {
        const res = await sendToOffscreen(msg);
        sendResponse(res);
      } catch (e) {
        if (type === "TRANSLATOR_STATUS") {
          sendResponse({ status: "error", error: String(e?.message || e) });
        } else if (type === "TRANSLATOR_INIT" || type === "PLAY_AUDIO") {
          sendResponse({ ok: false, error: String(e?.message || e) });
        } else {
          sendResponse({ translation: "", provider: String(e?.message || e), details: null });
        }
      }
    })();
    return true;
  }

  // Directly handled messages
  (async () => {
    try {
      if (type === "ADD_ENTRY") {
        const item = await addEntry(msg);
        sendResponse({ ok: true, item });
        return;
      }
      if (type === "UPDATE_TRANSLATION") {
        const r = await updateTranslation({
          kind: msg?.kind,
          id: msg?.id,
          translation: msg?.translation,
          provider: msg?.provider,
          details: msg?.details,
          notify: msg?.notify
        });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "UPDATE_ENTRY") {
        const r = await updateEntry({
          kind: msg?.kind,
          id: msg?.id,
          text: msg?.text,
          translation: msg?.translation,
          provider: msg?.provider,
          note: msg?.note,
          context: msg?.context,
          details: msg?.details,
          notify: msg?.notify
        });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "NOTIFY_ENTRIES_CHANGED") {
        await notifyEntriesChanged();
        sendResponse({ ok: true });
        return;
      }
      if (type === "TRANSLATE_ENTRY") {
        const r = await translateAndPersistEntry({
          kind: msg?.kind,
          id: msg?.id,
          text: msg?.text,
          context: msg?.context,
          notify: msg?.notify
        });
        sendResponse(r);
        return;
      }
      if (type === "TRANSLATE_PENDING") {
        const r = await translatePendingEntries({ includeFailed: msg?.includeFailed === true });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "LIST_ENTRIES") {
        const rawOffset = Number(msg?.offset ?? 0);
        const rawLimit = Number(msg?.limit ?? 50);
        const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
        const { items, total } = await listEntries({
          kind: msg?.kind,
          q: msg?.q,
          offset,
          limit,
          sort: msg?.sort || "newest",
          translationFilter: msg?.translationFilter || "all"
        });
        sendResponse({ ok: true, items, total });
        return;
      }
      if (type === "LIST_MARK_ENTRIES") {
        const { items } = await listMarkEntries({ pageUrl: msg?.pageUrl });
        sendResponse({ ok: true, items });
        return;
      }
      if (type === "DELETE_ENTRY") {
        const id = Number(msg?.id);
        if (!Number.isFinite(id)) throw new Error("invalid id");
        const kind = msg?.kind;
        if (kind !== "word" && kind !== "sentence") throw new Error("invalid kind");
        await deleteEntry(kind, id);
        sendResponse({ ok: true });
        return;
      }
      if (type === "BATCH_DELETE") {
        const r = await batchDelete(msg?.items);
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "IMPORT_ENTRIES") {
        const r = await importEntries(msg?.data);
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "EXPORT_ALL") {
        const data = await exportAll();
        sendResponse({ ok: true, data });
        return;
      }
      if (type === "GET_COUNTS") {
        const counts = await getCounts();
        sendResponse({ ok: true, counts });
        return;
      }
      if (type === "GET_SETTINGS") {
        const settings = await getSettings();
        sendResponse({ ok: true, settings });
        return;
      }
      if (type === "UPDATE_SETTINGS") {
        const settings = await saveSettings(msg?.settings);
        sendResponse({ ok: true, settings });
        return;
      }
      if (type === "NEXT_VOCAB_ITEM") {
        const next = getNextAdaptiveItem(msg?.history || [], msg?.stage2Plan || null);
        sendResponse({ ok: true, ...next });
        return;
      }
      if (type === "SUBMIT_VOCAB_TEST") {
        const r = await submitVocabTest({
          answers: msg?.answers,
          enableAutoRecommend: msg?.enableAutoRecommend,
          apply: msg?.apply === true
        });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "ANALYZE_PAGE_WORDS") {
        const r = await analyzePageWords({
          pageUrl: msg?.pageUrl,
          pageTitle: msg?.pageTitle,
          senderTabUrl: _sender?.tab?.url,
          senderTabTitle: _sender?.tab?.title,
          words: msg?.words
        });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "SET_VOCAB_STATE") {
        const r = await setVocabState({
          word: msg?.word,
          lemma: msg?.lemma,
          status: msg?.status
        });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "REVIEW_WORD") {
        const r = await recordVocabReview({
          word: msg?.word,
          lemma: msg?.lemma,
          rating: msg?.rating
        });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "LIST_ENCOUNTERS") {
        const r = await listEncounters({
          limit: Number(msg?.limit) || 80,
          minPages: Number(msg?.minPages) || 1,
          q: msg?.q || ""
        });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (__WC_DEV__ && type === "GET_ENCOUNTER_DIAGNOSTICS") {
        const r = await getEncounterDiagnostics();
        sendResponse({ ok: true, ...r });
        return;
      }
      if (__WC_DEV__ && type === "GET_DEBUG_SNAPSHOT") {
        const r = await getDebugSnapshot();
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "LIST_VOCAB_STATES") {
        const r = await listVocabStates({
          status: msg?.status,
          limit: Number(msg?.limit) || 100
        });
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "ANALYZE_LIBRARY_REPAIR") {
        const r = await analyzeLibraryRepair();
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "REPAIR_WORD_METADATA") {
        const r = await repairWordMetadata();
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "MERGE_DUPLICATE_GROUPS") {
        const r = await mergeDuplicateGroups(msg?.keepIds);
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "UNDO_LIBRARY_REPAIR") {
        const r = await undoLastLibraryRepair();
        sendResponse({ ok: true, ...r });
        return;
      }
      if (type === "LOOKUP_PREVIEW") {
        const r = await lookupPreview({
          word: msg?.word,
          context: msg?.context
        });
        sendResponse(r);
        return;
      }
      sendResponse({ ok: false, error: "未知消息类型：" + String(type) });
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true;
});
