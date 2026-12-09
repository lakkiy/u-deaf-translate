# 已踩过的坑

记录开发中遇到的非显然问题及其修复——避免下次重复踩。每条三段：现象 / 真相 / 修复。

## Translator API

### Translator API 不能在 Web Worker 中调用
- **现象：** 一开始考虑把翻译放到 service worker 里（MV3 后台脚本）。
- **真相：** MV3 service worker 本质是 Web Worker，而 Translator API 明确不支持 Worker 上下文。
- **修复：** 所有翻译逻辑都放 content script。

### Translator.create 在模型已缓存时也会触发一次 `downloadprogress=1`
- **现象：** 每次翻译时进度条都会闪一下，即使是已缓存的模型。
- **真相：** Chrome 在 create 完成时也会触发 monitor 的 downloadprogress 事件，progress 值为 1。
- **修复：** `if (progress >= 1) return;` 跳过等于 1 的事件。

### Translator.create 在不支持的语言对上会无限挂起
- **现象：** 测试冰岛语时翻译永远不返回，UI 卡在 spinner。
- **真相：** API 在不支持的语言对上有时既不抛错也不 resolve。
- **修复：** `Promise.race` 加 60s 超时兜底，超时显示中文错误。

### 直接传含换行的整段文本会被压平成一行
- **现象：** 选两段英文翻译，译文混成一大段，原本的段落结构丢了。
- **真相：** Translator 把 `\n` 当成普通空白处理，输出里全部被压成空格。
- **修复：** `text.split(/(\n+)/)`（capturing group 保留分隔符），逐段调 translate，再原样拼回。

### 跨域 iframe 调 Translator 需要 `allow="translator"` 权限策略
- **现象：** 试过 `all_frames: true`，但 AWS Console 等多 iframe 站点点了触发器还是失败。
- **真相：** 跨域 iframe 调 Translator API 需要父页面在 iframe 元素上加 `allow="translator"`。AWS、嵌入式编辑器等不会加。
- **修复：** 改回 `all_frames: false`。这是浏览器策略，扩展绕不过——文档里写清楚。

### 错误信息默认是英文
- **现象：** 不支持的语言对返回 "Unable to create translator for the given source and target language."
- **修复：** 捕获后用 `Intl.DisplayNames(['zh-Hans'], { type: 'language' })` 把 BCP 47 代码转成中文名，抛"暂不支持「冰岛语」翻译为简体中文"。原始错误用 `console.error` 保留。

### `mlx_lm.server` 收到不匹配的 `model` 字段会尝试 download 然后 404
- **现象：** 配了本地 mlx_lm endpoint，翻译报 `HTTP 404: {"error": "[Errno 2] No such file or directory: 'config.json'"}`。启动参数：`mlx_lm.server --model mlx-community/Hy-MT2-1.8B-4bit`。
- **真相：** mlx_lm.server 每个请求都检查 `model` 字段，跟当前加载的不一致就尝试重新 load——若 model 名不存在（或 placeholder 误导用户填错）就找不到 `config.json` → 404。问题不在 max_tokens 之类的生成参数，纯粹是 model 名问题。
- **修复：** `translate/llm.ts` 改成"model 留空就不发该字段"，让 server 直接用当前加载的；options 页面 placeholder 改成完整 model 名 `mlx-community/Hy-MT2-1.8B-4bit` 避免误导。

### `Translator.translate()` 对极短/无效输入抛 "Other generic failures occurred."
- **现象：** 划词选了 "Thu"（星期缩写）/ 时间戳 / 单符号，气泡里直接显示原始英文 "Other generic failures occurred."。
- **真相：** Chrome Translator API 的兜底错误信息。原本错误处理只包了 `Translator.create()` 的 catch，`translate()` 本身的异常直接 propagate 到气泡。
- **修复：** `translate()` 内的循环加 try/catch，调 `friendlyTranslateError(rawMessage, sourceLanguage)` 把已知英文模式映射成中文（"无法翻译这段文本（可能太短或不是有效的英语内容）"），原始错误保留在 `console.error`。同时映射了 "not available / unavailable" → "翻译服务暂不可用"。

