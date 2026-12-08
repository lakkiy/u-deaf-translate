import { beforeEach, describe, expect, test } from 'bun:test';
import { parseHTML } from 'linkedom';

const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><head></head><body></body></html>',
);

// 提前挂上最小浏览器全局，避免导入 youtube.ts 时触发自动启动（hostname 为 example.com）
(globalThis as Record<string, unknown>).window = domWindow;
(globalThis as Record<string, unknown>).document = domDocument;
(globalThis as Record<string, unknown>).location = new URL('https://example.com/');
(globalThis as Record<string, unknown>).MutationObserver = domWindow.MutationObserver;

const {
  createYouTubeSubtitleController,
  findActiveCueIndex,
  getVideoId,
  isWatchUrl,
  normalizeTrackLang,
  parseTimedtext,
  parseTimedtextUrl,
} = await import('../src/content/youtube');

const { DEFAULT_CONFIG } = await import('../src/config');

function setHref(href: string): void {
  (globalThis as Record<string, unknown>).location = new URL(href);
}

function mountFakeWatchDom(options: { ccPressed?: boolean; ccDisabled?: boolean; adShowing?: boolean } = {}) {
  domDocument.head.replaceChildren();
  domDocument.body.replaceChildren();

  const player = domDocument.createElement('div');
  player.id = 'movie_player';
  player.className = options.adShowing ? 'html5-video-player ad-showing' : 'html5-video-player';

  const video = domDocument.createElement('video') as HTMLVideoElement & { currentTime: number };
  video.currentTime = 0;
  player.appendChild(video);

  const controls = domDocument.createElement('div');
  controls.className = 'ytp-right-controls';

  const ccBtn = domDocument.createElement('button') as HTMLButtonElement;
  ccBtn.className = 'ytp-subtitles-button ytp-button';
  ccBtn.setAttribute('aria-pressed', String(Boolean(options.ccPressed)));
  if (options.ccDisabled) ccBtn.setAttribute('aria-disabled', 'true');
  controls.appendChild(ccBtn);

  player.appendChild(controls);
  domDocument.body.appendChild(player);

  return { player, video, controls, ccBtn };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((r) => setTimeout(r, 10));
}

