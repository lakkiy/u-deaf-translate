// Reddit 专用划词选区修复模块：
// 新版 Reddit（Shreddit）在 <shreddit-post> 等 Web Components 中使用开放 Shadow DOM + <slot>，
// 且部分 Light DOM 子节点顺序与 Shadow DOM <slot> 渲染顺序相反（例如 slot="repost-button"
// 在 Light DOM 排在 title/text-body 之前，视觉上却在 text-body 下方）。
// 当用户三击段落或拖选跨出 <slot> 进入宿主 ShadowRoot 时，浏览器标准 Selection.toString()、
// getRangeAt(0) 乃至 getComposedRanges() 都会因 shadow-including tree order 与视觉扁平树
// （flat tree）顺序相反，把选区反转成帖子头部元数据（Repost / r/xxx / 作者 / 标题 / Flair）。
// 本模块通过 getComposedRanges({ shadowRoots }) 定位真实两端点，再按扁平树顺序提取文本与坐标。

export interface RedditSelectionInfo {
  text: string;
  rect: DOMRect;
}

type FlatBoundary =
  | { kind: 'text'; node: Text; offset: number; hit: boolean }
  | { kind: 'enter'; node: Node; hit: boolean }
  | { kind: 'before'; node: Node; hit: boolean }
  | { kind: 'exit'; node: Node; hit: boolean };

interface TextSlice {
  node: Text;
  start: number;
  end: number;
}

const SELECTION_EXTRACTOR_KEY = '__tnylSelectionExtractor' as const;
const MAX_SHADOW_PROBE_DEPTH = 8;

const SKIPPED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'FACEPLATE-SCREEN-READER-CONTENT',
]);

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIALOG',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
]);

const PRESERVE_WHITESPACE_VALUES = new Set(['pre', 'pre-wrap', 'pre-line', 'break-spaces']);

export function isRedditHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'reddit.com' || host.endsWith('.reddit.com');
}

function isElementNode(node: Node | null | undefined): node is Element {
  return node != null && node.nodeType === 1;
}

function isTextNode(node: Node | null | undefined): node is Text {
  return node != null && node.nodeType === 3;
}

function isShadowRootNode(node: Node | null | undefined): node is ShadowRoot {
  return node != null && node.nodeType === 11 && 'host' in node && (node as ShadowRoot).host != null;
}

function isSlotElement(node: Node | null | undefined): node is HTMLSlotElement {
  return (
    isElementNode(node) &&
    node.tagName === 'SLOT' &&
    typeof (node as HTMLSlotElement).assignedNodes === 'function'
  );
}

function getOpenShadowRoot(node: Node | null | undefined): ShadowRoot | null {
  if (!isElementNode(node)) return null;
  return node.shadowRoot ?? null;
}

function getAssignedSlot(node: Node): HTMLSlotElement | null {
  if (!isElementNode(node) && !isTextNode(node)) return null;
  return (node as Element | Text).assignedSlot ?? null;
}

function getFlatParent(node: Node): Node | null {
  const slot = getAssignedSlot(node);
  if (slot) return slot;
  if (isShadowRootNode(node)) return node.host;
  const parent = node.parentNode;
  if (parent && getOpenShadowRoot(parent)) {
    // 处于开放 Shadow Host 下但未分配进任何 <slot> 的 Light DOM 节点不在渲染扁平树中
    return null;
  }
  return parent;
}

function getFlatChildren(node: Node): Node[] {
  const sr = getOpenShadowRoot(node);
  if (sr) return [sr];
  if (isSlotElement(node)) {
    const assigned = node.assignedNodes({ flatten: false });
    if (assigned.length > 0) return assigned;
    return Array.from(node.childNodes);
  }
  return Array.from(node.childNodes);
}

function addAncestorShadowRoots(node: Node | null, roots: Set<ShadowRoot>): void {
  let cur: Node | null = node;
  while (cur) {
    const sr = getOpenShadowRoot(cur);
    if (sr) roots.add(sr);
    if (isShadowRootNode(cur)) {
      roots.add(cur);
      cur = cur.host;
    } else {
      cur = cur.parentNode;
    }
  }
}

