// UI 基础件：提示条与对话框
//
// 站点自己的 fw.ui 依赖 core.js 一整套模块，编辑器用不到那么多。这里写
// 一份最小实现，风格与站点保持一致（深色、直角、细边框）。
//
// 全部用 DOM API 构建，不拼 HTML 字符串——提示里的路径、错误信息都可能含
// 尖括号，拼字符串迟早会漏一处转义。

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

let toastHost = null;

function ensureToastHost() {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = el('div', 'fw-toast-host');
    document.body.appendChild(toastHost);
  }
  return toastHost;
}

/**
 * 轻提示。type: info | success | warn | error
 * 3 秒后自动消失，鼠标悬停时暂停计时。
 */
export function toast(message, type, ms) {
  const host = ensureToastHost();
  const node = el('div', 'fw-toast ' + (type || 'info'));
  node.appendChild(el('span', 'fw-toast-text', message));

  let timer = null;
  const dismiss = function () {
    if (timer) clearTimeout(timer);
    node.classList.add('out');
    setTimeout(function () {
      node.remove();
    }, 180);
  };

  node.addEventListener('click', dismiss);
  node.addEventListener('mouseenter', function () {
    if (timer) clearTimeout(timer);
    timer = null;
  });
  node.addEventListener('mouseleave', function () {
    timer = setTimeout(dismiss, 1200);
  });

  host.appendChild(node);
  timer = setTimeout(dismiss, ms || 3200);
  return dismiss;
}

/**
 * 模态对话框。
 *
 * options:
 *   title     标题
 *   message   正文（纯文本，保留换行）
 *   type      info | warn | danger | success
 *   okLabel   确认按钮文字，默认「确定」
 *   cancelLabel 取消按钮文字；传 null 表示单按钮提示
 *
 * 返回 Promise<boolean>：确认 true，取消/关闭 false。
 */
export function dialog(options) {
  const opt = options || {};

  return new Promise(function (resolve) {
    const overlay = el('div', 'fw-modal-overlay');
    const box = el('div', 'fw-modal' + (opt.type ? ' ' + opt.type : ''));

    box.appendChild(el('div', 'fw-modal-title', opt.title || '提示'));

    if (opt.message) {
      const body = el('div', 'fw-modal-body');
      body.textContent = String(opt.message);
      box.appendChild(body);
    }

    const actions = el('div', 'fw-modal-actions');
    const hasCancel = opt.cancelLabel !== null;

    if (hasCancel) {
      const cancel = el('button', 'fw-btn', opt.cancelLabel || '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', function () {
        close(false);
      });
      actions.appendChild(cancel);
    }

    const ok = el('button', 'fw-btn primary', opt.okLabel || '确定');
    ok.type = 'button';
    ok.addEventListener('click', function () {
      close(true);
    });
    actions.appendChild(ok);
    box.appendChild(actions);

    overlay.appendChild(box);
    document.body.appendChild(overlay);
    requestAnimationFrame(function () {
      overlay.classList.add('show');
    });
    ok.focus();

    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(false);
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        close(true);
      }
    }
    document.addEventListener('keydown', onKey, true);

    function close(result) {
      document.removeEventListener('keydown', onKey, true);
      overlay.classList.remove('show');
      setTimeout(function () {
        overlay.remove();
      }, 160);
      resolve(result);
    }
  });
}

export function confirm(message, options) {
  return dialog(Object.assign({ message: message }, options || {}, { cancelLabel: '取消' }));
}

export function alert(message, options) {
  return dialog(Object.assign({ message: message }, options || {}, { cancelLabel: null }));
}

/**
 * 单行输入框。返回 Promise<string|null>。
 */
export function prompt(options) {
  const opt = options || {};

  return new Promise(function (resolve) {
    const overlay = el('div', 'fw-modal-overlay');
    const box = el('div', 'fw-modal');

    box.appendChild(el('div', 'fw-modal-title', opt.title || '请输入'));

    if (opt.message) {
      const body = el('div', 'fw-modal-body');
      body.textContent = String(opt.message);
      box.appendChild(body);
    }

    const input = el('input', 'fw-input');
    input.type = opt.inputType === 'password' ? 'password' : 'text';
    input.value = opt.value || '';
    // 密码框不参与浏览器的密码管理器，避免和应用外的账号体系混淆
    if (opt.inputType === 'password') {
      input.autocomplete = 'off';
      input.setAttribute('spellcheck', 'false');
    }
    input.placeholder = opt.placeholder || '';
    box.appendChild(input);

    const errEl = el('div', 'fw-modal-error');
    box.appendChild(errEl);

    const actions = el('div', 'fw-modal-actions');
    const cancel = el('button', 'fw-btn', '取消');
    cancel.type = 'button';
    const ok = el('button', 'fw-btn primary', opt.okLabel || '确定');
    ok.type = 'button';

    cancel.addEventListener('click', function () {
      close(null);
    });
    ok.addEventListener('click', function () {
      const v = input.value.trim();
      if (opt.required && !v) {
        errEl.textContent = '不能为空';
        return;
      }
      close(v);
    });

    actions.appendChild(cancel);
    actions.appendChild(ok);
    box.appendChild(actions);

    overlay.appendChild(box);
    document.body.appendChild(overlay);
    requestAnimationFrame(function () {
      overlay.classList.add('show');
      input.focus();
      input.select();
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        ok.click();
      }
    });

    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(null);
      }
    }
    document.addEventListener('keydown', onKey, true);

    function close(result) {
      document.removeEventListener('keydown', onKey, true);
      overlay.classList.remove('show');
      setTimeout(function () {
        overlay.remove();
      }, 160);
      resolve(result);
    }
  });
}

