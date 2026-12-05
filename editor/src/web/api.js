// Face's World 编辑器 —— API 客户端
//
// 全部请求都是同源的：编辑器页面本身由桌面应用从本地资源提供，但它的
// 源（origin）仍然是 https://facesworld.gn0.cc。这样做的原因：
//
//   - 站点会话 Cookie 带 HttpOnly + Secure + SameSite=Lax。跨源 fetch 不会
//     携带 Lax Cookie，所以浏览器里另起一个源去调接口必然登录不上。
//   - 同源还免掉了 CORS 预检，POST 的 Origin 头也天然通过站点的 CSRF 校验。
//
// 因此这里不做任何跨域处理，直接相对路径请求。

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** 401 专用：调用方据此弹登录框 */
export class AuthError extends ApiError {
  constructor(message, body) {
    super(message || '请先登录', 401, body);
    this.name = 'AuthError';
  }
}

async function readBody(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return text;
  }
}

// ============================================================
// 访问令牌
// ============================================================
//
// 本地服务要求令牌，用来区分"应用内部发起的请求"和"本机其他进程 /
// 网页盲 CSRF"。
//
// 令牌由外壳在**文档创建时**注入 sessionStorage（键名 fw:editorToken），
// 不经过 URL —— URL 会进浏览历史、可能进 Referer。这里仍保留读 URL 参数
// 的分支，是为了兼容手工带着 ?__fw_token= 打开的老链接。
//
// 为什么不放请求头里发给所有资源：<link>/<script> 设不了请求头，
// 它们在 URL 上带。fetch 用请求头更干净（不会进 access log 的路径部分）。

const TOKEN_KEY = 'fw:editorToken';

function readToken() {
  try {
    const raw = new URLSearchParams(location.search).get('__fw_token');
    if (raw && /^[a-f0-9]{16,128}$/i.test(raw)) {
      sessionStorage.setItem(TOKEN_KEY, raw);
      return raw;
    }
    const saved = sessionStorage.getItem(TOKEN_KEY);
    if (saved && /^[a-f0-9]{16,128}$/i.test(saved)) return saved;
  } catch (e) {
    // 隐私模式：没有令牌就用空值，服务端会拒绝（属于预期）
  }
  return '';
}

let hostToken = readToken();

/** 把令牌拼进 URL（给 <link>/<script> 用） */
export function withToken(url) {
  if (!hostToken) return url;
  return url + (url.indexOf('?') === -1 ? '?' : '&') + '__fw_token=' + encodeURIComponent(hostToken);
}

function errorMessage(body, fallback) {
  if (body && typeof body === 'object' && body.error) return String(body.error);
  if (typeof body === 'string' && body.trim()) return body.trim().slice(0, 300);
  return fallback;
}

async function request(path, options) {
  const opts = Object.assign({ credentials: 'same-origin' }, options || {});

  // 每个请求都带令牌：本地服务凭它判断请求来自应用内部
  if (hostToken) {
    opts.headers = Object.assign({}, opts.headers || {}, { 'X-FW-Token': hostToken });
  }

  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    throw new ApiError('网络请求失败：' + (e && e.message ? e.message : e), 0, null);
  }

  const body = await readBody(res);

  if (res.status === 401) {
    throw new AuthError(errorMessage(body, '请先登录'), body);
  }
  if (!res.ok) {
    throw new ApiError(errorMessage(body, 'HTTP ' + res.status), res.status, body);
  }
  return body;
}

function postJson(path, payload) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
}

export const api = {
  // ---------- 账号 ----------
  bootstrap() {
    return request('/api/account/bootstrap');
  },

  login(username, password) {
    return postJson('/api/account/login', { username: username, password: password });
  },

  /**
   * 发送邮箱验证码。
   *
   * purpose 决定验证码的用途，站点按用途分开存 KV，所以不能省 ——
   * 注册码和登录码互不通用。
   */
  sendEmailCode(email, purpose) {
    return postJson('/api/account/send-email-code', {
      email: email,
      purpose: purpose || 'register',
    });
  },

  /**
   * 注册账号。
   *
   * 站点要求 4 个必填：username / password / email / emailCode，
   * 外加 Cloudflare Turnstile 的 turnstileToken。
   * website 是蜜罐字段，正常用户留空。
   */
  register(payload) {
    return postJson('/api/account/register', {
      username: payload.username,
      password: payload.password,
      email: payload.email,
      emailCode: payload.emailCode,
      turnstileToken: payload.turnstileToken,
      website: payload.website || '',
    });
  },

  logout() {
    return postJson('/api/account/logout', {});
  },

  // ---------- 列表 ----------
  async listDrafts() {
    const data = await request('/api/draft');
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.drafts)) return data.drafts;
    return [];
  },

  async listPages() {
    const data = await request('/api/page');
    if (data && Array.isArray(data.pages)) return data.pages;
    if (Array.isArray(data)) return data;
    return [];
  },

  // ---------- 内容 ----------
  /**
   * 读取可编辑页面。
   * 返回 { content, style, editable, hasStyleBoundary, hasEditBoundary }
   */
  async getPageContent(path) {
    return request('/api/page/content?path=' + encodeURIComponent(path));
  },

  /** 公开的原始源码（只读场景用） */
  async getPageSource(path) {
    const res = await fetch('/api/page/source?path=' + encodeURIComponent(path), {
      credentials: 'same-origin',
      headers: hostToken ? { 'X-FW-Token': hostToken } : {},
    });
    if (res.status === 404) throw new ApiError('文件不存在', 404, null);
    if (!res.ok) throw new ApiError('读取失败（HTTP ' + res.status + '）', res.status, null);
    return res.text();
  },

  /** 板式 CSS */
  async getThemeContent(path) {
    return request('/api/meta/theme-content?path=' + encodeURIComponent(path));
  },

  saveThemeContent(path, content) {
    return postJson('/api/meta/theme-content', { path: path, content: content });
  },

  /**
   * 保存页面。
   *
   * 有两种写法，互斥：
   *   { path, style, editable }  只改两个标记区段（推荐，也是默认）
   *   { path, content }          整篇覆盖，仅对没有标记的文件有效
   */
  savePage(payload) {
    return postJson('/api/page/content', payload);
  },

  // ---------- 历史 ----------
  async listHistory(path, limit) {
    const q = '/api/page/history?path=' + encodeURIComponent(path);
    return request(limit ? q + '&limit=' + limit : q);
  },

  async getRevision(path, sha) {
    return request(
      '/api/page/revision-content?path=' + encodeURIComponent(path) + '&sha=' + encodeURIComponent(sha),
    );
  },

  // ---------- 工作流 ----------
  createDraft(payload) {
    return postJson('/api/draft', payload);
  },

  submitReview(path) {
    return postJson('/api/review/submit', { path: path });
  },

  editCopy(path) {
    return postJson('/api/page/edit-copy', { path: path });
  },

  deletePage(path) {
    return postJson('/api/page/delete', { path: path });
  },

  renameDraft(path, newName) {
    return postJson('/api/draft/rename', { path: path, newName: newName });
  },
};
