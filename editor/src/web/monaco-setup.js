// Monaco 接入
//
// 职责：
//   1. 告诉 Monaco 从哪里加载 Worker（随应用打包，不走 CDN）
//   2. 注册与站点一致的深色/浅色主题
//   3. 多文件：一个文件一个 model，切换标签时换 model 并保留光标/滚动位置
//   4. 骨架行锁定
//
// 关于锁定：Monaco 没有"某个范围只读"的能力（CodeMirror 的 readOnly mark
// 是 CodeMirror 独有的）。这里用两道防线：
//
//   第一道 onKeyDown：光标在锁定行上时，直接吞掉会修改内容的按键。
//     覆盖绝大多数输入路径，且不产生闪烁。
//
//   第二道 onDidChangeModelContent：改动落地后，检查是否碰到锁定行，
//     碰到就整篇回滚到上一次合法状态。兜住粘贴、拖拽、输入法上屏、
//     多光标同时编辑这些 onKeyDown 拦不住的路径。
//
// 为什么第二道用整篇回滚而不是局部修补：局部修补要处理行号位移与多段
// 重叠，代码量翻几倍且更容易出错。被拦下的场景本就是"用户做了不该做的
// 事"，回滚代价是这一次输入丢失，可以接受。

import * as monaco from 'monaco-editor/editor/editor.main.js';

// 0.57 起，HTML / CSS 的语言服务配置不再挂在 monaco.languages.html 上。
// editor.main 把这些语言特性以命名空间形式导出（html / css），
// 所以要从命名空间里取默认配置对象。
//
// 老写法 monaco.languages.html.htmlDefaults 在 0.57 里是 undefined，
// 直接调用会把编辑器初始化整个打断。
import * as htmlFeatures from 'monaco-editor/editor/editor.main.js';
import * as cssFeatures from 'monaco-editor/editor/editor.main.js';

const htmlLangDefaults = htmlFeatures.html ? htmlFeatures.html.htmlDefaults : null;
const cssLangDefaults = cssFeatures.css ? cssFeatures.css.cssDefaults : null;

import { analyze, isLockedLine, lockedRanges } from './skeleton.js';

// ============================================================
// Worker 配置
// ============================================================
//
// Worker 与编辑器同源、同目录，由外壳从打包资源里取。
// 用 classic worker（iife 产物），不用 module worker——后者对 MIME 与
// 同源要求更严，在自定义资源响应下容易静默失败。

self.MonacoEnvironment = {
  getWorker: function (_moduleId, label) {
    let name = 'editor';
    if (label === 'html' || label === 'handlebars' || label === 'razor') name = 'html';
    else if (label === 'css' || label === 'scss' || label === 'less') name = 'css';
    return new Worker('worker/' + name + '.js');
  },
};

// ============================================================
// 主题
// ============================================================

// 配色取自站点 css/common.css 的 :root 与 [data-theme="light"]，
// 让编辑器看起来和站点是同一个东西。
monaco.editor.defineTheme('fw-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '6a737d', fontStyle: 'italic' },
    { token: 'tag', foreground: '9aa7b0' },
    { token: 'attribute.name', foreground: 'b0b0b0' },
    { token: 'attribute.value', foreground: '8fbc8f' },
    { token: 'string', foreground: '8fbc8f' },
    { token: 'keyword', foreground: 'c0a0d0' },
    { token: 'number', foreground: 'c8a882' },
    { token: 'delimiter', foreground: '888888' },
  ],
  colors: {
    'editor.background': '#141414',
    'editor.foreground': '#d4d4d4',
    'editorLineNumber.foreground': '#5a5a5a',
    'editorLineNumber.activeForeground': '#9a9a9a',
    'editor.lineHighlightBackground': '#1c1c1c',
    'editor.selectionBackground': '#264f78',
    'editor.inactiveSelectionBackground': '#1e3a55',
    'editorCursor.foreground': '#d4d4d4',
    'editorIndentGuide.background1': '#2a2a2a',
    'editorIndentGuide.activeBackground1': '#3a3a3a',
    'editorGutter.background': '#141414',
    'editorWidget.background': '#1a1a1a',
    'editorWidget.border': '#3a3a3a',
    'editorSuggestWidget.background': '#1a1a1a',
    'editorSuggestWidget.border': '#3a3a3a',
    'editorSuggestWidget.selectedBackground': '#2d2d2d',
    'editorHoverWidget.background': '#1a1a1a',
    'editorHoverWidget.border': '#3a3a3a',
    'editorBracketMatch.background': '#2a2a2a',
    'editorBracketMatch.border': '#7a7a7a',
    'scrollbarSlider.background': '#3a3a3a80',
    'scrollbarSlider.hoverBackground': '#4a4a4a99',
    'scrollbarSlider.activeBackground': '#5a5a5aaa',
    'minimap.background': '#111111',
  },
});

