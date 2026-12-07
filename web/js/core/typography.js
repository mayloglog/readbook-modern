/**
 * typography.js — 智能排版矫正（统一有序规则链）
 *
 * 所有排版动作都被抽象成「规则」，从上到下依次执行，每条可单独开启 / 关闭。
 * 规则种类：
 *   trimLines       清理段落首尾空白（legado ContentProcessor.processBookParagraphs）
 *   indent          段首空格：1 / 2 / 0（0 = 去掉段首空白，保留原版功能）
 *   dropPageNumber  删除纯数字页码段
 *   dropZeroWidth   删除零宽字符（legado AppPattern.noWordCountRegex）
 *   dropHtmlBlock   删除 <usehtml>…</usehtml>（legado AppPattern.useHtmlRegex）
 *   unescapeQuotes  &quot; → “（legado ContentHelp.reSegment）
 *   colonQuote      冒号后引号规整（legado ContentHelp.reSegment）
 *   dropWordCount   删除字数统计行（legado AppPattern.wordCountRegex）
 *   dropAuthor      删除作者署名行（legado AppPattern.nameRegex / authorRegex）
 *   replace         自定义正则查找 / 替换 / 标志
 *   smartSegment    智能分段：legado 重分段 + 原版硬换行合并（标题行受保护）
 *   dropEmptyLines  去除空段落：连续空行折叠成单个分段换行（独立于智能分段）
 *   blankBeforeTitle 章节标题上方插入空行：用哨兵占位，不受 dropEmptyLines 影响
 *
 * 来源：https://github.com/LegadoTeam/legado（GPL-3.0，详见根目录 NOTICE.md）
 * 纯函数、无 DOM 依赖，可在 Node 中单测。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./resegment.js'));
  else root.RBTypography = factory(root.RBResegment);
})(typeof self !== 'undefined' ? self : this, function (Resegment) {
  'use strict';

  var IDEOGRAPHIC_SPACE = '\u3000';
  // 标题上方空行的占位符：不是空白字符，因此不会被 dropEmptyLines 折叠；
  // 全部规则执行完后再还原成真正的空行。
  var BLANK_SENTINEL = '\uE000';

  /** 默认规则链（顺序即执行顺序）。 */
  var DEFAULT_TYPO_RULES = [
    { id: 'trimLines', name: '清理段落首尾空白', kind: 'trimLines', enabled: true, builtin: true },
    { id: 'indent', name: '段首空格', kind: 'indent', value: 2, enabled: true, builtin: true },
    { id: 'dropPageNumber', name: '删数字页码段', kind: 'dropPageNumber', enabled: false, builtin: true },
    { id: 'dropZeroWidth', name: '删除零宽字符（legado）', kind: 'dropZeroWidth', enabled: true, builtin: true },
    { id: 'dropHtmlBlock', name: '删除 usehtml 标记块（legado）', kind: 'dropHtmlBlock', enabled: true, builtin: true },
    { id: 'unescapeQuotes', name: '&quot; 转中文引号（legado）', kind: 'unescapeQuotes', enabled: true, builtin: true },
    { id: 'colonQuote', name: '冒号后引号规整（legado）', kind: 'colonQuote', enabled: true, builtin: true },
    { id: 'dropWordCount', name: '删除字数统计行（legado）', kind: 'dropWordCount', enabled: false, builtin: true },
    { id: 'dropAuthor', name: '删除作者署名行（legado）', kind: 'dropAuthor', enabled: false, builtin: true },
    { id: 'replace', name: '自定义正则替换', kind: 'replace', pattern: '', replacement: '', flags: 'g', enabled: false, builtin: true },
    { id: 'smartSegment', name: '智能分段（legado 重分段 + 硬换行合并）', kind: 'smartSegment', tolerance: 6, enabled: false, builtin: true },
    { id: 'dropEmptyLines', name: '去除空段落', kind: 'dropEmptyLines', enabled: true, builtin: true },
    { id: 'blankBeforeTitle', name: '章节标题上方空一行', kind: 'blankBeforeTitle', enabled: true, builtin: true }
  ];

  function cloneRules(list) {
    return (list || []).map(function (r) {
      var o = {};
      Object.keys(r).forEach(function (k) { o[k] = r[k]; });
      return o;
    });
  }

  /**
   * 生成默认规则链，并把旧版散装设置迁移到对应规则里。
   * 旧设置键保留在 store 里仅为兼容，不再参与新的文档构建。
   */
  function defaultRules(legacy) {
    var L = legacy || {};
    var list = cloneRules(DEFAULT_TYPO_RULES);
    function pick(kind) { return list.filter(function (r) { return r.kind === kind; })[0]; }

    if ('typoIndent' in L) pick('indent').value = Math.max(0, Math.min(2, Number(L.typoIndent) || 0));
    if ('typoDropNumericEnding' in L) pick('dropPageNumber').enabled = !!L.typoDropNumericEnding;
    if ('smartSegmentEnabled' in L) {
      pick('smartSegment').enabled = !!L.smartSegmentEnabled;
      pick('smartSegment').tolerance = Number(L.tolerance) >= 0 ? Number(L.tolerance) : 6;
    }
    if (L.typoRegex) {
      var r = pick('replace');
      r.enabled = true;
      r.pattern = L.typoRegex;
      r.replacement = L.typoRegexReplace || '';
      r.flags = L.typoRegexFlags || 'g';
    }
    // 旧版「智能排版规则」是一组独立的有序替换规则，追加到自定义替换之后
    if (L.typoRules && L.typoRules.length) {
      L.typoRules.forEach(function (old) {
        if (!old || !old.pattern) return;
        list.push({ id: 'legacy-' + old.pattern, name: old.name || '替换规则', kind: 'replace',
          pattern: old.pattern, replacement: old.replacement || '', flags: old.flags || 'g',
          enabled: old.enabled !== false, builtin: false });
      });
    }
    return list;
  }

  function isBlank(line) { return !line || /^[\s\u3000\uE000]*$/.test(line); }

  /** 倒计时/数字序列（如「10、9、8、7、6……」）不是章节标题，仍应补段首空格。 */
  function isCountdownLike(line) {
    var s = String(line == null ? '' : line).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
    return /^\d{1,5}\s*[.、,，:：)]\s*\d/.test(s);
  }

  /** 内置章节标题判定（原「章节前缀」自定义项已取消）。 */
  function isChapter(line) {
    var s = String(line || '').replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
    if (!s) return false;
    if (/^第\s*[0-9零一二三四五六七八九十百千万两]+\s*[章节回部篇卷集折出幕]/.test(s)) return true;
    // 「1.多萝茜」「2、启程」这类网文数字标题，对应 legado 规则 -8
    if (/^\d{1,5}\s*[.、)）:：]/.test(s) && !isCountdownLike(s)) return true;
    if (/^(Chapter|CHAPTER|Part|PART|Section|SECTION)\s+[0-9IVXLC]+/i.test(s)) return true;
    // 括号包裹的行：只有含明确章节词才算标题。否则「【系统】提示文本」
    // 这类正文首行会被误判为标题，段首空格就插不进去。
    if (/^[【［《〈（(]/.test(s) && s.length <= 40 &&
        /(章|节|卷|部|篇|回|番外|序|楔子|后记|尾声|结语|完结|终章|大结局|简介|目录)/.test(s)) return true;
    return false;
  }

  /** 纯数字页码行：允许两侧空格、全角空格、连字符与「第 N 页」。 */
  function isPageNumber(line) {
    var s = String(line || '').replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
    if (!s) return false;
    if (/^[0-9\-—–.．]+$/.test(s)) return true;
    if (/^第\s*[0-9一二三四五六七八九十]+\s*页$/.test(s)) return true;
    return false;
  }

  /** 段首空格统一处理；indent 规则与「重分段后补缩进」共用，避免段落标记被吞掉。 */
  function indentText(text, value, info, keepTitles) {
    var raw = Number(value) || 0;
    var n = raw === 0 ? -1 : Math.max(1, Math.min(2, raw));
    if (n < 0) {
      return String(text).split('\n').map(function (line) {
        return line.replace(/^[\s\u3000]+/, '');
      }).join('\n');
    }
    var want = new Array(n + 1).join(IDEOGRAPHIC_SPACE);
    return String(text).split('\n').map(function (line) {
      if (isBlank(line) || isChapter(line)) return line;
      var body = line.replace(/^[\s\u3000]+/, '');
      if (!body) return line;
      // 「信任 TXT 排版」：这些行原本顶格，补缩进会抹掉识别信号，保持原样
      if (keepTitles && keepTitles.indexOf(body) >= 0) return line;
      if (info) info.indented++;
      return want + body;
    }).join('\n');
  }

  function safeRegExp(pattern, flags) {
    var f = String(flags || 'g');
    f = f.split('').filter(function (c) { return /[gimsuy]/.test(c); }).join('');
    if (!f) f = 'g';
    try { return new RegExp(pattern, f); }
    catch (e) { return null; }
  }

  function legacyConfigRules(c) {
    var list = [];
    if (c.typoDropNumericEnding) list.push({ kind: 'dropPageNumber', enabled: true });
    if (c.typoIndent) list.push({ kind: 'indent', value: c.typoIndent, enabled: true });
    if (c.typoRegex) list.push({ kind: 'replace', pattern: c.typoRegex, flags: c.typoRegexFlags || 'g',
      replacement: c.typoRegexReplace || '', enabled: true });
    if (c.typoRulesEnabled && c.typoRules) {
      c.typoRules.forEach(function (r) {
        if (r && r.pattern) list.push({ kind: 'replace', pattern: r.pattern,
          replacement: r.replacement || '', flags: r.flags || 'g', enabled: r.enabled !== false });
      });
    }
    return list;
  }

  /** 智能分段：标题行原样保留，只对非标题区间做重分段。 */
  function smartSegment(text, rule, cfg, info) {
    var segCfg = {
      tolerance: Number(rule.tolerance) >= 0 ? Number(rule.tolerance) : 6,
      mergeHardWrapped: rule.mergeHardWrapped !== false,
      dropNumericEnding: !!rule.dropNumericEnding
    };
    var Chapters = cfg.Chapters;
    var td = cfg.titleDetect;
    var base = String(text || '');
    // legado 的 reSegment 会吞掉所有 [\u3000\s]；这里把启用的段首规则补回去，
    // 否则「段落重拍」一开，标题后的段落标记（全角空格）就全没了。
    function restoreIndent(out) {
      var rules = (cfg.rules && cfg.rules.length) ? cfg.rules : legacyConfigRules(cfg);
      var indentRule = rules.filter(function (r) { return r && r.kind === 'indent' && r.enabled !== false; })[0];
      return indentRule ? indentText(out, indentRule.value, null, cfg.noIndentTitles) : out;
    }

    if (Chapters && td && td.enabled) {
      try {
        var probe = Chapters.split(base, td);
        if (probe && probe.text && probe.text !== base) base = probe.text;
        var again = Chapters.split(base, td);
        var spans = (again.segments || []).filter(function (s) { return !s.isPreamble; })
          .map(function (s) { return { start: s.start, end: s.end }; });
        var buf = '', cursor = 0;
        function addGap(gap) {
          if (!gap) return;
          var r = Resegment.smartSegment(gap, segCfg);
          buf += r.text;
          ['hardJoined', 'resegmented', 'dropped'].forEach(function (k) {
            info[k] = (info[k] || 0) + ((r.info && r.info[k]) || 0);
          });
        }
        spans.forEach(function (span) {
          var gap = base.slice(cursor, span.start);
          var needBreak = /\n$/.test(gap);
          addGap(gap);
          if (needBreak && buf && !/\n$/.test(buf)) buf += '\n';
          buf += base.slice(span.start, span.end);
          cursor = span.end;
          if (cursor < base.length) buf += '\n';
        });
        addGap(base.slice(cursor));
        info.smartSegment = 1;
        return restoreIndent(buf);
      } catch (e) { /* 标题探测失败时退回整篇重分段 */ }
    }
    var r2 = Resegment.smartSegment(base, segCfg);
    info.smartSegment = 1;
    ['hardJoined', 'resegmented', 'dropped'].forEach(function (k) {
      info[k] = (info[k] || 0) + ((r2.info && r2.info[k]) || 0);
    });
    return restoreIndent(r2.text);
  }

  /**
   * 章节标题上方插入一个空行。用哨兵占位，保证「去除空段落」规则不会把它折叠掉；
   * 标题位置优先用标题识别的结果，未开启标题识别时退回内置的章节行判定。
   */
  function blankBeforeTitle(text, cfg) {
    var base = String(text || '');
    if (!base) return base;
    var starts = [];
    var Chapters = cfg.Chapters;
    var td = cfg.titleDetect;
    if (Chapters && td && td.enabled) {
      try {
        var seg = Chapters.split(base, td);
        if (seg && seg.text) base = seg.text;
        starts = ((seg && seg.segments) || []).filter(function (s) { return !s.isPreamble; })
          .map(function (s) {
            var at = base.lastIndexOf('\n', s.start - 1) + 1;
            return { at: s.start, line: base.slice(at, base.indexOf('\n', at) < 0 ? base.length : base.indexOf('\n', at)) };
          })
          .filter(function (x) { return !isCountdownLike(x.line); })
          .map(function (x) { return x.at; });
      } catch (e) { starts = []; }
    }
    if (!starts.length) {
      var pos = 0;
      base.split('\n').forEach(function (line) {
        if (pos > 0 && isChapter(line)) starts.push(pos);
        pos += line.length + 1;
      });
    }
    if (!starts.length) return base;
    // 从后往前插入，避免前面的插入改变后面的偏移
    var lastAt = -1;
    for (var i = starts.length - 1; i >= 0; i--) {
      // 规则命中可能落在行内空格之后；统一回到整行行首，避免把缩进劈成两行
      var at = base.lastIndexOf('\n', starts[i] - 1) + 1;
      if (at <= 0) continue;                              // 文首标题上方无需空行
      if (at === lastAt) continue;
      if (/\n[ \t　]*\n$/.test(base.slice(0, at))) continue; // 已经有空行
      lastAt = at;
      base = base.slice(0, at) + BLANK_SENTINEL + '\n' + base.slice(at);
    }
    return base;
  }

  /**
   * 按顺序执行规则链。
   * @param {string} text 原始文本
   * @param {{enabled?:boolean, rules?:Array, Chapters?:object, titleDetect?:object}} cfg
   * @returns {{text:string, info:object}}
   */
  function apply(text, cfg) {
    var c = cfg || {};
    var info = { rules: 0, indented: 0, dropped: 0, regex: 0,
      hardJoined: 0, resegmented: 0, segment: 0, smartSegment: 0 };
    var out = String(text == null ? '' : text);
    var rules = (c.rules && c.rules.length) ? c.rules : legacyConfigRules(c);
    // 标题必须在补缩进之前采集：一是「信任 TXT 排版」的顶格信号会被缩进抹掉；
    // 二是 indentText 的 isChapter() 只是兜底启发式，真正的标题应由识别结果决定，
    // 这样「【系统】提示」这类以括号开头的正文才能正常补上段首空格。
    if (c.Chapters && c.titleDetect && (c.titleDetect.enabled || c.titleDetect.noIndentAsTitle)) {
      try {
        var pre = c.Chapters.split(out, c.titleDetect);
        c.noIndentTitles = ((pre && pre.segments) || []).filter(function (s) {
          return !s.isPreamble && !isCountdownLike(s.title);
        }).map(function (s) { return s.title; });
      } catch (e) { c.noIndentTitles = []; }
    }

    rules.forEach(function (rule) {
      if (!rule || rule.enabled === false) return;
      var before = out;
      switch (rule.kind || 'replace') {
        case 'trimLines':
          out = out.split('\n').map(function (line) {
            return line.replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
          }).join('\n');
          break;
        case 'indent':
          // 0 = 「无空格」：连同标题行一起去掉段首空白；1/2 = 统一补全角空格
          out = indentText(out, rule.value, info, c.noIndentTitles);
          break;
        case 'dropPageNumber':
          out = out.split('\n').filter(function (line) {
            if (isPageNumber(line)) { info.dropped++; return false; }
            return true;
          }).join('\n');
          break;
        case 'dropZeroWidth':
          out = out.replace(/[\u200B-\u200F\uFEFF]/g, '');
          break;
        case 'dropHtmlBlock':
          out = out.replace(/<usehtml>[\s\S]*?<\/usehtml>/gi, '');
          break;
        case 'unescapeQuotes':
          out = out.replace(/&quot;/g, '“');
          break;
        case 'colonQuote':
          out = out.replace(/[:：]['"‘”“]+/g, '：“');
          break;
        case 'dropWordCount':
          out = out.split('\n').filter(function (line) {
            return !/^\s*(?:总字数|字数|全文字数)\s*[:：]?\s*[0-9万千百.]+\s*字?\s*$/i.test(line);
          }).join('\n');
          break;
        case 'dropAuthor':
          out = out.split('\n').filter(function (line) {
            if (/^\s*作\s*者\s*[:：]/.test(line)) return false;
            if (/^\s*[^。！？\n]{0,30}\s+著\s*$/.test(line)) return false;
            return true;
          }).join('\n');
          break;
        case 'replace': {
          var re = safeRegExp(rule.pattern, rule.flags || 'g');
          if (re) { out = out.replace(re, rule.replacement || ''); info.regex++; }
          break;
        }
        case 'smartSegment':
          if (Resegment) out = smartSegment(out, rule, c, info);
          break;
        case 'dropEmptyLines':
          if (Resegment) out = Resegment.dropEmptyLines(out);
          break;
        case 'blankBeforeTitle':
          out = blankBeforeTitle(out, c);
          break;
        default:
          break;
      }
      if (out !== before) info.rules++;
    });
    // 所有规则执行完后再还原空行，确保它不会被任何「去除空段落」步骤吞掉
    if (out.indexOf(BLANK_SENTINEL) >= 0) {
      out = out.split('\n').map(function (line) {
        return line.split(BLANK_SENTINEL).join('');
      }).join('\n');
    }
    return { text: out, info: info };
  }

  return {
    apply: apply,
    defaultRules: defaultRules,
    DEFAULT_TYPO_RULES: DEFAULT_TYPO_RULES,
    isChapter: isChapter,
    isPageNumber: isPageNumber,
    safeRegExp: safeRegExp
  };
});
