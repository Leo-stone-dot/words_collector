/* global Dexie */

importScripts("vendor/dexie.min.js");

const db = new Dexie("words_collector");
db.version(1).stores({
  entries: "++id, kind, createdAt, [kind+createdAt], text, pageUrl"
});

// v2：拆分为两张表（words / sentences）。保留 entries 作为历史表，upgrade 时迁移。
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
    // 避免重复迁移/老表继续被展示：清空历史表
    await legacy.clear();
  });

function toPageKey(urlStr) {
  try {
    const u = new URL(String(urlStr || ""));
    // 忽略 query/hash，避免同一页面刷新/重定向参数导致匹配不上
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}

// v3：为 words/sentences 增加 pageKey 索引（用于更稳的“同页面”匹配）。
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
      words.bulkPut(
        wAll.map((x) => ({
          ...x,
          pageKey: x.pageKey || toPageKey(x.pageUrl)
        }))
      ),
      sentences.bulkPut(
        sAll.map((x) => ({
          ...x,
          pageKey: x.pageKey || toPageKey(x.pageUrl)
        }))
      )
    ]);
  });

function detectLangPair(text) {
  // 粗略判断：包含 CJK 则认为中文，否则认为英文
  const hasCJK = /[\u3040-\u30ff\u3400-\u9fff]/.test(text);
  if (hasCJK) return { from: "zh-CN", to: "en" };
  return { from: "en", to: "zh-CN" };
}