monaco.editor.defineTheme('fw-light', {
  base: 'vs',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#d0d0d0',
    'editor.foreground': '#222222',
    'editorLineNumber.foreground': '#777777',
    'editorLineNumber.activeForeground': '#333333',
    'editor.lineHighlightBackground': '#c8c8c8',
    'editorGutter.background': '#d0d0d0',
    'editorWidget.background': '#d8d8d8',
    'editorWidget.border': '#b0b0b0',
    'minimap.background': '#c8c8c8',
  },
});

// ============================================================
// 语言服务配置
// ============================================================
//
// HTML/CSS 的校验（断链标签、非法属性、CSS 语法错）由 Worker 提供。
// 默认配置里 diagnostics 就是开着的，这里显式写一遍，好处是 Monaco 哪天
// 改了默认值时不会跟着静默降级。
if (htmlLangDefaults) {
  htmlLangDefaults.setOptions({
    format: {
      tabSize: 2,
      insertSpaces: true,
      wrapLineLength: 0,
      unformatted: '',
      contentUnformatted: 'pre,textarea',
      indentInnerHtml: false,
      preserveNewLines: true,
      maxPreserveNewLines: 0,
      wrapAttributes: 'force',
      endWithNewline: false,
      extraLiners: 'head, body, /html',
    },
    suggest: { html5: true },
  });

  htmlLangDefaults.setModeConfiguration({
    completionItems: true,
    hovers: true,
    documentSymbols: true,
    links: true,
    documentHighlights: true,
    rename: true,
    colors: true,
    foldingRanges: true,
    selectionRanges: true,
    diagnostics: true,
    documentFormattingEdits: true,
    documentRangeFormattingEdits: true,
  });
}

if (cssLangDefaults) {
  cssLangDefaults.setModeConfiguration({
    completionItems: true,
    hovers: true,
    documentSymbols: true,
    links: true,
    documentHighlights: true,
    rename: true,
    colors: true,
    foldingRanges: true,
    selectionRanges: true,
    diagnostics: true,
    documentFormattingEdits: true,
    documentRangeFormattingEdits: true,
  });
}

// ============================================================
// 编辑器
// ============================================================

/** path → language id */
function languageFor(path) {
  const p = String(path || '').toLowerCase();
  if (/\.css$/.test(p)) return 'css';
  if (/\.json$/.test(p)) return 'json';
  if (/\.md$/.test(p)) return 'markdown';
  if (/\.js$/.test(p)) return 'javascript';
  return 'html';
}

/**
 * 一次改动是否真的动了锁定行的**内容**。
 *
 * 只比行号区间是不够的。看这个例子（标记之间没预置空行）：
 *
 *     <!-- EDIT_START -->
 *     <!-- EDIT_END -->
 *
 * 用户想在正文区敲字，只能把光标放在 EDIT_START 行尾按回车。这次插入的
 * change 起点就落在锁定行上（startLine === endLine === 锁定行），按
 * "区间相交"判定会被整篇回滚——于是标记之间永远写不进东西。注释里
 * 承诺的"允许在锁定行末尾换行"从来没兑现过。
 *
 * 所以要把两种插入区分开：
 *
 *   在锁定行**行尾之后**插入（col > 该行长度）→ 放行
 *      效果是新内容落在下一行，锁定行本身一个字符没变。
 *
 *   在锁定行**范围内**插入 → 拦下
 *
 * 其余情况（删除跨行、替换、多行选中删除）只要覆盖到锁定行的任何字符就拦。
 */
