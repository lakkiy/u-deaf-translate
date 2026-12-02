import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { parseHTML } from 'linkedom';

mock.module('../src/content/trigger-icon.png?inline', () => ({
  default: 'data:image/png;base64,stub',
}));

const { window: domWindow, document: domDocument } = parseHTML('<!doctype html><html><body></body></html>');

// 为 linkedom 补齐 popover、closed shadow DOM 与 style priority 记录能力
let capturedShadow: HTMLElement | null = null;
const displayPriorities: string[] = [];
const origCreateElement = domDocument.createElement.bind(domDocument);

const sampleStyleProto = Object.getPrototypeOf(origCreateElement('div').style) as CSSStyleDeclaration;
const origProtoSetProp = sampleStyleProto.setProperty;
sampleStyleProto.setProperty = function (prop: string, value: string | null, priority?: string) {
  if (prop === 'display') displayPriorities.push(`${value ?? ''}:${priority ?? ''}`);
  return origProtoSetProp.call(this, prop, value, priority);
};

(domDocument as unknown as { createElement: (tag: string) => HTMLElement }).createElement = (tag: string) => {
  const el = origCreateElement(tag) as HTMLElement & {
    _popoverOpen?: boolean;
    showPopover?: () => void;
    hidePopover?: () => void;
    attachShadow?: (init: { mode: 'open' | 'closed' }) => HTMLElement;
    getBoundingClientRect: () => DOMRect;
  };
  el._popoverOpen = false;
  el.showPopover = () => {
    el._popoverOpen = true;
  };
  el.hidePopover = () => {
    el._popoverOpen = false;
  };
  const origMatches = el.matches?.bind(el);
  el.matches = (sel: string) => {
    if (sel === ':popover-open') return Boolean(el._popoverOpen);
    return origMatches ? origMatches(sel) : false;
  };
  el.attachShadow = () => {
    capturedShadow = origCreateElement('div') as unknown as HTMLElement;
    return capturedShadow;
  };
  el.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 200,
      bottom: 80,
      width: 200,
      height: 80,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  return el;
};

Object.defineProperty(domWindow, 'innerWidth', { value: 1000, configurable: true });
Object.defineProperty(domWindow, 'innerHeight', { value: 800, configurable: true });

(globalThis as Record<string, unknown>).window = domWindow;
(globalThis as Record<string, unknown>).document = domDocument;

const { hide, isTriggerShowing, show } = await import('../src/content/bubble');

describe('bubble DOM 与 Popover 回归测试', () => {
  beforeEach(() => {
    hide();
  });

  test('hide() 关闭 popover 并显式设 display: none !important（防止 all: initial 导致译标卡死不消失）', () => {
    displayPriorities.length = 0;
    show({ kind: 'trigger', onClick: () => {} }, { x: 100, y: 120 });
    const host = domDocument.getElementById('tnyl-bubble-host') as HTMLElement;
    expect(host).toBeTruthy();
    expect(host.matches(':popover-open')).toBe(true);
    expect(host.style.getPropertyValue('display')).toBe('block');
    expect(displayPriorities.at(-1)).toBe('block:important');
    expect(isTriggerShowing()).toBe(true);

    hide();
    expect(host.matches(':popover-open')).toBe(false);
    expect(host.style.getPropertyValue('display')).toBe('none');
    expect(displayPriorities.at(-1)).toBe('none:important');
    expect(isTriggerShowing()).toBe(false);
  });

  test('译文使用 textContent 渲染防 XSS，并标注 BCP-47 lang 属性', () => {
    show(
      { kind: 'translated', text: '<img src=x onerror=alert(1)>', targetLanguage: 'zh-Hans' },
      { x: 100, y: 120 },
    );

    const translation = capturedShadow!.querySelector('.translation') as HTMLElement;
    expect(translation).toBeTruthy();
    expect(translation.lang).toBe('zh-Hans');
    expect(translation.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(translation.querySelector('img')).toBeNull();
  });

  test('靠右边缘弹出时向左侧翻转并限制在视口内', () => {
    show(
      { kind: 'translated', text: '测试边缘定位', targetLanguage: 'zh-Hans' },
      { x: 990, y: 780 },
    );
    const host = domDocument.getElementById('tnyl-bubble-host') as HTMLElement;
    const left = parseFloat(host.style.left);
    const top = parseFloat(host.style.top);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left + 200).toBeLessThanOrEqual(992);
    expect(top).toBeGreaterThanOrEqual(8);
  });

  test('trigger 状态下 mousedown 阻止默认行为，避免点击译标先清空选区', () => {
    show({ kind: 'trigger', onClick: () => {} }, { x: 100, y: 120 });
    const bubble = capturedShadow!.querySelector('.bubble') as HTMLElement;
    let prevented = false;
    bubble.dispatchEvent(
      Object.assign(new domWindow.Event('mousedown'), {
        preventDefault() {
          prevented = true;
        },
      }),
    );
    expect(prevented).toBe(true);
  });
});
