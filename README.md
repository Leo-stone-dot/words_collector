# Words Collector

Words Collector 是一个 Manifest V3 浏览器扩展，用来在英文阅读中收藏单词和句子、查看释义、在网页中高亮，并通过闪卡和词汇量测试安排复习。

## 功能

- 通过右键菜单、划词浮条或快捷键收藏选中的文本：`Alt+W` 收藏单词，`Alt+S` 收藏句子，`Alt+H` 开关网页高亮。
- 在网页中标记已收藏内容，悬停查看翻译、音标、词性、搭配、近义词、笔记和原句。
- 收藏词支持常见单复数和时态变化匹配；可标记为“熟悉”弱化提示，或标记为“掌握”暂停网页标记，之后随时恢复。
- 使用 WebLLM 在浏览器本地运行 Qwen2.5-1.5B 翻译模型，也可查询 Free Dictionary API 补全词典信息。
- 在管理页搜索、筛选、编辑、批量删除、导入和导出词条；闪卡的“不认识 / 模糊 / 认识”反馈会累计复习次数并更新熟悉度。
- “修复词库”可预检并合并重复词形，合并前保留来源快照，支持撤销上次合并；也可批量重译勾选词条。
- Debug 入口（或 manager.html#debug）提供运行快照、词库重复项和高频遇见布局诊断；控制台可使用 WC_DEBUG.snapshot()、WC_DEBUG.library() 和 WC_DEBUG.encounters()。
- 通过自适应词汇量测试估计词汇量，标记超出当前水平的单词，并统计它们在不同网页中的遇见次数。
- 支持全局或按站点暂停高亮。

## 安装与运行

要求 Node.js 20 或更高版本；建议使用 Chrome/Edge 130 或更高版本。

```bash
npm ci
npm run build
```

构建后，在浏览器扩展页面开启开发者模式，选择“加载已解压的扩展程序”，然后选择本仓库根目录。

`src/background.js` 和 `src/offscreen.js` 会打包到 `dist/`。修改源码后需要重新运行 `npm run build`，并在扩展页面重新加载扩展；修改内容脚本或页面资源后，还需要刷新已打开的网页。

本地 AI 翻译需要设备支持 WebGPU。首次准备模型时会下载模型文件；不使用本地模型时，已有词库、导入导出、高亮和复习功能仍可正常使用。

- 平时使用 npm run build，默认保留 Debug 与 WC_DEBUG。
- 发布使用 npm run build:release，才会移除 Debug 入口和诊断消息接口；可用 npm run test:release 验证发布构建。

## 测试

首次运行前安装 Playwright 匹配的 Chromium：

```bash
npx playwright install chromium
npm test
```

`npm test` 会先重新构建，再运行 `tests/highlights.spec.js` 中的端到端测试。也可以通过 `WC_CHROMIUM_PATH` 指定 Chromium 或 Chrome for Testing 可执行文件。

## 数据与网络请求

- 单词、句子、笔记和设置保存在浏览器本地的 IndexedDB 与 `chrome.storage.local` 中；项目没有账号系统或行为统计。
- 查询词典时，被查询的单词会发送至 `api.dictionaryapi.dev`。
- 首次下载本地 AI 模型时会访问 Hugging Face 或代码中配置的镜像；模型下载后的推理在扩展的 offscreen 页面中完成。
- 可以通过 JSON 完整迁移词库，也可以导出 CSV。导入文件前请自行确认来源可信。

## 代码结构

- `manifest.json`：扩展权限、入口、快捷键和内容脚本配置。
- `contentScript.js`、`contentStyle.css`：网页划词、高亮和悬停卡片。
- `popup.*`：扩展弹出页、快捷开关和词库概览。
- `manager.*`：词库管理、词汇量评估、遇见雷达和闪卡复习。
- `src/background.js`：IndexedDB、消息路由、右键菜单、快捷键和页面同步。
- `src/offscreen.js`：WebLLM 模型与翻译任务。
- `src/vocabEngine.js`、`src/vocabWords.js`：词形归一、词频和自适应词汇测试。
- `tests/`：基于 Playwright 的扩展端到端测试。