export function touchesLockedContent(change, prevLines, lockedLines) {
  const s = change.range.startLineNumber;
  const en = change.range.endLineNumber;
  const startCol = change.range.startColumn;
  const endCol = change.range.endColumn;

  // 插入的文本。Enter 是 "\n"，粘贴可能是多行。
  const inserted = String(change.text == null ? '' : change.text);
  // 只有"以换行开头"的插入才是安全的：那等于把行断开，
  // 锁定行本身一个字符没变，新内容整体落在下一行。
  //
  // 若插入的是普通文字（哪怕光标也在行尾），文字会拼到锁定行末尾，
  // 把 <!-- EDIT_START --> 变成 <!-- EDIT_START -->XXX，
  // 标记就毁了。这两种情况必须分开。
  const startsWithBreak = /^(\r\n|\r|\n)/.test(inserted);

  for (const ln of lockedLines) {
    if (s > ln || en < ln) continue; // 压根没碰到这一行

    // 纯插入（零宽区间）
    if (s === en && startCol === endCol) {
      const lineLen = (prevLines[ln - 1] || '').length;

      // 插入点在行尾之后，且插入以换行开头 → 放行。
      // 这正是"标记之间没预置空行"时正文唯一的写法。
      if (startCol > lineLen && startsWithBreak) continue;

      return true;
    }

    // 有删除/替换成分：只要覆盖到锁定行的任何字符就拦
    const segStart = s === ln ? startCol : 1;
    const segEnd = en === ln ? endCol : (prevLines[ln - 1] || '').length + 1;
    if (segEnd > segStart) return true;
  }

  return false;
}

