# 项目协作说明

## 扩展测试

- E2E 优先使用 `npx playwright install chromium` 安装的 Playwright Chromium。若通过 `WC_CHROMIUM_PATH` 使用本机正式版 Chrome 后卡在等待 Service Worker，先换用 Playwright Chromium，再排查扩展代码。