### 浏览器没有 Translator API 时，气泡显示裸的 "Translator is not defined"
- **现象：** （2026-10 代码审查时读出来的，未在真机复现）选了 Chrome 后端但浏览器没有内置 AI 时，气泡里会是一句英文 `Translator is not defined`；同时 content script 每个页面加载都 `console.warn` 一次"Chrome Translator API 不可用"，哪怕用户用的是自定义端点。
- **真相：** 可用性检查放在 content.ts 模块顶层，只打日志、不管当前后端；真正调用处 `Translator.create()` 没有判空，`ReferenceError` 的 message 原样进了气泡。
- **修复：** 删掉顶层的 `isApiAvailable()` 警告，把判空挪到使用点 `translate/chrome.ts` 的 `createTranslator()`，抛一句可读的中文错误（提示可换用其他翻译服务）。教训：可用性检查放在使用点，别放在入口。

### Chrome service count 限制按"alive 实例数"算，不是按调用次数
- **现象：** 翻几个网页之后，新页面所有翻译都失败。控制台出现 Chrome 黄色 warning `The translation service count exceeded the limitation.`，紧跟着 `NotSupportedError: Unable to create translator for the given source and target language.` 重启 Chrome 后又恢复。
- **真相：** Chrome Translator API 的 service count 配额计的是 **当前 alive 的 `Translator` 实例数**，不是调用次数。JS 端引用被 GC 不会自动减少 Chrome 内部计数器——**必须显式调 `translator.destroy()`**。否则每个页面 create 一次永不释放，浏览几个页面后就累计到上限。
- **修复：**
  1. 维护 `liveTranslators: Set<TranslatorInstance>` 和 `liveDetector` 引用，create 成功后写入
  2. `pagehide` → `destroyAll`：页面卸载/导航释放
  3. 仍保留 `successfulPairs` 做友好错误信息的依据：本 session 内成功过的 pair 现在失败，必然是页内连续翻译耗尽配额

  教训：Chrome 内置 AI 的实例必须显式 destroy，不能依赖 GC。

### `pagehide` 不够：多 tab 时切走 tab 不会触发
- **现象：** 修了 destroy on pagehide 之后，仍然在某个 tab 里看到 `service count exceeded`。
- **真相：** `pagehide` 只在页面真的卸载或导航时触发。**用户切到别的 tab 时 pagehide 不会发**——其他 tab 持有的 Translator 实例依然 alive，占着 Chrome 全局 service count 配额，新 tab 的 create 就被卡住。
- **修复：** 同时监听 `document.visibilitychange`，`visibilityState === 'hidden'` 时也 `destroyAll`。代价是切回来时第一次翻译要重新 create（~100ms），但比"翻不动"好得多。

### 限速时连点重试反而把 count 推得更高
- **现象：** 翻译失败后用户连点 4-5 次，每次都出新的 `Translator.create 失败`，控制台堆了 4-5 条。
- **真相：** `getTranslator` 缓存的失败 promise 在 `.catch` 里被立即 `delete`。下一次点击 cache miss，立即又 `Translator.create()`——而失败的 create 本身可能也消耗配额。
- **修复：** 失败后延迟 3 秒（`FAILED_RETRY_COOLDOWN_MS`）才从 `translatorPromises` 删除。3 秒内的所有重试共享同一个被拒 promise，错误立即返回，不再触发新 create。

### `Translator.availability()` 在限速时也"撒谎"
- **现象：** 尝试用 `Translator.availability(...)` 作为"真不支持"的可靠判定（限速时 create 失败，availability 总该返回真相吧？）。结果速率限制触发后，控制台出现 `The on-device translation is not available.`——availability 对所有语言对一律返回 `'unavailable'`，根本不能区分"真不支持"和"被限速"。
- **真相：** Chrome 内置 AI 的所有 API（create / availability）共享同一个速率配额，被限速时一并失活。
- **修复：** 撤掉 availability 判定。只靠 `successfulPairs` 作为精确信号，其他情况走"双因"模糊消息。教训：Chrome 内置 AI 的状态查询 API 在限速场景下不可信。

## 整页翻译 — 正文识别

### Web app 页面的 `<main>` 把侧栏也囊括了
- **现象：** HuggingFace model 卡右键整页翻译，右侧 sidebar 里的 "Files info"、"Safetensors"、"Model tree for ..." 也被翻了。
- **真相：** HF 把 README 左栏和元数据右栏放在同一个 `<main>` 下，且把 `<article>` 用在右栏（`overview-card-wrapper`）而不是 README——简单的 `<main>` / `<article>` 优先级判断都选错。
- **修复：** `findRoot()` 选完 seed 后用所有 `<p>` 的 LCA 收敛。HF sidebar 几乎没 `<p>`，LCA 自然落到 README。**但很快又踩了下一条坑（GitHub）：LCA 只要侧栏有 1 个 `<p>` 就会被拉宽。**最终改成"80% 覆盖最深子树"策略，见下条。