export function createEditor(container, options) {
  const opt = options || {};
  const tabSize = opt.tabSize || 2;

  const editor = monaco.editor.create(container, {
    model: null,
    theme: opt.theme === 'light' ? 'fw-light' : 'fw-dark',
    automaticLayout: true,
    fontSize: 13,
    lineHeight: 21,
    fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, 'Courier New', monospace",
    tabSize: tabSize,
    insertSpaces: true,
    indentSize: tabSize,
    renderWhitespace: 'selection',
    minimap: { enabled: true, renderCharacters: false, maxColumn: 80 },
    scrollBeyondLastLine: false,
    smoothScrolling: true,
    cursorBlinking: 'smooth',
    cursorSmoothCaretAnimation: 'on',
    folding: true,
    foldingHighlight: true,
    showFoldingControls: 'mouseover',
    matchBrackets: 'always',
    bracketPairColorization: { enabled: true },
    guides: { bracketPairs: true, indentation: true },
    wordWrap: 'off',
    formatOnPaste: false,
    formatOnType: false,
    autoClosingBrackets: 'languageDefined',
    autoClosingQuotes: 'languageDefined',
    autoSurround: 'languageDefined',
    linkedEditing: true,
    suggestOnTriggerCharacters: true,
    quickSuggestions: { other: true, comments: false, strings: true },
    tabCompletion: 'on',
    stickyScroll: { enabled: true, maxLineCount: 3 },
    padding: { top: 8, bottom: 40 },
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
    readOnly: false,
    domReadOnly: false,
  });

  /** path → { model, viewState, text, locked, decorations } */
  const sessions = new Map();
  let current = null;
  let suppress = false;

  // ---------- 锁定装饰 ----------

  function paintLocked(session) {
    const ranges = lockedRanges(session.text);
    const decorations = ranges.map(function (r) {
      return {
        range: new monaco.Range(r.startLine, 1, r.endLine, 1),
        options: {
          isWholeLine: true,
          className: 'fw-locked-line',
          linesDecorationsClassName: 'fw-locked-gutter',
          hoverMessage: { value: '页面骨架行，受保护不可编辑' },
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      };
    });
    session.decorations = session.model.deltaDecorations(session.decorations || [], decorations);
    session.locked = ranges.length;
  }

  // ---------- 判定：当前位置是否落在锁定行 ----------

  function selectionHitsLock() {
    if (!current) return false;
    const sel = editor.getSelection();
    if (!sel) return false;
    const model = current.model;

    for (let line = sel.startLineNumber; line <= sel.endLineNumber; line++) {
      const lineText = model.getLineContent(line);
      if (!isLockedLine(lineText)) continue;
      // 光标停在行尾之后是安全的：允许在锁定行末尾换行，
      // 否则标记之间没有空行时正文就写不进去了。
      if (sel.isEmpty() && sel.startLineNumber === sel.endLineNumber) {
        if (sel.startColumn > lineText.length) continue;
      }
      return true;
    }
    return false;
  }

  // ---------- 第一道：按键拦截 ----------

  editor.onKeyDown(function (e) {
    const native = e.browserEvent;
    if (native && native.isComposing) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const KEY = monaco.KeyCode;
    const code = e.keyCode;

    const insertsText =
      code === KEY.Enter ||
      code === KEY.Tab ||
      code === KEY.Backspace ||
      code === KEY.Delete ||
      code === KEY.Space ||
      code === KEY.US_SEMICOLON ||
      code === KEY.US_EQUAL ||
      code === KEY.US_COMMA ||
      code === KEY.US_MINUS ||
      code === KEY.US_PERIOD ||
      code === KEY.US_SLASH ||
      code === KEY.US_BACKTICK ||
      code === KEY.US_OPEN_SQUARE_BRACKET ||
      code === KEY.US_BACKSLASH ||
      code === KEY.US_CLOSE_SQUARE_BRACKET ||
      code === KEY.US_QUOTE ||
      (code >= KEY.US_A && code <= KEY.US_Z) ||
      (code >= KEY.Digit0 && code <= KEY.Digit9) ||
      (code >= KEY.Numpad0 && code <= KEY.Numpad9);

    if (!insertsText) return;
    if (!selectionHitsLock()) return;

    // Enter 单独放行：它是唯一"不会把字符拼到锁定行末尾"的输入。
    //
    // 其余键（字母、数字、标点）都往光标处插字符——光标在行尾时，
    // 字符会拼到 <!-- EDIT_START --> 后面，标记就毁了。
    // Enter 会把行断开，新行落在锁定行之后，锁定行本身不变。
    //
    // 这个区分交给第二道防线最终把关（它检查 change.text 是否以换行
    // 开头）；这里提前放行可以避免一次"先回滚再重来"的闪烁。
    if (code === KEY.Enter) return;

    e.preventDefault();
    e.stopPropagation();
    if (opt.onLockBlocked) opt.onLockBlocked();
  });

  // ---------- 第二道：落地后校验 ----------

  editor.onDidChangeModelContent(function (e) {
    if (suppress || !current) return;

    const session = current;
    const prevText = session.text;
    const newText = session.model.getValue();

    // 上一次合法内容里的锁定行（1 基行号）
    const prevLines = prevText.split('\n');
    const lockedLines = new Set();
    for (let i = 0; i < prevLines.length; i++) {
      if (isLockedLine(prevLines[i])) lockedLines.add(i + 1);
    }

    let blocked = false;
    if (lockedLines.size) {
      for (const ch of e.changes) {
        if (touchesLockedContent(ch, prevLines, lockedLines)) {
          blocked = true;
          break;
        }
      }
    }

    if (!blocked) {
      session.text = newText;
      paintLocked(session);
      if (opt.onChange) opt.onChange(session.path, newText, e);
      return;
    }

    // 回滚到上一次合法内容
    const sel = editor.getSelection();
    suppress = true;
    try {
      editor.pushUndoStop();
      editor.executeEdits('skeleton-lock', [
        { range: session.model.getFullModelRange(), text: prevText, forceMoveMarkers: true },
      ]);
      if (sel) {
        const maxLine = session.model.getLineCount();
        const line = Math.min(sel.startLineNumber, maxLine);
        const maxCol = session.model.getLineMaxColumn(line);
        editor.setPosition({ lineNumber: line, column: Math.min(sel.startColumn, maxCol) });
      }
      editor.pushUndoStop();
    } finally {
      suppress = false;
    }

    if (opt.onLockBlocked) opt.onLockBlocked();
  });

  // ---------- 对外接口 ----------

  const handle = {
    editor: editor,
    monaco: monaco,

    /**
     * 打开（或切换）一个文件。
     *
     * text 传 undefined 表示"只切换过去，不要动内容"——切换标签走的就是
     * 这条路径。传字符串才会覆盖 model。
     *
     * 这个区分很重要：早先的写法把 undefined 当空串处理，结果每次切标签
     * 都会把当前文件清空。
     *
     * kind: 'edit' 可编辑 | 'readonly' 只读
     */
    open: function (path, text, kind) {
      const hasText = text !== undefined && text !== null;
      let session = sessions.get(path);

      if (!session) {
        const value = hasText ? String(text) : '';
        const uri = monaco.Uri.parse('fw-file:///' + String(path).replace(/^\/+/, ''));
        const model =
          monaco.editor.getModel(uri) ||
          monaco.editor.createModel(value, languageFor(path), uri);
        session = {
          path: path,
          model: model,
          text: value,
          kind: kind || 'edit',
          decorations: [],
          locked: 0,
          viewState: null,
        };
        sessions.set(path, session);
      } else if (hasText && session.model.getValue() !== String(text)) {
        const value = String(text);
        session.model.setValue(value);
        session.text = value;
      }

      if (kind) session.kind = kind;
      else if (!kind && !session.kind) session.kind = 'edit';

      if (current && current.path === path) {
        editor.updateOptions({ readOnly: session.kind === 'readonly' });
        // 内容可能被外部改过（reload），这里重绘一次锁定装饰
        session.text = session.model.getValue();
        paintLocked(session);
        return session;
      }

      if (current) current.viewState = editor.saveViewState();

      current = session;
      editor.setModel(session.model);
      editor.updateOptions({ readOnly: session.kind === 'readonly' });
      session.text = session.model.getValue();
      paintLocked(session);

      if (session.viewState) editor.restoreViewState(session.viewState);
      else editor.setPosition({ lineNumber: 1, column: 1 });

      editor.focus();
      return session;
    },

    /** 关闭文件：释放 model */
    close: function (path) {
      const session = sessions.get(path);
      if (!session) return;
      sessions.delete(path);
      if (current && current.path === path) {
        current = null;
        editor.setModel(null);
      }
      session.model.dispose();
    },

    /** 当前文件内容 */
    getValue: function () {
      return current ? current.model.getValue() : '';
    },

    getPath: function () {
      return current ? current.path : null;
    },

    /** 当前文件是否可编辑 */
    isReadOnly: function () {
      return !current || current.kind === 'readonly';
    },

    /** 用服务端最新内容覆盖当前文件（冲突恢复 / 重新加载） */
    reload: function (path, text) {      const session = sessions.get(path);
      if (!session) return;
      const value = String(text == null ? '' : text);
      suppress = true;
      try {
        session.model.setValue(value);
        session.text = value;
        paintLocked(session);
      } finally {
        suppress = false;
      }
    },

    /** 标记当前内容已保存（重置脏基线） */
    markSaved: function () {
      if (!current) return;
      current.text = current.model.getValue();
    },

    getLockedCount: function () {
      return current ? current.locked : 0;
    },

    setReadOnly: function (flag) {
      editor.updateOptions({ readOnly: !!flag });
    },

    setTheme: function (name) {
      monaco.editor.setTheme(name === 'light' ? 'fw-light' : 'fw-dark');
    },

    /**
     * 改缩进宽度（跟随账号偏好 u.tab_size）。
     *
     * 只改编辑器选项不够：detectIndentation 在 model 创建时按现有内容猜过一次，
     * 之后 updateOptions 的 tabSize 只影响"按 Tab 插入几个空格"，不影响已有
     * model 的缩进推断。所以这里对新旧 model 都显式设一次。
     */
    setTabSize: function (size) {
      const n = Number(size);
      if (!Number.isFinite(n) || n < 1 || n > 16) return;
      editor.updateOptions({ tabSize: n, insertSpaces: true });
      sessions.forEach(function (session) {
        if (session.model && typeof session.model.updateOptions === 'function') {
          session.model.updateOptions({ tabSize: n, insertSpaces: true });
        }
      });
    },

    /** 关闭全部文件（退出登录时用，释放所有 model） */
    closeAll: function () {
      const paths = Array.from(sessions.keys());
      for (let i = 0; i < paths.length; i++) {
        this.close(paths[i]);
      }
    },

    focus: function () {
      editor.focus();
    },

    format: function () {
      return editor.getAction('editor.action.formatDocument').run();
    },

    /** 灰掉锁定行后，把光标送到 EDIT 区段里第一个空行 */
    gotoEditRegion: function () {
      if (!current) return;
      const model = current.model;
      for (let i = 1; i <= model.getLineCount(); i++) {
        const text = model.getLineContent(i);
        if (/^\s*<!--\s*EDIT_START\s*-->\s*$/.test(text)) {
          editor.setPosition({ lineNumber: Math.min(i + 1, model.getLineCount()), column: 1 });
          editor.revealLineInCenter(i + 1);
          editor.focus();
          return;
        }
      }
    },

    /**
     * 在光标处插入一段文本（组件库用）。
     *
     * 三个细节：
     *
     * 1. 用 executeEdits 而不是 model.setValue —— 前者是一次可撤销的编辑，
     *    用户按 Ctrl+Z 能撤回；后者会把整篇内容当成一次全量替换。
     *
     * 2. 插入后光标位置。优先按 options.anchor 定位：在插入的文本里找到
     *    这段占位文字（如「章节标题」），选中它。用户接着打字就把它替换掉，
     *    不用先选中再打 —— 这是组件库唯一值得做的"贴心"。
     *
     *    没有 anchor（或找不到）时退回 options.cursor：
     *      'inside' 停在第一个开标签之后（<h2>|章节标题</h2>）
     *      'after'  停在片段末尾（分隔线、表情这类不需要填内容的）
     *
     * 3. 骨架行（<!-- EDIT_START --> 那几行）不能碰。落在锁定行上的插入会被
     *    第二道防线整篇回滚 —— 用户看到的是"点了没反应"。所以这里提前挪到
     *    可编辑区段内部，宁可插在区段边缘，也不要静默失败或插进会被丢弃的区域。
     *
     * 返回插入是否成功。只读文件、没有活动模型、没有可编辑区段时返回 false。
     */
    insert: function (text, options) {
      const opt = options || {};
      if (!current || !current.model) return false;
      if (current.kind === 'readonly') return false;

      const value = String(text == null ? '' : text);
      if (!value) return false;

      const range = insertRangeFor(editor);
      if (!range) return false;

      // 插入点若落在锁定行上，挪到可编辑区段内部（见 safeInsertRange）。
      // 拿不到安全位置说明这个文件没有区段标记，插进去也存不下来，直接失败。
      const safe = safeInsertRange(current.model, range);
      if (!safe) return false;

      editor.pushUndoStop();
      editor.executeEdits('insert-component', [
        { range: safe.range, text: (safe.prefix || '') + value, forceMoveMarkers: true },
      ]);
      editor.pushUndoStop();

      placeCaretAfterInsert(current.model, editor, safe, value, opt);

      editor.focus();
      return true;
    },

    layout: function () {
      editor.layout();
    },
  };

  return handle;
}

/**
 * 取插入位置：有选区就替换选区，没有就插在光标处。
 *
 * 返回 Monaco 的 Range。没有活动光标时返回 null（由调用方判失败）。
 */
function insertRangeFor(editor) {
  const sel = editor.getSelection();
  if (sel) return sel;
  const pos = editor.getPosition();
  if (!pos) return null;
  return new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column);
}

