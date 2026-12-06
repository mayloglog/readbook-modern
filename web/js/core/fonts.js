/**
 * fonts.js — 字体选择辅助
 *
 * 桌面 Windows 版会调用 Win32 ChooseFontW 打开真正的字体对话框；
 * 这里负责网页版/设置面板里的字体列表、筛选、预览与 pt/px 换算。
 * Linux 版（deb 的 WebKitGTK 启动器）会用 fc-list 注入系统已装字体；
 * 普通浏览器在 Linux 下则用 canvas 字形探针过滤掉未安装的候选字体。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RBFonts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Windows 10/11 常见中文字体 + 西文字体 + 原版方案里出现过的字体名
  var CANDIDATES = [
    '宋体', '新宋体', '黑体', '楷体', '仿宋', '微软雅黑', '等线', '等线 Light',
    'Microsoft YaHei', 'Microsoft YaHei UI', 'SimSun', 'SimSun-ExtB', 'SimHei',
    'KaiTi', 'FangSong', 'DengXian', 'Microsoft JhengHei', 'PMingLiU', 'MingLiU',
    '华文中宋', '华文宋体', '华文黑体', '华文楷体', '华文行楷', '华文新魏', '华文细黑',
    '隶书', '幼圆', '方正舒体', '方正姚体',
    '思源宋体', '思源黑体', 'Source Han Serif SC', 'Source Han Sans SC',
    'Noto Serif CJK SC', 'Noto Sans CJK SC', '霞鹜文楷', 'HarmonyOS Sans SC',
    'Arial', 'Arial Black', 'Times New Roman', 'Georgia', 'Verdana', 'Tahoma',
    'Segoe UI', 'Consolas', 'Courier New', 'Cambria', 'Calibri', 'Comic Sans MS',
    'Impact', 'Symbol', 'Wingdings'
  ];

  // Linux 常见字体名，只在 Linux 路径参与候选；最终仍以系统实际安装为准。
  var LINUX_EXTRA = [
    'Noto Sans CJK SC', 'Noto Serif CJK SC', 'Noto Sans SC', 'Noto Serif SC',
    'Source Han Sans SC', 'Source Han Serif SC', 'Source Han Sans CN',
    'WenQuanYi Micro Hei', 'WenQuanYi Zen Hei', '文泉驿微米黑', '文泉驿正黑',
    'AR PL UMing CN', 'AR PL UKai CN', 'Droid Sans Fallback', 'LXGW WenKai',
    '霞鹜文楷', 'Sarasa Gothic SC', 'FandolHei', 'FandolSong', 'FandolKai', 'FandolFang',
    'DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono',
    'Liberation Sans', 'Liberation Serif', 'Liberation Mono',
    'Ubuntu', 'Cantarell', 'monospace', 'serif', 'sans-serif'
  ];

  var GENERIC = new Set(['monospace', 'serif', 'sans-serif', 'system-ui', 'cursive', 'fantasy']);
  var installedSet = null;      // 原生层注入的真实系统字体名
  var probeCache = {};
  var refCache = {};
  var probeText = '中文测试 Abc 123 字体排版';
  var MISSING = '__rb_font_absent_9f2c__';

  function isLinux() {
    if (typeof navigator === 'undefined') return false;
    var ua = navigator.userAgent || '';
    return /Linux/i.test(ua) && !/Android/i.test(ua);
  }

  function candidates() { return CANDIDATES.slice(); }

  /** 原生 Linux 启动器注入 fc-list 结果后，列表只显示这些真实字体。 */
  function setInstalled(names) {
    if (!Array.isArray(names) || !names.length) return;
    var set = new Set();
    names.forEach(function (n) {
      n = String(n || '').trim();
      if (n) set.add(n);
    });
    if (set.size) installedSet = set;
  }

  function installedNames() {
    return installedSet ? Array.from(installedSet) : null;
  }

  function allCandidates() {
    var out = CANDIDATES.slice();
    if (isLinux() || installedSet) {
      LINUX_EXTRA.concat(installedSet ? Array.from(installedSet) : []).forEach(function (f) {
        if (out.indexOf(f) < 0) out.push(f);
      });
    }
    return out;
  }

  function signature(stack) {
    if (typeof document === 'undefined' || !document.createElement) return null;
    try {
      var cv = document.createElement('canvas');
      cv.width = 320; cv.height = 48;
      var ctx = cv.getContext('2d');
      if (!ctx) return null;
      ctx.clearRect(0, 0, cv.width, cv.height);
      ctx.font = '24px ' + stack;
      ctx.textBaseline = 'top';
      ctx.fillStyle = '#000';
      ctx.fillText(probeText, 2, 4);
      return ctx.getImageData(0, 0, cv.width, cv.height).data;
    } catch (e) { return null; }
  }

  function differs(a, b) {
    if (!a || !b) return false;
    for (var i = 3; i < a.length; i += 4) {
      if (a[i] !== b[i]) return true;
    }
    return false;
  }

  /** canvas 字形探针：同一段文字用候选字体和“必定不存在的字体”渲染，像素不同即视为已安装。 */
  function probeInstalled(name) {
    name = String(name || '').trim();
    if (!name || GENERIC.has(name)) return true;
    if (probeCache[name] != null) return probeCache[name];
    var ok = false;
    try {
      var bases = ['monospace', 'serif', 'sans-serif'];
      for (var i = 0; i < bases.length; i++) {
        if (!refCache[bases[i]]) refCache[bases[i]] = signature('"' + MISSING + '", ' + bases[i]);
        var ref = refCache[bases[i]];
        var got = signature('"' + name + '", "' + MISSING + '", ' + bases[i]);
        if (differs(got, ref)) { ok = true; break; }
      }
    } catch (e) { ok = true; }
    probeCache[name] = ok;
    return ok;
  }

  /** 列表数据源：优先用原生注入的真实字体，其次 Linux 下用探针过滤。 */
  function fontList() {
    if (installedSet) return Array.from(installedSet).sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); });
    if (!isLinux()) return CANDIDATES.slice();
    return allCandidates().filter(probeInstalled)
      .sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); });
  }

  function filter(query) {
    var q = String(query || '').trim().toLowerCase();
    var list = fontList();
    if (!q) return list;
    return list.filter(function (f) { return f.toLowerCase().indexOf(q) >= 0; });
  }

  /** CSS font-family 值，安全转义引号与反斜杠。 */
  function cssFamily(name) {
    return '"' + String(name || '').replace(/[\\"]/g, '\\$&') + '"';
  }

  function pxToPoint(px, dpi) {
    var p = (Number(px) || 16) * 72 / (Number(dpi) || 96);
    return Math.max(1, Math.min(1638, Math.round(p * 2) / 2)); // 半点精度
  }

  function pointToPx(point, dpi) {
    var p = (Number(point) || 12) * (Number(dpi) || 96) / 72;
    return Math.max(1, Math.min(2184, Math.round(p * 10) / 10));
  }

  function isAvailable(name) {
    name = String(name || '').trim();
    if (GENERIC.has(name)) return true;
    if (installedSet) return installedSet.has(name) || probeInstalled(name);
    if (isLinux()) return probeInstalled(name);
    if (typeof document === 'undefined' || !document.fonts || !document.fonts.check) return true;
    try { return !!document.fonts.check('16px ' + cssFamily(name)); }
    catch (e) { return true; }
  }

  return {
    CANDIDATES: CANDIDATES,
    candidates: candidates,
    allCandidates: allCandidates,
    setInstalled: setInstalled,
    installedNames: installedNames,
    probeInstalled: probeInstalled,
    fontList: fontList,
    filter: filter,
    cssFamily: cssFamily,
    pxToPoint: pxToPoint,
    pointToPx: pointToPx,
    isAvailable: isAvailable
  };
});