async function translateViaMyMemory(text) {
  const { from, to } = detectLangPair(text);
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${from}|${to}`;
  const resp = await fetch(url, { method: "GET" });
  if (!resp.ok) throw new Error(`翻译请求失败：${resp.status}`);
  const json = await resp.json();
  const translated = json?.responseData?.translatedText;
  if (!translated) return { translation: "", provider: "MyMemory" };
  return { translation: translated, provider: `MyMemory ${from}->${to}` };
}

async function addEntry(msg) {
  const { kind, text, pageUrl, pageTitle, startXPath, startOffset, endXPath, endOffset } = msg || {};
  const trimmed = String(text || "").trim();
  if (!trimmed) throw new Error("文本为空");
  if (trimmed.length > 2000) throw new Error("文本过长（>2000）");
  if (kind !== "word" && kind !== "sentence") throw new Error("kind 不合法");

  let translation = "";
  let provider = "";
  try {
    const r = await translateViaMyMemory(trimmed);
    translation = r.translation;
    provider = r.provider;
  } catch (e) {
    // 翻译失败也允许收藏
    translation = "";
    provider = `翻译失败：${String(e?.message || e)}`;
  }

  const now = Date.now();
  const resolvedPageUrl = pageUrl || "";
  const pageKey = toPageKey(resolvedPageUrl);
  const item = {
    kind,
    text: trimmed,
    translation,
    provider,
    pageUrl: resolvedPageUrl,
    pageKey,
    pageTitle: pageTitle || "",
    createdAt: now
  };

  // 句子标记重放信息（来自 content script 的 Range 定位）
  if (kind === "sentence" && startXPath && endXPath) {
    item.startXPath = String(startXPath);
    item.endXPath = String(endXPath);
    if (Number.isFinite(Number(startOffset))) item.startOffset = Number(startOffset);
    if (Number.isFinite(Number(endOffset))) item.endOffset = Number(endOffset);
  }

  const table = kind === "sentence" ? db.sentences : db.words;
  // 简单去重：同表内 text + pageUrl 近似不重复
  const exists = await table.where("text").equals(item.text).and((x) => x.pageUrl === item.pageUrl).first();
  if (exists) return { ...exists, kind, duplicated: true };

  const { kind: _, ...payload } = item;
  const id = await table.add(payload);
  return { ...item, id };
}

async function listEntries({ kind, q, offset, limit }) {
  const query = String(q || "").trim().toLowerCase();

  const filterFn = query
    ? (x) => {
        return (
          String(x.text || "").toLowerCase().includes(query) ||
          String(x.translation || "").toLowerCase().includes(query) ||
          String(x.pageUrl || "").toLowerCase().includes(query)
        );
      }
    : null;

  async function listFromTable(table, k) {
    let col = table.orderBy("createdAt").reverse();
    if (filterFn) col = col.filter(filterFn);
    const total = await col.count();
    // 为了合并分页：各表取到 offset+limit 后在内存里 merge
    const chunk = await col.limit(offset + limit).toArray();
    return {
      total,
      items: chunk.map((x) => ({ ...x, kind: k }))
    };
  }

  if (kind === "word") {
    const r = await listFromTable(db.words, "word");
    return { total: r.total, items: r.items.slice(offset, offset + limit) };
  }
  if (kind === "sentence") {
    const r = await listFromTable(db.sentences, "sentence");
    return { total: r.total, items: r.items.slice(offset, offset + limit) };
  }

  const [w, s] = await Promise.all([listFromTable(db.words, "word"), listFromTable(db.sentences, "sentence")]);
  const merged = [...w.items, ...s.items].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { total: w.total + s.total, items: merged.slice(offset, offset + limit) };
}

async function listPageEntries({ kind, pageUrl, limit }) {
  const url = String(pageUrl || "");
  const pageKey = toPageKey(url);
  if (!url && !pageKey) return { items: [] };
  const lim = Math.min(500, Math.max(1, Number(limit || 200)));
  if (kind === "sentence") {
    let items = [];
    if (url) items = await db.sentences.where("pageUrl").equals(url).toArray();
    if (!items.length && pageKey) items = await db.sentences.where("pageKey").equals(pageKey).toArray();
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { items: items.slice(0, lim).map((x) => ({ ...x, kind: "sentence" })) };
  }
  if (kind === "word") {
    let items = [];
    if (url) items = await db.words.where("pageUrl").equals(url).toArray();
    if (!items.length && pageKey) items = await db.words.where("pageKey").equals(pageKey).toArray();
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { items: items.slice(0, lim).map((x) => ({ ...x, kind: "word" })) };
  }
  return { items: [] };
}

async function deleteEntry(kind, id) {
  const table = kind === "sentence" ? db.sentences : db.words;
  await table.delete(id);
}

async function exportAll() {
  const [words, sentences] = await Promise.all([db.words.toArray(), db.sentences.toArray()]);
  words.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  sentences.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return {
    version: 1,
    exportedAt: Date.now(),
    words,
    sentences
  };
}

async function getCounts() {
  const words = await db.words.count();
  const sentences = await db.sentences.count();
  return { words, sentences };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      const type = msg?.type;
      if (type === "ADD_ENTRY") {
        const item = await addEntry(msg);
        sendResponse({ ok: true, item });
        return;
      }
      if (type === "LIST_ENTRIES") {
        const offset = Number(msg?.offset || 0);
        const limit = Math.min(200, Number(msg?.limit || 50));
        const { items, total } = await listEntries({
          kind: msg?.kind,
          q: msg?.q,
          offset: Number.isFinite(offset) ? offset : 0,
          limit: Number.isFinite(limit) ? limit : 50
        });
        sendResponse({ ok: true, items, total });
        return;
      }
      if (type === "LIST_PAGE_ENTRIES") {
        const kind = msg?.kind;
        if (kind !== "word" && kind !== "sentence") throw new Error("kind 不合法");
        const { items } = await listPageEntries({ kind, pageUrl: msg?.pageUrl, limit: msg?.limit });
        sendResponse({ ok: true, items });
        return;
      }
      if (type === "DELETE_ENTRY") {
        const id = Number(msg?.id);
        if (!Number.isFinite(id)) throw new Error("id 不合法");
        const kind = msg?.kind;
        if (kind !== "word" && kind !== "sentence") throw new Error("kind 不合法");
        await deleteEntry(kind, id);
        sendResponse({ ok: true });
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
      if (type === "TRANSLATE") {
        const text = String(msg?.text || "").trim();
        const r = await translateViaMyMemory(text);
        sendResponse({ ok: true, ...r });
        return;
      }

      sendResponse({ ok: false, error: `未知消息类型：${String(type)}` });
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();

  return true;
});