/**
 * 把插入范围挪到锁定行之外，**并且落在可编辑区段里面**。
 *
 * 锁定行（<!DOCTYPE>、<html>、四个标记行）被改一下就会触发整篇回滚。
 * 用户把光标放在 <!-- EDIT_START --> 行上再点组件是很自然的动作，
 * 直接失败会显得"按钮坏了"。
 *
 * 但只是"挪到锁定行之后"还不够 —— 如果光标停在 <!-- EDIT_END --> 上，
 * 挪到该行之后就把内容插到了区段外面。那块内容保存时会被丢掉（保存只提交
 * style / editable 两个区段），用户会以为插进去了、实际上什么都没存下来。
 * 这比直接失败更糟，所以必须挪到区段**内部**。
 *
 * 规则（s / e 是 EDIT 区段两个标记的 1 基行号）：
 *
 *   光标在 s 行或 s 行之前  → 插在 s 行末尾之后（区段顶部）
 *   光标在 e 行或 e 行之后  → 插在 e-1 行末尾之后（区段底部）
 *
 * 两种情况都用"在行尾追加一个换行"的方式，锁定行本身一个字符不变。
 * 没有 EDIT 区段时退回 STYLE 区段；两个都没有就放弃（返回 null）。
 *
 * 返回 { range, prefix }；无法安全插入时返回 null。
 */
