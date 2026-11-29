// 组件库数据：可插入到正文里的 HTML 片段
//
// 内容以站点现状为准，逐条对照过：
//   · css/common.css 里真实存在的类（不存在的类插进去等于没样式）
//   · sandbox/tutorial.html 里给创作者的实际写法
//
// 每个组件给这几样东西：
//   id        唯一标识
//   name      显示名（用户认的名字）
//   group     分组（侧栏按组渲染）
//   snippet   插入到光标的文本
//   anchor    占位文字。插入后这段文字会被选中，用户直接打字就替换掉它
//             （不需要填内容的组件不给 anchor）
//   cursor    'inside' | 'after'
//             没有 anchor 时的兜底：inside 停在第一个开标签之后，
//             after 停在片段末尾
//
// 为什么把数据独立成一个文件：组件会随站点演进而增删，改这一个文件即可，
// 不用碰视图代码。视图只管按 group 分组渲染。
//
// snippet 里的占位文字用中文，因为这站面向中文创作者 —— 他插进来的东西
// 最好能直接看懂要改哪里，而不是看到 "lorem ipsum"。

/**
 * 组件定义。
 *
 * 分组顺序 = 写一篇页面的顺序：先标题正文，再列表表格，再引用强调，
 * 再配图，最后是评级卡和代码。侧栏因此从"最常用的"往下排。
 */