describe('YouTube URL 与轨道语言解析', () => {
  test('仅识别常规 /watch?v=... 页面，拒绝 Shorts 与首页', () => {
    expect(isWatchUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s')).toBe(true);
    expect(getVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');

    expect(isWatchUrl('https://www.youtube.com/shorts/abc123')).toBe(false);
    expect(isWatchUrl('https://www.youtube.com/')).toBe(false);
    expect(isWatchUrl('https://www.youtube.com/watch')).toBe(false);
    expect(getVideoId('https://www.youtube.com/shorts/abc123')).toBeNull();
  });

  test('parseTimedtextUrl 正确解析 videoId、lang、tlang 优先级与 kind=asr', () => {
    const asr = parseTimedtextUrl(
      'https://www.youtube.com/api/timedtext?v=vid1&lang=en&kind=asr&fmt=json3&pot=abc',
    );
    expect(asr).toEqual({
      url: 'https://www.youtube.com/api/timedtext?v=vid1&lang=en&kind=asr&fmt=json3&pot=abc',
      videoId: 'vid1',
      lang: 'en',
      isAsr: true,
    });

    const translated = parseTimedtextUrl(
      'https://www.youtube.com/api/timedtext?v=vid2&lang=en&tlang=ja&fmt=json3',
    );
    expect(translated?.lang).toBe('ja');
    expect(translated?.isAsr).toBe(false);

    expect(parseTimedtextUrl('https://www.youtube.com/watch?v=vid1')).toBeNull();
  });

  test('normalizeTrackLang 清理 YouTube 专属后缀与旧 ISO 代码，避免 Chrome Translator 拒识', () => {
    expect(normalizeTrackLang('en-orig')).toBe('en');
    expect(normalizeTrackLang('en-US')).toBe('en');
    expect(normalizeTrackLang('zh-CN')).toBe('zh-Hans');
    expect(normalizeTrackLang('zh-TW')).toBe('zh-Hant');
    expect(normalizeTrackLang('iw')).toBe('he');
    expect(normalizeTrackLang('ja')).toBe('ja');
  });
});

describe('YouTube 字幕解析与断句合并', () => {
  test('人工 json3：合并同起点行并夹紧重叠结束时间，保证单调不重叠', () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 1000, dDurationMs: 4000, segs: [{ utf8: 'Hello\nworld' }] },
        { tStartMs: 1000, dDurationMs: 2500, segs: [{ utf8: 'Speaker 2' }] },
        { tStartMs: 3000, dDurationMs: 2000, segs: [{ utf8: 'Next line' }] },
      ],
    });
    const cues = parseTimedtext(json3, false);
    expect(cues).toEqual([
      { startMs: 1000, endMs: 3000, text: 'Hello world\nSpeaker 2' },
      { startMs: 3000, endMs: 5000, text: 'Next line' },
    ]);
  });

  test('ASR json3：跳过空 aAppend 换行事件，并按句末标点与长停顿合并碎片', () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'Welcome' }, { utf8: ' to', tOffsetMs: 300 }] },
        { tStartMs: 1000, aAppend: 1, segs: [{ utf8: '\n' }] },
        { tStartMs: 1100, dDurationMs: 4000, segs: [{ utf8: 'my channel.' }] },
        { tStartMs: 2200, dDurationMs: 4000, segs: [{ utf8: 'Today we build' }] },
        // 停顿超过 1200ms 应断开成新句
        { tStartMs: 6500, dDurationMs: 3000, segs: [{ utf8: 'a translator' }] },
      ],
    });
    const cues = parseTimedtext(json3, true);
    expect(cues.length).toBe(3);
    expect(cues[0]?.text).toBe('Welcome to my channel.');
    expect(cues[1]?.text).toBe('Today we build');
    expect(cues[2]?.text).toBe('a translator');
    expect(cues[0]!.endMs).toBeLessThanOrEqual(cues[1]!.startMs);
    expect(cues[1]!.endMs).toBeLessThanOrEqual(cues[2]!.startMs);
  });

  test('ASR 中日韩碎片拼接不插入多余空格', () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '今日は' }] },
        { tStartMs: 900, dDurationMs: 2000, segs: [{ utf8: 'いい天気です。' }] },
      ],
    });
    const cues = parseTimedtext(json3, true);
    expect(cues).toHaveLength(1);
    expect(cues[0]?.text).toBe('今日はいい天気です。');
  });

  test('XML 兜底解析支持 <text start dur>（含双重转义实体）与 <p t d>', () => {
    const xml1 = '<transcript><text start="1.5" dur="2.0">It&amp;#39;s &quot;great&quot;</text></transcript>';
    expect(parseTimedtext(xml1, false)).toEqual([
      { startMs: 1500, endMs: 3500, text: `It's "great"` },
    ]);

    const xml2 = '<timedtext><body><p t="2000" d="1500"><s>Hello</s></p></body></timedtext>';
    expect(parseTimedtext(xml2, false)).toEqual([
      { startMs: 2000, endMs: 3500, text: 'Hello' },
    ]);
  });

  test('findActiveCueIndex 二分查找边界精确（左闭右开 [startMs, endMs)）', () => {
    const cues = [
      { startMs: 1000, endMs: 3000, text: 'A' },
      { startMs: 4000, endMs: 6000, text: 'B' },
    ];
    expect(findActiveCueIndex(cues, 999)).toBe(-1);
    expect(findActiveCueIndex(cues, 1000)).toBe(0);
    expect(findActiveCueIndex(cues, 2999)).toBe(0);
    expect(findActiveCueIndex(cues, 3000)).toBe(-1);
    expect(findActiveCueIndex(cues, 3500)).toBe(-1);
    expect(findActiveCueIndex(cues, 4000)).toBe(1);
    expect(findActiveCueIndex(cues, 6000)).toBe(-1);
  });
});

