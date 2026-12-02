---
name: regression-tests
description: 每当发现、复现或修复任何 bug、竞态、边界条件或 DOM/CSS 坑时，主动把可测试的问题沉淀成永久自动化回归测试（`tests/` 或 `eval/`），确保同类问题永不复发、不重复解决。修 bug 时必须主动触发，不要等用户提醒。
---

# 缺陷沉淀为回归测试

发现过的问题，凡是能用自动化测试守住的，一律写成回归测试永久保留，绝不重复踩同一个坑。

## 何时触发（主动执行）

- 修复任何用户反馈的 bug（如 UI 卡死、事件竞态、状态泄漏、配置失效）
- 代码审查或自查发现的非显然缺陷（如安全校验漏网、API 异常毒化缓存、边界计算错位）
- 新增应对浏览器 / 第三方 API 怪行为的 workaround
- 调整 `src/content/page-content.ts` 正文抽取逻辑（对应走 `eval/` 回归）

**可以不写单测的情况（仅限真正无法自动化的）：**
- 依赖真实 Chrome 内置模型下载、操作系统级渲染或扩展商店审核流程的行为
- 这类问题仍需在 `docs/pitfalls.md` 写明现象、原因与手动复现步骤

## 执行流程

1. **定位归属测试文件**
   - 逻辑 / 模块 / DOM 交互测试放在 `tests/<module>.test.ts`（用 `bun test` 运行）。
   - 整页正文抽取问题放在 `eval/`（用 `bun run eval` 跑全量样本对比）。
2. **针对根因写最小复现用例**
   - 直接 import 真实源码模块，只 mock 必要的浏览器边界（`chrome.*`、`Translator`、`LanguageDetector`、`linkedom` DOM）。
   - 用例名和注释一句话写清「防哪个坑」，方便日后失败时一眼定位。
   - **测真实不变量，不复写实现**：例如 `popover` + `all: initial` 坑要断言 `hide()` 后 `host.style.display === 'none'` 且 `:popover-open` 关闭，而不是只断言某个函数被调用。
3. **验证红 → 绿**
   - 先确认测试在修复前会失败（或严格覆盖触发缺陷的路径），应用修复后通过。
4. **全量回归**
   - 运行 `bun test` 和 `bun run typecheck`；若改了 `src/content/page-content.ts`，同时运行 `bun run eval` 并检查 `git diff eval/results/`。
5. **联动文档**
   - 非显然的坑同步记录到 `docs/pitfalls.md`，并注明对应的测试文件。

## 纪律

- **禁止删除或弱化已有回归测试**来绕过失败，除非需求明确变更并经用户确认。
- 保持测试快速、离线、确定性（禁止依赖真实网络或不可控长 `setTimeout`）。
- 新建测试文件不需要额外配置，`bun test` 会自动发现 `tests/**/*.test.ts`。
