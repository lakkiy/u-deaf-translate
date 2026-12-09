import { beforeEach, describe, expect, test } from 'bun:test';
import { parseHTML } from 'linkedom';

const { window: domWindow, document: domDocument } = parseHTML('<!doctype html><html><body></body></html>');

// 为 linkedom 补齐基础 DOMRect，供选区坐标计算测试使用
class FakeDOMRect {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  left: number;
  right: number;
  bottom: number;
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.left = x;
    this.top = y;
    this.width = width;
    this.height = height;
    this.right = x + width;
    this.bottom = y + height;
  }
  toJSON() {
    return { x: this.x, y: this.y, width: this.width, height: this.height };
  }
}

(globalThis as Record<string, unknown>).window = domWindow;
(globalThis as Record<string, unknown>).document = domDocument;
(globalThis as Record<string, unknown>).DOMRect = FakeDOMRect;

const {
  extractFlatTreeSelection,
  getRedditSelection,
  initReddit,
  isRedditHost,
  resolveComposedRange,
} = await import('../src/content/reddit');

/**
 * 为 linkedom 构造支持开放 ShadowRoot 与 <slot> 投影的最小测试工具，
 * 真实模拟 Chrome 扁平树（shadowRoot / host / assignedSlot / assignedNodes）。
 */
function attachMockShadowRoot(host: Element): ShadowRoot {
  const sr = domDocument.createDocumentFragment() as unknown as ShadowRoot & {
    host: Element;
  };
  Object.defineProperty(sr, 'host', { value: host, configurable: true });
  Object.defineProperty(host, 'shadowRoot', { value: sr, configurable: true });
  return sr;
}

function createMockSlot(name: string | null, assigned: Node[]): HTMLSlotElement {
  const slot = domDocument.createElement('slot') as unknown as HTMLSlotElement;
  if (name) slot.setAttribute('name', name);
  (slot as unknown as { assignedNodes: (opts?: { flatten?: boolean }) => Node[] }).assignedNodes = () =>
    assigned;
  for (const node of assigned) {
    Object.defineProperty(node, 'assignedSlot', { value: slot, configurable: true });
  }
  return slot;
}

function makeStaticRange(
  startContainer: Node,
  startOffset: number,
  endContainer: Node,
  endOffset: number,
): StaticRange {
  return {
    startContainer,
    startOffset,
    endContainer,
    endOffset,
    collapsed: startContainer === endContainer && startOffset === endOffset,
  };
}

/**
 * 搭建真实 Reddit <shreddit-post> 骨架：
 * Light DOM 顺序：[faceplate-loader(未进槽脚本), repost-button, credit-bar, title, post-flair, text-body]
 * Shadow DOM 视觉顺序：[credit-bar, title, post-flair, text-body, <faceplate-screen-reader-content>Upvote, repost-button]
 */
function buildShredditPostFixture() {
  domDocument.body.innerHTML = '';
  const main = domDocument.createElement('main');
  domDocument.body.appendChild(main);

  const post = domDocument.createElement('shreddit-post');
  main.appendChild(post);

  // Light DOM 子节点（故意让 repost-button 排在最前，复现真实 Reddit 结构）
  const loader = domDocument.createElement('faceplate-loader');
  const script = domDocument.createElement('script');
  script.textContent = '(() => { SML.load(["abc"]); })()';
  loader.appendChild(script);

  const repost = domDocument.createElement('rpl-dropdown');
  repost.setAttribute('slot', 'repost-button');
  repost.textContent = 'Repost';

  const credit = domDocument.createElement('div');
  credit.setAttribute('slot', 'credit-bar');
  credit.innerHTML = '<a>Go to filson</a><a>r/filson</a><span>16h ago</span><a>u/Albino_rhin0</a><span>Top 1% Commenter</span>';

  const title = domDocument.createElement('h1');
  title.setAttribute('slot', 'title');
  title.textContent = '\n New collab with Wolverine.\n ';

  const flair = domDocument.createElement('div');
  flair.setAttribute('slot', 'post-flair');
  flair.textContent = 'Discussion';

  const textBodyHost = domDocument.createElement('shreddit-post-text-body');
  textBodyHost.setAttribute('slot', 'text-body');

  const textBodyWrap = domDocument.createElement('div');
  textBodyWrap.setAttribute('slot', 'text-body');
  const p = domDocument.createElement('p');
  const pText = domDocument.createTextNode(
    '\n      Beautiful boots and honestly $450 is about the going rate for American hand made boots so interesting so see…\n    ',
  );
  p.appendChild(pText);
  textBodyWrap.appendChild(p);
  textBodyHost.appendChild(textBodyWrap);

  // 嵌套 Shadow DOM：<shreddit-post-text-body> 自己的 ShadowRoot 投影 div[slot="text-body"]
  const textBodySR = attachMockShadowRoot(textBodyHost);
  const innerSlot = createMockSlot('text-body', [textBodyWrap]);
  textBodySR.appendChild(innerSlot);

  post.append(loader, repost, credit, title, flair, textBodyHost);

  // 宿主 Shadow DOM：<shreddit-post> 视觉顺序（repost-button 在 text-body 之后）
  const postSR = attachMockShadowRoot(post);
  const postContainer = domDocument.createElement('div');
  postSR.appendChild(postContainer);

  postContainer.appendChild(createMockSlot('credit-bar', [credit]));
  postContainer.appendChild(createMockSlot('title', [title]));
  postContainer.appendChild(createMockSlot('post-flair', [flair]));
  postContainer.appendChild(createMockSlot('text-body', [textBodyHost]));

  const actionRow = domDocument.createElement('div');
  const srOnly = domDocument.createElement('faceplate-screen-reader-content');
  srOnly.appendChild(domDocument.createTextNode(' Upvote '));
  actionRow.appendChild(srOnly);
  actionRow.appendChild(createMockSlot('repost-button', [repost]));
  postContainer.appendChild(actionRow);

  return { main, post, postSR, textBodyHost, textBodySR, p, pText, srOnly, repost, title, credit, flair };
}

