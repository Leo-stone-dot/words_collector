const $ = (id) => document.getElementById(id);

let offset = 0;
const limit = 50;
let lastQueryKey = "";

async function sendMessage(msg) {
  return await chrome.runtime.sendMessage(msg);
}

function formatTime(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(
    d.getHours()
  ).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function kindLabel(kind) {
  if (kind === "word") return "单词";
  if (kind === "sentence") return "句子";
  return kind;
}

function renderRow(item) {
  const tr = document.createElement("tr");
  const url = item.pageUrl || "";
  tr.innerHTML = `
    <td><span class="tag ${item.kind}">${kindLabel(item.kind)}</span></td>
    <td>${escapeHtml(item.text)}</td>
    <td>${escapeHtml(item.translation || "")}<div class="muted">${escapeHtml(item.provider || "")}</div></td>
    <td><a class="mono" href="${escapeAttr(url)}" target="_blank" rel="noreferrer">${escapeHtml(url)}</a></td>
    <td class="muted">${formatTime(item.createdAt)}</td>
    <td>
      <button class="btn" data-kind="${escapeAttr(item.kind)}" data-del="${item.id}" type="button">删除</button>
    </td>
  `;
  return tr;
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

function setStatus(text) {
  $("status").textContent = text || "";
}

function currentQueryKey() {
  return JSON.stringify({ q: $("q").value.trim(), kind: $("kind").value });
}

async function load({ reset }) {
  const q = $("q").value.trim();
  const kind = $("kind").value;
  const queryKey = currentQueryKey();
  if (reset || queryKey !== lastQueryKey) {
    offset = 0;
    $("rows").innerHTML = "";
    lastQueryKey = queryKey;
  }

  $("loadMore").disabled = true;
  setStatus("加载中…");
  const res = await sendMessage({ type: "LIST_ENTRIES", kind, q, offset, limit });
  if (!res?.ok) {
    setStatus(res?.error || "加载失败");
    $("loadMore").disabled = false;
    return;
  }

  const { items, total } = res;
  for (const it of items) {
    $("rows").appendChild(renderRow(it));
  }
  offset += items.length;
  $("meta").textContent = `共 ${total} 条，已显示 ${offset} 条`;
  setStatus("");
  $("loadMore").disabled = offset >= total;
}

$("refresh").addEventListener("click", () => load({ reset: true }).catch((e) => setStatus(String(e?.message || e))));
$("loadMore").addEventListener("click", () => load({ reset: false }).catch((e) => setStatus(String(e?.message || e))));
$("q").addEventListener("input", () => {
  // 轻量防抖
  window.clearTimeout(window.__wc_t);
  window.__wc_t = window.setTimeout(() => load({ reset: true }).catch((e) => setStatus(String(e?.message || e))), 250);
});
$("kind").addEventListener("change", () => load({ reset: true }).catch((e) => setStatus(String(e?.message || e))));

$("rows").addEventListener("click", async (e) => {
  const btn = e.target?.closest?.("button[data-del]");
  if (!btn) return;
  const id = Number(btn.dataset.del);
  if (!Number.isFinite(id)) return;
  const kind = btn.dataset.kind;
  if (kind !== "word" && kind !== "sentence") return;
  if (!confirm(`确定删除 #${id} 吗？`)) return;
  setStatus("删除中…");
  const res = await sendMessage({ type: "DELETE_ENTRY", kind, id });
  if (!res?.ok) {
    setStatus(res?.error || "删除失败");
    return;
  }
  await load({ reset: true });
});

$("export").addEventListener("click", async () => {
  setStatus("正在导出…");
  $("export").disabled = true;
  try {
    const res = await sendMessage({ type: "EXPORT_ALL" });
    if (!res?.ok) throw new Error(res?.error || "导出失败");
    const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `words_collector_export_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setStatus("已开始下载。");
  } catch (e) {
    setStatus(String(e?.message || e));
  } finally {
    $("export").disabled = false;
  }
});

load({ reset: true }).catch((e) => setStatus(String(e?.message || e)));
