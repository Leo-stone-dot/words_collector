/* 共享翻译实现：通过 chrome.runtime 转发到 service worker 中的 WebLLM 引擎。
 * 被 content script、popup 与 manager 页共用，避免重复实现。 */
(() => {
  if (window.WCTranslator) return;

  function supported() {
    return !!(typeof chrome !== "undefined" && chrome?.runtime?.sendMessage);
  }

  async function send(type, payload) {
    if (!supported()) {
      return { status: "unsupported", translation: "", provider: "" };
    }
    const res = await chrome.runtime.sendMessage({ type, ...(payload || {}) });
    return res || {};
  }

  /** 返回 "unsupported" | "needs-download" | "needs-init" | "loading" | "ready" | "error" */
  async function status() {
    if (!supported()) return "unsupported";
    try {
      const r = await send("TRANSLATOR_STATUS");
      return r?.status || "unsupported";
    } catch {
      return "unsupported";
    }
  }

  async function translate(text, kind, context = "") {
    const trimmed = String(text || "").trim();
    if (!trimmed) return { translation: "", provider: "", details: null };
    if (trimmed.length > 2000) return { translation: "", provider: "文本过长，跳过翻译", details: null };
    try {
      const r = await send("TRANSLATE", { text: trimmed, kind, context });
      return {
        translation: r?.translation || "",
        provider: r?.provider || "",
        details: r?.details || null,
        pending: r?.pending === true,
        status: r?.status || ""
      };
    } catch (e) {
      return { translation: "", provider: "翻译失败：" + String(e?.message || e), details: null };
    }
  }

  async function translateEntry({ kind, id, text, context = "" }) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return { ok: false, translation: "", provider: "", details: null };
    if (trimmed.length > 2000) {
      return { ok: false, translation: "", provider: "文本过长，跳过翻译", details: null };
    }
    try {
      const r = await send("TRANSLATE_ENTRY", { kind, id, text: trimmed, context });
      return {
        ok: r?.ok === true,
        pending: r?.pending === true,
        status: r?.status || "",
        translation: r?.translation || "",
        provider: r?.provider || r?.error || "",
        details: r?.details || null
      };
    } catch (e) {
      return {
        ok: false,
        translation: "",
        provider: "翻译失败：" + String(e?.message || e),
        details: null
      };
    }
  }

  window.WCTranslator = { supported, status, translate, translateEntry };
})();