export const COMPONENTS = [
  // ============================================================
  // 文本
  // ============================================================

  {
    id: 'h2',
    name: '章节标题',
    group: '文本',
    // 站点的章节标题就是 h2（.region-content h2），不是 h3、也不是
    // 早期的 .h3-title —— 那个类已经从 common.css 删掉了。
    snippet: '<h2>章节标题</h2>\n',
    anchor: '章节标题',
    cursor: 'inside',
  },
  {
    id: 'sub-head',
    name: '子章节标题',
    group: '文本',
    // 子节用 div.sub-head 而不是 h3：common.css 没有 h3 的规则，
    // 教程里明确写的是 <div class="sub-head">。
    snippet: '<div class="sub-head">子章节标题</div>\n',
    anchor: '子章节标题',
    cursor: 'inside',
  },
  {
    id: 'p',
    name: '段落',
    group: '文本',
    snippet: '<p>段落内容</p>\n',
    anchor: '段落内容',
    cursor: 'inside',
  },
  {
    id: 'strong',
    name: '加粗',
    group: '文本',
    snippet: '<strong>强调文字</strong>',
    anchor: '强调文字',
    cursor: 'inside',
  },
  {
    id: 'em',
    name: '斜体',
    group: '文本',
    snippet: '<em>斜体文字</em>',
    anchor: '斜体文字',
    cursor: 'inside',
  },
  {
    id: 's',
    name: '删除线',
    group: '文本',
    snippet: '<s>已删除的内容</s>',
    anchor: '已删除的内容',
    cursor: 'inside',
  },
  {
    id: 'u',
    name: '下划线',
    group: '文本',
    // 站点没有 u 的样式，下划线只能靠行内样式。
    snippet: '<span style="text-decoration: underline;">下划线文字</span>',
    anchor: '下划线文字',
    cursor: 'inside',
  },
  {
    id: 'code',
    name: '行内代码',
    group: '文本',
    snippet: '<code>代码</code>',
    anchor: '代码',
    cursor: 'inside',
  },

  // ============================================================
  // 结构
  // ============================================================

  {
    id: 'ul',
    name: '无序列表',
    group: '结构',
    snippet: '<ul>\n  <li>第一项</li>\n  <li>第二项</li>\n  <li>第三项</li>\n</ul>\n',
    anchor: '第一项',
    cursor: 'inside',
  },
  {
    id: 'ol',
    name: '有序列表',
    group: '结构',
    snippet: '<ol>\n  <li>第一项</li>\n  <li>第二项</li>\n  <li>第三项</li>\n</ol>\n',
    anchor: '第一项',
    cursor: 'inside',
  },
  {
    id: 'simple-list',
    name: '条目列表',
    group: '结构',
    // 带虚线分隔、没有圆点的列表，总览页那种（.simple-list）。
    snippet: '<ul class="simple-list">\n  <li>第一条</li>\n  <li>第二条</li>\n</ul>\n',
    anchor: '第一条',
    cursor: 'inside',
  },
  {
    id: 'hr',
    name: '分隔线',
    group: '结构',
    // 自闭合标签，没有可填的占位文字，光标停在它后面
    snippet: '<hr class="hr-divider">\n',
    cursor: 'after',
  },
  {
    id: 'table',
    name: '内容表格',
    group: '结构',
    snippet:
      '<table class="wiki-content-table">\n' +
      '  <tr>\n' +
      '    <th>表头一</th>\n' +
      '    <th>表头二</th>\n' +
      '  </tr>\n' +
      '  <tr>\n' +
      '    <td>数据一</td>\n' +
      '    <td>数据二</td>\n' +
      '  </tr>\n' +
      '</table>\n',
    anchor: '表头一',
    cursor: 'inside',
  },
  {
    id: 'toc',
    name: '页内目录',
    group: '结构',
    // .wiki-toc 是两列网格，每个 <div> 是一列；这里先给一列，
    // 需要更多列时复制整段 <div>。
    snippet:
      '<div class="wiki-toc">\n' +
      '  <div>\n' +
      '    <div class="wiki-toc-title">分组标题</div>\n' +
      '    <ul>\n' +
      '      <li><a href="#section-1">第一节</a></li>\n' +
      '      <li><a href="#section-2">第二节</a></li>\n' +
      '    </ul>\n' +
      '  </div>\n' +
      '</div>\n',
    anchor: '分组标题',
    cursor: 'inside',
  },
  {
    id: 'details',
    name: '折叠块',
    group: '结构',
    // 用浏览器原生 <details>，不需要 JS。内容必须包一层
    // .collapsible-content，否则每个段落会各带一个卡片边框。
    snippet:
      '<details class="collapsible-block">\n' +
      '  <summary>点击展开</summary>\n' +
      '  <div class="collapsible-content">\n' +
      '    <p>折叠的内容</p>\n' +
      '  </div>\n' +
      '</details>\n',
    anchor: '点击展开',
    cursor: 'inside',
  },
  {
    id: 'tabs',
    name: '标签页',
    group: '结构',
    // data-tab 的值必须与面板一一配对；active 标记默认展开的那个。
    snippet:
      '<div class="wiki-tabs">\n' +
      '  <ul class="wiki-tabs-nav">\n' +
      '    <li class="active"><a href="#" data-tab="tab-1">标签一</a></li>\n' +
      '    <li><a href="#" data-tab="tab-2">标签二</a></li>\n' +
      '  </ul>\n' +
      '  <div class="wiki-tabs-content">\n' +
      '    <div class="wiki-tab-pane active" data-tab="tab-1">\n' +
      '      <p>第一个标签的内容</p>\n' +
      '    </div>\n' +
      '    <div class="wiki-tab-pane" data-tab="tab-2">\n' +
      '      <p>第二个标签的内容</p>\n' +
      '    </div>\n' +
      '  </div>\n' +
      '</div>\n',
    anchor: '标签一',
    cursor: 'inside',
  },

  // ============================================================
  // 引用与强调
  // ============================================================

  {
    id: 'quote',
    name: '引用块',
    group: '引用与强调',
    snippet: '<div class="styled-quote">\n  <p>引用的内容</p>\n</div>\n',
    anchor: '引用的内容',
    cursor: 'inside',
  },
  {
    id: 'quote-dark',
    name: '暗色引用块',
    group: '引用与强调',
    // 暗色版是 dark-styled-quote，不是早先猜的 rules-quote（那个类不存在）。
    snippet: '<div class="dark-styled-quote">\n  <p>引用的内容</p>\n</div>\n',
    anchor: '引用的内容',
    cursor: 'inside',
  },
  {
    id: 'block-light',
    name: '亮色区块',
    group: '引用与强调',
    snippet: '<div class="lightblock">\n  <p>需要轻度强调的内容</p>\n</div>\n',
    anchor: '需要轻度强调的内容',
    cursor: 'inside',
  },
  {
    id: 'block-dark',
    name: '暗色区块',
    group: '引用与强调',
    snippet: '<div class="darkblock">\n  <p>深色背景上的强调内容</p>\n</div>\n',
    anchor: '深色背景上的强调内容',
    cursor: 'inside',
  },
  {
    id: 'notice',
    name: '提示框',
    group: '引用与强调',
    // .region-content .notice-box 是页面内的提示框（红色左边线），
    // 文字要包一层 .text，否则拿不到字号与颜色。
    snippet:
      '<div class="notice-box">\n' +
      '  <div class="text"><strong>注意</strong>：这里写需要提醒的内容。</div>\n' +
      '</div>\n',
    anchor: '需要提醒的内容',
    cursor: 'inside',
  },

  // ============================================================
  // 媒体
  // ============================================================

  {
    id: 'img',
    name: '图片块 · 右浮动',
    group: '媒体',
    // 浮动图片后面必须跟一个 clear:both，否则后面的内容会跟着浮。
    // 教程里专门用一段警告讲了这件事，模板直接把它带上。
    snippet:
      '<div class="scp-image-block block-right">\n' +
      '  <div class="image-wrap">\n' +
      '    <img src="/local--files/文件名" alt="图片说明">\n' +
      '  </div>\n' +
      '  <div class="scp-image-caption">图片说明</div>\n' +
      '</div>\n' +
      '<div style="clear:both;"></div>\n',
    anchor: '文件名',
    cursor: 'inside',
  },
  {
    id: 'img-left',
    name: '图片块 · 左浮动',
    group: '媒体',
    snippet:
      '<div class="scp-image-block block-left">\n' +
      '  <div class="image-wrap">\n' +
      '    <img src="/local--files/文件名" alt="图片说明">\n' +
      '  </div>\n' +
      '  <div class="scp-image-caption">图片说明</div>\n' +
      '</div>\n' +
      '<div style="clear:both;"></div>\n',
    anchor: '文件名',
    cursor: 'inside',
  },
  {
    id: 'img-inline',
    name: '行内图片',
    group: '媒体',
    // 不做浮动、不做悬浮放大，用于"用图片做链接"这类场景。
    snippet: '<img src="/local--files/文件名" alt="图片说明" style="max-width: 100%;">\n',
    anchor: '文件名',
    cursor: 'inside',
  },
  {
    id: 'face',
    name: '内联表情',
    group: '媒体',
    // 站点实际生效的写法是 .face-icon + .eq/.mouth（教程正文里的
    // 演示与真实页面都是这个）。教程代码块里那段 inline-smile 是旧写法，
    // common.css 里没有对应规则。
    snippet:
      '<span class="face-icon face-smile"><span class="eq">=</span><span class="mouth">)</span></span>',
    cursor: 'after',
  },

  // ============================================================
  // 评级卡
  // ============================================================

  {
    id: 'rating-region',
    name: '评级卡 · 区域',
    group: '评级卡',
    // 三种卡结构一致，只是 kind / 默认标签不同。
    // pct 先写 0 表示"还没评"——比编一个假数值诚实，用户照着改成真实值。
    snippet:
      '<rating-card kind="survival" level="safe" grade="0" code="Region =) -0" name="区域名称">\n' +
      '  <r-row pct="0">安全</r-row>\n' +
      '  <r-row pct="0">稳定</r-row>\n' +
      '  <r-row pct="0">宜居</r-row>\n' +
      '  <r-row pct="0">危险存在</r-row>\n' +
      '</rating-card>\n',
    anchor: '区域名称',
    cursor: 'inside',
  },
  {
    id: 'rating-entity',
    name: '评级卡 · 生物',
    group: '评级卡',
    snippet:
      '<rating-card kind="creature" level="low" grade="B" code="Entity 0" name="生物名称">\n' +
      '  <r-row pct="0">危险度</r-row>\n' +
      '  <r-row pct="0">智力</r-row>\n' +
      '  <r-row pct="0">体型</r-row>\n' +
      '  <r-row pct="0">分布</r-row>\n' +
      '</rating-card>\n',
    anchor: '生物名称',
    cursor: 'inside',
  },
  {
    id: 'rating-object',
    name: '评级卡 · 物品',
    group: '评级卡',
    snippet:
      '<rating-card kind="object" level="mid" grade="Ⅲ" code="Object-0" name="物品名称">\n' +
      '  <r-row pct="0">危险度</r-row>\n' +
      '  <r-row pct="0">实用性</r-row>\n' +
      '  <r-row pct="0">稀有度</r-row>\n' +
      '  <r-row pct="0">稳定性</r-row>\n' +
      '</rating-card>\n',
    anchor: '物品名称',
    cursor: 'inside',
  },

  // ============================================================
  // 代码
  // ============================================================

  {
    id: 'code-block',
    name: '代码块',
    group: '代码',
    // 站点没有给 <pre> 定义统一样式（教程页的 .tut-code 只在那一个页面
    // 的 <style> 里）。所以这里把样式写成行内，色值全取 CSS 变量，
    // 深浅色主题都能跟着走，插进去立刻是对的。
    snippet:
      '<pre style="background: var(--bg-card); border: 1px solid var(--border-light); ' +
      'border-radius: 4px; padding: 12px 16px; overflow-x: auto; ' +
      'font-family: var(--font-mono); font-size: 0.82rem; line-height: 1.7; ' +
      'color: var(--text-secondary); white-space: pre; tab-size: 2;">' +
      '<code>代码内容</code></pre>\n',
    anchor: '代码内容',
    cursor: 'inside',
  },
];

/** 按 group 分组，保持定义顺序。 */
export function groupComponents(list) {
  const order = [];
  const map = new Map();

  for (const c of list || COMPONENTS) {
    if (!map.has(c.group)) {
      map.set(c.group, []);
      order.push(c.group);
    }
    map.get(c.group).push(c);
  }

  return order.map(function (g) {
    return { group: g, items: map.get(g) };
  });
}

/** 按 id 查组件。 */
export function findComponent(id) {
  return (
    COMPONENTS.find(function (c) {
      return c.id === id;
    }) || null
  );
}