### GitHub Discussion 把 metadata 包在 `<h3>` 里，候选直接被吃进去
- **现象：** GitHub Discussion 页（`https://github.com/orgs/community/discussions/...`）整页翻译后，每条评论顶部的 "spenserblack May 21, 2025" 被翻成 "斯宾塞·布莱克 2025年5月21日"，"Replies: 5 comments" 被翻成 "5条评论" 之类。
- **真相：** GitHub 把评论头的"用户名 + 时间戳"放进 `<h3>` 标签（用户名是一个 `<a>`、时间戳是另一个 `<a>`，整个 h3 几乎全是 link 文字）。`<h3>` 是我们的候选段落标签，自然被收。
- **修复：** `collectParagraphs` 加 `isMostlyLinks(el)` 过滤——候选元素的 textContent 有 ≥70% 来自 `<a>` 子节点就跳过。正常正文段落里 inline link 不会到 70%，metadata 行近 100%。同时在 console.log 里打出 root 信息（tag/id/class），方便下次有页面识别异常时反查。

### LCA 被侧栏里一个 `<p>` 拉宽到 main
- **现象：** GitHub repo 页（`https://github.com/earendil-works/pi`）右键整页翻译，右侧 About sidebar 里的 "Resources / Readme / MIT license / Contributing / 55.1k stars / 198 watching / 6.5k forks" 全被翻成"资源 / 执照 / 星星 / 观察者 / 叉子"。
- **真相：** GitHub About sidebar 里有 1 个 `<p>`（项目描述那段长文本）。LCA 算法对所有 `<p>` 取最小公共祖先——sidebar 一个 + README 18 个 = 19 个 `<p>` 的 LCA = 包含两者的 `<main>`，等于没收敛。
- **修复：** 弃 LCA，改成"**最深的子树包含 ≥ 80% 有效 `<p>`**"。GitHub: README article 占 18/19 = 94% ≥ 80%，被选中；sidebar 1/19 = 5% 远不够。HF: README section 占绝大多数 `<p>`，同样命中。"最深"保证最窄。代价是当真正的正文被拆到两个并列容器（每个都 < 80%）时会回退到 seed——目前没遇到这种页面。

### `<table>` 单元格 `textContent` 把 `<code>` 子节点的代码也吞了
- **现象：** corrode.dev 一个对比表，"Go tool / Rust equivalent" 列里 `<td>` 含 `<code>go build</code>`，整段翻译得到"去建造"、"货物建造"。
- **真相：** `<td>` 是候选段落，`isExcluded` 只查祖先标签——`<td>` 内的 `<code>` 是子节点不是祖先，`textContent` 把代码字符也提走了。
- **修复：** PARAGRAPH_TAGS 删 `td`，EXCLUDE_TAGS 加 `TABLE`。代价是表格里的英文长说明也不翻——按用户反馈整张表跳过更可控。**后记（2026-07）：**一刀切让 HN 布局表页面整页 0 段落，已改为仅排除数据表（`isDataTable`：caption/thead/th、宽行、role）；这张有表头的对比表仍被排除。

### TABLE/FORM 一刀切排除把布局容器页整站吞掉
- **现象：** HN 帖子页 0 段落（328 条评论全没了）；old.reddit 帖子页 196 个候选全是 metadata、评论正文 0 条。
- **真相：** HN 全站是嵌套 `<table>` 布局，任何 `<p>` 都有 table 祖先；old.reddit 把每条评论包在 `<form class="usertext">`（内联编辑容器，SSR 里只有 hidden input）。这两个标签的排除是给"数据表格 / 交互表单"设计的，误伤把它们当结构容器用的老站。
- **修复：** `page-content.ts` 的 `isDataTable`（数据表才排除）+ `isRealForm`（含可见控件才排除），均 WeakMap 缓存。HN 0→429 段、old.reddit 评论 98% 找回。

### `<style>` 作为段落**子节点**时 CSS 文本被当正文送翻
- **现象：** Wikipedia 引用列表某条 `<li>` 的输出以 `.mw-parser-output cite.citation{...}` 一大段 CSS 开头。
- **真相：** TemplateStyles 把 `<style>` 直接嵌在 `<li>` 里；`isExcluded` 只查祖先，`<style>` 是后代查不到；`<style>` 的 textContent 在 DOM 规范里是真实文本，只是浏览器不渲染。
- **修复：** `paragraphText()`：取文本跳过 style/script/noscript/template 后代，`hasMeaningfulText` / `isMostlyLinks` / page-translator 取原文统一走它。

