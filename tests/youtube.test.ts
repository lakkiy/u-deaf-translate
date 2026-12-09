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
  buildBatchPrompt,
  createYouTubeSubtitleController,
  findActiveCueIndex,
  findDisplayCueIndex,
  getVideoId,
  isWatchUrl,
  normalizeTrackLang,
  parseBatchTranslation,
  parseTimedtext,
  parseTimedtextUrl,
  splitCueSegments,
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
        // 停顿超过 2000ms 应断开成新句
        { tStartMs: 9000, dDurationMs: 3000, segs: [{ utf8: 'a translator' }] },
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

  test('ASR 词级句末切分：同一事件中句号/问号后的下一句按 tOffsetMs 拆开，重组完整整句且不误切缩写', () => {
    const json3 = JSON.stringify({
      events: [
        {
          tStartMs: 1000,
          dDurationMs: 4000,
          segs: [
            { utf8: 'It is kind of' },
            { utf8: ' interesting.', tOffsetMs: 900 },
            { utf8: ' So', tOffsetMs: 1600 },
            { utf8: ' I', tOffsetMs: 1900 },
          ],
        },
        {
          tStartMs: 3200,
          dDurationMs: 3800,
          segs: [{ utf8: 'I suppose the package was developed for' }],
        },
        {
          tStartMs: 5600,
          dDurationMs: 4000,
          segs: [
            { utf8: 'the Google needs,' },
            { utf8: ' right?', tOffsetMs: 700 },
            { utf8: ' And', tOffsetMs: 1500 },
            { utf8: ' at Google,', tOffsetMs: 1900 },
          ],
        },
        {
          tStartMs: 7800,
          dDurationMs: 3000,
          segs: [{ utf8: "Dr. Smith doesn't have that use case." }],
        },
      ],
    });

    const cues = parseTimedtext(json3, true);
    expect(cues.map((c) => c.text)).toEqual([
      'It is kind of interesting.',
      'So I I suppose the package was developed for the Google needs, right?',
      "And at Google, Dr. Smith doesn't have that use case.",
    ]);
    expect(cues[0]!.endMs).toBe(2600);
    expect(cues[1]!.startMs).toBe(2600);
    expect(cues[1]!.endMs).toBe(7100);
    expect(cues[2]!.startMs).toBe(7100);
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

  test('多段对白与说话人切换保留段落分隔，普通单句折行仍合并为一句', () => {
    const manualDialogue = JSON.stringify({
      events: [
        { tStartMs: 1000, dDurationMs: 3000, segs: [{ utf8: '- Are you ready?\n- Yes, I am.' }] },
        { tStartMs: 4000, dDurationMs: 3000, segs: [{ utf8: 'First sentence.\nSecond sentence.' }] },
        { tStartMs: 7000, dDurationMs: 3000, segs: [{ utf8: 'I went to the store\nto buy milk.' }] },
      ],
    });
    const cues = parseTimedtext(manualDialogue, false);
    expect(cues).toEqual([
      { startMs: 1000, endMs: 4000, text: '- Are you ready?\n- Yes, I am.' },
      { startMs: 4000, endMs: 7000, text: 'First sentence.\nSecond sentence.' },
      { startMs: 7000, endMs: 10000, text: 'I went to the store to buy milk.' },
    ]);
    expect(splitCueSegments(cues[0]!.text)).toEqual(['- Are you ready?', '- Yes, I am.']);

    const asrSpeakers = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: '>> First speaker talking' }] },
        { tStartMs: 1500, dDurationMs: 3000, segs: [{ utf8: '>> Second speaker replies' }] },
      ],
    });
    const asrCues = parseTimedtext(asrSpeakers, true);
    expect(asrCues.map((c) => c.text)).toEqual([
      '>> First speaker talking',
      '>> Second speaker replies',
    ]);
  });

  test('ASR 合并按拼接后总长度与子句边界限制（避免无标点超长块）', () => {
    const json3 = JSON.stringify({
      events: [
        {
          tStartMs: 0,
          dDurationMs: 3500,
          segs: [{ utf8: 'This is a fairly long first clause without any period at all in the stream' }],
        },
        {
          tStartMs: 2500,
          dDurationMs: 3500,
          segs: [{ utf8: 'and this second clause starts with a conjunction pushing past soft limit' }],
        },
      ],
    });
    const cues = parseTimedtext(json3, true);
    expect(cues).toHaveLength(2);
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

  test('findDisplayCueIndex 支持句间短停顿留驻（<=1500ms），超过则隐藏', () => {
    const cues = [
      { startMs: 0, endMs: 3000, text: 'First sentence.' },
      { startMs: 5500, endMs: 8500, text: 'Second sentence.' },
    ];
    expect(findDisplayCueIndex(cues, 1500)).toBe(0);
    // 句间短停顿（3000~4500ms）保留当前句不闪黑
    expect(findDisplayCueIndex(cues, 4200)).toBe(0);
    // 超过 1500ms 静默隐藏
    expect(findDisplayCueIndex(cues, 4600)).toBe(-1);
    expect(findDisplayCueIndex(cues, 6000)).toBe(1);
  });

  test('批量上下文翻译 Prompt 构造与严格编号解析（容忍代码围栏，拒绝缺号/错号）', () => {
    const prompt = buildBatchPrompt(['hello', 'world'], ['prev line']);
    expect(prompt).toContain('前文参考');
    expect(prompt).toContain('- prev line');
    expect(prompt).toContain('[1] hello');
    expect(prompt).toContain('[2] world');

    expect(parseBatchTranslation('```\n[1] 你好\n[2] 世界\n```', 2)).toEqual(['你好', '世界']);
    expect(parseBatchTranslation('【1】你好\n【2】世界', 2)).toEqual(['你好', '世界']);
    // 缺号、多号、纯文本均返回 null 以触发安全回退
    expect(parseBatchTranslation('[1] 你好', 2)).toBeNull();
    expect(parseBatchTranslation('[1] 你好\n[3] 世界', 2)).toBeNull();
    expect(parseBatchTranslation('你好世界', 2)).toBeNull();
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

    // 手动点击按钮打开选项菜单，悬停时展示 YouTube 风格提示且无原生 title
    const btn = domDocument.getElementById('tnyl-yt-toggle') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.getAttribute('title')).toBeNull();

    btn.dispatchEvent(new domWindow.Event('mouseenter'));
    const tooltip = domDocument.getElementById('tnyl-yt-tooltip') as HTMLDivElement;
    expect(tooltip).toBeTruthy();
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toBe('字幕翻译');

    btn.click();
    expect(ctrl.isMenuOpen()).toBe(true);
    expect(tooltip.hidden).toBe(true);
    const menu = domDocument.getElementById('tnyl-yt-menu') as HTMLDivElement;
    expect(menu.hidden).toBe(false);

    // 选择「双语字幕」
    const bilingualItem = menu.querySelector<HTMLButtonElement>('[data-mode="bilingual"]');
    expect(bilingualItem).toBeTruthy();
    bilingualItem!.click();
    await flushMicrotasks();

    expect(ctrl.isMenuOpen()).toBe(false);
    expect(ctrl.isEnabled()).toBe(true);
    expect(ctrl.getDisplayMode()).toBe('bilingual');
    expect(fetchCount).toBe(1);
    expect(player.classList.contains('tnyl-yt-active')).toBe(true);
    expect(translatedCalls).toContain('en:Hello world');

    // 电影字幕排版：译文在上，原文在下
    const overlay = domDocument.getElementById('tnyl-yt-overlay') as HTMLDivElement;
    expect(overlay.hidden).toBe(false);
    const box = overlay.querySelector('.tnyl-yt-box') as HTMLElement;
    expect(box.children[0]?.className).toBe('tnyl-yt-trans');
    expect(box.children[1]?.className).toBe('tnyl-yt-orig');
    const transEl = box.children[0] as HTMLElement;
    expect(transEl.textContent).toBe('译:Hello world');
    expect(transEl.lang).toBe('zh-Hans');
    expect(box.children[1]?.textContent).toBe('Hello world');

    // 切到「仅显示译文」：不重拉也不重翻，只显示译文
    btn.click();
    const translatedOnlyItem = menu.querySelector<HTMLButtonElement>('[data-mode="translated-only"]');
    expect(translatedOnlyItem).toBeTruthy();
    translatedOnlyItem!.click();
    expect(ctrl.getDisplayMode()).toBe('translated-only');
    expect(fetchCount).toBe(1);
    expect(overlay.querySelector('.tnyl-yt-orig')).toBeNull();
    expect(overlay.querySelector('.tnyl-yt-trans')?.textContent).toBe('译:Hello world');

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
    expect(ctrl.getDisplayMode()).toBe('off');
    expect(player.classList.contains('tnyl-yt-active')).toBe(false);

    ctrl.destroy();
  });

  test('多段落字幕按段落分别配对渲染（每段译文在上、原文在下，不再堆成上两段英文下两段中文）', async () => {
    mountFakeWatchDom({ ccPressed: true });
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'First paragraph.' }] },
        { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'Second paragraph.' }] },
      ],
    });

    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => DEFAULT_CONFIG,
      fetchFn: (async () => new Response(json3, { status: 200 })) as typeof fetch,
      translateFn: async (text) => ({ text: `中:${text}`, targetLanguage: 'zh-Hans' }),
    });

    ctrl.mountPlayerUi();
    ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3');
    await ctrl.enable('bilingual');
    await flushMicrotasks();

    const overlay = domDocument.getElementById('tnyl-yt-overlay') as HTMLDivElement;
    const boxes = overlay.querySelectorAll('.tnyl-yt-box');
    expect(boxes).toHaveLength(2);
    expect(boxes[0]!.children[0]?.textContent).toBe('中:First paragraph.');
    expect(boxes[0]!.children[1]?.textContent).toBe('First paragraph.');
    expect(boxes[1]!.children[0]?.textContent).toBe('中:Second paragraph.');
    expect(boxes[1]!.children[1]?.textContent).toBe('Second paragraph.');

    // 切到仅显示译文时仍保持两段分开
    await ctrl.setMode('translated-only');
    const onlyBoxes = overlay.querySelectorAll('.tnyl-yt-box');
    expect(onlyBoxes).toHaveLength(2);
    expect(onlyBoxes[0]!.children).toHaveLength(1);
    expect(onlyBoxes[0]!.children[0]?.textContent).toBe('中:First paragraph.');
    expect(onlyBoxes[1]!.children[0]?.textContent).toBe('中:Second paragraph.');

    ctrl.destroy();
  });

  test('菜单支持点击外部与按 Escape 关闭，并可在菜单内关闭翻译', async () => {
    const { player } = mountFakeWatchDom({ ccPressed: true });
    const json3 = JSON.stringify({
      events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Hello' }] }],
    });

    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => DEFAULT_CONFIG,
      fetchFn: (async () => new Response(json3, { status: 200 })) as typeof fetch,
      translateFn: async (text) => ({ text: `译:${text}`, targetLanguage: 'zh-Hans' }),
    });

    ctrl.mountPlayerUi();
    ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3');
    const btn = domDocument.getElementById('tnyl-yt-toggle') as HTMLButtonElement;

    // 打开菜单 → 点击播放器外部空白区域关闭
    btn.click();
    expect(ctrl.isMenuOpen()).toBe(true);
    player.dispatchEvent(new domWindow.Event('mousedown', { bubbles: true }));
    expect(ctrl.isMenuOpen()).toBe(false);

    // 打开菜单 → 按 Escape 关闭
    btn.click();
    expect(ctrl.isMenuOpen()).toBe(true);
    const escEvent = Object.assign(new domWindow.Event('keydown', { bubbles: true }), { key: 'Escape' });
    domDocument.dispatchEvent(escEvent);
    expect(ctrl.isMenuOpen()).toBe(false);

    // 打开菜单开启仅译文，再通过菜单「关闭」还原
    btn.click();
    const menu = domDocument.getElementById('tnyl-yt-menu') as HTMLDivElement;
    menu.querySelector<HTMLButtonElement>('[data-mode="translated-only"]')!.click();
    await flushMicrotasks();
    expect(ctrl.isEnabled()).toBe(true);
    expect(btn.getAttribute('data-active')).toBe('true');

    btn.click();
    menu.querySelector<HTMLButtonElement>('[data-mode="off"]')!.click();
    expect(ctrl.isEnabled()).toBe(false);
    expect(btn.getAttribute('data-active')).toBe('false');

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

  test('自定义 LLM 批量上下文翻译：携带前文语境一次翻译多条，画面仅展示单个中英字幕框', async () => {
    const { video } = mountFakeWatchDom({ ccPressed: true });
    video.currentTime = 3.5;

    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 2800, segs: [{ utf8: 'First complete sentence.' }] },
        { tStartMs: 3000, dDurationMs: 3000, segs: [{ utf8: 'Second complete sentence.' }] },
        { tStartMs: 6200, dDurationMs: 3000, segs: [{ utf8: 'Third complete sentence.' }] },
      ],
    });

    const batchCalls: Array<{ items: string[]; contextBefore: string[] }> = [];
    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => ({ ...DEFAULT_CONFIG, active: 'custom' }),
      fetchFn: (async () => new Response(json3, { status: 200 })) as typeof fetch,
      translateBatchFn: async (items, contextBefore) => {
        batchCalls.push({ items, contextBefore });
        return {
          items: items.map((s) => `批译:${s}`),
          targetLanguage: 'zh-Hans',
        };
      },
    });

    ctrl.mountPlayerUi();
    ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3');
    await ctrl.enable('bilingual');
    await flushMicrotasks();

    // 播放点在 3.5s（第 2 句），第 1 句作为前文语境传入，第 2、3 句一次批量翻译
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]!.contextBefore).toEqual(['First complete sentence.']);
    expect(batchCalls[0]!.items).toEqual(['Second complete sentence.', 'Third complete sentence.']);

    // 画面只显示 1 个字幕框（当前句），不再叠加两个中英字幕框
    const overlay = domDocument.getElementById('tnyl-yt-overlay') as HTMLDivElement;
    const boxes = overlay.querySelectorAll('.tnyl-yt-box');
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.querySelector('.tnyl-yt-trans')?.textContent).toBe(
      '批译:Second complete sentence.',
    );
    expect(boxes[0]!.querySelector('.tnyl-yt-orig')?.textContent).toBe(
      'Second complete sentence.',
    );

    ctrl.destroy();
  });

  test('批量翻译格式不匹配（如 Hy-MT 单句模型）时自动无缝退回逐条翻译，不报错', async () => {
    mountFakeWatchDom({ ccPressed: true });
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Hello there' }] },
        { tStartMs: 3200, dDurationMs: 3000, segs: [{ utf8: 'General Kenobi' }] },
      ],
    });

    let batchAttempts = 0;
    const singleCalls: string[] = [];
    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => ({ ...DEFAULT_CONFIG, active: 'custom' }),
      fetchFn: (async () => new Response(json3, { status: 200 })) as typeof fetch,
      translateBatchFn: async () => {
        batchAttempts++;
        return null;
      },
      translateFn: async (text) => {
        singleCalls.push(text);
        return { text: `单译:${text}`, targetLanguage: 'zh-Hans' };
      },
    });

    ctrl.mountPlayerUi();
    ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3');
    await ctrl.enable('bilingual');
    await flushMicrotasks();

    expect(batchAttempts).toBe(1);
    expect(singleCalls).toEqual(['Hello there', 'General Kenobi']);
    const overlay = domDocument.getElementById('tnyl-yt-overlay') as HTMLDivElement;
    expect(overlay.querySelector('.tnyl-yt-trans')?.textContent).toBe('单译:Hello there');
    ctrl.destroy();
  });

  test('渐进预翻：刚开启/seek 时仅发 1 批，稳定播放 4 秒后才扩展至 25 秒预翻窗口', async () => {
    const { video } = mountFakeWatchDom({ ccPressed: true });
    video.currentTime = 0;

    // 10 条字幕覆盖 0s..30s（每条 3s）
    const events = Array.from({ length: 10 }, (_, i) => ({
      tStartMs: i * 3000,
      dDurationMs: 2800,
      segs: [{ utf8: `Sentence number ${i + 1}.` }],
    }));
    const json3 = JSON.stringify({ events });

    let fakeNow = 10_000;
    const batchCalls: string[][] = [];
    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => ({ ...DEFAULT_CONFIG, active: 'custom' }),
      fetchFn: (async () => new Response(json3, { status: 200 })) as typeof fetch,
      nowFn: () => fakeNow,
      translateBatchFn: async (items) => {
        batchCalls.push(items);
        return { items: items.map((s) => `译:${s}`), targetLanguage: 'zh-Hans' };
      },
    });

    ctrl.mountPlayerUi();
    ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3');
    await ctrl.enable('bilingual');
    await flushMicrotasks();

    // 预热期内仅翻译第 1 批（5 条），不提前预翻后面的批次
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]).toHaveLength(5);

    // 推进 4.5 秒模拟稳定播放，触发 timeupdate 后才预翻 25s 窗口内剩余条目（索引 5..8，startMs <= 25s）
    fakeNow += 4_500;
    video.currentTime = 4.5;
    video.dispatchEvent(new domWindow.Event('timeupdate'));
    await flushMicrotasks();

    expect(batchCalls).toHaveLength(2);
    expect(batchCalls[1]!.length).toBeGreaterThanOrEqual(4);
    ctrl.destroy();
  });

  test('YouTube 持久化视频缓存：二次打开命中直接渲染不发 LLM，新译文自动回写缓存', async () => {
    const { video } = mountFakeWatchDom({ ccPressed: true });
    video.currentTime = 0;

    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 2800, segs: [{ utf8: 'Cached line.' }] },
        { tStartMs: 3000, dDurationMs: 2800, segs: [{ utf8: 'Fresh line.' }] },
      ],
    });

    const { hashString } = await import('../src/translate/cache');
    const savedCalls: Array<{ videoId: string; cueText: string; segments: string[] }> = [];
    const batchCalls: string[][] = [];

    const ctrl = createYouTubeSubtitleController({
      getConfigFn: async () => ({ ...DEFAULT_CONFIG, active: 'custom' }),
      fetchFn: (async () => new Response(json3, { status: 200 })) as typeof fetch,
      loadVideoCacheFn: async () => new Map([[hashString('Cached line.'), ['已缓存译文']]]),
      saveVideoCacheFn: async (videoId, _scope, entries) => {
        for (const e of entries) savedCalls.push({ videoId, ...e });
      },
      translateBatchFn: async (items) => {
        batchCalls.push(items);
        return { items: items.map((s) => `新译:${s}`), targetLanguage: 'zh-Hans' };
      },
    });

    ctrl.mountPlayerUi();
    ctrl.handleResourceUrl('https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3');
    await ctrl.enable('bilingual');
    await flushMicrotasks();

    // 第 1 条直接命中持久化缓存，仅第 2 条发往 LLM
    expect(batchCalls).toEqual([['Fresh line.']]);
    expect(savedCalls).toEqual([
      { videoId: 'vidA', cueText: 'Fresh line.', segments: ['新译:Fresh line.'] },
    ]);

    const overlay = domDocument.getElementById('tnyl-yt-overlay') as HTMLDivElement;
    expect(overlay.querySelector('.tnyl-yt-trans')?.textContent).toBe('已缓存译文');
    ctrl.destroy();
  });
});