function probeBoundaryShadowRoots(
  container: Node | null,
  offset: number,
  roots: Set<ShadowRoot>,
): void {
  if (!container) return;
  addAncestorShadowRoots(container, roots);
  if (isTextNode(container)) return;
  const children = container.childNodes;
  if (offset >= 0 && offset < children.length) {
    const at = getOpenShadowRoot(children[offset]);
    if (at) roots.add(at);
  }
  if (offset > 0 && offset - 1 < children.length) {
    const prev = getOpenShadowRoot(children[offset - 1]);
    if (prev) roots.add(prev);
  }
}

function hasNearbyShadowRoot(sel: Selection): boolean {
  const roots = new Set<ShadowRoot>();
  probeBoundaryShadowRoots(sel.anchorNode, sel.anchorOffset, roots);
  probeBoundaryShadowRoots(sel.focusNode, sel.focusOffset, roots);
  return roots.size > 0;
}

/**
 * 借助 Chrome 137+ 原生 Selection.getComposedRanges({ shadowRoots }) 迭代下钻，
 * 仅收集与当前选区端点直接相关的 ShadowRoot，O(shadow 深度) 拿到未被重定位的真实端点。
 */
export function resolveComposedRange(sel: Selection): StaticRange | null {
  if (typeof sel.getComposedRanges !== 'function') return null;

  const roots = new Set<ShadowRoot>();
  probeBoundaryShadowRoots(sel.anchorNode, sel.anchorOffset, roots);
  probeBoundaryShadowRoots(sel.focusNode, sel.focusOffset, roots);

  let range: StaticRange | null = null;
  for (let iter = 0; iter < MAX_SHADOW_PROBE_DEPTH; iter++) {
    const ranges = sel.getComposedRanges({ shadowRoots: Array.from(roots) });
    const first = ranges[0];
    if (!first) return null;
    range = first;

    const before = roots.size;
    probeBoundaryShadowRoots(first.startContainer, first.startOffset, roots);
    probeBoundaryShadowRoots(first.endContainer, first.endOffset, roots);
    if (roots.size === before) break;
  }

  if (!range || range.collapsed) return null;
  return range;
}

function normalizeBoundary(container: Node, offset: number): FlatBoundary {
  if (isTextNode(container)) {
    const clamped = Math.max(0, Math.min(offset, container.data.length));
    return { kind: 'text', node: container, offset: clamped, hit: false };
  }

  const children = container.childNodes;
  const isShadowHost = getOpenShadowRoot(container) !== null;

  if (isShadowHost) {
    // 宿主元素的 offset 指向其 Light DOM 子节点；把端点锚定到第一个已进槽的 Light 子节点前
    for (let i = Math.max(0, offset); i < children.length; i++) {
      const child = children[i];
      if (child && getAssignedSlot(child)) {
        return { kind: 'before', node: child, hit: false };
      }
    }
    return { kind: 'exit', node: container, hit: false };
  }

  if (offset <= 0) {
    return { kind: 'enter', node: container, hit: false };
  }
  if (offset >= children.length) {
    return { kind: 'exit', node: container, hit: false };
  }
  const target = children[offset];
  if (!target) {
    return { kind: 'exit', node: container, hit: false };
  }
  return { kind: 'before', node: target, hit: false };
}

function findFlatTreeLCA(a: Node, b: Node): Node | null {
  const ancestorsA = new Set<Node>();
  let cur: Node | null = a;
  while (cur) {
    ancestorsA.add(cur);
    cur = getFlatParent(cur);
  }
  cur = b;
  while (cur) {
    if (ancestorsA.has(cur)) return cur;
    cur = getFlatParent(cur);
  }
  return null;
}

function isHiddenElement(el: Element): boolean {
  if (SKIPPED_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute('hidden')) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return true;
    } catch {
      // 忽略 detached 节点的样式查询失败
    }
  }
  return false;
}

function preservesWhitespace(node: Text): boolean {
  const parent = node.parentElement;
  if (!parent) return false;
  if (parent.tagName === 'PRE') return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const ws = window.getComputedStyle(parent).whiteSpace;
      if (ws && PRESERVE_WHITESPACE_VALUES.has(ws)) return true;
    } catch {
      // 忽略
    }
  }
  return false;
}

function formatTextChunk(raw: string, preserve: boolean): string {
  if (preserve) return raw;
  return raw.replace(/[\t\n\r ]+/g, ' ');
}

