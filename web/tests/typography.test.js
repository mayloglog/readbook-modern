'use strict';
/** typography.test.js — 智能排版矫正统一规则链 */
const test = require('node:test');
const assert = require('node:assert');
const T = require('../js/core/typography.js');
const Doc = require('../js/core/doc.js');
const Chapters = require('../js/core/chapters.js');

test('默认规则链包含全部规则且顺序固定', () => {
  const rules = T.defaultRules({});
  const kinds = rules.map((r) => r.kind);
  assert.equal(kinds.length, 13);
  assert.deepEqual(kinds.slice(0, 3), ['trimLines', 'indent', 'dropPageNumber']);
  assert.ok(kinds.includes('smartSegment'));
  assert.ok(kinds.includes('replace'));
  assert.ok(kinds.every((k) => typeof k === 'string' && k.length > 0));
});

test('规则从上到下依次执行，后一条能看到前一条的结果', () => {
  const rules = [
    { kind: 'replace', pattern: 'A', replacement: 'B', flags: 'g', enabled: true },
    { kind: 'replace', pattern: 'B', replacement: 'C', flags: 'g', enabled: true }
  ];
  assert.strictEqual(T.apply('A', { rules }).text, 'C');
  rules[1].enabled = false;
  assert.strictEqual(T.apply('A', { rules }).text, 'B');
});

test('段首空格：1 / 2 / 无空格，标题行不缩进', () => {
  const text = '　　第一章 楔子\n　　正文段落。';
  const one = T.apply(text, { rules: [{ kind: 'indent', value: 1, enabled: true }] }).text;
  const two = T.apply(text, { rules: [{ kind: 'indent', value: 2, enabled: true }] }).text;
  const none = T.apply(text, { rules: [{ kind: 'indent', value: 0, enabled: true }] }).text;
  assert.ok(one.includes('　第一章 楔子'));
  assert.ok(two.includes('　　正文段落。'));
  assert.ok(none.includes('第一章 楔子') && !none.startsWith('\u3000'), JSON.stringify(none));
});

test('legado 新增规则：零宽字符 / usehtml / &quot; / 冒号引号', () => {
  const text = '字\u200B幕<usehtml>特殊</usehtml>&quot;你好&quot;：\"世界\"';
  const out = T.apply(text, { rules: T.defaultRules({}).filter((r) =>
    ['dropZeroWidth', 'dropHtmlBlock', 'unescapeQuotes', 'colonQuote'].includes(r.kind)) }).text;
  assert.ok(!out.includes('\u200B'));
  assert.ok(!out.includes('usehtml'));
  assert.ok(out.includes('“你好'), JSON.stringify(out));
  assert.ok(out.includes('：“'), JSON.stringify(out));
});

test('legado 新增规则：字数统计行与作者署名行', () => {
  const text = ['正文第一段。', '字数：1234字', '作者：某某', '某某 著', '正文第二段。'].join('\n');
  const out = T.apply(text, { rules: T.defaultRules({}).filter((r) =>
    ['dropWordCount', 'dropAuthor'].includes(r.kind)).map((r) => Object.assign({}, r, { enabled: true })) }).text;
  assert.ok(!out.includes('字数：'));
  assert.ok(!out.includes('作者：'));
  assert.ok(!out.includes('著'));
  assert.ok(out.includes('正文第一段。') && out.includes('正文第二段。'));
});

test('旧版散装配置仍可工作（无 rules 时自动转换）', () => {
  const out = T.apply('  正文。\n12\n', {
    typoIndent: 1, typoDropNumericEnding: true, typoRegex: '正文', typoRegexReplace: '替换'
  });
  assert.ok(out.text.includes('　替换。'));
  assert.ok(!out.text.includes('\n12'));
});

test('Doc.create 使用统一规则链时智能分段仍保护标题行', () => {
  const LONG = '　　这是一段很长的正文内容，人物登场情节展开，每一句话都在推进叙事，直到这一章结束。读者会在这里停留很久，章节间隔远超一千字。';
  const text = ['　　第一章 楔子', LONG, '　　第二章 启程', LONG].join('\n');
  const rules = T.defaultRules({ smartSegmentEnabled: true, tolerance: 8 });
  rules.forEach((r) => { if (r.kind === 'indent') r.enabled = false; });
  const m = Doc.create({
    text, encoding: 'utf-8',
    typography: { enabled: true, rules },
    titleDetect: { enabled: true, mode: 'auto', sets: Chapters.DEFAULT_RULESETS }
  });
  assert.ok(m.chapters.length >= 2, JSON.stringify(m.chapters));
  assert.ok(m.chapters.some((c) => c.title.includes('第一章')));
  assert.ok(m.chapters.some((c) => c.title.includes('第二章')));
  assert.ok(m.typography.info.smartSegment === 1);
});

