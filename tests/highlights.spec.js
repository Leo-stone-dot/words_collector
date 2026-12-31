const { test: base, expect, chromium } = require("@playwright/test");
const http = require("node:http");
const path = require("node:path");

// 首次运行先执行 npx playwright install chromium，再执行 npm test。
// 也可用 WC_CHROMIUM_PATH 指定已安装的测试版 Chromium；每个用例使用独立临时词库。
const test = base.extend({
  app: async ({}, use) => {
    const pages = new Map();
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><body>${pages.get(req.url) || ""}</body></html>`);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const extensionPath = path.resolve(__dirname, "..");
    const context = await chromium.launchPersistentContext("", {
      channel: "chromium",
      executablePath: process.env.WC_CHROMIUM_PATH || undefined,
      headless: true,
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
    });
    try {
      const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
      const extensionId = new URL(worker.url()).host;
      const manager = await context.newPage();
      await manager.goto(`chrome-extension://${extensionId}/manager.html`);
      const send = message => manager.evaluate(msg => chrome.runtime.sendMessage(msg), message);
      const visit = async (route, html) => {
        pages.set(route, html);
        const page = await context.newPage();
        await page.goto(origin + route);
        return page;
      };
      const add = async (text, route = "/source", kind = "word", extra = {}) => {
        const result = await send({ type: "ADD_ENTRY", kind, text, pageUrl: origin + route,
          translation: "已保存的释义", provider: "测试词库", ...extra });
        expect(result.ok, result.error).toBe(true);
        return result.item;
      };
      await use({ context, worker, manager, send, visit, add, origin, pages });
    } finally {
      await context.close();
      await new Promise(resolve => server.close(resolve));
    }
  }
});

const words = page => page.locator('.wc-mark[data-wc-kind="word"]');

