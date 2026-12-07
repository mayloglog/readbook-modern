'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Chapters = require('../js/core/chapters.js');

const LONG = '　　这是一段很长的正文内容，用来模拟真实小说章节的篇幅。故事从这里开始，人物登场，情节展开，' +
  '每一句话都在推进叙事，直到这一章结束。读者会在这里停留很久，所以章节之间的间隔远远超过一千字。' +
  '接下来还有很多描写与对话，足以让自动择优算法有足够的信息判断哪一条标题规则最合适。';
const SAMPLE = [
  '　　第一章 楔子', LONG, LONG,
  '　　第二章 启程', LONG, LONG,
  '　　第三章 归途', LONG, LONG
].join('\n');

test('内置规则数量（26 条标题 + 1 条移除重复标题）', () => {
  assert.equal(Chapters.BUILTIN.length, 27);
  assert.equal(Chapters.BUILTIN.filter(r => !r.kind).length, 26);
  assert.ok(Chapters.DEFAULT_RULESETS[0].rules.length > 0);
});

test('所有内置标题规则都能被 JS 正则引擎编译', () => {
  Chapters.BUILTIN.filter(r => !r.kind).forEach(r => {
    assert.ok(Chapters.compile(r), `规则 ${r.id} ${r.name} 编译失败: ${r.pattern}`);
  });
});

test('自动识别中文章节标题并切分', () => {
  const r = Chapters.split(SAMPLE, {});
  const titles = r.segments.filter(s => !s.isPreamble).map(s => s.title);
  assert.ok(titles.length >= 3, `实际标题: ${JSON.stringify(titles)}`);
  assert.ok(titles.some(t => t.includes('第一章')));
  assert.ok(titles.some(t => t.includes('第二章')));
});

test('特殊章节标题（终章/番外/后记等）可被识别', () => {
  const rule = Chapters.BUILTIN.find(r => r.id === -27);
  assert.ok(rule && rule.enable !== false);
  const text = [
    '番外一 日常', LONG,
    '终章 大结局', LONG,
    '【番外】', LONG,
    '后记', LONG,
    '尾声', LONG,
    '外传 其二', LONG,
    '完结感言', LONG,
    '这是一个终章式的结局', LONG
  ].join('\n');
  const r = Chapters.split(text, { mode: 'set', sets: [{ id: 'x', name: 'x', rules: [rule] }] });
  const titles = r.segments.filter(s => !s.isPreamble).map(s => s.title);
  ['番外一 日常', '终章 大结局', '【番外】', '后记', '尾声', '外传 其二', '完结感言']
    .forEach(t => assert.ok(titles.includes(t), `未识别 ${t}: ${JSON.stringify(titles)}`));
  assert.ok(!titles.some(t => t.includes('这是一个终章式的结局')), '不应把正文行误判为标题');
});

test('自定义正则规则生效', () => {
  const text = '【A】\n内容一\n【B】\n内容二\n【C】\n内容三';
  const r = Chapters.split(text, {
    mode: 'set',
    sets: [{ id: 'x', name: 'x', rules: [{ id: 1, name: '方括号', pattern: '^【([^】]+)】$', group: 1 }] }]
  });
  const titles = r.segments.filter(s => !s.isPreamble).map(s => s.title);
  assert.deepEqual(titles, ['A', 'B', 'C']);
});

test('多套规则合并去重', () => {
  const sets = [
    { id: 'a', name: 'a', rules: [{ id: 1, pattern: '^第(.{1,3})章$', group: 1 }, { id: 2, pattern: '^A(\\d+)$', group: 1 }] },
    { id: 'b', name: 'b', rules: [{ id: 3, pattern: '^A(\\d+)$', group: 1 }, { id: 4, pattern: '^B(\\d+)$', group: 1 }] }
  ];
  const merged = Chapters.resolveRules({ mode: 'merge', sets });
  assert.equal(merged.length, 3);
});

test('切换规则集只取当前集合的规则', () => {
  const sets = [
    { id: 'a', name: 'a', rules: [{ id: 1, pattern: 'A' }] },
    { id: 'b', name: 'b', rules: [{ id: 2, pattern: 'B' }] }
  ];
  assert.deepEqual(Chapters.resolveRules({ mode: 'set', sets, activeSet: 'b' }).map(r => r.pattern), ['B']);
});

test('非法正则不抛异常，被忽略', () => {
  assert.equal(Chapters.compile({ pattern: '([' }), null);
  const badSets = [{ id: 'x', name: 'x', rules: [{ id: 1, name: 'bad', pattern: '([' }] }];
  const r = Chapters.split(SAMPLE, { mode: 'set', sets: badSets });
  assert.ok(r.segments.length >= 1);
});