function computeSlicesRect(slices: TextSlice[]): DOMRect | null {
  if (typeof document === 'undefined' || typeof document.createRange !== 'function') {
    return null;
  }

  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;

  for (const slice of slices) {
    if (slice.end <= slice.start) continue;
    const text = slice.node.data.slice(slice.start, slice.end);
    if (!text.trim()) continue;
    try {
      const r = document.createRange();
      r.setStart(slice.node, slice.start);
      r.setEnd(slice.node, slice.end);
      const rect = r.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.left < minLeft) minLeft = rect.left;
      if (rect.top < minTop) minTop = rect.top;
      if (rect.right > maxRight) maxRight = rect.right;
      if (rect.bottom > maxBottom) maxBottom = rect.bottom;
    } catch {
      // 忽略无法测量 Range 的节点
    }
  }

  if (!Number.isFinite(minLeft)) return null;
  return new DOMRect(minLeft, minTop, maxRight - minLeft, maxBottom - minTop);
}

/**
 * 沿渲染扁平树（Shadow DOM + <slot> 投影后的真实视觉顺序）提取两个端点之间的文本与区域。
 * 不依赖端点传入顺序：扁平树中先遇到的端点开启采集，后遇到的端点立即终止。
 */
export function extractFlatTreeSelection(range: StaticRange): RedditSelectionInfo | null {
  if (range.collapsed) return null;

  // 同一个 Text 节点内的选区直接 O(1) 切片，同时兼容 Shadow DOM 内部选区
  if (range.startContainer === range.endContainer && isTextNode(range.startContainer)) {
    const start = Math.min(range.startOffset, range.endOffset);
    const end = Math.max(range.startOffset, range.endOffset);
    if (start === end) return null;
    const raw = range.startContainer.data.slice(start, end);
    const text = formatTextChunk(raw, preservesWhitespace(range.startContainer)).trim();
    if (!text) return null;
    const rect =
      computeSlicesRect([{ node: range.startContainer, start, end }]) ?? new DOMRect(0, 0, 0, 0);
    return { text, rect };
  }

  const b1 = normalizeBoundary(range.startContainer, range.startOffset);
  const b2 = normalizeBoundary(range.endContainer, range.endOffset);

  if (b1.kind === b2.kind && b1.node === b2.node) {
    if (b1.kind !== 'text' || (b2.kind === 'text' && b1.offset === b2.offset)) {
      return null;
    }
  }

  const lca = findFlatTreeLCA(b1.node, b2.node);
  if (!lca) return null;

  let capturing = false;
  let done = false;
  let hiddenDepth = 0;
  let pendingNewline = false;
  let output = '';
  const slices: TextSlice[] = [];

  const toggleCapture = (boundary: FlatBoundary): void => {
    boundary.hit = true;
    if (!capturing) {
      capturing = true;
    } else {
      capturing = false;
      done = true;
    }
  };

  const emitText = (node: Text, start: number, end: number): void => {
    if (hiddenDepth > 0 || end <= start) return;
    const raw = node.data.slice(start, end);
    const preserve = preservesWhitespace(node);
    const chunk = formatTextChunk(raw, preserve);
    if (!chunk) return;

    if (!preserve && chunk === ' ') {
      if (pendingNewline || output.length === 0 || output.endsWith(' ') || output.endsWith('\n')) {
        return;
      }
      output += ' ';
      return;
    }

    if (pendingNewline && output.length > 0 && !output.endsWith('\n')) {
      output = output.replace(/[ ]+$/, '') + '\n';
    }
    pendingNewline = false;

    const toAppend =
      !preserve && (output.length === 0 || output.endsWith('\n') || output.endsWith(' '))
        ? chunk.replace(/^[ ]+/, '')
        : chunk;
    if (!toAppend) return;

    output += toAppend;
    slices.push({ node, start, end });
  };

  const checkBoundary = (kind: 'before' | 'enter' | 'exit', node: Node): void => {
    if (!b1.hit && b1.kind === kind && b1.node === node) toggleCapture(b1);
    if (!done && !b2.hit && b2.kind === kind && b2.node === node) toggleCapture(b2);
  };

  const walk = (node: Node): void => {
    if (done) return;

    checkBoundary('before', node);
    if (done) return;

    if (isTextNode(node)) {
      const m1 = !b1.hit && b1.kind === 'text' && b1.node === node ? b1 : null;
      const m2 = !b2.hit && b2.kind === 'text' && b2.node === node ? b2 : null;

      if (m1 && m2) {
        m1.hit = true;
        m2.hit = true;
        const start = Math.min(m1.offset, m2.offset);
        const end = Math.max(m1.offset, m2.offset);
        emitText(node, start, end);
        done = true;
        return;
      }

      const match = m1 ?? m2;
      if (match) {
        if (!capturing) {
          match.hit = true;
          capturing = true;
          emitText(node, match.offset, node.data.length);
        } else {
          match.hit = true;
          emitText(node, 0, match.offset);
          capturing = false;
          done = true;
        }
        return;
      }

      if (capturing) {
        emitText(node, 0, node.data.length);
      }
      return;
    }

    checkBoundary('enter', node);
    if (done) return;

    const isEl = isElementNode(node);
    const hidden = isEl && isHiddenElement(node);
    const isBr = isEl && node.tagName === 'BR';
    const isBlock = isEl && BLOCK_TAGS.has(node.tagName);

    if (isBr && capturing && hiddenDepth === 0 && output.length > 0) {
      output = output.replace(/[ ]+$/, '') + '\n';
      pendingNewline = false;
    } else if (isBlock && capturing && hiddenDepth === 0 && output.length > 0) {
      pendingNewline = true;
    }

    if (hidden) hiddenDepth++;

    const children = getFlatChildren(node);
    for (const child of children) {
      walk(child);
      if (done) break;
    }

    if (hidden) hiddenDepth--;
    if (done) return;

    if (isBlock && capturing && hiddenDepth === 0 && output.length > 0) {
      pendingNewline = true;
    }

    checkBoundary('exit', node);
  };

  walk(lca);

  const text = output
    .split('\n')
    .map((line) => line.replace(/[ ]+$/, ''))
    .join('\n')
    .trim();
  if (!text) return null;

  const rect = computeSlicesRect(slices) ?? new DOMRect(0, 0, 0, 0);
  return { text, rect };
}

