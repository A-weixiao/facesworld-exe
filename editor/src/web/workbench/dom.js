// 视图层：DOM 小工具
//
// 改造前 app.js 里到处是 5 行的 createElement + className + textContent +
// appendChild 样板，同一个模式重复了上百次。这里收成一个 `el()`。
//
// 刻意不支持 innerHTML：提示里的路径、标题、错误信息都可能含尖括号，
// 用字符串拼 HTML 迟早会漏一处转义（ui.js 的注释里也写过同样的话）。

/**
 * 建元素。
 *
 *   el('div', 'side-section')
 *   el('span', null, '文本')
 *   el('button', 'btn primary', '保存', { type: 'button', title: 'Ctrl+S' })
 *
 * 第四个参数是属性表：属性名直接 setAttribute，`on` 开头的当事件。
 */
export function el(tag, className, text, attrs) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k.length > 2 && k.slice(0, 2) === 'on' && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'hidden') {
        node.hidden = !!v;
      } else if (k === 'disabled') {
        node.disabled = !!v;
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  return node;
}

/** 一次性 append 多个子节点（自动跳过 null/undefined）。 */
export function append(parent, ...children) {
  for (const c of children) {
    if (c) parent.appendChild(c);
  }
  return parent;
}

/** 清空容器并返回它，便于 `clear(host); ...` */
export function clear(node) {
  if (node) node.innerHTML = '';
  return node;
}

/** 只在条件成立时返回节点，否则返回 null（配合 append 跳过）。 */
export function when(cond, node) {
  return cond ? node : null;
}