### 整卡包在 `<a>` 里的推荐位标题绕过 isMostlyLinks
- **现象：** BBC 文末"相关阅读"卡片标题、GitHub 侧栏模块标题被当正文收进来。
- **真相：** 这类卡片是链接包着标题（`<a><h2>…</h2></a>`），isMostlyLinks 只统计候选**内部**的 `<a>` 文字——内部没有链接，0% 占比直接放行。与"单链接标题豁免"是两个方向的问题。
- **修复：** EXCLUDE_SELECTOR 加 `a`：候选有 `<a>` 祖先即排除（块级内容出现在链接里=导航卡片，正文不会这么写）。

### root 收敛按 `<p>` 个数在 GitHub / StackOverflow 双向翻车
- **现象：** GitHub repo 页侧栏垃圾大量混入（root 收不窄）；StackOverflow 问题正文整个消失、只剩答案（root 收太窄到 `#answers`）。
- **真相：** 按个数算占比对"多个短侧栏 p vs 少数长正文 p"不敏感：GitHub README 的 p 个数只占 58% 不达 80% 阈值；SO 的 answers 区 p 个数超 80%，"最深达标子树"恰好把问题区甩出去。
- **修复：** 改按 `paragraphText` 字符量加权，再加"丢弃 > 500 字符（`ROOT_MAX_DROPPED_CHARS`）不许收窄"的绝对下限。实测 GitHub 收窄后只丢 250 字符侧栏碎片、SO 停在含问题+答案的 `#mainbar`。

### 代码示例的 tab 栏（button 组）整行被当正文送翻
- **现象：** docs.agora.io 文档页整页翻译，代码块顶部的 "Python SDK / TypeScript SDK / Go SDK / REST API" tab 栏旁边多出一行译文"Python SDK、TypeScript SDK、Go SDK、REST API"。
- **真相：** tab 栏是 `<div role=tablist>` 包一组 `<button role=tab>`。`EXCLUDE_TAGS` 的 BUTTON 只查祖先（`closest`），管不了"候选**包含** button"；button 又不在 `BLOCK_SELECTOR` 里，这个 div 照样算"不含块级后代"的叶子块，四个按钮文字合计 38 字符也过了 `LEAF_MIN_CHARS`。
- **修复：** `paragraphText()` 的跳过名单从 `style/script/noscript/template` 扩到 `button/select/textarea`——控件标注不是正文。tab 栏 div 的有效文本变空，被 `hasMeaningfulText` 挡掉。回归副产品全是改进：StackOverflow 样本里 75 个 "Copy link"（li 包 button）、约 20 个 "N Comments" 折叠开关、"Highest score / Trending" 排序 tab 栏一并消失，正文零损失。另注：该站是 JS 渲染，curl 只能抓到 4KB 空壳，样本用 `chrome --headless=new --virtual-time-budget=15000 --dump-dom` 抓取。

## 整页翻译 — 运行时

### 源语言检测的 rejected promise 被永久缓存，毒化整页
- **现象：** 整页翻译某次检测失败后，该页之后每一段、每次重新 toggle 都显示"[翻译失败]"，刷新前不恢复。
- **真相：** `getSourceLanguage` 把 `detectLanguage()` 的结果存成单例 `detectedLanguagePromise` 供全页复用；失败时存进去的是 rejected promise，之后每段 `await` 的都是同一个被拒 promise。
- **修复：** `detectedLanguagePromise.catch(() => { detectedLanguagePromise = null; })`——失败不缓存、下次重新检测；成功结果仍按设计全页复用。

### stop/start 竞态残留"翻译中…"孤儿节点
- **现象：** 取消整页翻译后，偶尔有段落下方永久留着"翻译中…"占位。
- **真相：** `translateParagraph` 先插入 pending 节点再 `await` 检测/翻译。若某任务恰在 `stopPageTranslation()` 扫除节点之后才插入、随后 `sessionId` 失配直接 `return`，这个 pending 节点就没人清。
- **修复：** 三处 `mySession !== sessionId` 的 return 前都补 `node.remove()`。