function fallbackStandardSelection(sel: Selection): RedditSelectionInfo | null {
  if (sel.isCollapsed || sel.rangeCount === 0) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  return { text, rect: sel.getRangeAt(0).getBoundingClientRect() };
}

export function getRedditSelection(sel: Selection | null = window.getSelection()): RedditSelectionInfo | null {
  if (!sel || sel.type === 'None' || !sel.anchorNode || !sel.focusNode) return null;

  // 同一个文本节点内选区：O(1) 快捷路径，同时避免误走全树遍历
  if (sel.anchorNode === sel.focusNode && isTextNode(sel.anchorNode)) {
    if (sel.anchorOffset === sel.focusOffset) return null;
    const start = Math.min(sel.anchorOffset, sel.focusOffset);
    const end = Math.max(sel.anchorOffset, sel.focusOffset);
    const raw = sel.anchorNode.data.slice(start, end);
    const text = formatTextChunk(raw, preservesWhitespace(sel.anchorNode)).trim();
    if (!text) return null;
    const rect =
      computeSlicesRect([{ node: sel.anchorNode, start, end }]) ??
      (sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : new DOMRect(0, 0, 0, 0));
    return { text, rect };
  }

  // 未折叠且附近没有任何开放 ShadowRoot（如 old.reddit.com）直接走标准路径
  if (sel.isCollapsed && !hasNearbyShadowRoot(sel)) return null;

  const composed = resolveComposedRange(sel);
  if (composed) {
    const extracted = extractFlatTreeSelection(composed);
    if (extracted) {
      // 若扁平树未量出有效 rect，回退到标准 Range rect（仅在非空时）
      if (extracted.rect.width === 0 && extracted.rect.height === 0 && sel.rangeCount > 0) {
        return { text: extracted.text, rect: sel.getRangeAt(0).getBoundingClientRect() };
      }
      return extracted;
    }
    // 组合选区确认已折叠或有效文本为空，不再回退到已被反转的 sel.toString()
    return null;
  }

  return fallbackStandardSelection(sel);
}

export function initReddit(): void {
  if (typeof window === 'undefined') return;
  (window as unknown as Record<string, unknown>)[SELECTION_EXTRACTOR_KEY] = () =>
    getRedditSelection();
}

if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  isRedditHost(window.location?.hostname ?? '')
) {
  initReddit();
}
