const $ = (id) => document.getElementById(id);

function setStatus(text) {
  $("status").textContent = text || "";
}

async function sendMessage(msg) {
  return await chrome.runtime.sendMessage(msg);
}

async function refreshCounts() {
  const res = await sendMessage({ type: "GET_COUNTS" });
  if (!res?.ok) {
    $("counts").textContent = "读取失败";
    return;
  }
  const { words, sentences } = res.counts;
  $("counts").textContent = `单词：${words}｜句子：${sentences}`;
}

$("openManager").addEventListener("click", async () => {
  await chrome.runtime.openOptionsPage();
});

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
    URL.revokeObjectURL(url);
    setStatus("已开始下载。");
  } catch (e) {
    setStatus(String(e?.message || e));
  } finally {
    $("exportAll").disabled = false;
  }
});

refreshCounts().catch((e) => setStatus(String(e?.message || e)));