### SPA 站内跳转后 `started` 残留，新页面第一次右键不翻译
- **现象：** 在一个页面右键"翻译整页"，然后跳到同站另一页再右键，第一次没反应，点第二次才翻译。
- **真相：** ghostty.org 等 Next.js 站点站内跳转是客户端路由，**不重载 content script**，`page-translator.ts` 模块级的 `started` 从上个页面残留成 `true`。新页面第一次 `togglePageTranslation()` 因此走的是 `stopPageTranslation()`（清残留状态，新页面没译文可清，看不到效果），第二次才 `startPageTranslation()`。整页全量加载到别的站点时 content script 会重载、`started=false`，所以问题只在 SPA 站内跳转出现。
- **修复：** 启动时记下 `startedHref = location.href`，`togglePageTranslation()` 里若 `started && location.href !== startedHref` 就先 `stopPageTranslation()` 清掉旧 session，再当未启动重新开始。（注：当时未监听导航事件——content script 在隔离世界 patch `history.pushState` 收不到页面自身的调用，故改成 toggle 时惰性比对 URL。**后记（2026-07）：**发现 Navigation API 不用 patch 就能收到站内跳转（见下条），已改为主动清场，toggle 里的比对保留为兜底。）

### SPA 站内跳转后上一页的译文节点残留、叠在新页面上
- **现象：** docs.agora.io（Next.js 文档站）整页翻译后点侧栏进下一页，上一页的中文译文块还大片留在新页面正文里。
- **真相：** 客户端路由换页不是整树替换：React diff 只增删自己创建的节点，扩展插进复用容器里的 `.tnyl-translation` div 被原样保留。上一条的修复只在用户**再次右键**时才清场，跳转后的残留在那之前一直可见。
- **修复：** `page-translator.ts` 监听 Navigation API 的 `currententrychange`（Chrome 102+；覆盖 pushState / replaceState / 前进后退，且在 content script 隔离世界能直接收到，不必 patch `history.pushState`），URL 一变即 `stopPageTranslation()` 清场。比较 URL 时忽略 hash（`pageKey()`）：页内锚点跳转只改 hash、正文没变，不应清掉译文；代价是纯 hash 路由（`#/path`）的 SPA 检测不到换页，这类站点如今很少，残留时手动 toggle 兜底。

## DOM / CSS

### 父容器是 flex/grid 时，译文 `afterend` 兄弟节点被挤到原文右边
- **现象：** ghostty.org/docs/config 的标题"Syntax"整页翻译后，译文"语法"出现在标题**右侧**而非下方，中间还有一条竖线（其实是译文节点的 `border-left`）。
- **真相：** 该站标题结构是 `<div display:flex><h3>Syntax</h3><a>锚点复制按钮</a></div>`。译文默认用 `insertAdjacentElement('afterend')` 插在 `<h3>` 后做兄弟节点，于是它变成那个 flex 容器里的**另一个 flex item**，被排进同一行。译文节点的 `display:block` 在 flex 格式化上下文里不起换行作用。
- **修复：** `page-translator.ts` 新增 `insertTranslationNode()`，检测原文父容器的 computed `display` 为 `flex/inline-flex/grid/inline-grid` 时，改用 `el.appendChild` 把译文塞进原文元素内部当末尾块级子节点，靠原文自身的块级布局换行到下方；其余情况维持 `afterend`。这同时更贴合 `font: inherit`「译文字号跟原文一致」的本意——标题译文会跟标题同样大小。

### CSS `background: rgba(...)` 替换而非叠加
- **现象：** trigger 的 hover 状态用 `--hover-bg: rgba(0, 0, 0, 0.06)`，鼠标悬停时气泡看起来"消失"。
- **真相：** `background: var(...)` 直接替换了原本的实色背景，半透明的 rgba 让气泡变得几乎透明。
- **修复：** 改用实色 `#f0f0f0`（亮）/ `#2c2c2c`（暗）。后来又改成 `transform: scale` 完全不动 background。

### Selection.toString() 在跨块级元素时插入 \n
- **关联坑：** 上面那条"换行压平"的根源。
- **真相：** 跨段选区取 toString 时，浏览器在块级元素间插入 `\n`——这是为什么需要按换行切分。

### HTML 里的 \n 不会渲染成换行
- **现象：** 切分翻译后拼回，发现气泡里译文还是连在一起的。
- **真相：** HTML 默认把 `\n` 当普通空白处理，连续空白折叠成单个空格。
- **修复：** 译文容器加 `white-space: pre-wrap`。