function safeInsertRange(model, range) {
  const startLine = range.startLineNumber;
  const endLine = Math.min(range.endLineNumber, model.getLineCount());

  // 逐行检查是否碰到锁定行。锁定判定复用 skeleton.js，避免两套规则走偏。
  let hit = false;
  for (let line = startLine; line <= endLine; line++) {
    if (isLockedLine(model.getLineContent(line))) {
      hit = true;
      break;
    }
  }
  if (!hit) return { range: range, prefix: '' };

  // 找可编辑区段（1 基行号）。analyze 给的是 0 基，这里 +1 换算。
  const info = analyze(model.getValue());
  const pair = info.markers.edit || info.markers.style;
  if (!pair) return null; // 没有区段标记，任何插入都可能被丢弃

  const s = pair[0] + 1;
  const e = pair[1] + 1;

  // 区段内一个位置都没有（s 与 e 相邻）时，只能贴着起始标记插
  if (e - s < 2) {
    const col = model.getLineMaxColumn(s);
    return { range: new monaco.Range(s, col, s, col), prefix: '\n' };
  }

  // 选中了别处的内容：把范围收进区段内，保留"替换"的意图
  const isSelection = !(startLine === endLine && range.startColumn === range.endColumn);
  if (isSelection) {
    const fromLine = Math.max(startLine, s + 1);
    const toLine = Math.min(endLine, e - 1);
    if (toLine >= fromLine) {
      return {
        range: new monaco.Range(
          fromLine,
          1,
          toLine,
          model.getLineMaxColumn(toLine),
        ),
        prefix: '',
      };
    }
    // 收不进来（选区整段在区段外）→ 退化成插入
  }

  const anchorLine = startLine <= s ? s : e - 1;
  const col = model.getLineMaxColumn(anchorLine);
  return { range: new monaco.Range(anchorLine, col, anchorLine, col), prefix: '\n' };
}