test("收藏后，同页各处、已打开页面、新页面和刷新后均高亮，并保留释义", async ({ app }) => {
  const source = await app.visit("/source", "<p>orchard orchard</p>");
  const other = await app.visit("/other", "<p>Orchard ORCHARD orchards orchardist</p>");
  await source.evaluate(() => {
    const range = document.createRange();
    range.setStart(document.querySelector("p").firstChild, 0);
    range.setEnd(document.querySelector("p").firstChild, 7);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await app.worker.evaluate(async url => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find(tab => tab.url === url);
    await chrome.tabs.sendMessage(tab.id, { type: "CONTEXT_ADD", kind: "word", selectionText: "orchard" });
  }, app.origin + "/source");
  await expect(words(source)).toHaveCount(2);
  await expect(words(other)).toHaveCount(3);
  expect(await words(other).first().evaluate(el => getComputedStyle(el).borderBottomStyle)).toBe("solid");
  const list = await app.send({ type: "LIST_ENTRIES", kind: "word" });
  await app.send({ type: "UPDATE_TRANSLATION", kind: "word", id: list.items[0].id,
    translation: "果园", provider: "测试词库" });
  await words(other).first().hover();
  await expect(other.locator("#wc-tooltip .wc-tr")).toHaveText("果园");
  await source.reload();
  await expect(words(source)).toHaveCount(2);
  const fresh = await app.visit("/fresh", "<p>orchard</p>");
  await expect(words(fresh)).toHaveCount(1);
  await words(fresh).hover();
  await expect(fresh.locator("#wc-tooltip .wc-tr")).toHaveText("果园");
});

test("超过 20 秒新增内容、替换已标记内容及 SPA 导航仍能高亮", async ({ app }) => {
  await app.add("orchard");
  const page = await app.visit("/source", '<main><p>orchard</p><p id="changing">placeholder</p></main>');
  await expect(words(page)).toHaveCount(1);
  await page.clock.setFixedTime(new Date(Date.now() + 60000));
  await page.evaluate(() => {
    document.querySelector("main").insertAdjacentHTML("beforeend", "<p>orchard orchard</p>");
  });
  await expect(words(page)).toHaveCount(3);
  await page.evaluate(() => {
    history.pushState({}, "", "/next");
    document.querySelector("main").innerHTML = '<p>orchard</p><p id="changing">placeholder</p>';
    document.querySelector("#changing").firstChild.data = "orchard";
  });
  await expect(words(page)).toHaveCount(2);
  await expect(page.locator(".wc-mark .wc-mark")).toHaveCount(0);
});

test("单词与句子编号相同时互不遮挡，刷新后的旧位置不会标错文本", async ({ app }) => {
  const word = await app.add("orchard", "/source", "word", {
    startXPath: "/html/body/p[1]/text()[1]", startOffset: 0,
    endXPath: "/html/body/p[1]/text()[1]", endOffset: 7
  });
  const sentence = await app.add("A quiet morning.", "/source", "sentence");
  expect(word.id).toBe(sentence.id);
  const page = await app.visit("/source", "<p>changed</p><p>orchard</p><p>A quiet morning.</p>");
  await expect(page.locator("p").nth(0).locator(".wc-mark")).toHaveCount(0);
  await expect(words(page)).toHaveText(["orchard"]);
  await expect(page.locator('.wc-mark[data-wc-kind="sentence"]')).toHaveText(["A quiet morning."]);
});

test("删除和翻译变更同步到打开的页面", async ({ app }) => {
  const item = await app.add("orchard");
  const page = await app.visit("/source", "<p>orchard orchard</p>");
  await expect(words(page).first()).toBeVisible();
  await app.send({ type: "UPDATE_TRANSLATION", kind: "word", id: item.id, translation: "果园", provider: "新释义" });
  await expect(words(page).first()).toHaveAttribute("data-wc-translation", "果园");
  await app.send({ type: "DELETE_ENTRY", kind: "word", id: item.id });
  await expect(words(page)).toHaveCount(0);
  await expect(page.locator("p")).toHaveText("orchard orchard");
});

test("内联标签中的单词完整匹配，脚本、样式和可编辑内容不被改写", async ({ app }) => {
  await app.add("orchard");
  await app.add("C++");
  const page = await app.visit("/markup", `
    <p id="split">orch<strong>ard</strong></p>
    <p id="boundary">my<strong>orchard</strong>ist</p>
    <p id="literal">C++ and Cxx</p>
    <div contenteditable="true">orchard</div>
    <div contenteditable="plaintext-only">orchard</div>
    <input value="orchard"><textarea>orchard</textarea>
    <script>window.originalValue = "orchard";</script>
    <style>/* orchard */</style>
    <p id="interactive"><a href="#clicked">orchard</a></p>
  `);
  await expect(page.locator("#split .wc-mark")).toHaveText(["orch", "ard"]);
  await expect(page.locator("#boundary .wc-mark")).toHaveCount(0);
  await expect(page.locator("#literal .wc-mark")).toHaveText(["C++"]);
  await expect(page.locator("[contenteditable] .wc-mark, input .wc-mark, textarea .wc-mark, script .wc-mark, style .wc-mark")).toHaveCount(0);
  expect(await page.evaluate(() => window.originalValue)).toBe("orchard");
  await page.locator("#interactive a").click();
  await expect(page).toHaveURL(/#clicked$/);
  await expect(page.locator("#split strong")).toHaveText("ard");
});

test("超过原来 200 条的词库及大段重复内容不会漏标", async ({ app }) => {
  await app.add("orchard");
  for (let i = 0; i < 205; i++) await app.add(`vocabulary${i}`);
  const page = await app.visit("/large", `<p>${"orchard ".repeat(120)}</p><p>vocabulary0 vocabulary204</p>`);
  await expect(words(page)).toHaveCount(122);
  await expect(page.locator(".wc-mark .wc-mark")).toHaveCount(0);
});

test("多个来源收藏同一单词不会重复包裹，删除一个来源仍保留标记", async ({ app }) => {
  const first = await app.add("orchard", "/first");
  const second = await app.add("orchard", "/second");
  const page = await app.visit("/third", "<p>orchard orchard</p>");
  await expect(words(page)).toHaveCount(2);
  await app.send({ type: "DELETE_ENTRY", kind: "word", id: second.id });
  await expect(words(page).first()).toHaveAttribute("data-wc-id", String(first.id));
  await expect(words(page)).toHaveCount(2);
  await expect(page.locator(".wc-mark .wc-mark")).toHaveCount(0);
});

test("子页面也会自动高亮，句子继续仅在来源页恢复", async ({ app }) => {
  await app.add("orchard");
  await app.add("A quiet morning.", "/source", "sentence");
  app.pages.set("/frame", "<p>orchard</p>");
  const page = await app.visit("/other", '<iframe src="/frame"></iframe><p>A quiet morning.</p>');
  await expect(page.frameLocator("iframe").locator('.wc-mark[data-wc-kind="word"]')).toHaveText(["orchard"]);
  await expect(page.locator('.wc-mark[data-wc-kind="sentence"]')).toHaveCount(0);
});

test("释义与笔记更新原地同步零闪烁，悬停卡片支持展示笔记与直接取消收藏", async ({ app }) => {
  const item = await app.add("ephemeral", "/source", "word", { translation: "短暂的", note: "" });
  const page = await app.visit("/notes", "<p>An ephemeral moment.</p>");
  await expect(words(page)).toHaveCount(1);

  // 记录原始 DOM 节点引用，验证原地更新不会解包重建 span
  await page.evaluate(() => {
    window.__origMark = document.querySelector(".wc-mark");
  });

  await app.send({
    type: "UPDATE_ENTRY",
    kind: "word",
    id: item.id,
    translation: "adj. 短暂的，转瞬即逝的",
    note: "常与 beauty/moment 搭配"
  });

  await expect(words(page).first()).toHaveAttribute("data-wc-translation", "adj. 短暂的，转瞬即逝的");
  const sameNode = await page.evaluate(() => document.querySelector(".wc-mark") === window.__origMark);
  expect(sameNode).toBe(true);

  await words(page).first().hover();
  await expect(page.locator("#wc-tooltip .wc-tr")).toHaveText("adj. 短暂的，转瞬即逝的");
  await expect(page.locator("#wc-tooltip .wc-note")).toHaveText("常与 beauty/moment 搭配");

  // 在悬停卡片中直接点击取消收藏按钮
  await page.locator('#wc-tooltip button[data-wc-action="delete"]').click();
  await expect(words(page)).toHaveCount(0);
  await expect(page.locator("p")).toHaveText("An ephemeral moment.");
});

test("全局高亮与单站点高亮开关实时生效", async ({ app }) => {
  await app.add("serendipity");
  const page = await app.visit("/toggle", "<p>Pure serendipity.</p>");
  await expect(words(page)).toHaveCount(1);

  await app.send({ type: "UPDATE_SETTINGS", settings: { highlightingEnabled: false } });
  await expect(words(page)).toHaveCount(0);
  await expect(page.locator("p")).toHaveText("Pure serendipity.");

  await app.send({ type: "UPDATE_SETTINGS", settings: { highlightingEnabled: true } });
  await expect(words(page)).toHaveCount(1);

  await app.send({ type: "UPDATE_SETTINGS", settings: { disabledHosts: ["127.0.0.1"] } });
  await expect(words(page)).toHaveCount(0);

  await app.send({ type: "UPDATE_SETTINGS", settings: { disabledHosts: [] } });
  await expect(words(page)).toHaveCount(1);
});

test("划词快捷浮条一键收藏并自动高亮", async ({ app }) => {
  const page = await app.visit("/quickbar", "<p>Read luminous prose.</p>");
  await page.evaluate(() => {
    const textNode = document.querySelector("p").firstChild;
    const range = document.createRange();
    range.setStart(textNode, 5);
    range.setEnd(textNode, 13);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  });
  await expect(page.locator("#wc-quickbar")).toBeVisible();
  await page.locator('#wc-quickbar button[data-wc-qb="word"]').click();
  await expect(words(page)).toHaveText(["luminous"]);
});

test("后台支持导入、筛选、排序、批量删除以及管理页闪卡与撤销删除", async ({ app }) => {
  const importRes = await app.send({
    type: "IMPORT_ENTRIES",
    data: {
      words: [
        { text: "zebra", translation: "斑马", pageUrl: "https://example.com/1", createdAt: 1000 },
        { text: "apple", translation: "", pageUrl: "https://example.com/2", createdAt: 2000 },
        { text: "zebra", translation: "重复项", pageUrl: "https://example.com/1", createdAt: 3000 }
      ],
      sentences: [
        { text: "Stay hungry, stay foolish.", translation: "求知若饥，虚心若愚。", pageUrl: "https://example.com/3", createdAt: 1500 }
      ]
    }
  });
  expect(importRes.ok).toBe(true);
  expect(importRes.imported).toBe(3);
  expect(importRes.skipped).toBe(1);

  const counts = await app.send({ type: "GET_COUNTS" });
  expect(counts.counts).toMatchObject({ words: 2, sentences: 1, pending: 1 });

  const alpha = await app.send({ type: "LIST_ENTRIES", kind: "word", sort: "alpha" });
  expect(alpha.items.map(i => i.text)).toEqual(["apple", "zebra"]);

  const untranslated = await app.send({ type: "LIST_ENTRIES", kind: "all", translationFilter: "untranslated" });
  expect(untranslated.items.map(i => i.text)).toEqual(["apple"]);

  // 管理页刷新、闪卡复习与单条撤销删除
  await app.manager.reload();
  await expect(app.manager.locator("#rows tr")).toHaveCount(3);

  await app.manager.locator("#openStudy").click();
  await expect(app.manager.locator("#studyDialog")).toBeVisible();
  await app.manager.locator("#studyReveal").click();
  await expect(app.manager.locator("#studyBack")).toBeVisible();
  await app.manager.locator("#studyClose").click();

  // 删除第一条并点击撤销
  await app.manager.locator('#rows tr').first().locator('button[data-action="delete"]').click();
  await expect(app.manager.locator("#rows tr")).toHaveCount(2);
  await expect(app.manager.locator("#undoToast")).toBeVisible();
  await app.manager.locator("#undoBtn").click();
  await expect(app.manager.locator("#rows tr")).toHaveCount(3);

  // 批量删除
  const allWords = await app.send({ type: "LIST_ENTRIES", kind: "word" });
  const delRes = await app.send({
    type: "BATCH_DELETE",
    items: allWords.items.map(x => ({ kind: "word", id: x.id }))
  });
  expect(delRes.ok).toBe(true);
  expect(delRes.deleted).toBe(2);
});

test("收藏单词时自动提取所在原句，并在悬停卡片、管理页与闪卡中展示高亮原句", async ({ app }) => {
  const page = await app.visit(
    "/context-capture",
    `<h1>Ephemeral</h1>
     <p id="para">First sentence stays here. The beauty of cherry blossoms is <strong>ephemeral</strong> in spring. Last sentence follows.</p>`
  );

  // 1. 多句段落中收藏单词 -> 自动提取所在完整句作为 context
  await page.evaluate(() => {
    const strong = document.querySelector("#para strong").firstChild;
    const range = document.createRange();
    range.setStart(strong, 0);
    range.setEnd(strong, 9);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  });
  await expect(page.locator("#wc-quickbar")).toBeVisible();
  await page.locator('#wc-quickbar button[data-wc-qb="word"]').click();
  await expect(words(page)).toHaveCount(2);

  // 2. 在孤立标题中收藏另一单词 -> 不应保存重复自身的 context
  await page.evaluate(() => {
    const p = document.createElement("h2");
    p.id = "solo";
    p.textContent = "Solitude";
    document.body.appendChild(p);
    const range = document.createRange();
    range.setStart(p.firstChild, 0);
    range.setEnd(p.firstChild, 8);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  });
  await expect(page.locator("#wc-quickbar")).toBeVisible();
  await page.locator('#wc-quickbar button[data-wc-qb="word"]').click();
  await expect(words(page)).toHaveCount(3);

  const list = await app.send({ type: "LIST_ENTRIES", kind: "word" });
  const eph = list.items.find((x) => x.text === "ephemeral");
  const sol = list.items.find((x) => x.text === "Solitude");
  expect(eph.context).toBe("The beauty of cherry blossoms is ephemeral in spring.");
  expect(sol.context).toBe("");

  // 悬停卡片展示原句且高亮目标词
  await words(page).nth(1).hover();
  await expect(page.locator("#wc-tooltip .wc-context-quote")).toContainText("The beauty of cherry blossoms is ephemeral in spring.");
  await expect(page.locator("#wc-tooltip .wc-ctx-hl")).toHaveText(["ephemeral"]);

  // 管理页与闪卡正面展示原句、编辑模态框可修改原句
  await app.manager.reload();
  const ephRow = app.manager.locator("#rows tr", { hasText: "ephemeral" });
  await expect(ephRow.locator(".entry-context")).toContainText("The beauty of cherry blossoms is ephemeral in spring.");
  await expect(ephRow.locator(".entry-context .ctx-hl")).toHaveText(["ephemeral"]);

  await ephRow.locator('button[data-action="edit"]').click();
  await expect(app.manager.locator("#entryContext")).toHaveValue("The beauty of cherry blossoms is ephemeral in spring.");
  await app.manager.locator("#entryCancel").click();

  await app.manager.locator("#openStudy").click();
  await expect(app.manager.locator("#studyDialog")).toBeVisible();
  // 找到 ephemeral 闪卡或直接检查列表中是否展示原句（按最新收藏，Solitude 在第1张，下一张为 ephemeral）
  await app.manager.locator("#studyNext").click();
  await expect(app.manager.locator("#studyFront")).toHaveText("ephemeral");
  await expect(app.manager.locator("#studyContext")).toContainText("The beauty of cherry blossoms is ephemeral in spring.");
  await app.manager.locator("#studyClose").click();
});

test("结构化富词条释义（音标/语境义/多词性/搭配/近义词）完整展示且支持搜索与导入导出", async ({ app }) => {
  const richDetails = {
    phonetic: "/ɪˈfem.ər.əl/",
    contextMeaning: "在此处指（春花）转瞬即逝的、短暂的",
    senses: [
      { pos: "adj.", zh: "短暂的，转瞬即逝的", en: "lasting for a very short time" },
      { pos: "n.", zh: "朝生暮死之物", en: "an ephemeral organism" }
    ],
    collocations: ["ephemeral beauty (短暂之美)", "ephemeral nature (短暂本质)"],
    synonyms: ["fleeting", "transient", "momentary"],
    forms: "副词 ephemerally"
  };

  await app.add("ephemeral", "/source", "word", {
    translation: "adj. 短暂的，转瞬即逝的",
    context: "Their fame proved ephemeral.",
    details: richDetails
  });

  const page = await app.visit("/rich", "<p>Their fame proved ephemeral.</p>");
  await expect(words(page)).toHaveCount(1);
  await words(page).first().hover();

  await expect(page.locator("#wc-tooltip .wc-phonetic")).toHaveText("/ɪˈfem.ər.əl/");
  await expect(page.locator("#wc-tooltip .wc-ctx-meaning")).toContainText("在此处指（春花）转瞬即逝的、短暂的");
  await expect(page.locator("#wc-tooltip .wc-tr")).toHaveText("adj. 短暂的，转瞬即逝的");
  await expect(page.locator("#wc-tooltip .wc-sense-row")).toHaveCount(2);
  await expect(page.locator("#wc-tooltip .wc-meta-rows")).toContainText("ephemeral beauty (短暂之美)");
  await expect(page.locator("#wc-tooltip .wc-meta-rows")).toContainText("fleeting, transient, momentary");
  await expect(page.locator("#wc-tooltip .wc-meta-rows")).toContainText("副词 ephemerally");

  // 按语境原句与近义词搜索
  const byCtx = await app.send({ type: "LIST_ENTRIES", kind: "word", q: "fame proved" });
  expect(byCtx.items.map(i => i.text)).toEqual(["ephemeral"]);
  const bySyn = await app.send({ type: "LIST_ENTRIES", kind: "word", q: "transient" });
  expect(bySyn.items.map(i => i.text)).toEqual(["ephemeral"]);

  // 管理页与闪卡背面展示富释义
  await app.manager.reload();
  const row = app.manager.locator("#rows tr", { hasText: "ephemeral" });
  await expect(row.locator(".entry-phonetic")).toHaveText("/ɪˈfem.ər.əl/");
  await expect(row.locator(".entry-ctx-meaning")).toContainText("转瞬即逝的");
  await expect(row.locator(".entry-sense-row")).toHaveCount(2);

  await app.manager.locator("#openStudy").click();
  await expect(app.manager.locator("#studyPhonetic")).toHaveText("/ɪˈfem.ər.əl/");
  await app.manager.locator("#studyReveal").click();
  await expect(app.manager.locator("#studyCtxMeaning")).toContainText("在此处指（春花）转瞬即逝的、短暂的");
  await expect(app.manager.locator("#studyRichDetails")).toContainText("lasting for a very short time");
  await expect(app.manager.locator("#studyRichDetails")).toContainText("fleeting, transient, momentary");
  await app.manager.locator("#studyClose").click();

  // 导出并重新导入保留 context 与 details
  const exported = await app.send({ type: "EXPORT_ALL" });
  expect(exported.data.version).toBe(3);
  expect(exported.data.words[0].context).toBe("Their fame proved ephemeral.");
  expect(exported.data.words[0].details.phonetic).toBe("/ɪˈfem.ər.əl/");

  await app.send({ type: "DELETE_ENTRY", kind: "word", id: exported.data.words[0].id });
  const reimport = await app.send({ type: "IMPORT_ENTRIES", data: exported.data });
  expect(reimport.imported).toBe(1);
  const afterImport = await app.send({ type: "LIST_ENTRIES", kind: "word" });
  expect(afterImport.items[0].context).toBe("Their fame proved ephemeral.");
  expect(afterImport.items[0].details.synonyms).toEqual(["fleeting", "transient", "momentary"]);
});

test("两阶段自适应词汇量评估（含拟词校验）并在静态与动态加载页面自动标出超纲词", async ({ app }) => {
  await app.manager.reload();
  await app.manager.locator("#openVocabTest").click();
  await expect(app.manager.locator("#vocabTestDialog")).toBeVisible();

  // 完成全部 36 题（阶梯粗定位 + 边界精测 + 6 个拟词）：拟词槽位 [5, 11, 17, 22, 28, 33] 选“不认识”
  const pseudoSlots = new Set([5, 11, 17, 22, 28, 33]);
  for (let i = 0; i < 36; i++) {
    if (pseudoSlots.has(i)) {
      await app.manager.locator("#vocabAnsUnknown").click();
    } else if (i % 3 === 0) {
      await app.manager.locator("#vocabAnsKnown").click();
    } else if (i % 3 === 1) {
      await app.manager.locator("#vocabAnsVague").click();
    } else {
      await app.manager.locator("#vocabAnsUnknown").click();
    }
  }
  await expect(app.manager.locator("#vocabTestResult")).toBeVisible();
  await expect(app.manager.locator("#vocabResultNumber")).toContainText("±");
  await expect(app.manager.locator("#vocabConfidenceTitle")).toContainText("可信度：高");
  await app.manager.locator("#vocabApplyBtn").click();
  await expect(app.manager.locator("#vocabTestDialog")).toBeHidden();

  const settingsRes = await app.send({ type: "GET_SETTINGS" });
  expect(settingsRes.settings.autoRecommendEnabled).toBe(true);
  expect(settingsRes.settings.vocabSize).toBeGreaterThanOrEqual(500);

  // 1) 静态内容：ephemeral 与 ubiquitous 为超纲词，the/time 为常用词，<code> 中与句中大写专有名词跳过
  const page = await app.visit(
    "/article-1",
    `<main><p>The time is short, and ephemeral beauty feels ubiquitous when visiting California. Also <code>ephemeral</code> and ephemeral again.</p></main>`
  );
  const autoMarks = page.locator(".wc-auto-mark");
  await expect(autoMarks).toHaveText(["ephemeral", "ubiquitous"]);

  // 2) 动态 SPA 内容在页面加载后异步注入：应自动触发扫描并标出新出现的超纲词 serendipity
  await page.evaluate(() => {
    const p = document.createElement("p");
    p.textContent = "Later async content brings serendipity to readers.";
    document.querySelector("main").appendChild(p);
  });
  await expect(page.locator('.wc-auto-mark[data-wc-lemma="serendipity"]')).toHaveText(["serendipity"]);
});

test("跨页面遇见频次门槛、悬停三态操作（收藏/已掌握/忽略）与管理页高频遇见雷达", async ({ app }) => {
  // 设置为至少在 2 个不同页面出现才自动标记
  await app.send({
    type: "UPDATE_SETTINGS",
    settings: { autoRecommendEnabled: true, recommendThreshold: 4000, minEncounters: 2 }
  });

  // 第 1 页遇见 ephemeral、ubiquitous、serendipity -> 仅记录遇见，暂不画线
  const p1 = await app.visit("/read-1", "<p>An ephemeral and ubiquitous serendipity appeared.</p>");
  await p1.waitForTimeout(400);
  await expect(p1.locator(".wc-auto-mark")).toHaveCount(0);

  // 第 2 页再次遇见 -> 达到 ≥2 页门槛，自动虚线标出并显示「已在 2 个页面遇见」
  const p2 = await app.visit("/read-2", "<p>Another ephemeral, ubiquitous, and serendipity moment.</p>");
  await expect(p2.locator(".wc-auto-mark")).toHaveCount(3);

  // 1) 悬停 ephemeral -> 展示「已在 2 个页面遇见」-> 点击「+ 收藏」转为正式词库琥珀实线
  await p2.locator('.wc-auto-mark[data-wc-lemma="ephemeral"]').hover();
  await expect(p2.locator("#wc-tooltip .wc-rec-badge")).toContainText("已在 2 个页面遇见");
  await p2.locator('#wc-tooltip button[data-wc-action="collect-rec"]').click();
  await expect(p2.locator('.wc-auto-mark[data-wc-lemma="ephemeral"]')).toHaveCount(0);
  await expect(words(p2)).toHaveText(["ephemeral"]);

  // 2) 悬停 ubiquitous -> 点击「✓ 已掌握」-> 取消标记并计入 known
  await p2.locator('.wc-auto-mark[data-wc-lemma="ubiquitous"]').hover();
  await p2.locator('#wc-tooltip button[data-wc-action="known-rec"]').click();
  await expect(p2.locator('.wc-auto-mark[data-wc-lemma="ubiquitous"]')).toHaveCount(0);

  // 3) 悬停 serendipity -> 点击「✕ 忽略」-> 取消标记并计入 ignored（不计入 known）
  await p2.locator('.wc-auto-mark[data-wc-lemma="serendipity"]').hover();
  await p2.locator('#wc-tooltip button[data-wc-action="ignore-rec"]').click();
  await expect(p2.locator('.wc-auto-mark[data-wc-lemma="serendipity"]')).toHaveCount(0);

  const counts = await app.send({ type: "GET_COUNTS" });
  expect(counts.counts.words).toBe(1);
  expect(counts.counts.known).toBe(1);
  expect(counts.counts.ignored).toBe(1);

  // 再访问一个含新词 idempotent 的页面，验证管理页「高频遇见」雷达展示与一键操作
  const p3 = await app.visit("/read-3", "<p>This operation is idempotent across retries.</p>");
  await p3.waitForTimeout(450);
  await app.manager.reload();
  await app.manager.locator("#tabEncounters").click();
  await expect(app.manager.locator("#encounterList .encounter-item", { hasText: "idempotent" })).toBeVisible();
});

test("回归：#vocab-test 刷新不再重复弹出、派生熟词与导航按钮不误收、高频遇见按钮点击即消失", async ({ app }) => {
  // 1) 通过 #vocab-test 锚点进入后应弹出一次并清除 hash，刷新后不再弹出
  const managerUrl = app.manager.url().split("#")[0];
  await app.manager.goto(`${managerUrl}#vocab-test`);
  await expect(app.manager.locator("#vocabTestDialog")).toBeVisible();
  expect(new URL(app.manager.url()).hash).toBe("");
  await app.manager.locator("#vocabTestClose").click();
  await expect(app.manager.locator("#vocabTestDialog")).toBeHidden();
  await app.manager.reload();
  await app.manager.waitForTimeout(250);
  await expect(app.manager.locator("#vocabTestDialog")).toBeHidden();

  // 2) 开启智能推荐（门槛 4000），访问包含派生熟词、导航按钮与真实生词的页面
  await app.send({
    type: "UPDATE_SETTINGS",
    settings: { autoRecommendEnabled: true, recommendThreshold: 4000, minEncounters: 1 }
  });
  const page = await app.visit(
    "/regression-encounters",
    `<nav><a href="#">ephemeral</a><button type="button">ubiquitous</button></nav>
     <main><p>Our followers and developers build reusable tools with great readability, usability, and notifications.
     Yet magnanimous equanimity avoids obfuscation.</p></main>`
  );
  await expect(page.locator(".wc-auto-mark")).toHaveText(["magnanimous", "equanimity", "obfuscation"]);

  // 3) 打开管理页高频遇见列表，确认不包含 followers/reusable/ephemeral，且三类按钮点击后均立即消失
  await app.manager.locator("#tabEncounters").click();
  const list = app.manager.locator("#encounterList .encounter-item");
  await expect(list).toHaveCount(3);
  await expect(app.manager.locator("#encounterList")).not.toContainText("followers");
  await expect(app.manager.locator("#encounterList")).not.toContainText("reusable");
  await expect(app.manager.locator("#encounterList")).not.toContainText("ephemeral");

  await app.manager.locator('#encounterList .encounter-item[data-lemma="magnanimous"] button[data-enc-action="collect"]').click();
  await expect(app.manager.locator('#encounterList .encounter-item[data-lemma="magnanimous"]')).toHaveCount(0);

  await app.manager.locator('#encounterList .encounter-item[data-lemma="equanimity"] button[data-enc-action="known"]').click();
  await expect(app.manager.locator('#encounterList .encounter-item[data-lemma="equanimity"]')).toHaveCount(0);

  await app.manager.locator('#encounterList .encounter-item[data-lemma="obfuscation"] button[data-enc-action="ignore"]').click();
  await expect(app.manager.locator('#encounterList .encounter-item[data-lemma="obfuscation"]')).toHaveCount(0);
  await expect(list).toHaveCount(0);
});

test("遇见统计并发不丢页、超过 50 页仍准确，且门槛调整不删除历史", async ({ app }) => {
  await app.send({
    type: "UPDATE_SETTINGS",
    settings: { autoRecommendEnabled: true, recommendThreshold: 4000, minEncounters: 2 }
  });

  const analyze = (word, pageUrl) => app.send({
    type: "ANALYZE_PAGE_WORDS",
    pageUrl,
    pageTitle: "统计测试",
    words: [{ word, context: "context for " + word }]
  });
  const getEncounter = async (lemma) => {
    const res = await app.send({ type: "LIST_ENCOUNTERS", minPages: 1, limit: 100 });
    expect(res.ok).toBe(true);
    return res.items.find((item) => item.lemma === lemma);
  };

  const firstTwo = await Promise.all([
    analyze("ephemeral", "https://example.com/concurrent-a"),
    analyze("ephemeral", "https://example.com/concurrent-b")
  ]);
  const ephemeral = await getEncounter("ephemeral");
  expect(ephemeral.pageCount).toBe(2);
  expect(ephemeral.pageKeys).toHaveLength(2);
  expect(firstTwo.some((res) => res.recommendations?.[0]?.pageCount === 2)).toBe(true);

  await analyze("ubiquitous", "https://example.com/seed");
  await Promise.all(Array.from({ length: 16 }, (_, i) =>
    analyze("ubiquitous", "https://example.com/parallel/" + i)
  ));
  const ubiquitous = await getEncounter("ubiquitous");
  expect(ubiquitous.pageCount).toBe(17);
  expect(ubiquitous.pageKeys).toHaveLength(17);

  for (let i = 0; i < 52; i++) {
    await analyze("serendipity", "https://example.com/cap/" + i);
  }
  const serendipity = await getEncounter("serendipity");
  expect(serendipity.pageCount).toBe(52);
  expect(serendipity.pageKeys).toHaveLength(52);

  await analyze("magnanimous", "https://example.com/threshold");
  expect((await getEncounter("magnanimous")).pageCount).toBe(1);
  await app.send({ type: "UPDATE_SETTINGS", settings: { recommendThreshold: 19000 } });
  expect(await getEncounter("magnanimous")).toBeUndefined();
  await app.send({ type: "UPDATE_SETTINGS", settings: { recommendThreshold: 4000 } });
  expect((await getEncounter("magnanimous")).pageCount).toBe(1);

  await analyze("esoteric", "https://example.com/query?a=1");
  await analyze("esoteric", "https://example.com/query?a=2");
  const esoteric = await getEncounter("esoteric");
  expect(esoteric.pageCount).toBe(2);
  expect(esoteric.pageKeys).toHaveLength(2);
});

test("词表外的普通英文词也会进入超纲推荐", async ({ app }) => {
  await app.send({
    type: "UPDATE_SETTINGS",
    settings: { autoRecommendEnabled: true, recommendThreshold: 4000, minEncounters: 1 }
  });
  const page = await app.visit(
    "/out-of-vocabulary",
    "<main><p>A laconic, quixotic, recalcitrant response.</p></main>"
  );
  await expect(page.locator(".wc-auto-mark")).toHaveText(["laconic", "quixotic", "recalcitrant"]);

  const res = await app.send({ type: "LIST_ENCOUNTERS", minPages: 1, limit: 20 });
  expect(res.items.map((item) => item.lemma).sort()).toEqual(["laconic", "quixotic", "recalcitrant"]);
});

test("跨标签页同步新标记，顶层页面的 iframe 不重复计算页数", async ({ app }) => {
  await app.send({
    type: "UPDATE_SETTINGS",
    settings: { autoRecommendEnabled: true, recommendThreshold: 4000, minEncounters: 2 }
  });

  const p1 = await app.visit("/sync-1", "<main><p>An ephemeral moment.</p></main>");
  await expect(p1.locator(".wc-auto-mark")).toHaveCount(0);
  const p2 = await app.visit("/sync-2", "<main><p>Another ephemeral moment.</p></main>");
  await expect(p2.locator(".wc-auto-mark")).toHaveCount(1);
  await p1.bringToFront();
  await expect(p1.locator(".wc-auto-mark")).toHaveCount(1);

  const framePage = await app.visit("/frame-doc", "<p>ephemeral inside a frame</p>");
  await framePage.close();
  await app.visit(
    "/top-with-frame",
    '<main><p>ephemeral in the top document</p></main><iframe src="' + app.origin + '/frame-doc"></iframe>'
  );
  await new Promise((resolve) => setTimeout(resolve, 600));
  const res = await app.send({ type: "LIST_ENCOUNTERS", minPages: 1, limit: 20 });
  const frameEncounter = res.items.find((item) => item.lemma === "ephemeral");
  // p1/p2 are two earlier top-level pages; the top document and iframe share
  // the third top-level URL and therefore must not add two more pages.
  expect(frameEncounter.pageCount).toBe(3);
  expect(frameEncounter.pageKeys).toHaveLength(3);
});

test("词汇量结果先预览，点击应用才保存，空答案会被拒绝", async ({ app }) => {
  await app.manager.reload();
  const completeTest = async () => {
    const pseudoSlots = new Set([5, 11, 17, 22, 28, 33]);
    for (let i = 0; i < 36; i++) {
      if (pseudoSlots.has(i)) {
        await app.manager.locator("#vocabAnsUnknown").click();
      } else if (i % 3 === 0) {
        await app.manager.locator("#vocabAnsKnown").click();
      } else if (i % 3 === 1) {
        await app.manager.locator("#vocabAnsVague").click();
      } else {
        await app.manager.locator("#vocabAnsUnknown").click();
      }
    }
    await expect(app.manager.locator("#vocabTestResult")).toBeVisible();
  };

  const invalid = await app.send({ type: "SUBMIT_VOCAB_TEST", answers: [], apply: true });
  expect(invalid.ok).toBe(false);

  await app.manager.locator("#openVocabTest").click();
  await completeTest();
  let settings = (await app.send({ type: "GET_SETTINGS" })).settings;
  expect(settings.vocabSize).toBe(0);
  expect(settings.autoRecommendEnabled).toBe(false);

  await app.manager.locator("#vocabTestClose").click();
  settings = (await app.send({ type: "GET_SETTINGS" })).settings;
  expect(settings.vocabSize).toBe(0);
  expect(settings.autoRecommendEnabled).toBe(false);

  await app.manager.locator("#openVocabTest").click();
  await completeTest();
  await app.manager.locator("#vocabEnableAuto").uncheck();
  await app.manager.locator("#vocabApplyBtn").click();
  await expect(app.manager.locator("#vocabTestDialog")).toBeHidden();
  settings = (await app.send({ type: "GET_SETTINGS" })).settings;
  expect(settings.vocabSize).toBeGreaterThanOrEqual(500);
  expect(settings.autoRecommendEnabled).toBe(false);
});

test("收藏词覆盖常见屈折形式，但不把派生词扩展成另一个词", async ({ app }) => {
  const add = (text, pageUrl) => app.send({
    type: "ADD_ENTRY", kind: "word", text, pageUrl, pageTitle: "morphology",
    translation: "测试释义", provider: "测试词库"
  });

  await add("walk", "https://example.com/walk");
  const duplicate = await add("walked", "https://example.com/walk");
  expect(duplicate.item.duplicated).toBe(true);

  const page = await app.visit("/morph-walk", "<main><p>walk walks walked walking walker</p></main>");
  await expect(words(page)).toHaveText(["walk", "walks", "walked", "walking"]);

  await add("follower", "https://example.com/follower");
  const derived = await app.visit("/morph-follower", "<main><p>follower followers followed following</p></main>");
  await expect(words(derived)).toHaveText(["follower", "followers"]);
});

test("收藏词可减弱、暂停和恢复网页提示，管理页显示学习状态", async ({ app }) => {
  await app.send({
    type: "ADD_ENTRY", kind: "word", text: "orchard", pageUrl: "https://example.com/orchard",
    translation: "果园", provider: "测试词库"
  });
  const page = await app.visit("/learning-word", "<main><p>orchard</p></main>");
  await expect(words(page)).toHaveCount(1);

  await words(page).hover();
  await page.locator('#wc-tooltip button[data-wc-action="familiar-word"]').click();
  await expect(page.locator(".wc-mark.wc-mark-familiar")).toHaveCount(1);

  await app.manager.reload();
  await expect(app.manager.locator("#rows")).toContainText("已熟悉");
  await app.manager.locator('#rows button[data-action="master"]').click();
  await expect(app.manager.locator("#rows")).toContainText("已掌握");
  await expect(words(page)).toHaveCount(0);

  await app.manager.locator('#rows button[data-action="reset-learning"]').click();
  await expect(words(page)).toHaveCount(1);
  await expect(page.locator(".wc-mark.wc-mark-familiar")).toHaveCount(0);
});

test("闪卡认识反馈累计复习次数并逐步从熟悉变为掌握", async ({ app }) => {
  await app.send({
    type: "ADD_ENTRY", kind: "word", text: "ephemeral", pageUrl: "https://example.com/study",
    translation: "短暂的", provider: "测试词库"
  });

  const reviewKnownOnce = async () => {
    await app.manager.locator("#openStudy").click();
    await expect(app.manager.locator("#studyDialog")).toBeVisible();
    await app.manager.locator("#studyReveal").click();
    await app.manager.locator('#studyRating button[data-study-rating="known"]').click();
    await expect(app.manager.locator("#studyDialog")).toBeHidden();
  };

  await app.manager.reload();
  await reviewKnownOnce();
  let states = await app.send({ type: "LIST_VOCAB_STATES", status: "familiar" });
  expect(states.items[0].reviewCount).toBe(1);
  expect(states.items[0].knownStreak).toBe(1);

  await reviewKnownOnce();
  states = await app.send({ type: "LIST_VOCAB_STATES", status: "known" });
  expect(states.items[0].reviewCount).toBe(2);
  expect(states.items[0].knownStreak).toBe(2);

  const page = await app.visit("/after-study", "<main><p>ephemeral</p></main>");
  await expect(words(page)).toHaveCount(0);
});

test("词库修复可按词形合并重复、保留来源并撤销", async ({ app }) => {
  const add = (text, pageUrl) => app.send({
    type: "ADD_ENTRY", kind: "word", text, pageUrl, pageTitle: "repair-test",
    translation: "释义 " + text, provider: "测试词库", context: "语境 " + text
  });
  await add("analogy", "https://example.com/analogy-1");
  await add("analogy", "https://example.com/analogy-2");
  await add("compound", "https://example.com/compound-1");
  await add("compounds", "https://example.com/compound-2");
  await add("unique", "https://example.com/unique");

  await app.manager.reload();
  await app.manager.locator("#openRepair").click();
  await expect(app.manager.locator("#repairDialog")).toBeVisible();
  await expect(app.manager.locator(".repair-group")).toHaveCount(2);

  const compoundGroup = app.manager.locator(".repair-group", { hasText: "compound" });
  await compoundGroup.locator("[data-repair-select]").uncheck();
  await app.manager.locator("#repairMerge").click();
  await expect(app.manager.locator("#confirmDialog")).toBeVisible();
  await app.manager.locator("#confirmOk").click();
  await expect(app.manager.locator("#repairSummary")).toContainText("发现 1 组重复");

  let listed = await app.send({ type: "LIST_ENTRIES", kind: "word" });
  expect(listed.total).toBe(4);
  const analogy = listed.items.find((item) => item.text === "analogy");
  expect(analogy.alternateSources).toHaveLength(1);

  await app.manager.locator("#repairUndo").click();
  await expect(app.manager.locator("#confirmDialog")).toBeVisible();
  await app.manager.locator("#confirmOk").click();
  await expect(app.manager.locator("#repairSummary")).toContainText("发现 2 组重复");
  listed = await app.send({ type: "LIST_ENTRIES", kind: "word" });
  expect(listed.total).toBe(5);
  await expect(app.manager.locator("#repairUndo")).toBeHidden();
});

test("高频遇见的长标题不会把操作按钮挤出卡片", async ({ app }) => {
  await app.send({
    type: "UPDATE_SETTINGS",
    settings: { autoRecommendEnabled: true, recommendThreshold: 4000, minEncounters: 1 }
  });
  await app.send({
    type: "ANALYZE_PAGE_WORDS",
    pageUrl: "https://example.com/long-title",
    pageTitle: "LongUnbrokenSourceTitle".repeat(30),
    words: [{ word: "ephemeral", context: "UnbrokenContext".repeat(30) }]
  });

  await app.manager.reload();
  await app.manager.locator("#tabEncounters").click();
  const row = app.manager.locator(".encounter-item").first();
  const actions = row.locator(".encounter-actions");
  await expect(actions).toBeVisible();

  const listBox = await app.manager.locator("#encounterList").boundingBox();
  const rowBox = await row.boundingBox();
  const actionsBox = await actions.boundingBox();
  expect(rowBox.width).toBeLessThanOrEqual(listBox.width + 1);
  expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
});

test("Debug 构建开关控制通用入口、全局对象和诊断消息", async ({ app }) => {
  await app.manager.reload();
  if (process.env.WC_RELEASE === "1") {
    expect(await app.manager.locator("#openDebug").count()).toBe(0);
    expect(await app.manager.locator("#debugDialog").count()).toBe(0);
    expect(await app.manager.evaluate(() => typeof window.WC_DEBUG)).toBe("undefined");
    expect((await app.send({ type: "GET_ENCOUNTER_DIAGNOSTICS" })).ok).toBe(false);
    expect((await app.send({ type: "GET_DEBUG_SNAPSHOT" })).ok).toBe(false);
    return;
  }

  await app.manager.locator("#openDebug").click();
  await expect(app.manager.locator("#debugDialog")).toBeVisible();
  await expect(app.manager.locator("#debugSummary")).toContainText("版本");
  expect(await app.manager.evaluate(() => typeof window.WC_DEBUG.snapshot)).toBe("function");
  const snapshot = await app.send({ type: "GET_DEBUG_SNAPSHOT" });
  expect(snapshot.ok).toBe(true);
  expect(snapshot.version).toBeTruthy();
  expect(snapshot.counts).toBeTruthy();
});