describe('YouTube 播放器双语字幕控制器回归测试', () => {
  beforeEach(() => {
    setHref('https://www.youtube.com/watch?v=vidA');
  });

  test('捕获 timedtext 后不自动翻译，必须用户手动点按钮才启动；切新视频自动重置关闭', async () => {
    const { player, video } = mountFakeWatchDom({ ccPressed: true });
    let fetchCount = 0;
    const translatedCalls: string[] = [];

    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'Hello world' }] },
        { tStartMs: 5000, dDurationMs: 4000, segs: [{ utf8: 'Second line' }] },
      ],
    });

    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => DEFAULT_CONFIG,
      fetchFn: (async () => {
        fetchCount++;
        return new Response(json3, { status: 200 });
      }) as typeof fetch,
      translateFn: async (text, sourceLang) => {
        translatedCalls.push(`${sourceLang}:${text}`);
        return { text: `译:${text}`, targetLanguage: 'zh-Hans' };
      },
    });

    ctrl.mountPlayerUi();
    ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en-orig&fmt=json3');
    await flushMicrotasks();

    // 不自动翻译：未点按钮前不应 fetch 也不应调用 translate
    expect(fetchCount).toBe(0);
    expect(translatedCalls).toHaveLength(0);
    expect(ctrl.isEnabled()).toBe(false);

    // 手动点击开关
    const btn = domDocument.getElementById('tnyl-yt-toggle') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    btn.click();
    await flushMicrotasks();

    expect(ctrl.isEnabled()).toBe(true);
    expect(fetchCount).toBe(1);
    expect(player.classList.contains('tnyl-yt-active')).toBe(true);
    expect(translatedCalls).toContain('en:Hello world');

    const overlay = domDocument.getElementById('tnyl-yt-overlay') as HTMLDivElement;
    expect(overlay.hidden).toBe(false);
    expect(overlay.querySelector('.tnyl-yt-orig')?.textContent).toBe('Hello world');
    const transEl = overlay.querySelector('.tnyl-yt-trans') as HTMLElement;
    expect(transEl.textContent).toBe('译:Hello world');
    expect(transEl.lang).toBe('zh-Hans');

    // 播放到广告期间隐藏译文层，避免把主视频字幕叠在广告上
    player.classList.add('ad-showing');
    video.currentTime = 1;
    video.dispatchEvent(new domWindow.Event('timeupdate'));
    expect(overlay.hidden).toBe(true);
    player.classList.remove('ad-showing');

    // SPA 切换到另一个视频：必须重置为关闭，绝不自动翻译下一集
    setHref('https://www.youtube.com/watch?v=vidB');
    ctrl.handleNavigation();
    expect(ctrl.isEnabled()).toBe(false);
    expect(player.classList.contains('tnyl-yt-active')).toBe(false);

    ctrl.destroy();
  });

  test('Shorts 页面不挂载播放器开关按钮', () => {
    setHref('https://www.youtube.com/shorts/xyz123');
    mountFakeWatchDom();
    const ctrl = createYouTubeSubtitleController();
    ctrl.mountPlayerUi();
    expect(domDocument.getElementById('tnyl-yt-toggle')).toBeNull();
    ctrl.destroy();
  });

  test('首次开启通过 CC 按钮触发捕获时，只拉取一次 timedtext（防止 waiter 与切轨双发竞态）', async () => {
    const { ccBtn } = mountFakeWatchDom({ ccPressed: false });
    let fetchCount = 0;

    const json3 = JSON.stringify({
      events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Hi' }] }],
    });

    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => DEFAULT_CONFIG,
      fetchFn: (async () => {
        fetchCount++;
        return new Response(json3, { status: 200 });
      }) as typeof fetch,
      translateFn: async (text) => ({ text: `译:${text}`, targetLanguage: 'zh-Hans' }),
    });

    ccBtn.addEventListener('click', () => {
      ccBtn.setAttribute('aria-pressed', 'true');
      ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3&pot=fresh');
    });

    ctrl.mountPlayerUi();
    await ctrl.enable();
    await flushMicrotasks();

    expect(fetchCount).toBe(1);
    expect(ctrl.isEnabled()).toBe(true);
    ctrl.destroy();
  });

  test('缓存的 timedtext 过期返回空体时，自动重触发 CC 获取新鲜链接并成功加载', async () => {
    const { ccBtn } = mountFakeWatchDom({ ccPressed: false });
    const fetchedUrls: string[] = [];

    const json3 = JSON.stringify({
      events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Recovered' }] }],
    });

    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => DEFAULT_CONFIG,
      fetchFn: (async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes('pot=stale')) return new Response('', { status: 200 });
        return new Response(json3, { status: 200 });
      }) as typeof fetch,
      translateFn: async (text) => ({ text: `译:${text}`, targetLanguage: 'zh-Hans' }),
    });

    ccBtn.addEventListener('click', () => {
      ccBtn.setAttribute('aria-pressed', 'true');
      ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3&pot=fresh');
    });

    ctrl.mountPlayerUi();
    ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3&pot=stale');
    await ctrl.enable();
    await flushMicrotasks();

    expect(fetchedUrls).toHaveLength(2);
    expect(fetchedUrls[0]).toContain('pot=stale');
    expect(fetchedUrls[1]).toContain('pot=fresh');
    expect(ctrl.isEnabled()).toBe(true);
    expect(ctrl.getCues()[0]?.text).toBe('Recovered');
    ctrl.destroy();
  });

  test('隐藏原生字幕绝不使用 display: none（防止关闭双语后 ASR 旧行堆积满屏），且嵌套控制栏中按钮紧跟 CC 后', () => {
    const { controls, ccBtn } = mountFakeWatchDom({ ccPressed: true });
    // 模拟 YouTube 嵌套子容器 .ytp-right-controls-left 包裹 CC 按钮
    const wrapper = domDocument.createElement('div');
    wrapper.className = 'ytp-right-controls-left';
    controls.replaceChildren(wrapper);
    wrapper.appendChild(ccBtn);

    const ctrl = createYouTubeSubtitleController();
    ctrl.mountPlayerUi();

    const styleEl = domDocument.getElementById('tnyl-yt-style');
    expect(styleEl).toBeTruthy();
    const captionRule =
      styleEl?.textContent?.match(/\.ytp-caption-window-container\s*\{[^}]*\}/)?.[0] ?? '';
    expect(captionRule).toContain('visibility: hidden');
    expect(captionRule).toContain('opacity: 0');
    expect(captionRule).not.toContain('display: none');

    const toggleBtn = domDocument.getElementById('tnyl-yt-toggle');
    expect(toggleBtn).toBeTruthy();
    expect(ccBtn.nextElementSibling).toBe(toggleBtn);
    ctrl.destroy();
  });
});
