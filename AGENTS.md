# 项目协作说明

## 扩展测试

- E2E 优先使用 `npx playwright install chromium` 安装的 Playwright Chromium。若通过 `WC_CHROMIUM_PATH` 使用本机正式版 Chrome 后卡在等待 Service Worker，先换用 Playwright Chromium，再排查扩展代码。

## 数据统计

- 遇见次数等派生状态的读改写必须放在同一个 IndexedDB 读写事务中；回归测试应覆盖并发首次写入、重复访问、超过历史上限和配置调整后的历史恢复。
- 收藏词匹配只归并单复数、时态等屈折变化，不把 -er、-ness 等派生后缀当成同一个词；学习状态按词元共享。
- 词库清理先预检并让用户选择保留项；破坏性合并必须保存可恢复快照，并提供撤销路径。
- Debug 入口、诊断消息和 WC_DEBUG 默认在开发构建启用；只有 build:release 设置 __WC_DEV__=false 时才移除。

## 工作方式

- 实现过程中持续记录用户未明确指定的品味与设计决策；交付时逐项说明最终选择及考虑过的备选方案。
