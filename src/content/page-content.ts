// 整页翻译的正文识别算法，完整论证见 docs/content-detection.md。

const MIN_TEXT_LENGTH = 4;
const ROOT_KEEP_RATIO = 0.8;
const ROOT_MAX_DROPPED_CHARS = 500;
const LEAF_MIN_CHARS = 25;
const LEAF_MAX_CHARS = 2000;

const UNLIKELY_CLASS_RE =
  /(^|[-_ ])(sidebar|footer|breadcrumbs?|banner|advert(isement)?|ads?|sponsor|promo|share|social|cookie|consent|gdpr|subscribe|newsletter|related|recommend(ed|ations?)?|popup|modal|toolbar|pagination|pager|masthead|disqus)([-_ ]|$)/i;

const BLOCK_SELECTOR =
  'address,article,aside,blockquote,dd,details,dialog,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,menu,nav,ol,p,pre,section,table,td,th,ul';

const EXCLUDE_SELECTOR =
  'pre,code,script,style,noscript,nav,header,footer,aside,menu,button,select,textarea,input,summary,a';

const REAL_FORM_CONTROL_SELECTOR = 'input:not([type=hidden]),select,textarea,button';

const LEAF_CANDIDATE_SELECTOR =
  'p,li,h1,h2,h3,h4,h5,h6,blockquote,dd,dt,figcaption,div,td';

const SKIPPED_DESCENDANT_SELECTOR = 'style,script,noscript,template,button,select,textarea';
const SKIPPED_DESCENDANT_TAGS = new Set([
  'STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'BUTTON', 'SELECT', 'TEXTAREA',
]);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

export function paragraphText(el: Element): string {
  if (!el.querySelector(SKIPPED_DESCENDANT_SELECTOR)) return el.textContent ?? '';
  let out = '';
  const walk = (node: Element) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        out += (child as unknown as CharacterData).data ?? '';
      } else if (child.nodeType === 1) {
        const childEl = child as Element;
        if (SKIPPED_DESCENDANT_TAGS.has(childEl.tagName)) continue;
        walk(childEl);
      }
    }
  };
  walk(el);
  return out;
}

const dataTableCache = new WeakMap<Element, boolean>();
const realFormCache = new WeakMap<Element, boolean>();

function isDataTable(t: Element): boolean {
  const cached = dataTableCache.get(t);
  if (cached !== undefined) return cached;
  let result = false;
  const role = t.getAttribute('role');
  if (t.querySelector('caption,thead,th') || role === 'grid' || role === 'table') {
    result = true;
  } else {
    for (const row of Array.from(t.querySelectorAll('tr'))) {
      if (row.querySelectorAll('td').length >= 4) { result = true; break; }
    }
  }
  dataTableCache.set(t, result);
  return result;
}

function isRealForm(f: Element): boolean {
  const cached = realFormCache.get(f);
  if (cached !== undefined) return cached;
  const result = f.querySelector(REAL_FORM_CONTROL_SELECTOR) !== null;
  realFormCache.set(f, result);
  return result;
}

function isExcluded(el: Element): boolean {
  if (el.closest(EXCLUDE_SELECTOR) !== null) return true;
  const table = el.closest('table');
  if (table !== null && isDataTable(table)) return true;
  const form = el.closest('form');
  if (form !== null && isRealForm(form)) return true;
  return false;
}

export function findContentRoot(): Element {
  const seed = document.querySelector('main')
    ?? document.querySelector('article')
    ?? document.body;

  const validPs = Array.from(seed.querySelectorAll('p')).filter((p) => !isExcluded(p));
  if (validPs.length < 3) return seed;

  const weights = new Map<Element, number>();
  let totalChars = 0;
  for (const p of validPs) {
    const chars = paragraphText(p).trim().length;
    weights.set(p, chars);
    totalChars += chars;
  }

  let best: Element = seed;
  let bestDepth = -1;

  const walk = (el: Element, depth: number): number => {
    let chars = weights.get(el) ?? 0;
    for (const child of Array.from(el.children)) {
      chars += walk(child, depth + 1);
    }
    const dropped = totalChars - chars;
    if (chars >= totalChars * ROOT_KEEP_RATIO && dropped <= ROOT_MAX_DROPPED_CHARS && depth > bestDepth) {
      best = el;
      bestDepth = depth;
    }
    return chars;
  };
  walk(seed, 0);

  return best;
}

function hasUnlikelyAncestor(el: Element, root: Element, cache: Map<Element, boolean>): boolean {
  const trail: Element[] = [];
  let cur: Element | null = el;
  let hit = false;
  while (cur && cur !== root) {
    const cached = cache.get(cur);
    if (cached !== undefined) { hit = cached; break; }
    trail.push(cur);
    const token = `${cur.getAttribute('class') ?? ''} ${cur.id ?? ''}`;
    if (UNLIKELY_CLASS_RE.test(token)) { hit = true; break; }
    cur = cur.parentElement;
  }
  for (const node of trail) cache.set(node, hit);
  return hit;
}

function isMostlyLinks(el: Element, text: string): boolean {
  const total = text.replace(/\s+/g, '').length;
  if (total === 0) return false;
  const links = el.querySelectorAll('a');
  let linkLen = 0;
  for (const a of links) {
    linkLen += (a.textContent ?? '').replace(/\s+/g, '').length;
  }
  if (linkLen / total <= 0.7) return false;
  if (HEADING_TAGS.has(el.tagName) && links.length === 1) return false;
  return true;
}

function qualifies(el: Element, root: Element, unlikelyCache: Map<Element, boolean>): boolean {
  const isLeafBlockTag = el.tagName === 'DIV' || el.tagName === 'TD';
  // 先拦掉最便宜且占比最高的非叶子 div/td，避免白跑祖先链正则和 closest
  if (isLeafBlockTag) {
    if (el.hasAttribute('hidden')) return false;
    if (el.querySelector(BLOCK_SELECTOR) !== null) return false;
  }
  if (hasUnlikelyAncestor(el, root, unlikelyCache)) return false;
  if (isExcluded(el)) return false;

  const text = paragraphText(el).trim();
  if (isLeafBlockTag && (text.length < LEAF_MIN_CHARS || text.length > LEAF_MAX_CHARS)) {
    return false;
  }
  if (text.length < MIN_TEXT_LENGTH || !/\p{L}/u.test(text)) return false;
  if (isMostlyLinks(el, text)) return false;
  return true;
}

export function collectParagraphs(root: Element): Element[] {
  const nodes = Array.from(root.querySelectorAll(LEAF_CANDIDATE_SELECTOR));
  const unlikelyCache = new Map<Element, boolean>();
  const eligible = nodes.filter((el) => qualifies(el, root, unlikelyCache));
  const eligibleSet = new Set(eligible);

  const hasQualifyingDescendant = new Set<Element>();
  for (const el of eligible) {
    let cur = el.parentElement;
    while (cur && cur !== root) {
      if (eligibleSet.has(cur)) hasQualifyingDescendant.add(cur);
      cur = cur.parentElement;
    }
  }
  return eligible.filter((el) => !hasQualifyingDescendant.has(el));
}