### 气泡内滚动会触发 window scroll，把气泡自己关掉
- **现象：** 长译文在气泡里上下滚，气泡一滚就消失。
- **真相：** 没设 overflow 时滚轮事件透传到 window，触发我们的 scroll → hide 监听。
- **修复：** 气泡加 `max-height: 60vh` + `overflow-y: auto` + `overscroll-behavior: contain`。

### 内部可滚动容器的滚动收不到，气泡不关
- **现象：** 在页面内 `overflow:auto` 的子容器里滚动，划词气泡不消失（只有滚动整个 window 才关）。
- **真相：** `scroll` 事件不冒泡，`window` 上不带 capture 的监听只能收到 document 滚动，收不到内部容器的滚动。
- **修复：** `window` 的 scroll 监听加 `capture: true`（捕获阶段会经过 window）。但这会顺带收到气泡自身滚长译文的 scroll——必须在 handler 里 `if (isEventInsideBubble(event)) return;` 排除，否则滚译文会把气泡自己关掉（与上一条 `overscroll-behavior` 防的是不同传播路径）。

### `<input>` / `<textarea>` 里的选区不在 `window.getSelection()` 中
- **现象：** 输入框里选中的文字无法触发翻译。
- **真相：** 表单字段的选区单独存在 `element.selectionStart` / `selectionEnd`，不是 document 的选区。
- **修复：** 检查 `document.activeElement` 是不是 HTMLInputElement/HTMLTextAreaElement，单独取 `value.slice(start, end)`。

### Closed Shadow DOM 的 event.target 被重定位到 host
- **现象：** 想判断点击是否在气泡内部，`event.target === bubbleEl` 永远 false。
- **真相：** 事件穿过 closed shadow root 时 target 被 retarget 到 host 元素。
- **修复：** 用 `event.composedPath().includes(hostEl)` 判断。

### body 在 document_start 时可能还不存在
- **现象：** 气泡 host 元素加到 body 时偶尔报 null。
- **修复：** 加到 `document.documentElement` 而非 body，更早且总是存在。

### 触发器位置用 BUBBLE_MAX_WIDTH 估算导致离鼠标太远
- **现象：** 鼠标在页面右侧选词，触发器跑到 360px 远的左侧。
- **真相：** 为了避免触发器→气泡状态切换时位置跳变，定位用 `BUBBLE_MAX_WIDTH` 估算宽度做翻转。代价是只有 32px 的触发器也按 360px 来定位。
- **修复：** 改用实际渲染宽度。状态切换时气泡沿同一侧延展（右翻则右边缘对齐），不会大幅跳变。

## TypeScript / 构建

### 自定义 `Selection` 接口与 DOM 全局类型冲突
- **现象：** 在 content.ts 定义 `interface Selection { text, rect }`，TS 不报错但读起来困惑（全局 DOM 的 Selection 是不同的类型）。
- **修复：** 重命名为 `SelectionInfo`，避免和全局类型重名。

### Vite 的 `?inline` query 默认无 TS 类型
- **现象：** `import iconUrl from './icon.png?inline'` 报 TS 类型错误。
- **修复：** tsconfig 的 `types` 加 `"vite/client"`，包含 Vite 的资源类型声明。

### Bun 单独做 Chrome 扩展工具链不全
- **现象：** 一开始考虑纯 bun 打包，发现没有 HMR、没有 manifest 自动处理。
- **修复：** 改用 Bun（包管理）+ Vite + @crxjs/vite-plugin。CRXJS 自动处理 manifest 引用、HMR 接好。

## 体验细节

### 选区 < 2 字符 / 过快连选触发闪烁
- **修复 1：** 长度阈值 2 字符以下不触发。
- **修复 2：** mouseup → 150ms 防抖才显示触发器；期间新事件清掉定时器重排。

### 短翻译时 spinner 一闪而过
- **现象：** 缓存命中的短翻译先闪一下 spinner 再变译文，视觉抖动。
- **修复：** spinner 显示加 200ms 延迟 + `finally { clearTimeout }`。<200ms 完成的翻译根本看不到 spinner。