test('数字编号章节标题不参与段首缩进', () => {
  assert.equal(T.isChapter('1.多萝茜'), true);
  assert.equal(T.isChapter('2、启程'), true);
  const out = T.apply('1.多萝茜\n　正文。', {
    rules: [{ kind: 'indent', value: 2, enabled: true }]
  }).text;
  assert.ok(out.startsWith('1.多萝茜\n'), JSON.stringify(out));
  assert.ok(out.includes('　　正文。'));
});

test('段落重拍后补回段首标记，标题后的段落不再丢失全角空格', () => {
  const text = ['1.多萝茜', '　“魔镜啊，魔镜，请问谁是最美的人？”', '　阴暗的房间里，少女正在梳妆。'].join('\n');
  const rules = [
    { kind: 'indent', value: 2, enabled: true },
    { kind: 'smartSegment', tolerance: 6, enabled: true }
  ];
  const out = T.apply(text, {
    rules, Chapters,
    titleDetect: { enabled: true, manualRule: { pattern: '^\\d{1,5}[.、].{0,30}$', flags: 'gm' } }
  }).text;
  const lines = out.split('\n');
  assert.equal(lines[0].trim(), '1.多萝茜');
  assert.ok(lines.slice(1).filter((x) => x.trim()).every((x) => x.startsWith('　　')), JSON.stringify(out));
});

test('章节标题上方空一行，不受「去除空段落」影响', () => {
  const text = '第一章 铁掌帮\n　　市区中心地带一条商业街。\n第二章 风云\n　　后续正文。';
  const detect = { enabled: true, mode: 'auto', sets: Chapters.DEFAULT_RULESETS };
  const rules = T.defaultRules({});
  const out = T.apply(text, { rules, Chapters, titleDetect: detect }).text;
  assert.ok(out.includes('商业街。\n\n第二章 风云'), JSON.stringify(out));
  assert.ok(!out.includes('\uE000'), '哨兵应已还原为空行');
  // 即使把空行规则放到「去除空段落」之前，插入的空行依然保留
  const moved = rules.slice();
  const blank = moved.splice(moved.findIndex((r) => r.kind === 'blankBeforeTitle'), 1)[0];
  moved.splice(moved.findIndex((r) => r.kind === 'dropEmptyLines'), 0, blank);
  const out2 = T.apply(text, { rules: moved, Chapters, titleDetect: detect }).text;
  assert.ok(out2.includes('商业街。\n\n第二章 风云'), JSON.stringify(out2));
});

test('信任 TXT 排版：顶格标题不会被段首缩进抹掉', () => {
  const text = '第一章 铁掌帮\n　　市区中心地带一条商业街。\n番外一 日常\n　　番外正文。';
  const detect = {
    enabled: true, noIndentAsTitle: true, noIndentOnly: true,
    mode: 'auto', sets: Chapters.DEFAULT_RULESETS
  };
  const out = T.apply(text, { rules: T.defaultRules({}), Chapters, titleDetect: detect }).text;
  assert.ok(out.includes('\n\n番外一 日常\n'), JSON.stringify(out));
  assert.ok(!out.includes('　　番外一 日常'), '顶格标题不应被补缩进');
});

test('以【开头的正文补段首空格，只有含章节词的才算标题', () => {
  const text = '【系统提示】任务已更新。\n【番外】雨后初晴\n　　正文段落。';
  const rules = [{ kind: 'indent', value: 2, enabled: true }];
  // 无标题识别时走 isChapter() 兜底：括号行只有含章节词才跳过缩进
  const fallback = T.apply(text, { rules }).text.split('\n');
  assert.ok(fallback[0].startsWith('　　【系统提示】'), JSON.stringify(fallback));
  assert.ok(fallback[1].startsWith('【番外】'), JSON.stringify(fallback));
  // 开启标题识别后，以真实识别结果为准，行为一致
  const detected = T.apply(text, {
    rules, Chapters, titleDetect: { enabled: true, mode: 'auto', sets: Chapters.DEFAULT_RULESETS }
  }).text.split('\n');
  assert.ok(detected[0].startsWith('　　【系统提示】'), JSON.stringify(detected));
  assert.ok(detected[1].startsWith('【番外】'), JSON.stringify(detected));
});

test('倒计时数字行不当作章节标题，仍补段首空格', () => {
  const text = [
    '　“十秒后，音乐的前奏开始，选手可以准备表演。”',
    '　10、9、8、7、6……',
    '　导师组这边，荧幕上出现了倒计时。'
  ].join('\n');
  const rules = T.defaultRules({ typoIndent: 2 });
  const fallback = T.apply(text, { rules }).text;
  assert.ok(fallback.includes('　　10、9、8、7、6……'), JSON.stringify(fallback));
  assert.ok(!fallback.includes('\n\n10、'), '倒计时行上方不应插入空行');
  const detected = T.apply(text, {
    rules, Chapters,
    titleDetect: { enabled: true, mode: 'auto', sets: Chapters.DEFAULT_RULESETS }
  }).text;
  assert.ok(detected.includes('　　10、9、8、7、6……'), JSON.stringify(detected));
  assert.ok(!detected.includes('\n\n10、'), JSON.stringify(detected));
});