/**
 * 插入完成后决定光标/选区落点。
 *
 * 优先级：
 *   1. anchor 命中 → 选中那段占位文字（用户直接打字即替换）
 *   2. cursor === 'after' → 光标在插入内容之后
 *   3. 其余（'inside'）→ 光标在第一个开标签之后
 *
 * safe.range 是插入的起点，safe.prefix 是可能补在前面的换行 —— 两者相加
 * 才是片段文本在 model 里的真实起始偏移；再叠加片段内部的相对位置，
 * 就得到锚点/末尾的绝对位置。
 */
function placeCaretAfterInsert(model, editor, safe, value, opt) {
  const offset = model.getOffsetAt(safe.range.getStartPosition()) + (safe.prefix || '').length;
  const valueEnd = offset + value.length;

  if (opt.anchor) {
    const rel = value.indexOf(opt.anchor);
    if (rel !== -1) {
      const from = model.getPositionAt(offset + rel);
      const to = model.getPositionAt(offset + rel + opt.anchor.length);
      editor.setPosition(from);
      editor.setSelection(new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column));
      editor.revealRangeInCenterIfOutsideViewport(
        new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
      );
      return;
    }
  }

  let pos;
  if (opt.cursor === 'after') {
    pos = model.getPositionAt(valueEnd);
  } else {
    const openTag = /^<[a-zA-Z][a-zA-Z0-9-]*(?:"[^"]*"|'[^']*'|[^>"'])*>/.exec(value);
    const relOffset = openTag ? openTag[0].length : 0;
    pos = model.getPositionAt(offset + relOffset);
  }

  editor.setPosition(pos);
  editor.revealPositionInCenterIfOutsideViewport(pos);
}

export { monaco };