### 源/目标语言「交换」按钮在源为 auto 时造出 source===target 自译退化态
- **现象：** options 默认源「自动识别」、目标「简体中文」，点一下交换 ⇄ 按钮，保存后选任何文字都翻译方向错乱（英文也被当中文）。
- **真相：** swapLang 把旧目标写进源、但「源是 auto」分支跳过了更新目标，结果 `source === target`。保存后 `resolveSourceLanguage()`（translate/translate.ts）因源非 auto 而锁死源、对所有文本返回该语言，`pickTargetLanguage()` 判同族后强行 `reverseTarget`，于是源语言解析全错。审查时我一度判它「无害」，实际会悄无声息固化坏配置。
- **修复：** `src/options/options.ts` 的 `swapLang()`：源为 auto 时交换取「从当前目标翻向它的反向」（`reverseTarget(t)`，来自无副作用的 `src/languages.ts`——options 不能 import `translate/chrome.ts`，那里顶层注册了 window 监听器）；并加兜底 `if (newTarget === t) newTarget = reverseTarget(t)`，绝不产出自译态。

## AI 模型行为

### LanguageDetector 对短文本置信度低 / 返回 `und`
- **现象：** 选单词或几个字符时检测结果不可信。
- **修复：** 置信度 < 0.5 或返回 'und' 时默认按英语兜底，气泡加"（源语言不确定）"提示。

### 关闭气泡后在飞翻译回调把气泡重新弹回屏幕
- **现象：** 用 LLM 后端点击翻译后立刻滚走或点空白关闭，过一两秒译文气泡又在旧位置弹出来。
- **真相：** `mousedown`/`scroll` 只调了 `hide()` 没递增 `currentSessionId`，正在执行的 `runTranslation` 完成后仍通过 `session === currentSessionId` 检查。
- **修复：** `src/content/content.ts` 统一走 `dismissBubble()`（清定时 + `currentSessionId++` + `hide()`），同时支持 `Esc` 关闭并将 `mouseup` 限制为左键 `event.button === 0`。

### Chrome AI `create()` 在切 tab 或超时后才 resolve 导致隐藏 tab 泄漏配额
- **现象：** 触发翻译后立即切走 tab，或 `Translator.create()` 超过 60s 后才 resolve，新实例依然留在后台占 Chrome 全局 service count 配额；另外 `LanguageDetector.create()` 一旦失败，`detectorPromise` 会永久缓存 rejected 状态。
- **真相：** `destroyAll()` 只销毁当时已在 `liveTranslators`/`liveDetector` 里的实例，管不到 in-flight 的 `create()`；`getDetector()` 也没在 reject 时清空缓存，且非用户手势下（如整页翻译 IntersectionObserver）调用 `LanguageDetector.create()` 可能抛 `NotAllowedError` 连带拖垮 LLM 后端。
- **修复：** `src/translate/chrome.ts` 引入 `generation` 代数计数器（`destroyAll` 递增），`create()` resolve 时若代数失配或已超时立即 `destroy()`；`getDetector()` 失败清缓存且 `detectLanguage()` 捕获异常退回启发式判断（并将采样截断至 1000 字符防 `QuotaExceededError`）。

### 靠页面右边缘展开宽气泡时，旧 `left` 挤压导致宽高测量失准
- **现象：** 鼠标在视口最右侧选词，32px 触发器展开成 360px 译文气泡后位置明显偏离鼠标。
- **真相：** `renderState` 先在触发器旧的靠右 `left` 上渲染宽气泡，元素被视口右边缘挤压折行，随后 `getBoundingClientRect()` 量到偏窄偏高的错误尺寸，移到左侧重新撑宽后产生错位。
- **修复：** `src/content/bubble.ts` 的 `positionHost()` 测量前先把 `host` 的 `left/top` 归零，量完真实尺寸再写入最终坐标。

### `popover="manual"` 叠加行内 `all: initial` 会让 `hidePopover()` 无法隐藏元素
- **现象：** 划词出现翻译图标后，点击页面空白处取消选中或滚动页面，图标仍然卡在原位不消失。
- **真相：** 浏览器隐藏关闭状态的 popover 靠的是 UA 样式 `[popover]:not(:popover-open) { display: none; }`；而给 host 设行内 `host.style.all = 'initial'` 会把 `display` 重置为 `inline`（author 行内优先级高于 UA），导致 `hidePopover()` 只退出 Top Layer 却继续以 `position: fixed` 渲染在页面上。
- **修复：** `src/content/bubble.ts` 在 `ensure()`/`hide()` 显式设置 `display: none !important`，在 `show()`/`showNotice()` 显式切回 `display: block !important`；同时在 `content.ts` 补 `selectionchange` 与 `window.blur` 收口（并在点击 trigger 图标的 `mousedown` 上 `preventDefault()` 避免误清选区）。已由 `tests/bubble.test.ts` 回归锁定。