/** 把错误对象转成能给人看的一句话 */
export function errorText(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  if (e.message) return e.message;
  return String(e);
}

/**
 * 多步骤表单对话框（登录 / 注册用）。
 *
 * 为什么不复用 alert/confirm：那个只能显示文本。登录注册要放多个输入框、
 * 切换 tab、内嵌 Cloudflare Turnstile widget（它是脚本渲染的 iframe），
 * 必须能塞任意 DOM。
 *
 * 参数：
 *   title   标题
 *   body    已构建好的 DOM 节点（调用方负责布局）
 *   tabs    [{ id, label }]，可选；给了就渲染成标签页
 *   onTab   (id) => void，切页回调
 *
 * 返回 { close, setBusy, setError, el }
 */
export function panel(options) {
  const opt = options || {};

  const overlay = el('div', 'fw-modal-overlay');
  const box = el('div', 'fw-modal fw-modal-panel' + (opt.type ? ' ' + opt.type : ''));

  const title = el('div', 'fw-modal-title', opt.title || '提示');
  box.appendChild(title);

  // ---- 标签页 ----
  /** @type {Record<string, HTMLElement>} */
  const tabButtons = {};
  let tabBar = null;

  if (Array.isArray(opt.tabs) && opt.tabs.length > 0) {
    tabBar = el('div', 'fw-tabs');
    opt.tabs.forEach(function (t) {
      const btn = el('button', 'fw-tab', t.label);
      btn.type = 'button';
      btn.dataset.tab = t.id;
      btn.addEventListener('click', function () {
        setActiveTab(t.id);
        if (typeof opt.onTab === 'function') opt.onTab(t.id);
      });
      tabBar.appendChild(btn);
      tabButtons[t.id] = btn;
    });
    box.appendChild(tabBar);
  }

  function setActiveTab(id) {
    Object.keys(tabButtons).forEach(function (k) {
      tabButtons[k].classList.toggle('active', k === id);
    });
  }

  if (opt.activeTab) setActiveTab(opt.activeTab);

  // ---- 内容 ----
  const body = el('div', 'fw-modal-panel-body');
  body.appendChild(opt.body);
  box.appendChild(body);

  const errEl = el('div', 'fw-modal-error');
  box.appendChild(errEl);

  // ---- 底部按钮 ----
  const actions = el('div', 'fw-modal-actions');
  const cancel = el('button', 'fw-btn', opt.cancelLabel || '关闭');
  cancel.type = 'button';
  actions.appendChild(cancel);

  if (opt.okLabel) {
    const ok = el('button', 'fw-btn primary', opt.okLabel);
    ok.type = 'button';
    ok.addEventListener('click', function () {
      if (typeof opt.onOk === 'function') opt.onOk();
    });
    actions.appendChild(ok);
  }

  box.appendChild(actions);

  overlay.appendChild(box);
  document.body.appendChild(overlay);
  requestAnimationFrame(function () {
    overlay.classList.add('show');
  });

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.classList.remove('show');
    setTimeout(function () {
      overlay.remove();
    }, 160);
  }

  cancel.addEventListener('click', close);

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  }
  document.addEventListener('keydown', onKey, true);

  return {
    el: box,
    close: close,
    setActiveTab: setActiveTab,
    setError: function (msg) {
      errEl.textContent = msg || '';
    },
    setBusy: function (busy) {
      box.querySelectorAll('input, button').forEach(function (n) {
        n.disabled = !!busy;
      });
    },
    setTitle: function (t) {
      title.textContent = t;
    },
  };
}

/** 相对时间：刚刚 / 3 分钟前 / 2 小时前 / 具体日期 */
export function relativeTime(input) {
  if (!input) return '';
  const t = typeof input === 'number' ? input : Date.parse(input);
  if (!isFinite(t)) return String(input);

  const diff = Date.now() - t;
  if (diff < 0) return '刚刚';
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return min + ' 分钟前';
  const hour = Math.floor(min / 60);
  if (hour < 24) return hour + ' 小时前';
  const day = Math.floor(hour / 24);
  if (day < 30) return day + ' 天前';

  const d = new Date(t);
  const pad = function (n) {
    return String(n).padStart(2, '0');
  };
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