test('分段边界与字符偏移自洽', () => {
  const r = Chapters.split(SAMPLE, {});
  r.segments.forEach((s, i) => {
    assert.ok(s.start >= 0 && s.end <= SAMPLE.length);
    assert.ok(s.start < s.end, `段 ${i} 起止异常`);
    if (i > 0) assert.equal(s.start, r.segments[i - 1].end);
  });
});

test('toc() 过滤前言并给出阅读比例', () => {
  const r = Chapters.split(SAMPLE, {});
  const list = Chapters.toc(r.segments, SAMPLE.length);
  assert.ok(list.length >= 1);
  list.forEach(t => assert.ok(t.ratio >= 0 && t.ratio <= 1 && t.title));
});

test('空文本不产生无效段', () => {
  const r = Chapters.split('', {});
  assert.equal(r.segments.length, 0);
});

test('legado 移除重复标题规则：删除章节正文开头重复的标题行', () => {
  const text = ['第一章 楔子', '第一章 楔子', '正文从这里开始。', '第二章 启程', '第二章 启程', '第二章正文。'].join('\n');
  const r = Chapters.split(text, {
    mode: 'set',
    sets: [{ id: 'x', name: 'x', rules: [
      { id: 1, name: '章节', pattern: '^第[0-9一二三四五六七八九十]+章 [^\n。]{1,20}$' },
      Chapters.BUILTIN.find(x => x.kind === 'removeDuplicateTitle')
    ] }]
  });
  assert.equal(r.removedDuplicateTitles, 2, `实际删除 ${r.removedDuplicateTitles} 行`);
  assert.ok(!r.text.includes('楔子\n楔子'));
  assert.ok(!r.text.includes('启程\n启程'));
  assert.equal(r.text.split('第一章 楔子').length - 1, 1);
  assert.equal(r.text.split('第二章 启程').length - 1, 1);
  const titles = r.segments.filter(s => !s.isPreamble).map(s => s.title);
  assert.ok(titles.some(t => t.includes('第一章')));
  assert.ok(titles.some(t => t.includes('第二章')));
});

test('移除重复标题规则可关闭', () => {
  const text = ['第一章 楔子', '第一章 楔子', '正文。'].join('\n');
  const rule = Object.assign({}, Chapters.BUILTIN.find(x => x.kind === 'removeDuplicateTitle'), { enable: false });
  const r = Chapters.split(text, {
    mode: 'set',
    sets: [{ id: 'x', name: 'x', rules: [
      { id: 1, name: '章节', pattern: '^第[0-9一二三四五六七八九十]+章 [^\n。]{1,20}$' }, rule
    ] }]
  });
  assert.equal(r.removedDuplicateTitles, 0);
});

test('独立规则：信任 TXT 排版，无缩进的行视为标题', () => {
  const hits = Chapters.collect('　缩进正文。\n顶格标题。\n　　又缩进。', Chapters.NO_INDENT_RULE);
  assert.deepEqual(hits.map((h) => h.title), ['顶格标题。']);

  const text = ['第一章 铁掌帮', '　　市区中心地带一条商业街。', '番外一 日常', '　　番外正文。'].join('\n');
  const r = Chapters.split(text, {
    enabled: true, noIndentAsTitle: true, noIndentOnly: true,
    mode: 'auto', sets: Chapters.DEFAULT_RULESETS
  });
  assert.deepEqual(r.segments.filter((s) => !s.isPreamble).map((s) => s.title),
    ['第一章 铁掌帮', '番外一 日常']);
});

test('自动择优仍保留稀有的终章/番外标题', () => {
  const lines = [];
  for (let i = 1; i <= 30; i++) {
    lines.push('第' + i + '章 标题' + i);
    for (let j = 0; j < 12; j++) lines.push('　　这是第' + i + '章的正文段落，内容足够长以便规则择优。');
  }
  lines.push('终章.闪耀之城（上）', '　　终章正文段落。', '番外（上）', '　　番外正文段落。');
  const r = Chapters.split(lines.join('\n'), {
    enabled: true, mode: 'auto', sets: Chapters.DEFAULT_RULESETS, activeSet: 'legado-default'
  });
  const titles = r.segments.filter((s) => !s.isPreamble).map((s) => s.title);
  assert.ok(titles.includes('终章.闪耀之城（上）'), JSON.stringify(titles.slice(-6)));
  assert.ok(titles.includes('番外（上）'));
});