### YouTube 用 `display: none` 隐藏原生字幕会导致关闭双语后 ASR 旧行堆满半屏
- **现象：** 在 YouTube 播放页开启双语字幕看十几秒后，再次点击按钮关闭双语字幕，原生英文字幕瞬间堆出 15~20 行覆盖整个画面。
- **真相：** YouTube 自动生成字幕（ASR）的 2 行滚动窗口依赖测量容器内文本行高（`offsetHeight`）决定何时淘汰旧行。给 `.ytp-caption-window-container` 设 `display: none` 会使测量高度恒为 0，播放器误以为没超行而持续往 DOM 堆叠历史字幕；一取消隐藏便全量露出。
- **修复：** `src/content/youtube.ts` 改用 `opacity: 0 !important; visibility: hidden !important; pointer-events: none !important;` 保留排版布局同时隐藏显示。已由 `tests/youtube.test.ts` 回归锁定。

### YouTube ASR `json3` 单个 event 中间藏着句末标点，直接整 event 拼接会把前后两句硬粘在一起
- **现象：** 画面出现 `"It is kind of interesting. So I I suppose the package was developed for"` 后接 `"the Google needs, right? And at Google,"`——每条字幕都带着上一句的尾巴和下一句的开头，半句截断非常难读。
- **真相：** YouTube ASR 的每个 `event` 是按滚动行宽切分的，句号/问号往往落在 `event.segs` 中间而非末尾；旧解析器先把整个 `event.segs` 拼成一条字符串再判断句尾标点，完全错过了事件内部的句末边界，导致两句话粘连并在长度上限处拦腰切断。
- **修复：** `src/content/youtube.ts` 的 `parseJson3Raw()` 在 ASR 轨道下利用每个词自带的 `tOffsetMs` 在句末标点（`.!?。！？…`，跳过 `Dr.`/`Mr.` 等常见缩写）处按词级时间戳精确切分，再交由 `mergeAsrRaw()` 重组为从大写开头到句号结尾的完整整句。已由 `tests/youtube.test.ts` 回归锁定。

### Reddit（Shreddit）三击帖子正文或跨 `<slot>` 划词时，`Selection.toString()` 反转抓出帖子头部元数据
- **现象：** 在新版 Reddit 帖子页三击正文段落（如 `"Beautiful boots and honestly $450..."`），页面蓝底高亮的是正文，但划词气泡译出来的却是帖子顶部信息（`Repost / Go to filson / r/filson / 16h ago / u/xxx / 标题 / Discussion`），正文一字未含。
- **真相：** `<shreddit-post>` 的 Light DOM 子节点顺序与 Shadow DOM `<slot>` 渲染顺序相反（`slot="repost-button"` 在 Light DOM 排在 `credit-bar`/`title`/`text-body` 之前，视觉上却在 `text-body` 下方）。三击 `slot="text-body"` 末尾 `<p>` 时，Chrome 把选区终点落在 `<shreddit-post>` ShadowRoot 内紧跟其后的 `<faceplate-screen-reader-content>`（`" Upvote "`）上；`window.getSelection()` 将该 Shadow 终点重定位到 `(shreddit-post, 0)`，在 Light DOM 树序里排在 `<p>` 之前，导致 `sel.toString()` 与 `getRangeAt(0)` 反向扫过整个帖子头；甚至 `Selection.getComposedRanges({ shadowRoots })` 也按 shadow-including tree order（ShadowRoot 先于 Light 子节点）把起止点颠倒。
- **修复：** 新增 `src/content/reddit.ts`（仅匹配 `https://*.reddit.com/*`），先通过 `sel.getComposedRanges({ shadowRoots })` 迭代下钻定位真实两端点，再沿渲染扁平树（`shadowRoot` + `<slot>` `assignedNodes({ flatten: false })` 投影后的真实视觉顺序）双向不敏感地提取可见文本与坐标，跳过 `<faceplate-screen-reader-content>` 等隐藏/噪点节点。已由 `tests/reddit.test.ts` 回归锁定。

## 浏览器限制（无解 / 设计绕过）

### Chrome 内置 PDF viewer 内 content script 不注入
- **现象：** PDF 文件里选词没反应。
- **真相：** PDF viewer 本身是 Chrome 的特殊扩展，content_scripts 注入不进去。
- **状态：** 无法解决（除非自己实现 PDF 解析），README 里标记为已知不支持。

### `chrome://` / 商店页 / `chrome-extension://` content script 不注入
- **状态：** Chrome 自身规则，无法绕过。预期不工作即可。