describe('Reddit 划词选区修复（Shadow DOM + Slot 扁平树提取）', () => {
  beforeEach(() => {
    domDocument.body.innerHTML = '';
    delete (domWindow as unknown as Record<string, unknown>).__tnylSelectionExtractor;
  });

  test('isRedditHost 准确匹配 reddit.com 及其子域名，不误伤其他站点', () => {
    expect(isRedditHost('www.reddit.com')).toBe(true);
    expect(isRedditHost('reddit.com')).toBe(true);
    expect(isRedditHost('sh.reddit.com')).toBe(true);
    expect(isRedditHost('old.reddit.com')).toBe(true);
    expect(isRedditHost('WWW.REDDIT.COM')).toBe(true);
    expect(isRedditHost('notreddit.com')).toBe(false);
    expect(isRedditHost('reddit.com.evil.com')).toBe(false);
    expect(isRedditHost('www.youtube.com')).toBe(false);
  });

  test('三击 shreddit-post 正文段落：防 Selection 与 getComposedRanges 顺序反转抓取帖子头部元数据', () => {
    const { main, post, postSR, p, pText, srOnly } = buildShredditPostFixture();

    // 真实 Chrome 138+ 行为：
    // - sel.toString() 反转输出 Repost / r/filson / 作者 / 标题 / Discussion
    // - sel.anchorNode = <p>, sel.focusNode = <shreddit-post> offset 0
    // - getComposedRanges 未传入 postSR 时把端点重定位到 (main, 0)
    // - getComposedRanges 传入 postSR 后仍按 shadow-including tree order 反转给出 (srOnly, 0) -> (pText, 7)
    const brokenSelection = {
      type: 'Range',
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: p,
      anchorOffset: 0,
      focusNode: post,
      focusOffset: 0,
      toString: () =>
        '\nRepost\n\nGo to filson\nr/filson\n•\n16h ago\nu/Albino_rhin0\nTop 1% Commenter\n\nNew collab with Wolverine.\nDiscussion\n',
      getRangeAt: () => ({
        getBoundingClientRect: () => new FakeDOMRect(0, 0, 700, 600),
      }),
      getComposedRanges: (opts?: { shadowRoots?: ShadowRoot[] }) => {
        const roots = opts?.shadowRoots ?? [];
        if (roots.includes(postSR)) {
          return [makeStaticRange(srOnly, 0, pText, 7)];
        }
        return [makeStaticRange(main, 0, pText, 7)];
      },
    } as unknown as Selection;

    const result = getRedditSelection(brokenSelection);
    expect(result).not.toBeNull();
    expect(result!.text).toBe(
      'Beautiful boots and honestly $450 is about the going rate for American hand made boots so interesting so see…',
    );
    expect(result!.text).not.toContain('Repost');
    expect(result!.text).not.toContain('Go to filson');
    expect(result!.text).not.toContain('Albino_rhin0');
    expect(result!.text).not.toContain('New collab');
    expect(result!.text).not.toContain('Discussion');
    expect(result!.text).not.toContain('Upvote');
  });

  test('拖选从 text-body 跨到 Light DOM 排在前面的 repost-button 槽位：按视觉顺序采集不混入标题与作者栏', () => {
    const { pText, repost } = buildShredditPostFixture();
    const repostText = repost.firstChild as Text;

    // Light DOM 中 repostText 排在 pText 之前，但扁平树中 pText 在 repostText 之前
    const range = makeStaticRange(repostText, 0, pText, 7);
    const result = extractFlatTreeSelection(range);
    expect(result).not.toBeNull();
    expect(result!.text).toBe(
      'Beautiful boots and honestly $450 is about the going rate for American hand made boots so interesting so see…',
    );
    expect(result!.text).not.toContain('Go to filson');
    expect(result!.text).not.toContain('New collab');
  });

  test('resolveComposedRange 迭代下钻多层嵌套 ShadowRoot，无需全页扫描', () => {
    const outerHost = domDocument.createElement('shreddit-post');
    domDocument.body.appendChild(outerHost);
    const outerSR = attachMockShadowRoot(outerHost);

    const innerHost = domDocument.createElement('shreddit-action-row');
    outerSR.appendChild(innerHost);
    const innerSR = attachMockShadowRoot(innerHost);

    const span = domDocument.createElement('span');
    const innerText = domDocument.createTextNode('Inner shadow text');
    span.appendChild(innerText);
    innerSR.appendChild(span);

    const calls: number[] = [];
    const sel = {
      type: 'Range',
      isCollapsed: true, // Light DOM 侧两端点都被重定位到 outerHost 导致误报 collapsed
      rangeCount: 0,
      anchorNode: domDocument.body,
      anchorOffset: 0,
      focusNode: domDocument.body,
      focusOffset: 0,
      getComposedRanges: (opts?: { shadowRoots?: ShadowRoot[] }) => {
        const roots = opts?.shadowRoots ?? [];
        calls.push(roots.length);
        if (roots.includes(innerSR)) {
          return [makeStaticRange(innerText, 0, innerText, 17)];
        }
        if (roots.includes(outerSR)) {
          return [makeStaticRange(outerSR, 0, outerSR, 1)];
        }
        return [makeStaticRange(domDocument.body, 0, domDocument.body, 1)];
      },
    } as unknown as Selection;

    const resolved = resolveComposedRange(sel);
    expect(resolved).not.toBeNull();
    expect(resolved!.startContainer).toBe(innerText);
    expect(resolved!.endOffset).toBe(17);
    expect(calls.length).toBeGreaterThanOrEqual(2);

    const extracted = getRedditSelection(sel);
    expect(extracted?.text).toBe('Inner shadow text');
  });

  test('多段落、行内标签、<br> 与隐藏/屏幕阅读器节点按渲染语义输出换行并过滤噪点', () => {
    const container = domDocument.createElement('div');
    const p1 = domDocument.createElement('p');
    p1.innerHTML = 'First <strong>bold</strong> line<br>after break';

    const hidden = domDocument.createElement('div');
    hidden.setAttribute('hidden', '');
    hidden.textContent = 'SECRET HIDDEN';

    const script = domDocument.createElement('script');
    script.textContent = 'console.log("noise")';

    const sr = domDocument.createElement('faceplate-screen-reader-content');
    sr.textContent = 'Upvote';

    const p2 = domDocument.createElement('p');
    p2.textContent = '  Second   paragraph  ';

    container.append(p1, hidden, script, sr, p2);
    domDocument.body.appendChild(container);

    const range = makeStaticRange(container, 0, container, container.childNodes.length);
    const result = extractFlatTreeSelection(range);
    expect(result).not.toBeNull();
    expect(result!.text).toBe('First bold line\nafter break\nSecond paragraph');
  });

  test('单文本节点内正常拖选（正向与反向）走快捷路径且准确切片', () => {
    const p = domDocument.createElement('p');
    const textNode = domDocument.createTextNode('Hello Reddit world!');
    p.appendChild(textNode);
    domDocument.body.appendChild(p);

    const rtlSelection = {
      type: 'Range',
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: textNode,
      anchorOffset: 12,
      focusNode: textNode,
      focusOffset: 6,
      toString: () => 'Reddit',
      getRangeAt: () => ({ getBoundingClientRect: () => new FakeDOMRect(10, 20, 50, 18) }),
    } as unknown as Selection;

    const result = getRedditSelection(rtlSelection);
    expect(result).not.toBeNull();
    expect(result!.text).toBe('Reddit');
  });

  test('缺少 getComposedRanges 时平稳回退到标准 Selection 读取', () => {
    const p1 = domDocument.createElement('p');
    p1.textContent = 'Old Reddit';
    const p2 = domDocument.createElement('p');
    p2.textContent = 'Plain DOM';
    domDocument.body.append(p1, p2);

    const plainSelection = {
      type: 'Range',
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: p1.firstChild,
      anchorOffset: 0,
      focusNode: p2.firstChild,
      focusOffset: 9,
      toString: () => 'Old Reddit\nPlain DOM',
      getRangeAt: () => ({ getBoundingClientRect: () => new FakeDOMRect(10, 20, 100, 40) }),
    } as unknown as Selection;

    const result = getRedditSelection(plainSelection);
    expect(result).not.toBeNull();
    expect(result!.text).toBe('Old Reddit\nPlain DOM');
  });

  test('initReddit 在隔离世界 window 上注册 __tnylSelectionExtractor 供 content.ts 调用', () => {
    initReddit();
    const extractor = (domWindow as unknown as Record<string, unknown>).__tnylSelectionExtractor;
    expect(typeof extractor).toBe('function');
  });
});
