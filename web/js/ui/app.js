/**
 * app.js — ReadBook 现代版 界面与交互
 *
 * 结构：
 *   Boot          → 还原设置、构建方案列表
 *   Document      → 打开文件 / 编码识别 / 渲染
 *   Navigation    → 行/页/双页、自动滚屏、跳转
 *   Find          → 查找与高亮
 *   Shelf         → 书架（原版「我的书房 / 文件框架」）
 *   Dialogs       → 设置 / 统计 / 帮助 / 导入
 */
(function () {
  'use strict';

  var Enc = window.RBEncoding;
  var Theme = window.RBTheme;
  var Doc = window.RBDoc;
  var Typography = window.RBTypography;
  var Chapters = window.RBChapters;
  var Epub = window.RBEpub;
  var Search = window.RBSearch;
  var ZhConvert = window.RBZhConvert;
  var StoreApi = window.RBStore;
  var Keys = window.RBKeys;
  var Fonts = window.RBFonts;
  var Native = window.RBNative;
  var MouseScroll = window.RBMouseScroll;
  var LazyBook = window.RBLazyBook;

  var store = StoreApi.createStore();
  var APP_VERSION = '1.0.10';
  var LAZY_CHAPTER_LIMIT = 600;   // 体积不大但章数超过这个值也强制按需加载

  var S = {
    settings: ensureSegmentRules(store.settings()),
    themes: [],
    themeIndex: 0,
    doc: null,
    bookId: null,
    fileName: '',
    encoding: 'utf-8',
    zhMode: 'off',             // 简繁转换方向：off / s2t / t2s
    edits: [],                 // 选中文字即时改字：{from,to,nth}，重排版时无损叠加
    ratio: 0,
    lazy: null,                // 大文件/EPUB 模式：{book, index, token}；只渲染当前章
    stream: null,              // 滚动模式下的章节流式窗口：{book, token, sections:{index:{el,doc}}}
    epubMeta: null,            // 当前 EPUB 的 title/author/description/cover（内存态）
    epubBook: null,            // 当前 EPUB 的 archive / 图片索引（按需解压）
    epubImages: {},            // 图片 id → {src, bytes, mime}，渲染时生成 blob URL
    htmlDoc: null,             // HTML 模式：{name, bytes, html, text, encoding}，由 WebKit 直接渲染
    openToken: 0,              // 异步打开大文件时取消旧任务
    fileSource: null,          // 当前书对应的原文件路径（书架链接用）
    find: { open: false, re: null, matches: [], idx: -1, query: '', truncated: false, token: 0, activeChapter: -1 },
    auto: { on: false, raf: 0, acc: 0 },
    mouse: { on: false, raf: 0, y: 0, last: 0, acc: 0 },
    autoHide: { timer: 0, lastMouseY: -1 },
    session: { start: Date.now(), lastActive: Date.now(), ms: 0 },
    lastTick: Date.now()
  };

  var $ = function (id) { return document.getElementById(id); };
  var el = {};
  ['app', 'topbar', 'reader', 'paper', 'htmlView', 'empty', 'btnZh', 'selEncoding', 'selMode', 'selSize', 'selTheme',
    'btnOpen', 'btnSaveAs', 'btnPaste', 'btnShelf', 'btnShelfClose', 'btnToc', 'btnCover',
    'tocRail', 'tocRailTrigger', 'tocRailFilter', 'tocRailList',
    'btnAuto', 'btnMouse',
    'btnFont', 'btnTypo', 'btnFind', 'btnStats', 'btnSettings', 'btnHelp', 'chkAutoHideBar',
    'mouseRail', 'mouseRailMarker', 'mouseRailLabel', 'quickEdit', 'qedCancel', 'qedSave',
    'shelf', 'shelfList', 'shelfFilter', 'shelfMeta', 'stFile', 'stEncoding', 'stLines',
    'stPos', 'stSpeed', 'stReading', 'findbar', 'findInput', 'findWild', 'findCase', 'findCount',
    'findPrev', 'findNext', 'findClose', 'modalRoot', 'modalTitle', 'modalBody', 'modalFoot',
    'toast', 'restTip', 'restOk', 'fileInput', 'importInput', 'statusbar'].forEach(function (id) {
    el[id] = $(id);
  });

  /* ==================================================================== 工具 */
  /** 旧配置里保存的内置规则集若缺少新增规则，补进去；不覆盖用户已有改动。 */
  function ensureSegmentRules(settings) {
    var sets = settings && settings.segmentRuleSets;
    if (!sets || !sets.length || !Chapters || !Chapters.BUILTIN) return settings;
    var fresh = Chapters.BUILTIN.filter(function (r) { return r.id === -27; });
    if (!fresh.length) return settings;
    ['legado-default', 'legado-all'].forEach(function (id) {
      var set = sets.filter(function (x) { return x.id === id; })[0];
      if (!set) return;
      set.rules = set.rules || [];
      fresh.forEach(function (r) {
        if (!set.rules.some(function (x) { return x.id === r.id; })) {
          set.rules.push(JSON.parse(JSON.stringify(r)));
        }
      });
    });
    return settings;
  }

  function toast(msg, ms) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    el.toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () {
      el.toast.classList.remove('show');
      setTimeout(function () { el.toast.hidden = true; }, 200);
    }, ms || 1900);
  }

  function clearEpubState() {
    if (S.epubImages) {
      Object.keys(S.epubImages).forEach(function (id) {
        var img = S.epubImages[id];
        if (img && img.src && typeof URL !== 'undefined' && URL.revokeObjectURL) URL.revokeObjectURL(img.src);
      });
    }
    S.epubImages = {};
    S.epubBook = null;
    S.epubMeta = null;
    el.btnCover.hidden = true;
  }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function fmtDuration(ms) {
    var m = Math.floor(ms / 60000);
    if (m < 60) return m + ' 分钟';
    return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分';
  }

  function todayKey(d) {
    d = d || new Date();
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ==================================================================== 主题 */
  function buildThemes(extra) {
    var list = Theme.catalogue(window.RBThemeData || []);
    if (extra && extra.length) {
      extra.forEach(function (t) { list.push(t); });
    }
    S.themes = list;
    var savedId = S.settings.themeId;
    var idx = list.findIndex(function (t) { return t.id === savedId; });
    S.themeIndex = idx >= 0 ? idx : 0;
    el.selTheme.innerHTML = list.map(function (t, i) {
      return '<option value="' + i + '">' + escapeHtml(t.name) + (t.source === 'modern' ? ' ※' : '') + '</option>';
    }).join('');
    el.selTheme.value = String(S.themeIndex);
  }

  function currentTheme() { return S.themes[S.themeIndex] || S.themes[0]; }

  function applyTheme() {
    var t = currentTheme();
    var vars = Theme.cssVars(t, S.settings.sizeIndex, S.settings);
    // 行距按 px 落地：行高倍数 × 字号 + 行间距增量，段间距再叠加到换行符所在行。
    var basePx = (S.settings.fontSizePx || currentFontPx()) * (S.settings.lineHeight || 1.75);
    var linePx = Math.max(8, basePx + (S.settings.lineSpacingPx || 0));
    vars['--rb-line-height'] = linePx + 'px';
    vars['--rb-para-gap'] = (S.settings.paragraphSpacingPx || 0) + 'px';
    if (S.settings.fontOverride) {
      vars['--rb-font-family'] = Fonts.cssFamily(S.settings.fontOverride) + ', ' + vars['--rb-font-family'];
    }
    if (S.settings.fontSizePx) vars['--rb-font-size'] = S.settings.fontSizePx + 'px';
    vars['--rb-bold'] = S.settings.fontBold ? '700' : (vars['--rb-bold'] || '400');
    vars['--rb-italic'] = S.settings.fontItalic ? 'italic' : 'normal';
    vars['--rb-letter-spacing'] = (S.settings.letterSpacing || 0) + 'px';
    Object.keys(vars).forEach(function (k) {
      document.documentElement.style.setProperty(k, vars[k]);
    });
    el.app.dataset.rule = S.settings.lineSpacingRule ? '1' : '0';
    el.app.dataset.mode = S.settings.viewMode;
    el.selMode.value = S.settings.viewMode;
    el.selSize.value = String(S.settings.sizeIndex);
    el.selTheme.value = String(S.themeIndex);
    S.settings.themeId = t.id;
    store.saveSettings(S.settings);
    updateStatus();
  }

  /* ==================================================================== 文档 */
  /** 统一的 Doc.create 参数：排版矫正规则 + 用户手动修正会随每次重建一起应用。 */
  function docOptions(extra) {
    var noIndent = !!S.settings.noIndentTitleEnabled;
    var titleOn = !!S.settings.titleDetectEnabled;
    var o = {
      smartSegment: {
        enabled: !!S.settings.smartSegmentEnabled,
        tolerance: S.settings.tolerance,
        mergeHardWrapped: true,
        dropNumericEnding: !!S.settings.typoDropNumericEnding
      },
      typography: {
        enabled: !!S.settings.typographyEnabled,
        rules: (S.settings.typoRules && S.settings.typoRules.length)
          ? S.settings.typoRules : Typography.defaultRules(S.settings)
      },
      titleDetect: {
        enabled: titleOn || noIndent,
        noIndentAsTitle: noIndent,
        noIndentOnly: noIndent && !titleOn,
        mode: S.settings.segmentMode || 'auto',
        sets: (S.settings.segmentRuleSets && S.settings.segmentRuleSets.length) ? S.settings.segmentRuleSets : Chapters.DEFAULT_RULESETS,
        activeSet: S.settings.segmentActiveSet || 'legado-default'
      },
      edits: S.edits,
      zh: S.zhMode
    };
    if (extra) Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
    return o;
  }

  /* --------------------------------------------------------- 大文件按需加载
   * legado 式：目录只存字节偏移，正文只排版「当前章」，窗口内最多 3 章。
   * 小文件继续走原来的整本 Doc.create，行为不变。
   */
  function isLazy() { return !!(S.lazy && S.doc && S.doc.lazy); }

  /* HTML 模式：iframe.srcdoc 直接交给 WebKit 渲染网页自身样式，
     不经过排版规则链，也不套用阅读器的字体替换。 */
  function isHtml() { return !!S.htmlDoc; }

  function clearHtmlMode() {
    if (!S.htmlDoc) return;
    S.htmlDoc = null;
    el.htmlView.hidden = true;
    el.htmlView.srcdoc = '';
    el.paper.hidden = false;
  }

  /* ------------------------------------------------------- 滚动模式章节流式窗口
   * 相邻章节先排版并接进 DOM，滚到边界时只是「进入下一段」，不再整页替换/瞬移。
   * 只保留当前章与前后各一章，窗口外的节点随滚动回收。
   */
  var STREAM_TOKEN = 0;

  function isStreaming() {
    return !!(S.stream && S.lazy && S.stream.book === S.lazy.book &&
      S.doc && S.doc.lazy && !isPaged());
  }

  /** 章内只保护本章标题这一行，避免段落重拍把标题和第一段合并。 */
  function chapterTitleDetect(index) {
    var book = S.lazy.book;
    var title = ((book && book.chapters[index]) || {}).title || '';
    return title ? {
      enabled: true,
      manualRule: {
        pattern: '^' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\u3000]*$',
        flags: 'gm'
      }
    } : { enabled: false };
  }

  function streamSection(index) {
    return (S.stream && S.stream.sections[index]) || null;
  }

  function displayTarget() {
    var sec = streamSection(S.lazy ? S.lazy.index : -1);
    return sec ? sec.el : el.paper;
  }

  function sectionTop(index) {
    var sec = streamSection(index);
    return sec ? sec.el.offsetTop : 0;
  }

  function sectionRatio(index) {
    var sec = streamSection(index);
    if (!sec) return S.ratio || 0;
    var usable = Math.max(1, sec.el.offsetHeight - el.reader.clientHeight);
    return Math.max(0, Math.min(1, (el.reader.scrollTop - sec.el.offsetTop) / usable));
  }

  function createStreamSection(index, doc) {
    var node = document.createElement('section');
    node.className = 'rb-chapter-stream';
    node.setAttribute('data-chapter', String(index));
    var sec = { index: index, doc: doc, el: node };
    fillDisplay(node, doc.text, doc, []);
    return sec;
  }

  function insertStreamSection(index, sec) {
    var st = S.stream;
    if (!st || st.sections[index]) return;
    var keys = Object.keys(st.sections).map(Number);
    if (!keys.length) {
      el.paper.appendChild(sec.el);
    } else {
      var lo = Math.min.apply(null, keys), hi = Math.max.apply(null, keys);
      if (index < lo) {
        var keepTop = el.reader.scrollTop;
        el.paper.insertBefore(sec.el, st.sections[lo].el);
        // 顶部插入不能带着视线一起跳：显式补偿 scrollTop，当前画面保持原位
        el.reader.scrollTop = keepTop + sec.el.offsetHeight;
      } else if (index > hi) {
        el.paper.appendChild(sec.el);
      } else {
        return;   // 跨章跳转由 buildStream 重建，这里不接受有空洞的索引
      }
    }
    st.sections[index] = sec;
  }

  function pruneStream() {
    var st = S.stream;
    if (!st || !S.lazy) return;
    var idx = S.lazy.index;
    Object.keys(st.sections).map(Number).forEach(function (i) {
      if (Math.abs(i - idx) <= 1) return;
      var sec = st.sections[i], h = sec.el.offsetHeight;
      if (i < idx) el.reader.scrollTop = Math.max(0, el.reader.scrollTop - h);
      if (sec.el.parentNode) sec.el.parentNode.removeChild(sec.el);
      delete st.sections[i];
    });
  }

  /** 视口顶边进入相邻章节时切换「当前章」，不需要任何跳转动作。 */
  function syncStreamActive() {
    if (!isStreaming()) return;
    var st = S.stream, anchor = el.reader.scrollTop + 2, found = null;
    Object.keys(st.sections).forEach(function (k) {
      var i = Number(k), sec = st.sections[i], top = sec.el.offsetTop;
      if (anchor >= top && anchor < top + sec.el.offsetHeight) found = i;
    });
    if (found == null || found === S.lazy.index) return;
    S.lazy.index = found;
    S.doc = st.sections[found].doc;
    S.lazy.autoFlipGuard = Date.now() + 400;
    updateTocButton();
    ensureAdjacentChapters();
  }

  /** 预排版前后各一章并接进 DOM；加载结果按 token 作废，避免旧任务污染窗口。 */
  function ensureAdjacentChapters() {
    if (!isStreaming()) return Promise.resolve();
    var st = S.stream, token = st.token, book = st.book, idx = S.lazy.index;
    var want = [idx - 1, idx + 1].filter(function (i) {
      return i >= 0 && i < book.chapters.length && !st.sections[i];
    });
    if (!want.length) { pruneStream(); return Promise.resolve(); }
    return Promise.all(want.map(function (i) {
      return LazyBook.load(book, i, {
        docOptions: docOptions({ titleDetect: chapterTitleDetect(i) })
      }).then(function (doc) {
        if (token !== st.token || S.stream !== st || st.sections[i]) return null;
        var ready = (S.epubBook && Epub) ? loadEpubImages(Epub.imageIds(doc.text), book) : Promise.resolve();
        return ready.then(function () {
          if (token !== st.token || S.stream !== st || st.sections[i]) return null;
          insertStreamSection(i, createStreamSection(i, doc));
          return doc;
        });
      });
    })).then(function () {
      if (S.stream !== st || token !== st.token) return;
      syncStreamActive();
      pruneStream();
    });
  }

  function buildStream(index, localRatio) {
    if (!S.lazy) return Promise.resolve(null);
    var book = S.lazy.book, token = ++STREAM_TOKEN;
    S.stream = { book: book, token: token, sections: {} };
    el.paper.textContent = '';
    return loadLazyChapter(index, localRatio, 'flow').then(function (doc) {
      if (!doc || !S.stream || S.stream.token !== token) return null;
      var sec = createStreamSection(S.lazy.index, doc);
      S.stream.sections[S.lazy.index] = sec;
      el.paper.appendChild(sec.el);
      render(S.ratio, true);
      updateTocButton();
      // render 的恢复位置 rAF 排在前面，之后再预取邻居，避免补偿错位
      requestAnimationFrame(function () {
        if (S.stream && S.stream.token === token) ensureAdjacentChapters();
      });
      return doc;
    });
  }

  function lazyGlobalRatio() {
    return isLazy() ? LazyBook.globalRatio(S.lazy.book, S.doc.lazy.index, S.ratio) : S.ratio;
  }

  /** 全书比例跳转（目录 / 书签 / 查找 / 百分比对话框都走这里）。 */
  function gotoGlobalRatio(r, localRatio) {
    r = Math.max(0, Math.min(1, r || 0));
    if (!isLazy()) { scrollToRatio(r); onScroll(); return; }
    var loc = LazyBook.locate(S.lazy.book, r);
    loadLazyChapter(loc.index, localRatio == null ? loc.ratio : localRatio);
  }

  function loadLazyChapter(index, localRatio, mode) {
    if (!S.lazy) return Promise.resolve(null);
    var book = S.lazy.book;
    index = Math.max(0, Math.min(book.chapters.length - 1, index | 0));
    // 滚动模式用连续章节窗口；mode='flow' 是窗口内部预取，不重建整个 DOM
    if (!isPaged() && mode !== 'flow') return buildStream(index, localRatio);
    var token = ++S.lazy.token;
    S.lazy.loading = true;
    return LazyBook.load(book, index, {
      docOptions: docOptions({ titleDetect: chapterTitleDetect(index) }),
      edits: S.edits
    }).then(function (doc) {
      if (token === S.lazy.token) S.lazy.loading = false;
      if (token !== S.lazy.token || S.lazy.book !== book) return null;
      S.doc = doc;
      S.lazy.index = index;
      doc.segmentation = doc.segmentation || { ruleName: book.ruleName };
      S.ratio = Math.max(0, Math.min(1, localRatio || 0));
      // 程序化滚到恢复位置不应该立刻触发「章首/章末自动翻章」
      S.lazy.autoFlipGuard = Date.now() + 400;
      var ready = (S.epubBook && Epub) ? loadEpubImages(Epub.imageIds(doc.text), book) : Promise.resolve();
      // 不在这里清空查找结果：逐章搜索跳命中时先切章再高亮
      return ready.then(function () {
        if (token !== S.lazy.token || S.lazy.book !== book) return null;
        if (mode !== 'flow') render(S.ratio, true);
        updateTocButton();
        updateStatus();
        return doc;
      });
    }).catch(function (e) {
      if (token === S.lazy.token) S.lazy.loading = false;
      if (token === S.lazy.token) toast('读取章节失败：' + (e && e.message || e));
      return null;
    });
  }

  /* ---------------- 书架直链原文件（桌面版） ---------------- */
  function hasNativeSource() {
    return !!(Native && Native.isNative() && typeof Native.readFileRange === 'function');
  }

  function rememberSource(src) { S.fileSource = src || null; }

  /** 打开文件时把原文件路径写进书架条目；浏览器版没有路径则保持原样。 */
  function bookMeta(meta) {
    var m = meta || {};
    var src = S.fileSource;
    if (src && src.path && src.name === m.name) {
      m.path = src.path;
      m.lastModified = src.lastModified || 0;
    }
    return m;
  }
  function addBook(meta) { return store.addBook(bookMeta(meta)); }

  /** File-like：slice() 直接读原文件字节区间，LazyBook 流式索引不再依赖缓存。 */
  function nativeFile(meta) {
    var path = meta.path;
    var size = Number(meta.size) || 0;
    var name = meta.name || '未命名';
    var modified = Number(meta.lastModified) || 0;
    return {
      name: name, size: size, lastModified: modified,
      slice: function (start, end) {
        var from = Math.max(0, Number(start) || 0);
        var to = end == null ? size : Math.min(size, Number(end) || 0);
        var len = Math.max(0, to - from);
        return {
          arrayBuffer: function () {
            return Native.readFileRange(path, from, len).then(function (r) {
              if (!r || !r.ok) throw new Error((r && r.error) || '读取原文件失败');
              return r.bytes.buffer;
            });
          }
        };
      }
    };
  }

  /** 小文件 / EPUB / HTML：从原文件读成真正的 File，沿用现有打开流程。 */
  function readNativeBytes(meta) {
    var path = meta.path;
    var size = Number(meta.size) || 0;
    var chunks = [], offset = 0, step = 8 * 1024 * 1024;
    function next() {
      if (offset >= size) {
        var out = new Uint8Array(size), at = 0;
        chunks.forEach(function (c) { out.set(c, at); at += c.length; });
        return Promise.resolve(out);
      }
      return Native.readFileRange(path, offset, Math.min(step, size - offset)).then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || '读取原文件失败');
        if (!r.bytes.length) throw new Error('原文件为空或已被移动');
        chunks.push(r.bytes);
        offset += r.bytes.length;
        return next();
      });
    }
    return next();
  }

  /** 用已记录的原文件路径打开书架条目。 */
  function openFromSource(meta, id) {
    rememberSource(meta);
    var bigTxt = (meta.format === 'big-txt') ||
      ((Number(meta.size) || 0) > LazyBook.THRESHOLD && !/\.(epub|html?)$/i.test(meta.name || ''));
    if (bigTxt) { openLargeFile(nativeFile(meta)); return; }
    readNativeBytes(meta).then(function (bytes) {
      openFile(new File([bytes], meta.name || '未命名', { lastModified: meta.lastModified || 0 }));
    }).catch(function (e) {
      toast('打开原文件失败：' + (e && e.message || e) + '，请重新选择文件');
    });
  }

  /** 旧书架条目没有路径时，让用户选一次原文件并建立直链。 */
  function relinkBook(id, meta) {
    toast('请选择这本书对应的原文件');
    Native.openFileDialog().then(function (info) {
      if (!info || !info.ok) return;
      var list = store.library();
      list.forEach(function (b) {
        if (b.id !== id) return;
        b.path = info.path;
        b.name = info.name || b.name;
        b.size = info.size;
        b.lastModified = info.lastModified || 0;
      });
      store.saveLibrary(list);
      renderShelf();
      openBook(id);
    }).catch(function (e) { toast('选择原文件失败：' + (e && e.message || e)); });
  }

  function requestOpen() {
    if (!hasNativeSource()) {
      rememberSource(null);
      el.fileInput.click();
      return;
    }
    Native.openFileDialog().then(function (info) {
      if (!info || !info.ok) return;
      rememberSource(info);
      var bigTxt = info.size > LazyBook.THRESHOLD && !/\.(epub|html?)$/i.test(info.name || '');
      if (bigTxt) { openFile(nativeFile(info)); return; }
      return readNativeBytes(info).then(function (bytes) {
        openFile(new File([bytes], info.name || '未命名', { lastModified: info.lastModified || 0 }));
      });
    }).catch(function (e) { toast('打开原文件失败：' + (e && e.message || e)); });
  }

  function openLargeFile(file, opts) {
    var o = opts || {};
    var token = ++S.openToken;
    S.lazy = null; S.stream = null; clearHtmlMode();
    clearEpubState();
    resetFind();
    toast('大文件优化：正在建立章节索引（只扫描目录，不载入全文）…', 4000);
    var cfg = docOptions();
    return LazyBook.open(file, {
      encoding: o.encoding || S.encoding,
      titleDetect: cfg.titleDetect,
      force: !!o.rebuildToc,
      onProgress: function (p) {
        if (token !== S.openToken) return;
        el.stFile.textContent = file.name + '（索引 ' + Math.round(p.scanned / (p.total || 1) * 100) + '%）';
      }
    }).then(function (book) {
      if (token !== S.openToken) return null;
      S.lazy = { book: book, index: 0, token: 0 };
      S.fileName = file.name || '未命名';
      S.bookId = 'book:' + S.fileName + ':' + file.size;
      S.edits = [];
      S.encoding = book.encoding;
      el.selEncoding.value = book.encoding;
      el.empty.hidden = true;
      var pos = store.position(S.bookId);
      var loc;
      if (o.startRatio != null) loc = LazyBook.locate(book, o.startRatio);
      else if (pos && pos.lazy && pos.chapter != null) loc = { index: pos.chapter, ratio: pos.ratio || 0 };
      else if (pos && pos.ratio != null) loc = LazyBook.locate(book, pos.ratio);
      else loc = { index: 0, ratio: 0 };
      return loadLazyChapter(loc.index, loc.ratio).then(function (doc) {
        if (!doc || token !== S.openToken) return null;
        addBook({
          id: S.bookId, name: S.fileName, size: file.size, chars: Math.round(file.size / 2),
          lines: book.chapters.length, encoding: book.encoding, format: 'big-txt', at: Date.now()
        });
        renderShelf();
        updateTocButton();
        toast('已打开 ' + S.fileName + '（' + Enc.label(book.encoding) + '，' +
          book.chapters.length + ' 章 · 按需加载' + (book.fromCache ? ' · 目录命中缓存' : '') + '）');
        return doc;
      });
    }).catch(function (e) {
      if (token === S.openToken) toast('打开大文件失败：' + (e && e.message || e));
      return null;
    });
  }

  /** 正文重建后按新文本重算查找命中，避免旧偏移导致「明明有字却搜不到」。 */
  function refreshFind() {
    // 查找栏已关闭时不做无谓的逐章搜索，只清掉可能失效的旧命中
    if (!S.find.query || el.findbar.hidden) { resetFind(); return; }
    runFind(S.find.query, false);
  }

  /** 从源文本重建：切设置/改排版/即时改字后，手动修正仍在 S.edits 里叠加。 */
  function rebuildFromSource(ratio) {
    if (!S.doc || isHtml()) return;
    if (isLazy()) {
      // 改字 / 切排版开关都要重跑规则链，不能复用旧章节缓存
      LazyBook.invalidate(S.lazy.book);
      loadLazyChapter(S.lazy.index, ratio == null ? S.ratio : ratio).then(function () {
        refreshFind();
      });
      return;
    }
    // 简繁切换必须从原始字节重做，不能拿已转换的 sourceText 再转一次
    var input = S.doc.bytes
      ? { bytes: S.doc.bytes, encoding: S.doc.encoding }
      : { text: S.doc.sourceText, encoding: S.doc.encoding };
    S.doc = Doc.create(docOptions(input));
    render(ratio == null ? S.ratio : ratio, true);
    updateTocButton();
    updateStatus();
    refreshFind();
  }

  /** 标题识别配置变了就要重扫目录：规则存在 book 里，缓存的文档不会自己更新。 */
  function applySettingsToDoc() {
    if (!S.doc || isHtml()) return;
    if (isLazy()) {
      var book = S.lazy.book;
      // EPUB 目录来自 OPF/NCX，改标题规则不会改变章节划分，只重排当前章即可
      if (S.epubBook) { rebuildFromSource(S.ratio); updateTocButton(); return; }
      var cfg = docOptions();
      var sig = LazyBook.configSig({ titleDetect: cfg.titleDetect, encoding: S.encoding });
      if (sig === book.configSignature) {
        rebuildFromSource(S.ratio);
        updateTocButton();
        return;
      }
      var global = lazyGlobalRatio();
      var token = ++S.lazy.token;
      LazyBook.invalidate(book);
      toast('章节规则已更新，正在重建目录…');
      LazyBook.open(book.file, { encoding: S.encoding, titleDetect: cfg.titleDetect }).then(function (next) {
        if (!S.lazy || token !== S.lazy.token) return;
        S.lazy.book = next;
        S.lazy.index = 0;
        var loc = LazyBook.locate(next, global);
        return loadLazyChapter(loc.index, loc.ratio).then(function () {
          updateTocButton();
          refreshFind();
          toast('目录已按新规则重建（' + next.chapters.length + ' 章）');
        });
      }).catch(function (e) {
        if (token === S.lazy.token) toast('重建目录失败：' + (e && e.message || e));
      });
      return;
    }
    if (!S.doc.bytes) return;
    // 编码没变时从源文本重建，避免丢失 sourceText；编码切换请走 rebuildDoc。
    rebuildFromSource(S.ratio);
    updateTocButton();
  }

  function updateZhButton() {
    if (!el.btnZh) return;
    el.btnZh.hidden = !S.doc;
    el.btnZh.textContent = S.zhMode === 's2t' ? '繁→简' : S.zhMode === 't2s' ? '简→繁' : '简繁转换';
  }

  /** 按正文头部判断方向，整本单字转换；再按一次自动反向。 */
  function toggleZh() {
    if (isHtml()) { toast('HTML 按网页原样渲染，不做简繁转换'); return; }
    if (!S.doc || !ZhConvert) { toast('先打开一本书'); return; }
    var dir = S.zhMode === 's2t' ? 't2s' : S.zhMode === 't2s' ? 's2t'
      : (ZhConvert.detect(S.doc.text) || 's2t');
    // 手动修正也要跟着转，否则重建后匹配不到原文
    S.edits = S.edits.map(function (e) {
      return Object.assign({}, e, {
        from: ZhConvert.convert(e.from || '', dir),
        to: ZhConvert.convert(e.to || '', dir)
      });
    });
    S.zhMode = dir;
    updateZhButton();
    if (isLazy()) {
      LazyBook.invalidate(S.lazy.book);
      S.stream = null;
      loadLazyChapter(S.lazy.index, S.ratio);
    } else {
      rebuildFromSource(S.ratio);
    }
    toast(dir === 's2t' ? '已按头部判断转为繁体（逐字）' : '已按头部判断转为简体（逐字）');
  }

  function rebuildDoc(bytes, encoding, opts) {
    var keep = S.ratio;
    S.doc = Doc.create(docOptions({ bytes: bytes, encoding: encoding }));
    S.encoding = encoding;
    el.selEncoding.value = encoding;
    render(keep || 0, opts && opts.keepRatio);
    // 新编码会改变标题识别结果，目录必须跟着重建（按钮显隐 + 侧栏列表）
    updateTocButton();
  }

  function openBytes(bytes, name, encoding) {
    S.openToken++;
    S.lazy = null; S.stream = null; clearHtmlMode();
    clearEpubState();
    var enc = encoding || S.encoding || 'auto';
    S.fileName = name || '未命名';
    S.bookId = 'book:' + S.fileName + ':' + bytes.length;
    S.edits = [];
    S.doc = Doc.create(docOptions({ bytes: bytes, encoding: enc }));
    S.encoding = enc;
    el.selEncoding.value = enc;
    el.empty.hidden = true;
    var st = Doc.stats(S.doc);
    var pos = store.position(S.bookId);
    S.ratio = pos ? pos.ratio : 0;
    render(S.ratio, true);
    if (st.chars > 0) {
      addBook({
        id: S.bookId,
        name: S.fileName,
        size: bytes.length,
        chars: st.chars,
        lines: st.lines,
        encoding: S.doc.encoding,
        at: Date.now()
      });
      if (bytes.length <= 3 * 1024 * 1024) store.saveBookContent(S.bookId, S.doc.text);
      renderShelf();
    }
    updateTocButton();
    toast('已打开 ' + S.fileName + '（' + Enc.label(S.doc.encoding) + '，' + st.lines + ' 行）');
  }

  function updateTocButton() {
    var list = S.doc && S.doc.chapters ? S.doc.chapters : [];
    var show = !!S.settings.titleDetectEnabled && list.length > 0;
    el.btnToc.hidden = !show;
    updateZhButton();
    el.tocRail.dataset.dirty = '1';       // 下次悬停时重建章节列表
    if (el.tocRail.classList.contains('open')) renderTocRail();
  }

  /** 左侧悬停章节跳转列表：与顶栏「目录」共用 doc.chapters。 */
  var tocRailItems = [];
  var TOC_ROW_H = 30;

  /** 目录侧栏只渲染视口附近的章节，几千章也不会一次塞满 DOM。 */
  function renderTocRail() {
    var list = (S.doc && S.doc.chapters) || [];
    var q = (el.tocRailFilter.value || '').trim().toLowerCase();
    tocRailItems = list.map(function (c, i) { return { c: c, i: i }; })
      .filter(function (x) { return !q || String(x.c.title || '').toLowerCase().indexOf(q) >= 0; });
    var scroller = el.tocRailList;
    scroller.scrollTop = 0;
    if (!tocRailItems.length) {
      scroller.innerHTML = '<div class="toc-rail-empty">' +
        (q ? '没有匹配的章节。' : '当前文档没有章节。请在「设置 → 智能标题识别」中开启识别。') + '</div>';
      el.tocRail.dataset.dirty = '0';
      return;
    }
    var spacer = document.createElement('div');
    spacer.className = 'toc-rail-spacer';
    spacer.style.height = (tocRailItems.length * TOC_ROW_H + 12) + 'px';
    scroller.textContent = '';
    scroller.appendChild(spacer);
    el.tocRail.dataset.dirty = '0';
    renderTocWindow();
  }

  function renderTocWindow() {
    if (!tocRailItems.length || !el.tocRailList.querySelector('.toc-rail-spacer')) return;
    var scroller = el.tocRailList;
    var old = scroller.querySelectorAll('.toc-rail-item');
    for (var k = 0; k < old.length; k++) old[k].remove();
    var top = scroller.scrollTop || 0;
    var view = scroller.clientHeight || (el.tocRail.clientHeight - 40) || 400;
    var start = Math.max(0, Math.floor(top / TOC_ROW_H) - 4);
    var end = Math.min(tocRailItems.length, Math.ceil((top + view) / TOC_ROW_H) + 4);
    var frag = document.createDocumentFragment();
    for (var i = start; i < end; i++) {
      var x = tocRailItems[i];
      var btn = document.createElement('button');
      btn.className = 'toc-rail-item' + (x.c.level > 1 ? ' toc-sub' : '');
      btn.setAttribute('data-i', String(x.i));
      btn.title = String(x.c.title || '');
      btn.style.transform = 'translateY(' + (i * TOC_ROW_H) + 'px)';
      var no = document.createElement('span');
      no.className = 'toc-no';
      no.textContent = String(x.i + 1);
      var title = document.createElement('span');
      title.className = 'toc-title';
      title.textContent = x.c.title || ('第 ' + (x.i + 1) + ' 节');
      btn.appendChild(no);
      btn.appendChild(title);
      frag.appendChild(btn);
    }
    scroller.appendChild(frag);
  }

  var railTimer = 0;
  function openTocRail() {
    clearTimeout(railTimer);
    el.tocRail.classList.add('open');
    el.tocRailTrigger.classList.add('open');
    if (el.tocRail.dataset.dirty !== '0') renderTocRail();
  }
  function closeTocRail(immediate) {
    clearTimeout(railTimer);
    var hide = function () {
      el.tocRail.classList.remove('open');
      el.tocRailTrigger.classList.remove('open');
    };
    if (immediate) hide();
    else railTimer = setTimeout(hide, 220);
  }

  /** 用开头样本估算全书章数：体积小但章数极多时也要走按需加载。 */
  async function estimateChapterCount(file) {
    var cfg = docOptions();
    if (!cfg.titleDetect || !cfg.titleDetect.enabled) return 0;
    var bytes = Math.min(file.size || 0, 512 * 1024);
    if (bytes < 4096) return 0;
    var head = new Uint8Array(await file.slice(0, bytes).arrayBuffer());
    var det = Enc.detect(head);
    var text = Enc.decode(head, det.encoding).text;
    var rules = Chapters.resolveRules(cfg.titleDetect).filter(function (r) { return !r.kind || r.kind === 'title'; });
    if (!rules.length && !cfg.titleDetect.noIndentAsTitle) return 0;
    var best = (rules.length && !cfg.titleDetect.noIndentOnly) ? Chapters.detectRule(text, rules) : null;
    var hits = best ? best.count : 0;
    if (cfg.titleDetect.noIndentAsTitle) hits += Chapters.collect(text, Chapters.NO_INDENT_RULE).length;
    return hits > 0 ? Math.round(hits * (file.size / bytes)) : 0;
  }

  /**
   * 打开 HTML：原文交给 WebKit 的 iframe 渲染（srcdoc 是独立文档，
   * 不继承阅读器的 CSS 变量，因此字体替换与排版规则都不会作用到网页）。
   * 同时抽一份去标签纯文本存进 doc，供字数统计与「另存为 TXT」使用。
   */
  function openHtml(file) {
    var token = ++S.openToken;
    var reader = new FileReader();
    reader.onload = function () {
      if (token !== S.openToken) return;
      var bytes = new Uint8Array(reader.result);
      var det = Enc.detect(bytes);
      var enc = det.encoding || 'utf-8';
      var html = Enc.decode(bytes, enc).text;
      var text = (Epub && Epub.htmlToText) ? Epub.htmlToText(html) : String(html).replace(/<[^>]+>/g, '');
      S.lazy = null; S.stream = null;
      clearEpubState();
      resetFind();
      S.fileName = file.name || '未命名';
      S.bookId = 'book:' + S.fileName + ':' + bytes.length;
      S.edits = [];
      S.zhMode = 'off';
      S.encoding = enc;
      el.selEncoding.value = enc;
      S.htmlDoc = { name: S.fileName, bytes: bytes, html: html, text: text, encoding: enc };
      S.doc = Doc.create({ text: text, bytes: bytes, encoding: enc,
        typography: { enabled: false }, smartSegment: { enabled: false },
        titleDetect: { enabled: false }, edits: [], zh: 'off' });
      S.ratio = 0;
      el.empty.hidden = true;
      el.paper.hidden = true;
      el.htmlView.srcdoc = html;
      el.htmlView.hidden = false;
      el.htmlView.scrollTop = 0;
      updateStatus();
      updateTocButton();
      var st = Doc.stats(S.doc);
      addBook({
        id: S.bookId, name: S.fileName, size: bytes.length, chars: st.chars, lines: st.lines,
        encoding: enc, format: 'html', at: Date.now()
      });
      if (bytes.length <= 3 * 1024 * 1024) store.saveBookContent(S.bookId, text);
      renderShelf();
      toast('已打开 HTML：' + S.fileName + '（按网页原样渲染，另存 TXT 仅保留文字）');
    };
    reader.onerror = function () { toast('读取 HTML 失败'); };
    reader.readAsArrayBuffer(file);
  }

  function openFile(file) {
    if (/\.html?$/i.test(file.name || '')) { openHtml(file); return; }
    if (/\.epub$/i.test(file.name || '')) {
      var epubReader = new FileReader();
      epubReader.onload = function () {
        if (!Epub) { toast('EPUB 模块未加载'); return; }
        openEpub(new Uint8Array(epubReader.result), file);
      };
      epubReader.onerror = function () { toast('读取文件失败'); };
      epubReader.readAsArrayBuffer(file);
      return;
    }
    var token = ++S.openToken;
    var needLazy = file.size > LazyBook.THRESHOLD;
    if (!needLazy) {
      // 3～4 MB 但塞了几千章的书同样会把整本塞进 DOM，按样本估算章数提前拦截
      estimateChapterCount(file).then(function (n) {
        if (token !== S.openToken) return;
        if (n >= LAZY_CHAPTER_LIMIT) openLargeFile(file);
        else openSmallFile(file);
      }).catch(function () {
        if (token === S.openToken) openSmallFile(file);
      });
      return;
    }
    openLargeFile(file);
  }

  function openSmallFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var bytes = new Uint8Array(reader.result);
      var det = Enc.detect(bytes);
      S.ratio = 0;
      openBytes(bytes, file.name, S.encoding);   // 默认按设置里的编码（默认 UTF-8）打开
      if (det.encoding !== 'utf-8' || det.confidence > 0.9) {
        // 不打扰用户：识别结果已写入状态栏
      }
    };
    reader.onerror = function () { toast('读取文件失败'); };
    reader.readAsArrayBuffer(file);
  }

  /**
   * 打开 EPUB：只解析 OPF/目录与当前章，正文拼成虚拟 UTF-8 文本交给 LazyBook，
   * 于是 3 MB / 1500 章的书也不会一次性把整本塞进 DOM（打开卡死的根因）。
   * 图片按 id 记录 ZIP 路径，渲染当前章时才解压成 blob URL。
   */
  function openEpub(bytes, file) {
    var token = ++S.openToken;
    S.lazy = null; S.stream = null; clearHtmlMode();
    clearEpubState();
    resetFind();
    toast('正在解析 EPUB（目录与封面）…', 2500);
    Epub.read(bytes).then(function (parsed) {
      if (token !== S.openToken) return null;
      // 首页引导层是绝对定位的，必须立即撤掉，否则会盖在 EPUB 正文上
      el.empty.hidden = true;
      var parts = [], chapters = [], byte = 0;
      parsed.chapters.forEach(function (c, i) {
        var full = c.title + '\n' + c.text;
        var encoded = Enc.encode(full);
        chapters.push({ title: c.title, start: byte, end: byte + encoded.length, href: c.href, index: i });
        byte += encoded.length + 2;
        parts.push(full);
      });
      var blob = new Blob([Enc.encode(parts.join('\n\n'))], { type: 'text/plain' });
      var book = {
        file: blob, name: file.name || '未命名', size: Math.max(0, byte - 2),
        lastModified: file.lastModified || 0, encoding: 'utf-8', chapters: chapters,
        ruleName: 'EPUB 目录', cache: new Map(), pending: new Map(), generation: 0,
        epub: true, imageRefs: parsed.imageRefs, imageData: parsed.imageData
      };
      S.lazy = { book: book, index: 0, token: 0 };
      S.epubBook = book;
      S.epubMeta = {
        title: parsed.meta.title || file.name || '', author: parsed.meta.author || '',
        description: parsed.meta.description || '', cover: parsed.meta.cover || null
      };
      el.btnCover.hidden = !S.epubMeta;
      S.fileName = file.name || '未命名';
      S.bookId = 'book:' + S.fileName + ':' + bytes.length;
      S.edits = [];
      S.encoding = 'utf-8';
      el.selEncoding.value = 'utf-8';
      S.ratio = 0;
      var saved = store.position(S.bookId);
      var loc = saved ? LazyBook.locate(book, saved.ratio) : { index: 0, ratio: 0 };
      addBook({
        id: S.bookId, name: S.fileName, size: bytes.length, chars: parsed.text.length,
        lines: parsed.chapters.length, encoding: 'utf-8', format: 'epub', at: Date.now()
      });
      renderShelf();
      return loadLazyChapter(loc.index, loc.ratio).then(function () {
        if (token === S.openToken) toast('已打开 EPUB：' + (parsed.meta.title || S.fileName) + '（' + chapters.length + ' 章）');
      });
    }).catch(function (e) {
      if (token === S.openToken) toast('读取 EPUB 失败：' + (e && e.message || e));
    });
  }

  /** 当前章出现图片占位符时，按需解压对应图片并生成 blob URL。 */
  function loadEpubImages(ids, book) {
    var target = book || S.epubBook;
    if (!target || !target.imageData || !ids || !ids.length) return Promise.resolve();
    var todo = ids.filter(function (id) { return !S.epubImages[id]; });
    if (!todo.length) return Promise.resolve();
    return Promise.all(todo.map(function (id) {
      return target.imageData(id).then(function (data) {
        if (!data) return;
        var src = typeof URL !== 'undefined' && URL.createObjectURL
          ? URL.createObjectURL(new Blob([data.bytes], { type: data.mime || 'image/jpeg' })) : '';
        S.epubImages[id] = { src: src, bytes: data.bytes, mime: data.mime, path: data.path };
      }).catch(function () {});
    }));
  }

  /** 打开已解析好的文本（剪贴板等）：与 openBytes 共用书架与位置逻辑。 */
  function openParsedText(text, bytes, name, encoding, meta) {
    S.openToken++;
    S.lazy = null; S.stream = null; clearHtmlMode();
    S.epubMeta = meta ? {
      title: meta.title || name || '', author: meta.author || '',
      description: meta.description || '', cover: meta.cover || null
    } : null;
    el.btnCover.hidden = !S.epubMeta;
    S.fileName = name || '未命名';
    S.bookId = 'book:' + S.fileName + ':' + bytes.length;
    S.edits = [];
    S.doc = Doc.create(docOptions({ text: text, bytes: bytes, encoding: encoding || 'utf-8' }));
    S.encoding = encoding || 'utf-8';
    el.selEncoding.value = S.encoding;
    el.empty.hidden = true;
    var st = Doc.stats(S.doc);
    var pos = store.position(S.bookId);
    S.ratio = pos ? pos.ratio : 0;
    render(S.ratio, true);
    if (st.chars > 0) {
      addBook({
        id: S.bookId, name: S.fileName, size: bytes.length, chars: st.chars, lines: st.lines,
        encoding: S.doc.encoding, format: (meta ? 'epub' : 'txt'), at: Date.now()
      });
      if (bytes.length <= 3 * 1024 * 1024) store.saveBookContent(S.bookId, S.doc.text);
      renderShelf();
    }
    updateTocButton();
  }

  /** 当前 DOM 里的章节对应的查找命中（大文件模式按章过滤）。 */
  function visibleMatches() {
    if (!isLazy() || !S.find.matches.length) return S.find.matches;
    return S.find.matches.map(function (m, i) {
      return { index: m.index, length: m.length, chapter: m.chapter, globalIndex: i };
    }).filter(function (m) { return m.chapter === S.doc.lazy.index; });
  }

  /** 已识别的章节标题集合（大文件模式下 doc.chapters 的 title 同样可用）。 */
  function chapterTitleSet(doc) {
    var d = doc || S.doc, set = new Set();
    var list = (d && d.chapters) || [];
    list.forEach(function (c) {
      if (!c || !c.title) return;
      set.add(String(c.title).replace(/^[\s\u3000]+|[\s\u3000]+$/g, ''));
    });
    if (d && d.lazy && d.lazy.title) {
      set.add(String(d.lazy.title).replace(/^[\s\u3000]+|[\s\u3000]+$/g, ''));
    }
    return set;
  }

  /**
   * 把正文追加到 frag。标题居中时只包一层 span，换行仍在 textContent 里，
   * 所以 Doc 的字符偏移、查找高亮和阅读比例都不会错位。
   */
  /** 追加纯文本；在换行符之后插入零高度块承载段间距，textContent 完全不变。 */
  function appendTextChunk(frag, text) {
    if (!text) return;
    if (!S.settings.paragraphSpacingPx) {
      frag.appendChild(document.createTextNode(text));
      return;
    }
    var pos = 0, nl = text.indexOf('\n');
    while (nl >= 0) {
      // 换行符本身仍是普通文本，排在它后面的空块只影响下一段的起始位置
      frag.appendChild(document.createTextNode(text.slice(pos, nl + 1)));
      var gap = document.createElement('div');
      gap.className = 'rb-para-gap';
      frag.appendChild(gap);
      pos = nl + 1;
      nl = text.indexOf('\n', pos);
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
  }

  function appendPlainDisplayText(frag, text, doc) {
    if (!S.settings.centerChapterTitles || !doc || !text) {
      appendTextChunk(frag, text);
      return;
    }
    var titles = chapterTitleSet(doc);
    if (!titles.size) { appendTextChunk(frag, text); return; }
    var pos = 0, nl = text.indexOf('\n');
    while (nl >= 0) {
      var raw = text.slice(pos, nl + 1);
      var line = raw.slice(0, -1).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
      if (titles.has(line)) {
        var span = document.createElement('span');
        span.className = 'rb-chapter-title';
        span.textContent = raw;
        frag.appendChild(span);
      } else {
        appendTextChunk(frag, raw);
      }
      pos = nl + 1;
      nl = text.indexOf('\n', pos);
    }
    if (pos < text.length) {
      var tail = text.slice(pos).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
      if (titles.has(tail)) {
        var last = document.createElement('span');
        last.className = 'rb-chapter-title';
        last.textContent = text.slice(pos);
        frag.appendChild(last);
      } else {
        appendTextChunk(frag, text.slice(pos));
      }
    }
  }

  /** 图片/目录链接占位符 → <img>/<a>；其余正文仍按纯文本追加，字符偏移保持一致。 */
  function appendDisplayText(frag, text, doc) {
    doc = doc || S.doc;
    if (!S.epubBook || !Epub || !text ||
        (text.indexOf('\uE000') < 0 && text.indexOf('\uE002') < 0)) {
      appendPlainDisplayText(frag, text, doc);
      return;
    }
    var re = /\uE000[\uE110-\uE119]+\uE001|\uE002[\uE120-\uE129]+\uE003/g, pos = 0, m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > pos) appendPlainDisplayText(frag, text.slice(pos, m.index), doc);
      if (m[0].charCodeAt(0) === 0xE002) {
        // 目录链接：占位符后面的整行文字作为可点击标签
        var idx = Epub.linkIndex(m[0]);
        var nl = text.indexOf('\n', re.lastIndex);
        var end = nl < 0 ? text.length : nl;
        var a = document.createElement('a');
        a.className = 'rb-toc-link';
        a.href = '#';
        a.setAttribute('data-chapter', String(idx));
        a.textContent = text.slice(re.lastIndex, end);
        frag.appendChild(a);
        re.lastIndex = end;
        pos = end;
      } else {
        var ids = Epub.imageIds(m[0]);
        var img = ids.length && S.epubImages[ids[0]];
        if (img && img.src) {
          var node = document.createElement('img');
          node.className = 'rb-inline-image';
          node.src = img.src;
          node.alt = '插图';
          frag.appendChild(node);
        }
        pos = re.lastIndex;
      }
    }
    if (pos < text.length) appendPlainDisplayText(frag, text.slice(pos), doc);
  }

  /** 把文本写进指定容器：流式模式下只重写当前章节点，不动相邻章节。 */
  function fillDisplay(target, text, doc, marks) {
    var frag = document.createDocumentFragment(), pos = 0;
    if (marks && marks.length && text.length < 1500000) {
      marks.forEach(function (m, i) {
        if (m.index < pos) return;
        if (m.index > pos) appendDisplayText(frag, text.slice(pos, m.index), doc);
        var mark = document.createElement('mark');
        mark.textContent = text.slice(m.index, m.index + (m.length || 1));
        if ((m.globalIndex == null ? i : m.globalIndex) === S.find.idx) mark.className = 'current';
        frag.appendChild(mark);
        pos = m.index + (m.length || 1);
      });
      if (pos < text.length) appendDisplayText(frag, text.slice(pos), doc);
    } else {
      appendDisplayText(frag, text, doc);
    }
    target.textContent = '';
    target.appendChild(frag);
  }

  function render(ratio, jump) {
    if (!S.doc) return;
    // 正文一旦可渲染，首页引导层就不能再显示（任何格式都适用）
    el.empty.hidden = true;
    if (isHtml()) { updateStatus(); return; }
    el.htmlView.hidden = true;
    el.paper.hidden = false;
    fillDisplay(displayTarget(), S.doc.text, S.doc, visibleMatches());
    layoutPages();
    if (jump) requestAnimationFrame(function () { scrollToRatio(ratio); updateStatus(); });
    updateStatus();
  }

  function renderWithMarks(list) {
    if (isHtml()) return;
    fillDisplay(displayTarget(), S.doc.text, S.doc, list || visibleMatches());
  }

  /* ================= 分页几何（页模式 / 双页模式） =================
   * 这两个模式用 CSS 多栏排版：翻页必须落在「整列」上，否则会露出半列、
   * 甚至把字切在列边界上。列宽与列间距都由这里算出来并写进 inline style，
   * 于是步长 step = per × (cw + gap) 与浏览器实际布局严格一致。
   * 千万不能用 clientWidth 近似当步长：它和真实列距差 (gap − 2×padX)，
   * 每翻一页就偏一点，翻两三页就明显错位（这是旧实现的 bug 根因）。
   */
  var PAGE = { padX: 34, gap: 60, minColumn: 240 };

  function pagesPerView() {
    if (S.settings.viewMode !== 'double') return 1;
    return el.reader.clientWidth >= 760 ? 2 : 1;   // 窄窗口下双页退化为单页
  }

  function pageMetrics() {
    var w = el.reader.clientWidth || 1;
    var per = pagesPerView();
    var gap = PAGE.gap;
    var contentW = Math.max(PAGE.minColumn * per, w - PAGE.padX * 2);
    var cw = Math.max(PAGE.minColumn, (contentW - (per - 1) * gap) / per);
    var step = per * (cw + gap);
    var scrollW = el.reader.scrollWidth;
    // multicol 里 scrollWidth = padX + 列数×(cw+gap) − gap，反解列数
    var cols = Math.max(1, Math.round((scrollW - PAGE.padX + gap) / (cw + gap)));
    var pages = Math.max(1, Math.ceil(cols / per));
    var maxScroll = Math.max(0, scrollW - w);
    return { w: w, per: per, cw: cw, gap: gap, step: step, cols: cols, pages: pages, maxScroll: maxScroll };
  }

  function layoutPages() {
    var mode = S.settings.viewMode;
    if (mode === 'scroll') {
      el.paper.style.columnWidth = '';
      el.paper.style.columnGap = '';
      return;
    }
    var m = pageMetrics();
    el.paper.style.columnGap = PAGE.gap + 'px';
    el.paper.style.columnWidth = m.cw + 'px';
    // 列宽变了以后重新对齐到整页（字号/主题/窗口变化都会改变列数）
    requestAnimationFrame(function () {
      if (isPaged()) goToPage(S.pageIndex || 0, false);
    });
  }

  /* ==================================================================== 位置 */
  function isPaged() { return S.settings.viewMode !== 'scroll'; }

  function currentPage() {
    var m = pageMetrics();
    if (!m.step) return 0;
    return Math.max(0, Math.min(m.pages - 1, Math.round(el.reader.scrollLeft / m.step)));
  }

  function ratioOfPage(k, m) {
    m = m || pageMetrics();
    return m.pages > 1 ? Math.max(0, Math.min(1, k / (m.pages - 1))) : 0;
  }

  /** 翻到第 k 页（整页对齐）；返回实际页号。 */
  function goToPage(k, smooth) {
    var m = pageMetrics();
    k = Math.max(0, Math.min(m.pages - 1, k | 0));
    var left = Math.min(m.maxScroll, k * m.step);
    if (smooth && el.reader.scrollTo) el.reader.scrollTo({ left: left, behavior: 'smooth' });
    else el.reader.scrollLeft = left;
    S.pageIndex = k;
    S.ratio = ratioOfPage(k, m);
    updateStatus();
    return k;
  }

  function currentRatio() {
    if (!S.doc) return 0;
    if (isPaged()) return ratioOfPage(currentPage());
    if (isStreaming()) return sectionRatio(S.lazy.index);
    var maxY = el.reader.scrollHeight - el.reader.clientHeight;
    return maxY > 0 ? Math.min(1, el.reader.scrollTop / maxY) : 0;
  }

  function scrollToRatio(r) {
    r = Math.max(0, Math.min(1, r || 0));
    if (isPaged()) {
      var m = pageMetrics();
      goToPage(m.pages > 1 ? Math.round(r * (m.pages - 1)) : 0, false);
      return;
    }
    if (isStreaming()) {
      var sec = streamSection(S.lazy.index);
      if (sec) {
        var usable = Math.max(1, sec.el.offsetHeight - el.reader.clientHeight);
        el.reader.scrollTop = sec.el.offsetTop + usable * r;
        S.ratio = r;
        return;
      }
    }
    var maxY = el.reader.scrollHeight - el.reader.clientHeight;
    el.reader.scrollTop = maxY * r;
    S.ratio = r;
  }

  /** 页模式下按整页翻；滚动模式按像素走。 */
  function flipPages(n, smooth) {
    if (!isPaged()) {
      var maxY = el.reader.scrollHeight - el.reader.clientHeight;
      var next = el.reader.scrollTop + n * el.reader.clientHeight * 0.92;
      // 流式窗口里相邻章节已在 DOM 中，直接滚过去即可，不做整章替换
      if (!isStreaming() && isLazy() && !S.lazy.loading) {
        if (n > 0 && el.reader.scrollTop >= maxY - 2) { loadLazyChapter(S.lazy.index + 1, 0); return; }
        if (n < 0 && el.reader.scrollTop <= 2) { loadLazyChapter(S.lazy.index - 1, 1); return; }
      }
      el.reader.scrollTop = Math.max(0, next);
      onScroll();
      return;
    }
    var target = currentPage() + n;
    var m = pageMetrics();
    if (isLazy() && !S.lazy.loading) {
      if (target >= m.pages) { loadLazyChapter(S.lazy.index + 1, 0); return; }
      if (target < 0) { loadLazyChapter(S.lazy.index - 1, 1); return; }
    }
    goToPage(target, smooth !== false);
    if (target >= m.pages && !isLazy()) { stopAuto(); toast('已到末尾'); }
    if (target <= 0 && n < 0) { /* 到开头 */ }
  }

  function scrollByPixels(dy, smooth) {
    if (isHtml()) {
      var win = el.htmlView.contentWindow;
      if (win) win.scrollBy(0, dy);
      return;
    }
    if (isPaged()) {
      flipPages(dy > 0 ? 1 : -1, smooth);
      return;
    }
    el.reader.scrollTop = Math.max(0, el.reader.scrollTop + dy);
    onScroll();
  }

  function lineHeightPx() {
    var cs = getComputedStyle(el.paper);
    var lh = parseFloat(cs.lineHeight);
    if (isNaN(lh)) lh = parseFloat(cs.fontSize) * 1.75;
    return lh;
  }

  /** 一行一行走：滚动模式按行高像素滚，页模式等价于翻一页。 */
  function lineStep(n) {
    if (isPaged()) { flipPages(n, false); return; }
    el.reader.scrollTop = Math.max(0, el.reader.scrollTop + n * lineHeightPx() * 1.2);
    onScroll();
  }

  function onScroll() {
    if (!S.doc) return;
    if (isStreaming()) {
      // 相邻章节常驻 DOM：滚动只切换当前章标记 + 补齐窗口，不搬运视线
      syncStreamActive();
      S.ratio = sectionRatio(S.lazy.index);
      var sp = { ratio: lazyGlobalRatio(), at: Date.now(), name: S.fileName,
        lazy: true, chapter: S.lazy.index, local: S.ratio };
      store.savePosition(S.bookId, sp);
      updateStatus();
      ensureAdjacentChapters();
      return;
    }
    var r = currentRatio();
    S.ratio = r;
    var pos = { ratio: lazyGlobalRatio(), at: Date.now(), name: S.fileName };
    if (isLazy()) { pos.lazy = true; pos.chapter = S.doc.lazy.index; pos.local = r; }
    store.savePosition(S.bookId, pos);
    updateStatus();
    // 滚到本章末尾自动进入下一章，滚到本章开头自动回到上一章（页模式由 flipPages 处理）
    if (isLazy() && !isPaged() && !S.lazy.loading &&
        Date.now() >= (S.lazy.autoFlipGuard || 0)) {
      var maxY = el.reader.scrollHeight - el.reader.clientHeight;
      if (S.lazy.index < S.lazy.book.chapters.length - 1 &&
          maxY > 0 && el.reader.scrollTop >= maxY - 2) {
        loadLazyChapter(S.lazy.index + 1, 0);
      } else if (S.lazy.index > 0 && el.reader.scrollTop <= 2) {
        // 回到上一章末尾，便于反向连读；保护期避免恢复位置时误跳
        loadLazyChapter(S.lazy.index - 1, 1);
      }
    }
  }

  /* ==================================================================== 状态栏 */
  function updateStatus() {
    if (!S.doc) {
      el.stFile.textContent = '未打开文件';
      el.stEncoding.textContent = '—';
      el.stLines.textContent = '—';
      el.stPos.textContent = '—';
      el.stSpeed.textContent = '速度 —';
      el.stReading.textContent = '—';
      return;
    }
    var st = Doc.stats(S.doc);
    var det = S.doc.detection;
    el.stFile.textContent = S.fileName;
    el.stEncoding.textContent = Enc.label(S.doc.encoding) +
      (det ? '（自动判断 ' + Math.round((det.confidence || 0) * 100) + '%）' : '');
    var pct = lazyGlobalRatio() * 100;
    var line = Doc.lineAtChar(S.doc, Doc.charAtRatio(S.doc, S.ratio)) + 1;
    if (isLazy()) {
      var book = S.lazy.book;
      el.stLines.textContent = book.chapters.length + ' 章 · ' + fmtSize(book.size) +
        ' · 当前章 ' + st.lines + ' 行';
      var ch = book.chapters[S.doc.lazy.index];
      var posText = pct.toFixed(1) + '% · 第 ' + (S.doc.lazy.index + 1) + ' 章' +
        (ch ? '（' + ch.title + '）' : '') + ' · 本章第 ' + line + ' 行';
    } else {
      el.stLines.textContent = st.lines + ' 行 · ' + st.chars + ' 字 · ' + fmtSize(st.bytes);
      var posText = pct.toFixed(1) + '% · 第 ' + line + ' 行';
    }
    if (isPaged()) {
      var pm = pageMetrics();
      posText = '第 ' + (currentPage() + 1) + ' / ' + pm.pages + ' 页 · ' + posText;
    }
    el.stPos.textContent = isHtml() ? 'HTML 原生渲染 · 滚动条浏览' : posText;
    el.stSpeed.textContent = S.auto.on ? ('自动滚屏 速度 ' + S.settings.autoSpeed) : ('速度 ' + S.settings.autoSpeed);
    el.stReading.textContent = '本次 ' + fmtDuration(S.session.ms);
    el.btnAuto.classList.toggle('on', S.auto.on);
  }

  /* ==================================================================== 自动滚屏 */
  function autoStep() {
    if (!S.auto.on) return;
    var speed = S.settings.autoSpeed || 3;
    var now = Date.now();
    var dt = Math.min(0.1, (now - S.auto.last) / 1000) || 0.016;
    S.auto.last = now;

    if (isPaged()) {
      // 页模式：整页定时翻，速度 1→9 对应 12s → 1.3s 一页（不用逐像素滚，
      // 否则会停在半列上，把字切在列边界）
      S.auto.acc += dt * 1000;
      var interval = 12000 / speed;
      if (S.auto.acc >= interval) {
        S.auto.acc = 0;
        var m = pageMetrics();
        if (currentPage() >= m.pages - 1) { stopAuto(); toast('已到末尾'); return; }
        flipPages(1, true);
      }
    } else {
      var pxPerSec = speed * speed * 3.2;    // 1→3.2, 9→259 px/s
      S.auto.acc += pxPerSec * dt;
      if (S.auto.acc >= 1) {
        var step = Math.floor(S.auto.acc);
        S.auto.acc -= step;
        if (el.reader.scrollTop + step >= el.reader.scrollHeight - el.reader.clientHeight) {
          stopAuto(); toast('已到末尾'); return;
        }
        el.reader.scrollTop += step;
        S.ratio = currentRatio();
        updateStatus();
      }
    }
    S.auto.raf = requestAnimationFrame(autoStep);
  }

  function startAuto() {
    if (!S.doc) { toast('先打开一本书'); return; }
    if (S.auto.on) return;
    S.auto.on = true;
    S.auto.last = Date.now();
    S.auto.acc = 0;
    S.auto.raf = requestAnimationFrame(autoStep);
    updateStatus();
  }

  function stopAuto() {
    if (!S.auto.on) return;
    S.auto.on = false;
    cancelAnimationFrame(S.auto.raf);
    S.auto.raf = 0;
    updateStatus();
  }

  function toggleAuto() { S.auto.on ? stopAuto() : startAuto(); }

  function setSpeed(n) {
    n = Math.max(1, Math.min(9, n | 0));
    S.settings.autoSpeed = n;
    store.saveSettings(S.settings);
    updateStatus();
    toast('自动滚屏速度 ' + n);
  }

  /* ==================================================================== 查找 */
  function resetFind() {
    S.find.token++;
    S.find.matches = [];
    S.find.idx = -1;
    S.find.activeChapter = -1;
    el.findCount.textContent = '—';
  }

  function runFind(query, fromStart) {
    if (!S.doc) { toast('先打开一本书'); return; }
    S.find.query = query;
    if (!query) {
      resetFind();
      render(S.ratio, false);
      return;
    }
    // 正文已按当前方向转换，查询词也要同步转换才能匹配到同一批字
    var needle = (S.zhMode !== 'off' && ZhConvert) ? ZhConvert.convert(query, S.zhMode) : query;
    var re = Search.build(needle, { wildcard: el.findWild.checked, caseSensitive: el.findCase.checked });
    if (!re) { toast('查找表达式无效'); return; }
    S.find.re = re;
    if (isLazy()) { runLazyFind(re, fromStart); return; }
    var res = Search.findAll(S.doc.text, re, 20000);
    resetFind();
    S.find.matches = res.matches;
    S.find.truncated = res.truncated;
    el.findCount.textContent = res.matches.length
      ? (res.matches.length + ' 处' + (res.truncated ? '（已达上限）' : ''))
      : '无结果';
    if (!res.matches.length) { render(S.ratio, false); return; }
    var charAt = Doc.charAtRatio(S.doc, S.ratio);
    S.find.idx = fromStart ? 0 : Search.nextIndex(res.matches, charAt - 1, true);
    gotoMatch(S.find.idx);
  }

  /** legado 式逐章搜索：每次只把一章正文交给正则，章间让出主线程，可取消。 */
  async function runLazyFind(re, fromStart) {
    var token = ++S.find.token;
    var book = S.lazy.book;
    var matches = [], truncated = false;
    S.find.matches = [];
    S.find.idx = -1;
    S.find.activeChapter = -1;
    el.findCount.textContent = '搜索中…';
    var currentBytes = lazyGlobalRatio() * book.size;
    for (var i = 0; i < book.chapters.length; i++) {
      var doc = await LazyBook.load(book, i, { docOptions: docOptions({ titleDetect: { enabled: false } }) });
      if (token !== S.find.token) return;
      var res = Search.findAll(doc.text, re, 20000 - matches.length);
      for (var k = 0; k < res.matches.length; k++) {
        matches.push({
          chapter: i, index: res.matches[k].index, length: res.matches[k].length,
          ratio: LazyBook.globalRatio(book, i, Doc.ratioAtChar(doc, res.matches[k].index))
        });
      }
      if (res.truncated || matches.length >= 20000) { truncated = true; break; }
      await new Promise(function (r) { setTimeout(r, 0); });
    }
    if (token !== S.find.token) return;
    S.find.matches = matches;
    S.find.truncated = truncated;
    el.findCount.textContent = matches.length
      ? (matches.length + ' 处' + (truncated ? '（已达上限）' : ''))
      : '无结果';
    if (!matches.length) { render(S.ratio, false); return; }
    if (fromStart) S.find.idx = 0;
    else {
      S.find.idx = 0;
      for (var j = 0; j < matches.length; j++) {
        if (matches[j].ratio < currentBytes / book.size) continue;
        S.find.idx = j; break;
      }
    }
    gotoMatch(S.find.idx);
  }

  function gotoMatch(i) {
    if (i < 0 || !S.find.matches.length) return;
    S.find.idx = i;
    var m = S.find.matches[i];
    var ratio = Doc.ratioAtChar(S.doc, m.index);
    if (isLazy()) {
      S.find.activeChapter = m.chapter;
      var task = (m.chapter === S.doc.lazy.index) ? Promise.resolve() : loadLazyChapter(m.chapter, 0);
      task.then(function () {
        if (!S.doc || !S.doc.lazy || S.doc.lazy.index !== m.chapter) return;
        renderWithMarks(visibleMatches());
        layoutPages();
        requestAnimationFrame(function () {
          scrollToRatio(Doc.ratioAtChar(S.doc, m.index));
          var cur = el.paper.querySelector('mark.current');
          if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'center', inline: 'center' });
          onScroll();
        });
      });
      el.findCount.textContent = (i + 1) + ' / ' + S.find.matches.length + (S.find.truncated ? '+' : '');
      return;
    }
    if (S.doc.text.length < 1500000) {
      renderWithMarks();
      layoutPages();
      requestAnimationFrame(function () {
        scrollToRatio(ratio);
        var cur = el.paper.querySelector('mark.current');
        if (cur && cur.scrollIntoView) {
          if (isPaged()) {
            var box = cur.getBoundingClientRect();
            var rbox = el.reader.getBoundingClientRect();
            if (box.left < rbox.left || box.right > rbox.right) cur.scrollIntoView({ inline: 'center', block: 'nearest' });
          } else {
            cur.scrollIntoView({ block: 'center' });
          }
        }
        onScroll();
      });
    } else {
      scrollToRatio(ratio);
    }
    el.findCount.textContent = (i + 1) + ' / ' + S.find.matches.length + (S.find.truncated ? '+' : '');
  }

  function findStep(dir) {
    if (!S.find.matches.length) { runFind(el.findInput.value, true); return; }
    var n = S.find.matches.length;
    S.find.idx = (S.find.idx + dir + n) % n;
    gotoMatch(S.find.idx);
  }

  function toggleFind(show) {
    var open = show == null ? el.findbar.hidden : show;
    if (open && isHtml()) { toast('HTML 模式请用浏览器自身查找（Ctrl+F）'); return; }
    el.findbar.hidden = !open;
    S.find.open = !!open;
    if (open) { el.findInput.focus(); el.findInput.select(); }
  }

  /* ==================================================================== 书架 */
  function renderShelf() {
    var list = store.library();
    var filter = (el.shelfFilter.value || '').toLowerCase();
    var show = list.filter(function (b) { return !filter || b.name.toLowerCase().indexOf(filter) >= 0; });
    el.shelfList.innerHTML = show.length ? show.map(function (b) {
      var pos = store.position(b.id);
      var pct = pos && pos.ratio ? (pos.ratio * 100).toFixed(1) + '%' : '未读';
      return '<li data-id="' + escapeHtml(b.id) + '"' + (b.id === S.bookId ? ' class="active"' : '') + '>' +
        '<div class="bk-name" title="' + escapeHtml(b.name) + '">' + escapeHtml(b.name) + '</div>' +
        '<div class="bk-meta"><span>' + pct + '</span><span>' + (b.lines || 0) + ' 行</span>' +
        '<span>' + fmtSize(b.size || 0) + '</span>' +
        '<button class="icon bk-del" data-del="' + escapeHtml(b.id) + '" title="从书架移除">×</button></div>' +
        '</li>';
    }).join('') : '<li class="muted small" style="padding:12px">书架是空的：打开的文件会自动记账。</li>';
    el.shelfMeta.textContent = list.length + ' 本 · 本地保存';
  }

  function openBook(id) {
    clearHtmlMode();
    var meta = store.library().filter(function (b) { return b.id === id; })[0];
    S.ratio = (store.position(id) || {}).ratio || 0;
    S.edits = [];
    S.bookId = id;
    S.fileName = (meta && meta.name) || '未命名';
    if (hasNativeSource()) {
      if (meta && meta.path) { openFromSource(meta, id); return; }
      relinkBook(id, meta || {});
      return;
    }
    var content = store.bookContent(id);
    if (!content) {
      toast('这本书没有缓存正文，也没有原文件路径；请重新打开文件');
      return;
    }
    S.doc = Doc.create(docOptions({ text: content, encoding: (meta && meta.encoding) || 'utf-8' }));
    el.empty.hidden = true;
    el.selEncoding.value = S.encoding = S.doc.encoding;
    render(S.ratio, true);
    renderShelf();
  }

  function toggleShelf(show) {
    var open = show == null ? el.shelf.hidden : show;
    el.shelf.hidden = !open;
    if (open) renderShelf();
  }

  /* ==================================================================== 对话框 */
  function openModal(title, bodyHtml, footHtml, onMount) {
    el.modalTitle.textContent = title;
    el.modalBody.innerHTML = bodyHtml;
    el.modalFoot.innerHTML = footHtml || '<button class="btn" data-close="1">关闭</button>';
    el.modalRoot.hidden = false;
    if (onMount) onMount(el.modalBody, el.modalFoot);
  }

  function closeModal() { el.modalRoot.hidden = true; }

  el.modalRoot.addEventListener('click', function (e) {
    if (e.target.getAttribute('data-close')) closeModal();
  });

  function dialogSettings() {
    var s = S.settings;
    var html = '' +
      '<div class="grid2">' +
      '  <div>' +
      '    <h3>版式</h3>' +
      '    <label class="row"><span>行高倍数</span><input id="setLineHeight" type="number" step="0.05" min="1" max="3" value="' + s.lineHeight + '"></label>' +
      '    <label class="row"><span>行间距 (px)</span><input id="setLineSpacingPx" type="number" step="0.5" min="-40" max="40" value="' + (s.lineSpacingPx || 0) + '"></label>' +
      '    <label class="row"><span>段间距 (px)</span><input id="setParagraphSpacingPx" type="number" step="0.5" min="-40" max="40" value="' + (s.paragraphSpacingPx || 0) + '"></label>' +
      '    <p class="hint">行间距 / 段间距可为负数，表示压缩行距或段距。</p>' +
      '    <label class="row"><span>字间距 (px)</span><input id="setLetter" type="number" step="0.5" min="0" max="8" value="' + s.letterSpacing + '"></label>' +
      '    <label class="row"><span>左右边距</span><input id="setMargin" type="number" step="1" min="0" max="30" value="' + (s.marginX || 0) + '"></label>' +
      '    <label class="row"><span>水线</span><input id="setRule" type="checkbox"' + (s.lineSpacingRule ? ' checked' : '') + '></label>' +
      '  </div>' +
      '  <div>' +
      '    <h3>阅读时间</h3>' +
      '    <label class="row"><span>休息提醒(分)</span><input id="setRest" type="number" min="1" max="240" value="' + s.restReminderMin + '"></label>' +
      '    <label class="row"><span>显示状态栏</span><input id="setStatus" type="checkbox"' + (s.showStatus ? ' checked' : '') + '></label>' +
      '    <label class="row"><span>默认编码</span><select id="setDefaultEnc">' +
      '<option value="utf-8">UTF-8</option><option value="auto">自动判断</option><option value="gb18030">GB18030</option>' +
      '<option value="big5">Big5</option><option value="utf-16le">UTF-16 LE</option><option value="utf-16be">UTF-16 BE</option>' +
      '</select></label>' +
      '  </div>' +
      '</div>' +
      '<h3>字体</h3>' +
      '<p class="hint">桌面版点「系统字体…」打开 Windows 原生对话框（字体 / 字形 / 字号）；浏览器版在下方列表选择并实时预览。留空则用阅读方案的字体，字号留空跟随方案档位。</p>' +
      '<div class="font-picker-main">' +
      '  <div>' +
      '    <label class="row"><span>筛选</span><input id="setFontFilter" type="text" placeholder="输入字体名"></label>' +
      '    <select id="setFontFace" size="8"></select>' +
      '  </div>' +
      '  <div>' +
      '    <div class="font-preview"><div class="sample" id="setFontPreview">中文阅读 ABC 123 字体预览</div><div class="meta" id="setFontPreviewMeta"></div></div>' +
      '    <label class="row"><span>字体名</span><input id="setFont" type="text" placeholder="留空则用方案字体" value="' + escapeHtml(s.fontOverride || '') + '"></label>' +
      '    <label class="row"><span>字号 (px)</span><input id="setFontSize" type="number" min="8" max="72" placeholder="' + currentFontPx() + '（跟随方案）" value="' + (s.fontSizePx || '') + '"></label>' +
      '    <label class="row"><span>粗体</span><input id="setFontBold" type="checkbox"' + (s.fontBold ? ' checked' : '') + '></label>' +
      '    <label class="row"><span>斜体</span><input id="setFontItalic" type="checkbox"' + (s.fontItalic ? ' checked' : '') + '></label>' +
      '  </div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;margin-top:6px">' +
      '  <button class="btn" id="btnSystemFont" type="button">系统字体…</button>' +
      '  <button class="btn" id="btnResetFont" type="button">跟随方案</button>' +
      '</div>' +
      '<h3>智能排版矫正</h3>' +
      '<label class="row"><span>启用智能排版矫正</span><input id="setTypoOn" type="checkbox"' + (s.typographyEnabled ? ' checked' : '') + '></label>' +
      '<p class="hint">智能排版正则规则。从上到下依次执行，可单独开启 / 关闭。矫正前的文本始终保留，改设置可无损重做；顶栏「矫正排版」为总开关。</p>' +
      '<div class="typo-rule-box">' +
      '<div id="typoRuleList" class="typo-rule-list"></div>' +
      '<div class="typo-rule-box-foot">' +
      '  <button class="btn small" id="btnTypoAddRule" type="button">+ 添加替换规则</button>' +
      '  <button class="btn small" id="btnTypoResetRules" type="button">恢复默认规则</button>' +
      '</div>' +
      '</div>' +
      '<h3>智能标题识别</h3>' +
      '<p class="hint">从 legado 移植的 25 条标题正则与「移除重复标题」处理规则。"自动择优"逐条试匹配挑最合适的一条；"单套"只取当前规则集；"合并"汇总所有启用套。支持自定义正则、多套切换/合并，识别结果生成顶栏「目录」。</p>' +
      '<label class="row"><span>启用智能标题识别</span><input id="setSegOn" type="checkbox"' + (s.titleDetectEnabled ? ' checked' : '') + '></label>' +
      '<label class="row"><span>信任 TXT 排版（无缩进即标题）</span><input id="setNoIndentTitle" type="checkbox"' + (s.noIndentTitleEnabled ? ' checked' : '') + '></label>' +
      '<p class="hint">单独开关，不依赖上面的正则规则：正文段落以空格缩进，顶格（无缩进）的行会被识别为章节标题。适合排版规范的 TXT；只开这一条时完全按无缩进判定。</p>' +
      '<label class="row"><span>章节标题居中显示</span><input id="setCenterTitles" type="checkbox"' + (s.centerChapterTitles ? ' checked' : '') + '></label>' +
      '<label class="row"><span>规则模式</span><select id="setSegMode">' +
      '<option value="auto">自动择优（推荐）</option><option value="set">单套切换</option><option value="merge">合并所有启用套</option></select></label>' +
      '<label class="row"><span>当前规则集</span><select id="setSegActive"></select></label>' +
      '<div class="seg-rules">' +
      '<div class="seg-rules-head"><strong>当前规则集内的标题正则</strong>' +
      '<button class="btn small" id="btnSegAddRule" type="button">+ 添加规则</button></div>' +
      '<div id="segRuleList" class="seg-rule-list"></div>' +
      '</div>' +
      '<p class="hint">提示：JS 正则不支持变长后行断言，自定义规则请用 ^ 行首锚定；标题需独占一行。内置规则已做等价改写。</p>' +
      '<h3>阅读方案</h3>' +
      '<div class="theme-grid">' +
      S.themes.map(function (t, i) {
        return '<div class="theme-card' + (i === S.themeIndex ? ' active' : '') + '" data-theme="' + i + '">' +
          '<div class="swatch" style="background:' + t.background + ';color:' + t.text + '">Aa 汉</div>' +
          '<div>' + escapeHtml(t.name) + (t.source === 'readbook' ? ' <span class="muted">原版</span>' : '') + '</div>' +
          '</div>';
      }).join('') +
      '</div>' +
      '<div id="customThemeBox" style="display:none">' +
      '<h4>自定义阅读颜色方案</h4>' +
      '<p class="hint">选中「自定义」卡片后可在此调整颜色与字体，设置以 ini 文件保存（下方可导出 / 导入）。</p>' +
      '<label class="row"><span>文字色</span><input id="setCustomText" type="color" value="#2b2b2b"></label>' +
      '<label class="row"><span>背景色</span><input id="setCustomBg" type="color" value="#f6f1e7"></label>' +
      '<label class="row"><span>水线色</span><input id="setCustomRule" type="color" value="#d9d0bd"></label>' +
      '<label class="row"><span>字体名</span><input id="setCustomFont" type="text" placeholder="宋体"></label>' +
      '</div>' +
      '<h3>与原版配置互通</h3>' +
      '<p class="hint">可从旧 ReadBook 目录导入 <code>ReadBook.ini</code>（外观方案 + 阅读参数）与 <code>Favorites.ini</code>（历史文件 + 阅读位置）。自定义配色以 <code>[CustomTheme]</code> 段的 ini 文件保留。</p>' +
      '<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">' +
      '  <button class="btn" id="btnImportRbIni">导入 ReadBook.ini</button>' +
      '  <button class="btn" id="btnImportFav">导入 Favorites.ini</button>' +
      '  <button class="btn" id="btnExportTheme">导出当前方案（Project 串）</button>' +
      '  <button class="btn" id="btnExportThemeIni">导出自定义方案 ini</button>' +
      '  <button class="btn" id="btnImportThemeIni">导入自定义方案 ini</button>' +
      '</div>';

    openModal('设置', html, '<button class="btn" data-close="1">取消</button><button class="btn primary" id="btnSaveSettings">保存</button>', function (body, foot) {
      body.querySelector('#setDefaultEnc').value = s.defaultEncoding || 'utf-8';

      /* ---------- 智能分段规则集编辑 ---------- */
      var sets = (s.segmentRuleSets && s.segmentRuleSets.length) ? s.segmentRuleSets : Chapters.DEFAULT_RULESETS;
      var activeSel = body.querySelector('#setSegActive');
      body.querySelector('#setSegMode').value = s.segmentMode || 'auto';
      activeSel.innerHTML = sets.map(function (set) {
        return '<option value="' + escapeHtml(set.id) + '">' + escapeHtml(set.name) +
          '（' + (set.rules || []).length + ' 条）</option>';
      }).join('');
      activeSel.value = s.segmentActiveSet || sets[0].id;
      var draftSets = JSON.parse(JSON.stringify(sets));

      function currentSet() {
        return draftSets.filter(function (x) { return x.id === activeSel.value; })[0] || draftSets[0];
      }
      function renderRules() {
        var box = body.querySelector('#segRuleList');
        var rules = (currentSet() && currentSet().rules) || [];
        box.innerHTML = rules.length ? rules.map(function (r, i) {
          return '<div class="seg-rule" data-i="' + i + '">' +
            '<input class="seg-chk" type="checkbox" title="启用"' + (r.enable !== false ? ' checked' : '') + '>' +
            '<input class="seg-name" type="text" placeholder="规则名" value="' + escapeHtml(r.name || '') + '">' +
            '<input class="seg-pattern" type="text" placeholder="正则表达式" value="' + escapeHtml(r.pattern || '') + '">' +
            '<input class="seg-group" type="number" min="0" max="9" title="捕获组" value="' + (r.group || 0) + '">' +
            '<button class="icon seg-del" title="删除">×</button></div>';
        }).join('') : '<p class="hint muted">当前规则集没有自定义规则（内置集使用 legado 默认规则）。</p>';
        box.querySelectorAll('.seg-del').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var i = Number(btn.parentNode.getAttribute('data-i'));
            currentSet().rules.splice(i, 1); renderRules();
          });
        });
      }
      renderRules();
      activeSel.addEventListener('change', renderRules);
      body.querySelector('#btnSegAddRule').addEventListener('click', function () {
        var set = currentSet();
        set.rules = set.rules || [];
        set.rules.push({ id: Date.now(), name: '自定义规则', pattern: '^第\\d+章', flags: 'gm', group: 0, enable: true });
        renderRules();
      });

      /* ---------- 智能排版矫正：统一有序规则链 ---------- */
      var draftTypoRules = JSON.parse(JSON.stringify(
        (s.typoRules && s.typoRules.length) ? s.typoRules : Typography.defaultRules(s)
      ));
      function ruleParams(r) {
        switch (r.kind || 'replace') {
          case 'indent':
            return '<select class="trule-value" title="段首空格">' +
              '<option value="1"' + (Number(r.value) === 1 ? ' selected' : '') + '>1 个空格</option>' +
              '<option value="2"' + (Number(r.value) !== 0 && Number(r.value) !== 1 ? ' selected' : '') + '>2 个空格</option>' +
              '<option value="0"' + (Number(r.value) === 0 ? ' selected' : '') + '>无空格</option></select>';
          case 'smartSegment':
            return '<label class="trule-tol-label">误差 <input class="trule-tol" type="number" min="0" max="20" value="' +
              (Number(r.tolerance) >= 0 ? Number(r.tolerance) : 6) + '"></label>';
          case 'blankBeforeTitle':
            return '<span class="trule-note muted">无参数 · 始终保留空行</span>';
          case 'trimLines': case 'dropPageNumber': case 'dropZeroWidth': case 'dropHtmlBlock':
          case 'unescapeQuotes': case 'colonQuote': case 'dropWordCount': case 'dropAuthor':
          case 'dropEmptyLines':
            return '<span class="trule-note muted">无参数 · legado 规则</span>';
          default:
            return '<div class="trule-regex">' +
              '<input class="trule-pattern" type="text" placeholder="正则查找" value="' + escapeHtml(r.pattern || '') + '">' +
              '<input class="trule-repl" type="text" placeholder="替换为" value="' + escapeHtml(r.replacement || '') + '">' +
              '<input class="trule-flags" type="text" title="标志" value="' + escapeHtml(r.flags || 'g') + '"></div>';
        }
      }
      function renderTypoRules() {
        var box = body.querySelector('#typoRuleList');
        box.innerHTML = draftTypoRules.map(function (r, i) {
          return '<div class="trule" data-i="' + i + '">' +
            '<input class="trule-chk" type="checkbox" title="启用"' + (r.enabled !== false ? ' checked' : '') + '>' +
            '<input class="trule-name" type="text" title="规则名" value="' + escapeHtml(r.name || '') + '">' +
            '<div class="trule-params">' + ruleParams(r) + '</div>' +
            (r.builtin === false ? '<button class="icon trule-del" title="删除">×</button>' : '<span class="trule-lock muted" title="内置规则">内置</span>') +
            '</div>';
        }).join('');
        box.querySelectorAll('.trule-del').forEach(function (btn) {
          btn.addEventListener('click', function () {
            draftTypoRules.splice(Number(btn.parentNode.getAttribute('data-i')), 1);
            renderTypoRules();
          });
        });
      }
      renderTypoRules();
      body.querySelector('#btnTypoAddRule').addEventListener('click', function () {
        draftTypoRules.push({ id: 'custom-' + Date.now(), name: '自定义替换规则', kind: 'replace',
          pattern: '^　+', replacement: '', flags: 'gm', enabled: true, builtin: false });
        renderTypoRules();
      });
      body.querySelector('#btnTypoResetRules').addEventListener('click', function () {
        draftTypoRules = Typography.defaultRules({});
        renderTypoRules();
      });

      /* 设置面板内嵌字体选择器：列表 + 实时预览 + 原生系统字体对话框 */
      var fontFace = body.querySelector('#setFontFace'),
          fontFilter = body.querySelector('#setFontFilter'),
          fontName = body.querySelector('#setFont'),
          fontSize = body.querySelector('#setFontSize'),
          fontBold = body.querySelector('#setFontBold'),
          fontItalic = body.querySelector('#setFontItalic'),
          fontPreview = body.querySelector('#setFontPreview'),
          fontPreviewMeta = body.querySelector('#setFontPreviewMeta');
      function fillFontList(q) {
        var list = Fonts.filter(q), cur = fontName.value.trim();
        fontFace.innerHTML = list.map(function (f) {
          return '<option value="' + escapeHtml(f) + '"' + (f === cur ? ' selected' : '') + '>' +
            escapeHtml(f) + (Fonts.isAvailable(f) ? '' : '（未安装）') + '</option>';
        }).join('');
        if (!fontFace.value && fontFace.options.length) fontFace.selectedIndex = 0;
      }
      function updateFontPreview() {
        var name = fontName.value.trim() || fontFace.value || currentTheme().font || '宋体';
        fontPreview.style.fontFamily = Fonts.cssFamily(name) + ', serif';
        fontPreview.style.fontSize = (parseInt(fontSize.value, 10) || currentFontPx()) + 'px';
        fontPreview.style.fontWeight = fontBold.checked ? '700' : '400';
        fontPreview.style.fontStyle = fontItalic.checked ? 'italic' : 'normal';
        fontPreviewMeta.textContent = name + ' · ' + fontPreview.style.fontSize +
          (fontBold.checked ? ' · 粗体' : '') + (fontItalic.checked ? ' · 斜体' : '');
      }
      fontFilter.addEventListener('input', function () { fillFontList(fontFilter.value); });
      fontFace.addEventListener('change', function () { fontName.value = fontFace.value; updateFontPreview(); });
      [fontName, fontSize, fontBold, fontItalic].forEach(function (node) {
        node.addEventListener('input', updateFontPreview);
        node.addEventListener('change', updateFontPreview);
      });
      body.querySelector('#btnResetFont').addEventListener('click', function () {
        fontName.value = ''; fontSize.value = '';
        fontBold.checked = false; fontItalic.checked = false;
        fillFontList(''); updateFontPreview();
      });
      body.querySelector('#btnSystemFont').addEventListener('click', function () {
        if (!Native || !Native.isNative()) { toast('浏览器版请从左侧列表选择字体'); return; }
        Native.chooseFont({
          face: fontName.value.trim() || currentTheme().font || '宋体',
          point: Fonts.pxToPoint(parseInt(fontSize.value, 10) || currentFontPx(), 96),
          bold: fontBold.checked, italic: fontItalic.checked
        }).then(function (r) {
          if (!r) return;
          fontName.value = r.face; fontSize.value = String(r.sizePx);
          fontBold.checked = !!r.bold; fontItalic.checked = !!r.italic;
          fillFontList(''); updateFontPreview();
        });
      });
      fillFontList('');
      updateFontPreview();

      /* ---------- 自定义阅读颜色方案（ini） ---------- */
      var customTheme = Theme.customFromIni(s.customThemeIni);
      var customBox = body.querySelector('#customThemeBox');
      function fillCustom() {
        body.querySelector('#setCustomText').value = customTheme.text;
        body.querySelector('#setCustomBg').value = customTheme.background;
        body.querySelector('#setCustomRule').value = customTheme.rule;
        body.querySelector('#setCustomFont').value = customTheme.font || '';
      }
      function syncCustomBox() {
        var on = currentTheme() && currentTheme().id === 'custom';
        customBox.style.display = on ? '' : 'none';
      }
      fillCustom();
      syncCustomBox();
      function updateCustomFromInputs() {
        customTheme = Theme.makeCustom({
          text: body.querySelector('#setCustomText').value,
          background: body.querySelector('#setCustomBg').value,
          rule: body.querySelector('#setCustomRule').value,
          font: body.querySelector('#setCustomFont').value.trim(),
          sizes: customTheme.levels.map(function (l) { return l.size; })
        });
        var card = body.querySelector('[data-theme="' + (S.themes.length - 1) + '"]');
        if (card) {
          card.querySelector('.swatch').style.background = customTheme.background;
          card.querySelector('.swatch').style.color = customTheme.text;
        }
        applyTheme();
      }
      ['#setCustomText', '#setCustomBg', '#setCustomRule', '#setCustomFont'].forEach(function (sel) {
        body.querySelector(sel).addEventListener('change', updateCustomFromInputs);
        body.querySelector(sel).addEventListener('input', updateCustomFromInputs);
      });
      body.querySelectorAll('[data-theme]').forEach(function (card) {
        card.addEventListener('click', function () {
          S.themeIndex = Number(card.dataset.theme);
          applyTheme();
          body.querySelectorAll('[data-theme]').forEach(function (c) { c.classList.remove('active'); });
          card.classList.add('active');
          syncCustomBox();
        });
      });
      body.querySelector('#btnExportThemeIni').addEventListener('click', function () {
        var ini = Theme.customToIni(Theme.customFromIni(s.customThemeIni));
        if (Native && Native.isNative()) {
          Native.saveFile({ name: 'theme.ini', encoding: 'utf-8', text: ini }).then(function (r) {
            toast(r && r.ok ? '已导出 theme.ini' : (r && r.error || '导出取消'));
          });
        } else {
          downloadBytes(new TextEncoder().encode(ini), 'theme.ini');
          toast('已导出 theme.ini');
        }
      });
      body.querySelector('#btnImportThemeIni').addEventListener('click', function () {
        el.importInput.onchange = function () {
          var f = el.importInput.files && el.importInput.files[0];
          if (!f) return;
          var r = new FileReader();
          r.onload = function () {
            var text = new TextDecoder('utf-8').decode(new Uint8Array(r.result));
            if (!/\[CustomTheme\]/i.test(text)) { toast('不是自定义方案 ini'); return; }
            customTheme = Theme.customFromIni(text);
            s.customThemeIni = Theme.customToIni(customTheme);
            buildThemes([customTheme]);
            fillCustom();
            S.themeIndex = S.themes.length - 1;
            applyTheme();
            toast('已导入自定义方案');
          };
          r.readAsArrayBuffer(f);
          el.importInput.value = '';
        };
        el.importInput.click();
      });
      body.querySelector('#btnImportRbIni').addEventListener('click', function () {
        importDialog('readbook');
      });
      body.querySelector('#btnImportFav').addEventListener('click', function () {
        importDialog('favorites');
      });
      body.querySelector('#btnExportTheme').addEventListener('click', function () {
        var str = Theme.serialize(currentTheme());
        openModal('当前方案的 Project 串',
          '<p class="hint">把下面这行写进旧版 <code>ReadBook.ini</code> 的 <code>[File]</code> 段（<code>Project0=</code> 等），即可在 1.5 里使用：</p>' +
          '<textarea readonly style="min-height:120px">' + escapeHtml(str) + '</textarea>');
      });
      foot.querySelector('#btnSaveSettings').addEventListener('click', function () {
        var g = function (id) { return body.querySelector('#' + id); };
        s.lineHeight = Math.max(1, Math.min(3, parseFloat(g('setLineHeight').value) || 1.75));
        s.lineSpacingPx = Math.max(-40, Math.min(40, parseFloat(g('setLineSpacingPx').value) || 0));
        s.paragraphSpacingPx = Math.max(-40, Math.min(40, parseFloat(g('setParagraphSpacingPx').value) || 0));
        s.letterSpacing = Math.max(0, Math.min(8, parseFloat(g('setLetter').value) || 0));
        s.marginX = Math.max(0, Math.min(30, parseFloat(g('setMargin').value) || 0));
        s.lineSpacingRule = g('setRule').checked;
        s.fontOverride = g('setFont').value.trim();
        var fsRaw = parseInt(g('setFontSize').value, 10);
        s.fontSizePx = !fsRaw ? 0 : Math.max(8, Math.min(72, fsRaw));
        s.fontBold = g('setFontBold').checked;
        s.fontItalic = g('setFontItalic').checked;
        s.restReminderMin = Math.max(1, parseInt(g('setRest').value, 10) || 45);
        s.showStatus = g('setStatus').checked;
        s.defaultEncoding = g('setDefaultEnc').value;
        S.encoding = s.defaultEncoding;
        el.selEncoding.value = S.encoding;
        s.typographyEnabled = g('setTypoOn').checked;
        /* 收集统一规则链：DOM 行顺序即执行顺序 */
        body.querySelectorAll('#typoRuleList .trule').forEach(function (row) {
          var i = Number(row.getAttribute('data-i'));
          var r = draftTypoRules[i];
          if (!r) return;
          r.enabled = row.querySelector('.trule-chk').checked;
          r.name = row.querySelector('.trule-name').value.trim() || r.name;
          var v = row.querySelector('.trule-value');
          if (v) r.value = Math.max(0, Math.min(2, parseInt(v.value, 10) || 0));
          var tol = row.querySelector('.trule-tol');
          if (tol) r.tolerance = Math.max(0, Math.min(20, parseInt(tol.value, 10) || 0));
          var p = row.querySelector('.trule-pattern');
          if (p) {
            r.pattern = p.value;
            r.replacement = row.querySelector('.trule-repl').value;
            r.flags = row.querySelector('.trule-flags').value.trim() || 'g';
          }
        });
        s.typoRules = draftTypoRules;
        /* 旧设置键同步一份，便于旧工具与导入导出继续读取 */
        function enabledRule(kind) {
          return s.typoRules.filter(function (r) { return r.kind === kind && r.enabled !== false; })[0];
        }
        var indentRule = enabledRule('indent'), pageRule = enabledRule('dropPageNumber');
        var replaceRule = enabledRule('replace'), segRule = enabledRule('smartSegment');
        s.typoIndent = indentRule ? indentRule.value : 0;
        s.typoDropNumericEnding = !!pageRule;
        s.typoRegex = replaceRule ? replaceRule.pattern : '';
        s.typoRegexReplace = replaceRule ? replaceRule.replacement : '';
        s.typoRegexFlags = replaceRule ? replaceRule.flags : 'g';
        s.typoRulesEnabled = s.typoRules.some(function (r) { return r.kind === 'replace' && r.enabled !== false; });
        s.smartSegmentEnabled = !!segRule;
        s.tolerance = segRule ? segRule.tolerance : s.tolerance;
        s.titleDetectEnabled = g('setSegOn').checked;
        s.noIndentTitleEnabled = g('setNoIndentTitle').checked;
        s.centerChapterTitles = g('setCenterTitles').checked;
        s.segmentMode = g('setSegMode').value;
        s.segmentActiveSet = g('setSegActive').value;
        // 从编辑器收集规则（内置集也允许修改，改动后整体存为用户规则集）
        body.querySelectorAll('#segRuleList .seg-rule').forEach(function (row) {
          var set = draftSets.filter(function (x) { return x.id === activeSel.value; })[0];
          var rules = set && set.rules;
          if (!rules) return;
          var i = Number(row.getAttribute('data-i'));
          if (!rules[i]) return;
          rules[i].enable = row.querySelector('.seg-chk').checked;
          rules[i].name = row.querySelector('.seg-name').value.trim();
          rules[i].pattern = row.querySelector('.seg-pattern').value;
          rules[i].group = Math.max(0, parseInt(row.querySelector('.seg-group').value, 10) || 0);
        });
        s.segmentRuleSets = draftSets;
        s.customThemeIni = Theme.customToIni(customTheme);
        if (Native && Native.isNative() && Native.writeConfigIni) {
          Native.writeConfigIni('theme.ini', s.customThemeIni);
        }
        el.btnTypo.classList.toggle('on', !!s.typographyEnabled);
        store.saveSettings(s);
        el.statusbar.style.display = s.showStatus ? '' : 'none';
        applyTheme();
        applySettingsToDoc();
        closeModal();
        toast('设置已保存');
      });
    });
  }

  function importDialog(kind) {
    var isRb = kind === 'readbook';
    openModal(isRb ? '导入 ReadBook.ini' : '导入 Favorites.ini',
      '<p class="hint">选择旧版 ReadBook 目录下的 <code>' + (isRb ? 'ReadBook.ini' : 'Favorites.ini') +
      '</code>，或把文件内容粘贴到下面（GBK 编码由浏览器按 UTF-8 处理，若出现乱码请选择文件导入）。</p>' +
      '<textarea id="importText" placeholder="（也可以直接粘贴 INI 内容）"></textarea>' +
      '<p class="hint">导入 ' + (isRb ? '会读取 DefaultSpeed / DelEnterSize / ProjectN 等键，并追加其中的外观方案。' : '会恢复历史文件列表与每本书的阅读位置（Address 为字节偏移，自动换算）。') + '</p>',
      '<button class="btn" data-close="1">取消</button><button class="btn" id="btnPickIni">选择文件…</button><button class="btn primary" id="btnDoImport">导入粘贴内容</button>',
      function (body, foot) {
        foot.querySelector('#btnPickIni').addEventListener('click', function () {
          el.importInput.onchange = function () {
            var f = el.importInput.files[0];
            if (!f) return;
            var r = new FileReader();
            r.onload = function () {
              var bytes = new Uint8Array(r.result);
              var dec = Enc.decode(bytes, 'auto');
              doImport(dec.text, kind);
            };
            r.readAsArrayBuffer(f);
            el.importInput.value = '';
          };
          el.importInput.click();
        });
        foot.querySelector('#btnDoImport').addEventListener('click', function () {
          doImport(body.querySelector('#importText').value, kind);
        });
      });
  }

  function doImport(text, kind) {
    if (!text.trim()) { toast('内容为空'); return; }
    if (kind === 'readbook') {
      var res = store.importReadBookIni(text);
      var extra = res.themes.map(function (t, i) { return Theme.parse(t.value, 'ini-' + t.index); }).filter(Boolean);
      buildThemes(extra);
      S.settings = ensureSegmentRules(store.settings());
      applyTheme();
      closeModal();
      toast('已导入 ' + extra.length + ' 套方案与阅读参数');
    } else {
      var fav = store.importFavoritesIni(text);
      var added = 0;
      fav.positions.forEach(function (p) {
        if (!p.path) return;
        var key = 'book:' + p.path.split(/[\\/]/).pop() + ':' + 0;
        store.savePosition(key, { ratio: 0, at: Date.now(), name: p.path, legacyAddress: p.address });
        added++;
      });
      closeModal();
      toast('已读取 ' + fav.recent.length + ' 条历史文件、' + added + ' 条阅读位置');
    }
  }

  function dialogStats() {
    var s = store.stats();
    var days = Object.keys(s.days || {}).sort().slice(-14);
    var rows = days.map(function (d) {
      var ms = s.days[d];
      var min = Math.round(ms / 60000);
      return '<tr><td>' + d + '</td><td>' + min + ' 分钟</td><td><div style="height:8px;border-radius:4px;background:var(--accent-soft)">' +
        '<div style="height:8px;border-radius:4px;background:var(--accent);width:' + Math.min(100, min / 120 * 100) + '%"></div></div></td></tr>';
    }).join('');
    var today = Math.round(((s.days || {})[todayKey()] || 0) / 60000);
    openModal('阅读统计',
      '<p>今天已读 <strong>' + today + ' 分钟</strong>，累计 <strong>' + fmtDuration(s.totalMs || 0) + '</strong>（原版由 ReadTime.4RB 插件记录，现代版改为本地统计）。</p>' +
      '<h3>最近 14 天</h3>' +
      '<table><thead><tr><th>日期</th><th>时长</th><th>进度</th></tr></thead><tbody>' + (rows || '<tr><td colspan="3" class="muted">还没有记录</td></tr>') + '</tbody></table>');
  }

  function dialogHelp() {
    var g = Keys.groups();
    var table = function (items) {
      return '<table><thead><tr><th style="width:9em">按键</th><th>功能</th><th style="width:6em">来源</th></tr></thead><tbody>' +
        items.map(function (i) {
          return '<tr><td><kbd>' + escapeHtml(i.combo) + '</kbd></td><td>' + escapeHtml(i.name) +
            (i.note ? '<div class="hint">' + escapeHtml(i.note) + '</div>' : '') + '</td><td class="muted">' +
            ({ help: '原版帮助', accel: '原版加速键', menu: '原版菜单', adapted: '现代补充' }[i.origin] || '') + '</td></tr>';
        }).join('') + '</tbody></table>';
    };
    var html = '<p class="hint">当前版本：<strong>ReadBook 现代版 v' + APP_VERSION + '</strong>。</p>' +
      '<p>本程序是对 1998–2003 年中文阅读器 <strong>ReadBook 1.5</strong>（作者余民）的现代化重写：' +
      '界面、数据与快捷键均来自对原程序的逆向还原（详见项目 <code>docs/</code> 目录）。</p>' +
      '<p class="hint">最大区别：原版依赖 Win32 GDI 绘制与 DirectX 全屏；现代版用浏览器排版，' +
      '并补上了原版没有的：编码手动切换、书架缓存、阅读统计可视化、方案导入导出。</p>' +
      '<p class="hint">工具栏末尾的「自动隐藏」复选框：勾选后鼠标离开窗口顶部 3 秒，' +
      '工具栏会自动收起；把鼠标移回窗口顶部即可唤回，类似 Windows 自动隐藏任务栏。</p>' +
      '<h3>贡献者</h3>' +
      '<ul>' +
      '<li>原始版本 / 逆向还原：ReadBook 现代版 · <a href="https://github.com/owo1000/readbook-modern" target="_blank" rel="noopener">github.com/owo1000/readbook-modern</a></li>' +
      '<li>本分支维护与功能扩展：mayloglog · <a href="https://github.com/mayloglog/readbook-modern" target="_blank" rel="noopener">github.com/mayloglog/readbook-modern</a></li>' +
      '</ul>';
    Object.keys(g).forEach(function (k) {
      html += '<h3>' + k + '</h3>' + table(g[k]);
    });
    openModal('帮助与快捷键（v' + APP_VERSION + '）', html);
  }

  /** EPUB 书籍信息：封面（如有）+ 书名 / 作者 / 简介。 */
  function dialogCover() {
    var m = S.epubMeta;
    if (!m) { toast('当前书籍没有书籍信息'); return; }
    var c = m.cover && m.cover.bytes ? m.cover : null;
    var url = c ? URL.createObjectURL(new Blob([c.bytes], { type: c.mime || 'image/jpeg' })) : '';
    var html = (url ? '<div class="cover-view"><img src="' + url + '" alt="' +
      escapeHtml(m.title || '封面') + '"></div>' : '') +
      '<h3>' + escapeHtml(m.title || '未命名') + '</h3>' +
      (m.author ? '<p class="hint">作者：' + escapeHtml(m.author) + '</p>' : '') +
      (m.description
        ? '<p class="hint" style="white-space:pre-wrap;line-height:1.6">' + escapeHtml(m.description) + '</p>'
        : '<p class="hint">暂无简介</p>');
    openModal('书籍信息', html, '<button class="btn" data-close="1">关闭</button>', function (_body, foot) {
      foot.querySelector('button').addEventListener('click', function () {
        if (url) setTimeout(function () { URL.revokeObjectURL(url); }, 100);
      });
    });
  }

  /** 章节目录：来自智能分段的字符偏移，点击直接按比例跳转。 */
  function dialogToc() {
    if (!S.doc || !S.doc.chapters || !S.doc.chapters.length) {
      toast('当前文档没有章节，请在设置里开启智能标题识别');
      return;
    }
    var list = S.doc.chapters;
    var html = '<p class="hint">共 ' + list.length + ' 章 · 规则：' +
      escapeHtml((S.doc.segmentation && S.doc.segmentation.ruleName) || '—') +
      '。点击跳转，滚动后按 Esc 或 × 关闭。</p>' +
      '<div class="toc-list">' + list.map(function (c, i) {
        return '<button class="toc-item' + (c.level > 1 ? ' toc-sub' : '') + '" data-i="' + i + '">' +
          '<span class="toc-no">' + (i + 1) + '</span>' +
          '<span class="toc-title">' + escapeHtml(c.title || ('第 ' + (i + 1) + ' 节')) + '</span>' +
          '<span class="toc-pct">' + (c.ratio * 100).toFixed(1) + '%</span></button>';
      }).join('') + '</div>';
    openModal('章节目录', html, '<button class="btn" data-close="1">关闭</button>', function (body) {
      body.querySelectorAll('.toc-item').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var c = list[Number(btn.getAttribute('data-i'))];
          if (!c) return;
          closeModal();
          gotoGlobalRatio(c.ratio);
        });
      });
    });
  }

  function dialogGoto() {
    openModal('跳到百分比',
      '<label class="row"><span>位置 (0-100)</span><input id="gotoVal" type="number" min="0" max="100" step="0.1" value="' + (lazyGlobalRatio() * 100).toFixed(1) + '"></label>',
      '<button class="btn" data-close="1">取消</button><button class="btn primary" id="btnGoto">跳转</button>',
      function (body, foot) {
        var input = body.querySelector('#gotoVal');
        input.focus(); input.select();
        foot.querySelector('#btnGoto').addEventListener('click', function () {
          var v = Math.max(0, Math.min(100, parseFloat(input.value) || 0)) / 100;
          gotoGlobalRatio(v);
          closeModal();
        });
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') foot.querySelector('#btnGoto').click(); });
      });
  }

  function dialogBookmarks() {
    var list = store.bookmarksOf(S.bookId);
    var html = '<h3>本书书签</h3>' + (list.length ? '<table><thead><tr><th>位置</th><th>描述</th><th>时间</th><th></th></tr></thead><tbody>' +
      list.map(function (m, i) {
        return '<tr><td>' + (m.ratio * 100).toFixed(1) + '%</td><td>' + escapeHtml(m.desc || '') + '</td>' +
          '<td class="muted">' + new Date(m.at).toLocaleString() + '</td>' +
          '<td><button class="btn small" data-jump="' + i + '">跳转</button> <button class="btn small" data-del="' + i + '">删除</button></td></tr>';
      }).join('') + '</tbody></table>' : '<p class="muted">还没有书签。按 Ctrl+Q 在当前页加一个。</p>');
    openModal('书签', html, '<button class="btn" data-close="1">关闭</button>', function (body) {
      body.querySelectorAll('[data-jump]').forEach(function (b) {
        b.addEventListener('click', function () {
          gotoGlobalRatio(store.bookmarksOf(S.bookId)[Number(b.dataset.jump)].ratio);
          closeModal();
        });
      });
      body.querySelectorAll('[data-del]').forEach(function (b) {
        b.addEventListener('click', function () {
          store.removeBookmark(S.bookId, Number(b.dataset.del));
          dialogBookmarks();
        });
      });
    });
  }

  function addBookmark() {
    if (!S.doc) { toast('先打开一本书'); return; }
    var desc = Doc.contextOf(S.doc, Doc.lineAtChar(S.doc, Doc.charAtRatio(S.doc, S.ratio)), 24);
    openModal('增加书签',
      '<label class="row"><span>位置</span><input type="text" value="' + (lazyGlobalRatio() * 100).toFixed(1) + '%" disabled></label>' +
      '<label class="row"><span>描述</span><input id="bmDesc" type="text" value="' + escapeHtml(desc) + '"></label>',
      '<button class="btn" data-close="1">取消</button><button class="btn primary" id="btnBm">增加书签</button>',
      function (body, foot) {
        var input = body.querySelector('#bmDesc');
        input.focus(); input.select();
        foot.querySelector('#btnBm').addEventListener('click', function () {
          store.addBookmark(S.bookId, { ratio: lazyGlobalRatio(), desc: input.value.trim() || desc, at: Date.now() });
          closeModal();
          toast('已加书签');
        });
      });
  }

  /* ============================================================ 选中文字即时改字 */
  var quickEditInfo = null;

  function selectionInfo() {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !S.doc) return null;
    var range = sel.getRangeAt(0);
    if (!el.paper.contains(range.commonAncestorContainer)) return null;
    var from = String(sel).slice(0, 16000);
    if (!from) return null;
    var pre = range.cloneRange();
    pre.selectNodeContents(el.paper);
    pre.setEnd(range.startContainer, range.startOffset);
    var offset = pre.toString().length;
    // 记录这是正文中第几次出现，重排版后仍能改到同一处
    var nth = 0, pos = S.doc.text.indexOf(from);
    while (pos >= 0 && pos < offset) { nth++; pos = S.doc.text.indexOf(from, pos + 1); }
    return { from: from, nth: nth, rect: range.getBoundingClientRect() };
  }

  function showQuickEdit() {
    var info = selectionInfo();
    if (!info) { el.quickEdit.hidden = true; return; }
    quickEditInfo = info;
    el.quickEdit.querySelector('textarea').value = info.from;
    el.quickEdit.hidden = false;
    var r = info.rect, w = el.quickEdit.offsetWidth || 320, h = el.quickEdit.offsetHeight || 150;
    var left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    var top = r.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
    el.quickEdit.style.left = left + 'px';
    el.quickEdit.style.top = top + 'px';
  }

  function applyEdit(from, to, nth) {
    if (!from) { toast('没有可替换的文字'); return; }
    S.edits.push({ from: from, to: to || '', nth: nth || 0 });
    rebuildFromSource(S.ratio);
    el.quickEdit.hidden = true;
    if (window.getSelection()) window.getSelection().removeAllRanges();
    toast('已修改（重排版后仍保留）');
  }

  function localEdit() {
    if (!S.doc) return;
    var sel = window.getSelection();
    var selected = sel ? String(sel).slice(0, 16000) : '';
    openModal('局部编辑',
      '<p class="hint">选中文字后直接浮出编辑框；也可在这里按「原文 → 替换」精确改字。修改会随重排版一起保留。</p>' +
      '<label class="row"><span>查找</span><input id="edFrom" type="text" value="' + escapeHtml(selected.slice(0, 120)) + '"></label>' +
      '<label class="row"><span>替换为</span><textarea id="edTo">' + escapeHtml(selected) + '</textarea></label>',
      '<button class="btn" data-close="1">取消</button><button class="btn primary" id="btnEdit">替换</button>',
      function (body, foot) {
        foot.querySelector('#btnEdit').addEventListener('click', function () {
          var from = body.querySelector('#edFrom').value;
          var to = body.querySelector('#edTo').value;
          if (!from) { toast('查找内容为空'); return; }
          if (S.doc.text.indexOf(from) < 0) { toast('没找到这段文字'); return; }
          applyEdit(from, to, 0);
          closeModal();
        });
      });
  }

  /* ============================================================ 字体选择 */
  function currentFontPx() {
    var vars = Theme.cssVars(currentTheme(), S.settings.sizeIndex, S.settings);
    return parseInt(String(vars['--rb-font-size'] || '19px'), 10) || 19;
  }
  function applyFontSettings(face, sizePx, bold, italic) {
    S.settings.fontOverride = face || '';
    var px = Math.round(Number(sizePx) || 0);
    S.settings.fontSizePx = px >= 8 && px <= 72 ? px : 0;
    S.settings.fontBold = !!bold;
    S.settings.fontItalic = !!italic;
    store.saveSettings(S.settings);
    applyTheme();
  }
  function dialogFont() {
    if (Native && Native.isNative()) {
      Native.chooseFont({
        face: S.settings.fontOverride || currentTheme().font || '宋体',
        point: Fonts.pxToPoint(S.settings.fontSizePx || currentFontPx(), 96),
        bold: S.settings.fontBold,
        italic: S.settings.fontItalic
      }).then(function (r) {
        if (!r) return;
        applyFontSettings(r.face, r.sizePx, r.bold, r.italic);
        toast('字体已设为 ' + r.face);
      });
      return;
    }
    var initial = S.settings.fontOverride || currentTheme().font || '宋体';
    var px = S.settings.fontSizePx || currentFontPx();
    var html = '<p class="hint">浏览器版是带实时预览的字体列表；桌面 exe 会打开 Windows 原生字体对话框（字体/字形/字号）。</p>' +
      '<label class="row"><span>筛选</span><input id="fontFilter" type="text" placeholder="输入字体名"></label>' +
      '<label class="row"><span>字体</span><select id="fontFace" size="8" style="min-width:220px;height:170px"></select></label>' +
      '<label class="row"><span>字号</span><input id="fontSize" type="number" min="8" max="72" value="' + px + '"></label>' +
      '<label class="row"><span>粗体</span><input id="fontBold" type="checkbox"' + (S.settings.fontBold ? ' checked' : '') + '></label>' +
      '<label class="row"><span>斜体</span><input id="fontItalic" type="checkbox"' + (S.settings.fontItalic ? ' checked' : '') + '></label>' +
      '<div id="fontPreview" style="border:1px solid var(--chrome-border);border-radius:8px;padding:14px;margin-top:8px">中文阅读 ABC 123 字体预览</div>';
    openModal('选择字体', html,
      '<button class="btn" data-close="1">取消</button><button class="btn primary" id="btnFontOk">应用</button>',
      function (body, foot) {
        var face = body.querySelector('#fontFace'), filter = body.querySelector('#fontFilter'),
            size = body.querySelector('#fontSize'), bold = body.querySelector('#fontBold'),
            italic = body.querySelector('#fontItalic'), preview = body.querySelector('#fontPreview');
        function fill(q) {
          var list = Fonts.filter(q);
          face.innerHTML = list.map(function (f) {
            return '<option value="' + escapeHtml(f) + '"' + (f === initial ? ' selected' : '') + '>' +
              escapeHtml(f) + (Fonts.isAvailable(f) ? '' : '（未安装）') + '</option>';
          }).join('');
          if (!face.value && face.options.length) face.selectedIndex = 0;
          update();
        }
        function update() {
          preview.style.fontFamily = Fonts.cssFamily(face.value || initial) + ', serif';
          preview.style.fontSize = (parseInt(size.value, 10) || 18) + 'px';
          preview.style.fontWeight = bold.checked ? '700' : '400';
          preview.style.fontStyle = italic.checked ? 'italic' : 'normal';
        }
        filter.addEventListener('input', function () { fill(filter.value); });
        face.addEventListener('change', update);
        size.addEventListener('input', update);
        bold.addEventListener('change', update);
        italic.addEventListener('change', update);
        fill('');
        foot.querySelector('#btnFontOk').addEventListener('click', function () {
          applyFontSettings(face.value, size.value, bold.checked, italic.checked);
          closeModal();
          toast('字体已应用');
        });
      });
  }

  /* ============================================================ 鼠标位置滚屏 */
  function setMouseScroll(on) {
    S.mouse.on = !!on;
    S.settings.mouseScroll = S.mouse.on;
    store.saveSettings(S.settings);
    el.btnMouse.classList.toggle('on', S.mouse.on);
    el.mouseRail.hidden = !S.mouse.on;
    if (S.mouse.on) {
      S.mouse.last = performance.now();
      S.mouse.acc = 0;
      S.mouse.raf = requestAnimationFrame(mouseScrollFrame);
    } else if (S.mouse.raf) {
      cancelAnimationFrame(S.mouse.raf);
      S.mouse.raf = 0;
    }
  }
  function mouseScrollFrame(now) {
    if (!S.mouse.on) return;
    var dt = Math.min(0.1, Math.max(0, (now - S.mouse.last) / 1000));
    S.mouse.last = now;
    var h = el.reader.clientHeight || window.innerHeight || 1;
    var y = S.mouse.y || h / 2;
    var v = S.doc ? MouseScroll.velocity(y, h, S.settings.mouseSpeed) : 0;
    var info = MouseScroll.info(y, h, S.settings.mouseSpeed);
    el.mouseRailMarker.style.top = (info.percent * 100) + '%';
    el.mouseRailLabel.style.top = (info.percent * 100) + '%';
    el.mouseRailLabel.textContent = v > 0 ? '下' : (v < 0 ? '上' : '停');
    if (v) {
      if (isPaged()) {
        var m = pageMetrics();
        var step = MouseScroll.pageStep(v, dt, m.step, S.mouse.acc);
        S.mouse.acc = step.acc;
        if (step.pages) {
          el.reader.scrollLeft = Math.max(0, Math.min(m.maxScroll, el.reader.scrollLeft + step.pages * m.step));
          updateStatus();
        }
      } else {
        el.reader.scrollTop += v * dt;
      }
    }
    S.mouse.raf = requestAnimationFrame(mouseScrollFrame);
  }

  /* ============================================================ 另存为 TXT */
  function encodeForDownload(text, encoding, bom) {
    if (encoding === 'utf-8') {
      var u8 = new TextEncoder().encode(text);
      if (!bom) return u8;
      var out = new Uint8Array(u8.length + 3);
      out.set([0xEF, 0xBB, 0xBF], 0); out.set(u8, 3); return out;
    }
    if (encoding === 'utf-16le' || encoding === 'utf-16be') {
      var le = encoding === 'utf-16le';
      var bytes = [];
      if (bom) bytes.push(le ? 0xFF : 0xFE, le ? 0xFE : 0xFF);
      for (var i = 0; i < text.length; i++) {
        var cp = text.charCodeAt(i);
        if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < text.length) {
          var lo = text.charCodeAt(i + 1);
          if (lo >= 0xDC00 && lo <= 0xDFFF) {
            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); i++;
          }
        }
        if (cp < 0x10000) {
          if (le) bytes.push(cp & 0xff, (cp >> 8) & 0xff);
          else bytes.push((cp >> 8) & 0xff, cp & 0xff);
        } else {
          cp -= 0x10000;
          var hi = 0xD800 + (cp >> 10), low = 0xDC00 + (cp & 0x3ff);
          if (le) bytes.push(hi & 0xff, (hi >> 8) & 0xff, low & 0xff, (low >> 8) & 0xff);
          else bytes.push((hi >> 8) & 0xff, hi & 0xff, (low >> 8) & 0xff, low & 0xff);
        }
      }
      return new Uint8Array(bytes);
    }
    return null; // GB18030 / Big5 浏览器无编码器，交给桌面宿主
  }
  function downloadBytes(bytes, name) {
    var blob = new Blob([bytes], { type: 'application/octet-stream' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }
  /** 只保护本章标题一行的规则：大文件逐章重排时避免标题与第一段合并。 */
  function chapterProtection(title) {
    return title ? {
      enabled: true,
      manualRule: {
        pattern: '^' + String(title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\u3000]*$',
        flags: 'gm'
      }
    } : { enabled: false };
  }

  /**
   * 构造导出内容。大文件模式下逐章用当前设置重新排版后再拼接，
   * 保证「打开矫正排版 → 另存」导出的 TXT/EPUB 全书都带排版效果。
   */
  function buildExport(scope, onProgress) {
    // HTML：正文已经去掉全部标签，只留可读文字；不套用任何排版规则。
    if (isHtml()) {
      var stripped = S.htmlDoc.text;
      return Promise.resolve({ text: stripped, plainText: stripped, chapters: [] });
    }
    var source = scope === 'source';
    if (!isLazy()) {
      var text = source ? (S.doc.sourceText || S.doc.text) : S.doc.text;
      var chapters = source ? [] : (S.doc.chapters || []).map(function (c, i) {
        var next = (S.doc.chapters[i + 1] || { start: text.length }).start;
        return { title: c.title, text: text.slice(c.start, Math.min(next, text.length)).trim() };
      });
      return Promise.resolve({
        text: text, plainText: Epub ? Epub.stripImageMarkers(text) : text, chapters: chapters
      });
    }
    var book = S.lazy.book;
    var token = S.openToken;
    // 用独立的缓存视图逐章读取，避免导出把正在阅读的 3 章窗口挤掉
    var tmp = Object.assign({}, book, { cache: new Map(), pending: new Map() });
    var parts = [], chapters = [], pos = 0, total = book.chapters.length;
    return (async function () {
      for (var i = 0; i < total; i++) {
        if (token !== S.openToken) throw new Error('导出已取消');
        var title = book.chapters[i].title || '';
        var opts = source
          ? docOptions({ typography: { enabled: false }, titleDetect: chapterProtection(title), edits: [] })
          : docOptions({ titleDetect: chapterProtection(title) });
        var doc = await LazyBook.load(tmp, i, { docOptions: opts, light: true });
        var t = String(doc.text || '').replace(/\s+$/, '');
        if (t) {
          if (pos) { parts.push('\n\n'); pos += 2; }
          var chapter = { title: title, text: t };
          if (S.epubBook && Epub && tmp.imageData) {
            var ids = Epub.imageIds(t);
            if (ids.length) {
              var datas = await Promise.all(ids.map(function (id) { return tmp.imageData(id); }));
              var imgs = {};
              ids.forEach(function (id, k) {
                if (!datas[k]) return;
                imgs[id] = { data: datas[k].bytes, mime: datas[k].mime, path: datas[k].path };
              });
              chapter.images = imgs;
            }
          }
          chapters.push(chapter);
          parts.push(t); pos += t.length;
        }
        tmp.cache.clear();
        if (onProgress) onProgress(i + 1, total);
        if (i % 8 === 7) await new Promise(function (r) { setTimeout(r, 0); });
      }
      var joined = parts.join('');
      return {
        text: joined,
        plainText: Epub ? Epub.stripImageMarkers(joined) : joined,
        chapters: chapters
      };
    })();
  }

  function fileMime(f) {
    var ext = String((f && f.name) || '').split('.').pop().toLowerCase();
    if (f && /^image\//.test(f.type || '')) return f.type;
    if (ext === 'png') return 'image/png';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'svg') return 'image/svg+xml';
    return 'image/jpeg';
  }

  function dialogSaveAs() {
    if (!S.doc) { toast('先打开一本书'); return; }
    var base = (S.fileName || 'readbook').replace(/\.[^.]+$/, '');
    var meta = S.epubMeta || {};
    var htmlMode = isHtml();
    var html = '<label class="row"><span>格式</span><select id="saveFormat">' +
      '<option value="txt">TXT 纯文本</option><option value="epub">EPUB 电子书</option></select></label>' +
      (htmlMode ? '<p class="hint">HTML 文档按网页原样渲染，另存 TXT 会去除全部标签，仅保留文字；暂不支持另存为 EPUB。</p>' : '') +
      '<label class="row"><span>文件名</span><input id="saveName" type="text" value="' + escapeHtml(base + '.txt') + '"></label>' +
      '<label class="row"><span>编码</span><select id="saveEnc">' +
      '<option value="utf-8">UTF-8（无 BOM）</option><option value="utf-8-bom">UTF-8（带 BOM）</option>' +
      '<option value="gb18030">GB18030 / GBK / GB2312</option><option value="big5">Big5</option>' +
      '<option value="utf-16le">UTF-16 LE</option><option value="utf-16be">UTF-16 BE</option></select></label>' +
      '<label class="row"><span>内容</span><select id="saveScope">' +
      '<option value="current">当前正文（含排版与修正）</option><option value="source">原始正文（矫正前）</option></select></label>' +
      '<div id="saveEpubFields" hidden>' +
        '<label class="row save-cover-row"><span>封面</span><div class="save-cover-pick">' +
          '<img id="saveCoverThumb" class="save-cover-thumb" alt="封面预览" hidden>' +
          '<input id="saveCover" type="file" accept="image/*" title="选择本地图片作为封面">' +
          '<button class="btn" id="btnSaveCoverClear" type="button">不使用封面</button>' +
        '</div></label>' +
        '<label class="row"><span>作者</span><input id="saveAuthor" type="text" value="' +
          escapeHtml(meta.author || '') + '" placeholder="留空则导出为空"></label>' +
        '<label class="row"><span>简介</span><textarea id="saveDescription" rows="3" style="min-height:90px" ' +
          'placeholder="留空则导出为空">' + escapeHtml(meta.description || '') + '</textarea></label>' +
        '<label class="row"><span>使用目前字体当最推荐字体</span><input id="saveUseFont" type="checkbox"></label>' +
        '<label class="row"><span>使用目前段首缩进样式</span><input id="saveUseIndent" type="checkbox"></label>' +
      '</div>' +
      (isLazy()
        ? '<p class="hint">大文件优化模式：另存时会逐章重新排版全书（共 ' + S.lazy.book.chapters.length +
          ' 章）后再写出，不会再只导出当前章节。</p>'
        : '') +
      '<p class="hint">桌面版会打开 Windows 系统保存对话框并按所选编码写文件；浏览器版仅支持 UTF-8 / UTF-16 下载。</p>' +
      '<p class="hint" id="saveProgress" hidden></p>';
    openModal('另存为', html,
      '<button class="btn" data-close="1">取消</button><button class="btn primary" id="btnSaveConfirm">保存</button>',
      function (body, foot) {
        var fmt = body.querySelector('#saveFormat');
        var chosenCover = null, coverCleared = false, thumbUrl = '';
        var thumb = body.querySelector('#saveCoverThumb');
        function paintThumb() {
          if (thumbUrl) { URL.revokeObjectURL(thumbUrl); thumbUrl = ''; }
          var c = chosenCover || (coverCleared ? null : (meta.cover || null));
          if (!c || !c.bytes) { thumb.hidden = true; return; }
          thumbUrl = URL.createObjectURL(new Blob([c.bytes], { type: c.mime || 'image/jpeg' }));
          thumb.src = thumbUrl; thumb.hidden = false;
        }
        paintThumb();
        body.querySelector('#saveCover').addEventListener('change', function () {
          var f = this.files && this.files[0];
          if (!f) { chosenCover = null; paintThumb(); return; }
          var reader = new FileReader();
          reader.onload = function () {
            chosenCover = { data: new Uint8Array(reader.result), mime: fileMime(f), bytes: new Uint8Array(reader.result) };
            coverCleared = false;
            paintThumb();
          };
          reader.readAsArrayBuffer(f);
        });
        body.querySelector('#btnSaveCoverClear').addEventListener('click', function () {
          chosenCover = null; coverCleared = true;
          body.querySelector('#saveCover').value = '';
          paintThumb();
        });
        fmt.addEventListener('change', function () {
          var isEpub = fmt.value === 'epub';
          if (isEpub && htmlMode) {
            toast('HTML 文档暂不支持另存为 EPUB');
            fmt.value = 'txt';
            isEpub = false;
          }
          body.querySelector('#saveEpubFields').hidden = !isEpub;
          body.querySelector('#saveEnc').disabled = isEpub;
          body.querySelector('#saveScope').disabled = isEpub;
          if (isEpub && /\.txt$/i.test(body.querySelector('#saveName').value)) {
            body.querySelector('#saveName').value = base + '.epub';
          } else if (!isEpub && /\.epub$/i.test(body.querySelector('#saveName').value)) {
            body.querySelector('#saveName').value = base + '.txt';
          }
        });
        foot.querySelector('#btnSaveConfirm').addEventListener('click', function () {
          var btn = this;
          btn.disabled = true;
          var name = body.querySelector('#saveName').value.trim() || (base + '.txt');
          var isEpub = fmt.value === 'epub';
          if (isEpub && htmlMode) { toast('HTML 文档暂不支持另存为 EPUB'); btn.disabled = false; return; }
          var scope = isEpub ? 'current' : body.querySelector('#saveScope').value;
          var progress = body.querySelector('#saveProgress');
          progress.hidden = false;
          progress.textContent = isLazy() && scope !== 'source'
            ? '正在逐章重新排版：0 / ' + S.lazy.book.chapters.length : '正在生成文件…';
          // 让进度文字先绘制出来，再开始逐章处理
          setTimeout(function () {
            buildExport(scope, function (done, total) {
              if (done % 10 === 0 || done === total) progress.textContent = '正在逐章重新排版：' + done + ' / ' + total;
            }).then(function (result) {
              if (isEpub) {
                if (!Epub) throw new Error('EPUB 模块未加载');
                var cover = chosenCover || (coverCleared ? null : (meta.cover || null));
                var epubTitle = name.replace(/\.[^.]+$/, '') || base;
                var epubAuthor = body.querySelector('#saveAuthor').value.trim();
                var epubDescription = body.querySelector('#saveDescription').value.trim();
                var epubFontFamily = '', epubTextIndent;
                if (body.querySelector('#saveUseFont').checked) {
                  var tv = Theme.cssVars(currentTheme(), S.settings.sizeIndex, S.settings);
                  epubFontFamily = S.settings.fontOverride
                    ? Fonts.cssFamily(S.settings.fontOverride) + ', ' + tv['--rb-font-family']
                    : tv['--rb-font-family'];
                }
                if (body.querySelector('#saveUseIndent').checked) {
                  epubTextIndent = Math.max(0, Math.min(2, Number(S.settings.typoIndent) || 0));
                }
                var bytes = Epub.write({
                  title: epubTitle,
                  author: epubAuthor,
                  description: epubDescription,
                  cover: cover,
                  fontFamily: epubFontFamily,
                  textIndent: epubTextIndent,
                  chapters: result.chapters.length ? result.chapters : [{ title: base, text: result.text }]
                });
                // 让刚填的元数据在当前会话里立即可见（书籍信息面板）
                S.epubMeta = { title: epubTitle, author: epubAuthor, description: epubDescription, cover: cover };
                el.btnCover.hidden = false;
                downloadBytes(bytes, /\.epub$/i.test(name) ? name : name + '.epub');
                closeModal(); toast('已下载 EPUB');
                return;
              }
              var v = body.querySelector('#saveEnc').value;
              var enc = v.replace('-bom', ''), bom = /-bom$/.test(v);
              if (Native && Native.isNative()) {
                return Native.saveFile({ name: name, encoding: enc, bom: bom, text: result.plainText || result.text }).then(function (r) {
                  if (!r || !r.ok) throw new Error((r && r.error) || '未知错误');
                  closeModal(); toast('已保存到 ' + r.path);
                });
              }
              var out = encodeForDownload(result.plainText || result.text, enc, bom);
              if (!out) throw new Error('浏览器不支持写入该编码，请在桌面版使用');
              downloadBytes(out, name); closeModal(); toast('已下载 ' + name);
            }).catch(function (e) {
              btn.disabled = false;
              progress.hidden = true;
              toast('导出失败：' + (e && e.message || e));
            });
          }, 30);
        });
      });
  }

  /* ============================================================ 排版矫正开关 */
  function setTypography(on) {
    if (isHtml()) { toast('HTML 按网页原样渲染，不使用排版矫正'); return; }
    S.settings.typographyEnabled = !!on;
    store.saveSettings(S.settings);
    el.btnTypo.classList.toggle('on', S.settings.typographyEnabled);
    rebuildFromSource(S.ratio);
    toast(S.settings.typographyEnabled ? '智能排版矫正已开启' : '智能排版矫正已关闭');
  }

  /* ============================================================ 自动隐藏工具栏 */
  var AUTO_HIDE_DELAY = 3000;   // 鼠标离开顶部区域后多久收起工具栏

  function setToolbarHidden(hidden) {
    el.topbar.classList.toggle('auto-hidden', !!hidden);
  }
  function isToolbarHidden() {
    return el.topbar.classList.contains('auto-hidden');
  }
  function clearToolbarTimer() {
    if (S.autoHide.timer) { clearTimeout(S.autoHide.timer); S.autoHide.timer = 0; }
  }
  function scheduleToolbarHide() {
    clearToolbarTimer();
    S.autoHide.timer = setTimeout(function () {
      S.autoHide.timer = 0;
      if (!S.settings.autoHideToolbar) return;
      if (!el.modalRoot.hidden) return;          // 对话框打开时保持工具栏可见
      setToolbarHidden(true);
    }, AUTO_HIDE_DELAY);
  }
  // 顶部热区：工具栏可见时取它的底边；收起后至少保留 6px 作为唤回区域。
  function toolbarHotZone() {
    return Math.max(el.topbar.getBoundingClientRect().bottom, 6);
  }
  function onAutoHidePointer(y) {
    if (!S.settings.autoHideToolbar) return;
    if (y <= toolbarHotZone()) {
      clearToolbarTimer();
      if (isToolbarHidden()) setToolbarHidden(false);
      return;
    }
    // 只在“鼠标刚离开顶部”时启动一次计时；之后即使继续在正文区移动，
    // 只要没回到顶部，就按最初离开的时间收起（与 Windows 自动隐藏任务栏一致）。
    if (!isToolbarHidden() && !S.autoHide.timer) scheduleToolbarHide();
  }
  function applyAutoHideToolbar() {
    var on = !!S.settings.autoHideToolbar;
    el.chkAutoHideBar.checked = on;
    clearToolbarTimer();
    if (!on) { setToolbarHidden(false); return; }
    setToolbarHidden(false);
    if (S.autoHide.lastMouseY < 0 || S.autoHide.lastMouseY > toolbarHotZone()) scheduleToolbarHide();
  }

  /* ==================================================================== 事件 */
  function bindEvents() {
    // 自动隐藏工具栏：鼠标回到窗口顶部唤回，离开顶部 3 秒后收起
    document.addEventListener('mousemove', function (e) {
      S.autoHide.lastMouseY = e.clientY;
      S.mouse.y = e.clientY;
      onAutoHidePointer(e.clientY);
    }, { passive: true });
    el.chkAutoHideBar.addEventListener('change', function () {
      S.settings.autoHideToolbar = el.chkAutoHideBar.checked;
      store.saveSettings(S.settings);
      applyAutoHideToolbar();
    });

    el.btnOpen.addEventListener('click', requestOpen);
    el.fileInput.addEventListener('change', function () {
      rememberSource(null);
      var files = Array.prototype.slice.call(el.fileInput.files || []);
      if (!files.length) return;
      files.slice(0, 20).forEach(function (f, i) {
        if (i === 0) openFile(f);
        else {
          var r = new FileReader();
          r.onload = function () {
            var bytes = new Uint8Array(r.result);
            var d = Doc.create(docOptions({ bytes: bytes, encoding: S.encoding }));
            var st = Doc.stats(d);
            var id = 'book:' + f.name + ':' + bytes.length;
            addBook({ id: id, name: f.name, size: bytes.length, chars: st.chars, lines: st.lines, encoding: d.encoding, at: Date.now() });
            if (bytes.length <= 3 * 1024 * 1024) store.saveBookContent(id, d.text);
            renderShelf();
          };
          r.readAsArrayBuffer(f);
        }
      });
      el.fileInput.value = '';
    });

    el.btnPaste.addEventListener('click', function () {
      if (!navigator.clipboard || !navigator.clipboard.readText) { toast('浏览器不支持读取剪贴板'); return; }
      navigator.clipboard.readText().then(function (t) {
        if (!t) { toast('剪贴板为空'); return; }
        var bytes = new TextEncoder().encode(t);
        S.ratio = 0;
        openBytes(bytes, '剪贴板内容.txt', 'utf-8');
      }).catch(function () { toast('读取剪贴板被拒绝'); });
    });

    el.btnToc.addEventListener('click', dialogToc);
    el.btnZh.addEventListener('click', toggleZh);
    el.btnCover.addEventListener('click', dialogCover);
    el.btnShelf.addEventListener('click', function () { toggleShelf(); });

    // 左侧章节跳转：鼠标移到左缘滑出，移开后自动收起
    el.tocRailTrigger.addEventListener('mouseenter', openTocRail);
    el.tocRail.addEventListener('mouseenter', openTocRail);
    el.tocRailTrigger.addEventListener('mouseleave', function () { closeTocRail(false); });
    el.tocRail.addEventListener('mouseleave', function () { closeTocRail(false); });
    el.tocRail.addEventListener('focusin', openTocRail);
    el.tocRailFilter.addEventListener('input', renderTocRail);
    el.tocRailList.addEventListener('scroll', renderTocWindow);
    el.tocRailList.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.toc-rail-item') : null;
      if (!btn) return;
      var c = ((S.doc && S.doc.chapters) || [])[Number(btn.getAttribute('data-i'))];
      if (!c) return;
      closeTocRail(true);
      gotoGlobalRatio(c.ratio);
    });
    el.btnShelfClose.addEventListener('click', function () { toggleShelf(false); });
    el.shelfFilter.addEventListener('input', renderShelf);
    el.shelfList.addEventListener('click', function (e) {
      var del = e.target.getAttribute('data-del');
      if (del) {
        store.removeBook(del);
        renderShelf();
        toast('已从书架移除');
        return;
      }
      var li = e.target.closest('li[data-id]');
      if (li) openBook(li.dataset.id);
    });

    el.selEncoding.addEventListener('change', function () {
      if (!S.doc) { toast('先打开一本书'); return; }
      if (isHtml()) { toast('HTML 由浏览器按文件编码声明渲染'); el.selEncoding.value = S.htmlDoc.encoding; return; }
      if (isLazy()) {
        var file = S.lazy.book.file;
        var start = lazyGlobalRatio();
        // 切编码后强制重扫目录，不能沿用旧编码下生成的章节索引
        openLargeFile(file, { encoding: el.selEncoding.value, startRatio: start, rebuildToc: true }).then(function () {
          toast('编码切换为 ' + Enc.label(el.selEncoding.value) + (S.lazy && S.doc ? '，目录已重建' : ''));
        });
        return;
      }
      if (!S.doc.bytes) { toast('当前书没有原始字节，无法切换编码'); return; }
      rebuildDoc(S.doc.bytes, el.selEncoding.value, { keepRatio: true, rebuildToc: true });
      toast('编码切换为 ' + Enc.label(el.selEncoding.value) + '，目录已重建');
    });

    el.selMode.addEventListener('change', function () {
      S.settings.viewMode = el.selMode.value;
      store.saveSettings(S.settings);
      applyTheme();
      // 流式窗口只属于滚动模式；切换排版模式必须按新几何重建
      if (isLazy()) { S.stream = null; loadLazyChapter(S.lazy.index, S.ratio); }
      else render(S.ratio, true);
    });

    el.selSize.addEventListener('change', function () {
      S.settings.sizeIndex = Number(el.selSize.value);
      applyTheme();
      render(S.ratio, true);
    });

    el.selTheme.addEventListener('change', function () {
      S.themeIndex = Number(el.selTheme.value);
      applyTheme();
    });

    el.btnSaveAs.addEventListener('click', dialogSaveAs);
    el.btnFont.addEventListener('click', dialogFont);
    el.btnMouse.addEventListener('click', function () { setMouseScroll(!S.mouse.on); });
    el.btnTypo.addEventListener('click', function () { setTypography(!S.settings.typographyEnabled); });

    // 选中文字 → 浮出即时编辑框
    el.paper.addEventListener('mouseup', function () { setTimeout(showQuickEdit, 0); });
    // EPUB 目录页里的条目：点一下直接跳到对应章节
    el.paper.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('.rb-toc-link') : null;
      if (!a || !isLazy()) return;
      e.preventDefault();
      var i = Number(a.getAttribute('data-chapter'));
      if (i >= 0 && i < S.lazy.book.chapters.length) loadLazyChapter(i, 0);
    });
    el.reader.addEventListener('mousedown', function (e) {
      if (!el.quickEdit.contains(e.target)) el.quickEdit.hidden = true;
    });
    el.qedCancel.addEventListener('click', function () { el.quickEdit.hidden = true; });
    el.qedSave.addEventListener('click', function () {
      if (quickEditInfo) applyEdit(quickEditInfo.from, el.quickEdit.querySelector('textarea').value, quickEditInfo.nth);
    });

    el.btnAuto.addEventListener('click', toggleAuto);
    el.btnFind.addEventListener('click', function () { toggleFind(true); });
    el.findClose.addEventListener('click', function () { toggleFind(false); });
    el.findInput.addEventListener('input', function () { runFind(el.findInput.value, true); });
    el.findInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') toggleFind(false);
    });
    el.findPrev.addEventListener('click', function () { findStep(-1); });
    el.findNext.addEventListener('click', function () { findStep(1); });
    el.findWild.addEventListener('change', function () { runFind(el.findInput.value, true); });
    el.findCase.addEventListener('change', function () { runFind(el.findInput.value, true); });

    el.btnStats.addEventListener('click', dialogStats);
    el.btnSettings.addEventListener('click', dialogSettings);
    el.btnHelp.addEventListener('click', dialogHelp);
    el.restOk.addEventListener('click', function () { el.restTip.hidden = true; });

    /* 滚动：滚动模式直接记录位置；页模式额外做「对齐到整页」+ 滚轮翻页优化 */
    var snapTimer = 0;
    el.reader.addEventListener('scroll', function () {
      onScroll();
      if (!isPaged()) return;
      clearTimeout(snapTimer);
      snapTimer = setTimeout(function () {
        if (!isPaged()) return;
        var m = pageMetrics();
        var k = Math.round(el.reader.scrollLeft / m.step);
        var target = Math.min(m.maxScroll, k * m.step);
        if (Math.abs(el.reader.scrollLeft - target) > 2) el.reader.scrollLeft = target;
        S.pageIndex = Math.max(0, Math.min(m.pages - 1, k));
        updateStatus();
      }, 180);
    }, { passive: true });

    /* 页模式下的滚轮：浏览器默认只做竖向滚动（页模式里等于没反应），
       所以自己把滚轮转成翻页，并加 260ms 锁避免一次手势翻好几页。 */
    var wheelAcc = 0, wheelLock = 0;
    el.reader.addEventListener('wheel', function (e) {
      if (!isPaged() || !S.doc) return;
      e.preventDefault();
      if (Date.now() < wheelLock) { wheelAcc = 0; return; }
      var d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      wheelAcc += d;
      if (Math.abs(wheelAcc) >= 40) {
        flipPages(wheelAcc > 0 ? 1 : -1, true);
        wheelAcc = 0;
        wheelLock = Date.now() + 260;
      }
    }, { passive: false });

    window.addEventListener('resize', function () {
      if (isPaged()) {
        var prev = S.pageIndex || 0;
        layoutPages();
        goToPage(prev, false);
      } else {
        var r = S.ratio;
        layoutPages();
        scrollToRatio(r);
      }
    });

    /* 拖放打开 */
    var dz = 0;
    window.addEventListener('dragenter', function (e) {
      if (!e.dataTransfer || !e.dataTransfer.types || e.dataTransfer.types.indexOf('Files') < 0) return;
      dz++;
      el.app.classList.add('dragging');
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function () { if (--dz <= 0) el.app.classList.remove('dragging'); });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
      el.app.classList.remove('dragging');
      dz = 0;
      var files = Array.prototype.slice.call((e.dataTransfer && e.dataTransfer.files) || []);
      if (files.length) { rememberSource(null); openFile(files[0]); }
    });

    /* 键盘 */
    window.addEventListener('keydown', function (e) {
      var tag = (e.target.tagName || '').toLowerCase();
      var typing = tag === 'input' || tag === 'textarea' || tag === 'select';
      if (typing && e.key !== 'Escape') return;

      var hit = Keys.match(e);
      if (!hit) {
        if (e.key === '+' || e.key === '=') { setSpeed(S.settings.autoSpeed + 1); e.preventDefault(); }
        else if (e.key === '-' || e.key === '_') { setSpeed(S.settings.autoSpeed - 1); e.preventDefault(); }
        return;
      }
      if (typing && e.key === 'Escape') { toggleFind(false); return; }
      if (!performAction(hit.action)) return;
      e.preventDefault();
    });
  }

  /** 执行快捷键动作；返回 false 表示未处理（保留浏览器默认）。 */
  function performAction(action) {
    switch (action) {
      case 'scroll-line-down': lineStep(1); return true;
      case 'scroll-line-up': lineStep(-1); return true;
      case 'page-down': flipPages(1, true); return true;
      case 'page-up': flipPages(-1, true); return true;
      case 'page-down-fast': flipPages(2, true); return true;
      case 'doc-start': gotoGlobalRatio(0); return true;
      case 'doc-end': gotoGlobalRatio(1); return true;
      case 'stop-auto': stopAuto(); toggleFind(false); return true;
      case 'speed-up': setSpeed(S.settings.autoSpeed + 1); return true;
      case 'speed-down': setSpeed(S.settings.autoSpeed - 1); return true;
      case 'toggle-filebar': toggleShelf(); return true;
      case 'open': requestOpen(); return true;
      case 'list-file': toggleShelf(true); return true;
      case 'open-clipboard': el.btnPaste.click(); return true;
      case 'close-file':
        S.openToken++;
        if (S.lazy) LazyBook.close(S.lazy.book);
        clearEpubState(); clearHtmlMode();
        S.lazy = null; S.stream = null; S.doc = null; S.bookId = null; S.epubMeta = null;
        el.btnCover.hidden = true; el.paper.textContent = '';
        el.empty.hidden = false; updateStatus(); return true;
      case 'save-as': dialogSaveAs(); return true;
      case 'toggle-toc': dialogToc(); return true;
      case 'choose-font': dialogFont(); return true;
      case 'toggle-mouse-scroll': setMouseScroll(!S.mouse.on); return true;
      case 'find': toggleFind(true); return true;
      case 'find-next': toggleFind(true); findStep(1); return true;
      case 'find-prev': findStep(-1); return true;
      case 'add-bookmark': addBookmark(); return true;
      case 'toggle-bookmarks': dialogBookmarks(); return true;
      case 'goto': dialogGoto(); return true;
      case 'print': window.print(); return true;
      case 'toggle-edit': localEdit(); return true;
      case 'toggle-mode': {
        var order = ['scroll', 'page', 'double'];
        var i = order.indexOf(S.settings.viewMode);
        S.settings.viewMode = order[(i + 1) % order.length];
        store.saveSettings(S.settings);
        applyTheme();
        if (isLazy()) { S.stream = null; loadLazyChapter(S.lazy.index, S.ratio); }
        else render(S.ratio, true);
        toast('模式：' + ({ scroll: '行模式', page: '页模式', double: '双页模式' })[S.settings.viewMode]);
        return true;
      }
      case 'cycle-theme': {
        S.themeIndex = (S.themeIndex + 1) % S.themes.length;
        applyTheme();
        toast('方案：' + currentTheme().name);
        return true;
      }
      case 'toggle-fullscreen': {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
        return true;
      }
      case 'toggle-settings': dialogSettings(); return true;
      case 'toggle-stats': dialogStats(); return true;
      case 'open-recent-first': {
        var lib = store.library();
        if (lib.length) openBook(lib[0].id); else toast('书架为空');
        return true;
      }
      case 'delete-file': {
        if (S.bookId) { store.removeBook(S.bookId); renderShelf(); toast('已从书架移除（浏览器不能删本地文件）'); }
        return true;
      }
      default:
        if (/^speed-[1-9]$/.test(action)) { setSpeed(Number(action.slice(6))); return true; }
        if (/^size-[0-4]$/.test(action)) {
          S.settings.sizeIndex = Number(action.slice(5));
          applyTheme(); render(S.ratio, true);
          toast('字号档 ' + (S.settings.sizeIndex + 1));
          return true;
        }
        return false;
    }
  }

  /* ==================================================================== 计时 */
  function startClock() {
    setInterval(function () {
      var now = Date.now();
      var dt = now - S.lastTick;
      S.lastTick = now;
      if (document.hidden || !S.doc) return;
      if (now - S.session.lastActive > 120000) return;   // 2 分钟无操作视为离开
      S.session.ms += dt;
      store.addReadingTime(dt, now);
      updateStatus();
      var limit = (S.settings.restReminderMin || 45) * 60000;
      if (S.session.ms > limit && el.restTip.hidden) {
        el.restTip.hidden = false;
        el.restTip.querySelector('strong').textContent = '已经阅读 ' + Math.round(limit / 60000) + ' 分钟';
        S.session.ms = 0;
      }
    }, 5000);

    ['keydown', 'mousemove', 'wheel', 'touchstart', 'click'].forEach(function (ev) {
      window.addEventListener(ev, function () { S.session.lastActive = Date.now(); }, { passive: true });
    });
  }

  /* ==================================================================== 启动 */
  function boot() {
    // 旧版 typoRules 只是替换规则数组，升级为统一规则链
    if (S.settings.typoRules && S.settings.typoRules.length &&
        S.settings.typoRules.some(function (r) { return !r || !r.kind; })) {
      S.settings.typoRules = Typography.defaultRules(S.settings);
      store.saveSettings(S.settings);
    }
    // 老配置没有独立的「去除空段落」规则，补到智能分段之后；不想用可自行关掉
    if (S.settings.typoRules && S.settings.typoRules.length &&
        !S.settings.typoRules.some(function (r) { return r && r.kind === 'dropEmptyLines'; })) {
      var segAt = -1;
      S.settings.typoRules.forEach(function (r, i) {
        if (r && r.kind === 'smartSegment') segAt = i;
      });
      var emptyRule = { id: 'dropEmptyLines', name: '去除空段落', kind: 'dropEmptyLines', enabled: true, builtin: true };
      if (segAt >= 0) S.settings.typoRules.splice(segAt + 1, 0, emptyRule);
      else S.settings.typoRules.push(emptyRule);
      store.saveSettings(S.settings);
    }
    // 老配置没有「章节标题上方空一行」规则，补到「去除空段落」之后（哨兵保证不受其影响）
    if (S.settings.typoRules && S.settings.typoRules.length &&
        !S.settings.typoRules.some(function (r) { return r && r.kind === 'blankBeforeTitle'; })) {
      var emptyAt = -1;
      S.settings.typoRules.forEach(function (r, i) {
        if (r && r.kind === 'dropEmptyLines') emptyAt = i;
      });
      var blankRule = { id: 'blankBeforeTitle', name: '章节标题上方空一行', kind: 'blankBeforeTitle', enabled: true, builtin: true };
      if (emptyAt >= 0) S.settings.typoRules.splice(emptyAt + 1, 0, blankRule);
      else S.settings.typoRules.push(blankRule);
      store.saveSettings(S.settings);
    }
    buildThemes([Theme.customFromIni(S.settings.customThemeIni)]);
    el.selEncoding.innerHTML = Enc.list.map(function (e) {
      return '<option value="' + e + '">' + (e === 'auto' ? '自动判断' : Enc.label(e)) + '</option>';
    }).join('');
    el.selEncoding.value = 'auto';
    el.selSize.innerHTML = [0, 1, 2, 3, 4].map(function (i) {
      return '<option value="' + i + '">' + ['最小', '较小', '中', '较大', '最大'][i] + '</option>';
    }).join('');
    el.selSize.value = String(S.settings.sizeIndex);
    // 默认编码：设置里可切回「自动判断」，否则默认 UTF-8
    S.encoding = S.settings.defaultEncoding || 'utf-8';
    el.selEncoding.value = S.encoding;
    el.btnTypo.classList.toggle('on', !!S.settings.typographyEnabled);
    el.btnMouse.classList.toggle('on', !!S.settings.mouseScroll);
    el.mouseRail.hidden = !S.settings.mouseScroll;
    el.quickEdit.hidden = true;
    if (!S.settings.showStatus) el.statusbar.style.display = 'none';

    // 自检/截图用的 URL 开关：?mode=page|double|scroll&size=0..4&theme=<序号>
    var q = new URLSearchParams(location.search);
    if (/^(scroll|page|double)$/.test(q.get('mode') || '')) S.settings.viewMode = q.get('mode');
    if (q.get('size') != null && /^[0-4]$/.test(q.get('size'))) S.settings.sizeIndex = Number(q.get('size'));
    if (q.get('theme') != null && /^\d+$/.test(q.get('theme'))) {
      var ti = Number(q.get('theme'));
      if (ti >= 0 && ti < S.themes.length) S.themeIndex = ti;
    }

    applyTheme();
    bindEvents();
    applyAutoHideToolbar();
    if (S.settings.mouseScroll) setMouseScroll(true);
    startClock();
    renderShelf();
    updateStatus();


    // ?demo=1 打开自检样章；?demo=<段数> 生成指定长度的样章（用于分页/查找验收）
    if (q.get('demo')) {
      var paras = parseInt(q.get('demo'), 10) || 1;
      var lines = [
        '第一回 现代版自检',
        '',
        '　　这是一段用于自检的示例文本，用来验证排版、翻页、查找与编码处理是否正常。',
        '　　空格翻页，方向键上下移动，1~9 调整自动滚屏速度，Esc 停止自动滚屏。',
        '　　编码识别：把 GBK 文本拖进来，状态栏应当显示「GB18030 / GBK / GB2312」。',
        '　　方案切换：右上角「方案」下拉，前 4 套是现代方案，其余为 1999 年原版出厂方案。',
        ''
      ];
      for (var pi = 1; pi < paras; pi++) {
        lines.push('　　第 ' + (pi + 1) + ' 段自检文本：山间明月，江上清风，读书之乐乐何如，绿满窗前草不除。' +
          '这一段用于把文档撑到足够长，以便验证翻页、百分比定位与阅读位置记忆是否准确。');
        if (pi % 8 === 0) lines.push('');
      }
      openBytes(new TextEncoder().encode(lines.join('\n')), 'demo.txt', 'utf-8');
    }
  }

  /** 原生版先从 ini 还原自定义配色，再启动界面；浏览器版直接用 localStorage。 */
  function bootWithConfig() {
    if (Native && Native.isNative() && Native.readConfigIni) {
      Native.readConfigIni('theme.ini').then(function (text) {
        if (text && /\[CustomTheme\]/i.test(text)) {
          S.settings.customThemeIni = text;
          store.saveSettings(S.settings);
        }
        boot();
      }).catch(boot);
      return;
    }
    boot();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootWithConfig);
  else bootWithConfig();
})();
