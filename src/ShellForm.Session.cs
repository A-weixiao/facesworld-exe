using Microsoft.Web.WebView2.Core;

namespace FacesWorld;

internal sealed partial class ShellForm
{

    // ============================================================
    // 复用站点的登录 / 登出
    // ============================================================
    //
    // 编辑器跑在 127.0.0.1，站点在 facesworld.gn0.cc，两者不同源：
    // 站点的 js/account.js 无法被编辑器 import，DOM/CSS/CSP 也不通用。
    //
    // 曾经的做法是编辑器自己实现一份登录注册面板，代价是要把站点的认证
    // 逻辑复制一份并各自演进 —— 站点那边有邮箱登录、协议勾选、邮箱可用性
    // 实时校验、Turnstile，编辑器里只有用户名 + 密码，还多出一套视觉。
    //
    // 现在改成：编辑器说"我要登录"，宿主切到维基视图，调站点自己的
    // fw.openAuth()。用户看到的就是网站那个登录框，一处维护。
    //
    // 登录成功后站点会派发 authchange 事件、并把 Set-Cookie 写进维基
    // WebView 的 Cookie 容器；宿主监听该事件，把会话同步给本地代理，
    // 再切回编辑器 —— 这样编辑器一回来就是已登录状态。

    private bool _siteAuthWaiting;

    private async Task OpenSiteAuthAsync(string mode)
    {
        if (_siteAuthWaiting)
        {
            // 已经在等登录结果了：再点一次不该叠一套流程
            return;
        }

        var core = _webWiki.CoreWebView2;
        if (core is null)
        {
            Log.Warn("站点视图还没就绪，无法弹出登录框");
            return;
        }

        _siteAuthWaiting = true;

        try
        {
            // 切到维基：登录框是站点的 DOM，必须让用户看得见它。
            await SwitchViewAsync(false);

            var modeLiteral = mode == "register" ? "register" : "login";

            // 装一个 authchange 监听：站点登录成功后派发该事件，
            // 我们据此知道"该把会话同步回来了"。
            //
            // 两点讲究：
            //
            //   1. 每次请求都重装，并带一个随机 token。
            //      用户可能点了登录又点取消，然后再点一次。若只在第一次装、
            //      靠一个布尔标记去重，第一次留下的监听会在很久以后某次
            //      无关的 authchange 上触发，把编辑器强行切回前台。
            //
            //   2. 只有 token 仍等于本轮值的监听才有权上报。
            //      重装时旧监听即便没被摘掉，也会因 token 对不上而静默退出。
            var token = Guid.NewGuid().ToString("N");

            // 用插值把 token 与 mode 注入脚本。JS 里用单引号包住，
            // token 是纯十六进制、mode 只有两个可能值，都不需要额外转义。
            var script = $$"""
                (function () {
                  try {
                    if (!window.fw || !window.fw.openAuth) {
                      return 'no-openAuth';
                    }

                    // 先清理上一轮可能残留的监听
                    if (typeof window.__fwAuthCleanup === 'function') {
                      try { window.__fwAuthCleanup(); } catch (e) {}
                    }

                    window.__fwAuthToken = '{{token}}';

                    function onAuthChange() {
                      // 已被新一轮请求作废
                      if (window.__fwAuthToken !== '{{token}}') return;
                      window.__fwAuthToken = '';
                      if (typeof window.__fwAuthCleanup === 'function') {
                        window.__fwAuthCleanup();
                      }
                      try {
                        window.chrome.webview.postMessage({ type: 'fw:site-auth-done' });
                      } catch (e) {}
                    }

                    window.__fwAuthCleanup = function () {
                      window.removeEventListener('authchange', onAuthChange);
                      window.__fwAuthCleanup = null;
                    };

                    window.addEventListener('authchange', onAuthChange);
                    window.fw.openAuth('{{modeLiteral}}');
                    return 'opened';
                  } catch (e) { return 'error:' + e.message; }
                })()
                """;

            var result = await core.ExecuteScriptAsync(script);
            Log.Info("请站点弹出登录框（" + modeLiteral + "）：" + result);

            // 兜底：用户可能在登录框里点取消，也可能只是想先看看。
            // 超时后解除等待标记并摘掉监听，避免之后永远点不动、
            // 也避免残留监听在下一次 authchange 上误触发。
            _ = Task.Delay(TimeSpan.FromMinutes(10)).ContinueWith(async _ =>
            {
                _siteAuthWaiting = false;
                try
                {
                    if (_webWiki.CoreWebView2 is { } c)
                    {
                        await c.ExecuteScriptAsync(
                            "(function(){"
                                + "window.__fwAuthToken='';"
                                + "if (typeof window.__fwAuthCleanup === 'function') { window.__fwAuthCleanup(); }"
                                + "})()"
                        );
                    }
                }
                catch (Exception)
                {
                    // 页面可能已经导航走了，忽略
                }
            });
        }
        catch (Exception ex)
        {
            _siteAuthWaiting = false;
            Log.Warn("请求站点登录框失败", ex);
        }
    }

    /// <summary>
    /// 由站点执行退出登录。
    ///
    /// 会话 Cookie 归站点所有，编辑器手里那份只是宿主注入的副本 ——
    /// 自己在本地删掉没有意义，站点那边的 Cookie 还在。所以必须回站点
    /// 调 /api/account/logout。
    /// </summary>
    private async Task SiteLogoutAsync()
    {
        var core = _webWiki.CoreWebView2;
        if (core is null) return;

        try
        {
            // 回维基视图执行，这样用户能看到确实退出了
            await SwitchViewAsync(false);

            await core.ExecuteScriptAsync(
                """
                (function () {
                  try {
                    if (window.fw && window.fw.logout) { window.fw.logout(); return 'logout'; }
                    fetch('/api/account/logout', { method: 'POST', credentials: 'same-origin' })
                      .then(function () { location.reload(); });
                    return 'fetch';
                  } catch (e) { return 'error:' + e.message; }
                })()
                """
            );

            // 站点清掉 Cookie 之后，代理手里的那一份必须跟着清。
            //
            // 代理的 CookieContainer 是**第三个**会话存储（维基窗口一份、
            // 编辑器 WebView2 一份、它自己一份）。只在站点侧登出的话，
            // 编辑器接下来的 /api 请求仍然带着旧 sid 转发 ——
            // 用户以为退出了，实际还在用上一个账号写页面。
            //
            // 也要在等站点真正清完之后再清，所以这里同步执行一次；
            // 页面跳转触发的 SyncSessionToEditorAsync 会把空集合写进来，
            // 两条路都能收敛到"没有会话"。
            _server?.ClearSessionCookies();
        }
        catch (Exception ex)
        {
            Log.Warn("站点退出登录失败", ex);
        }
    }

    /// <summary>
    /// 站点登录完成：同步会话 → 切回编辑器 → 让它重新拉一次用户状态。
    /// </summary>
    private async Task OnSiteAuthDoneAsync()
    {
        _siteAuthWaiting = false;

        var wikiCore = _webWiki.CoreWebView2;
        if (wikiCore is not null)
        {
            await SyncSessionToEditorAsync(wikiCore);
        }

        // 用户在编辑器里点的登录，登录完就该回到编辑器继续手上的事
        if (_webEditor is not null)
        {
            await SwitchViewAsync(true);

            if (_webEditor.CoreWebView2 is { } editorCore)
            {
                _ = editorCore.ExecuteScriptAsync(
                    "window.__fwReloadSession && window.__fwReloadSession();"
                );
            }
        }
    }
}
