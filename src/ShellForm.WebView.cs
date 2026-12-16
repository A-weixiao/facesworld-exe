using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace FacesWorld;

internal sealed partial class ShellForm
{

    // ============================================================
    // WebView2 初始化
    // ============================================================
    private async Task InitWikiAsync()
    {
        try
        {
            // 用户数据放 LocalAppData，不要把缓存写进程序目录
            // （程序可能装在 Program Files，没有写权限）
            var userData = Path.Combine(StateDir, "WebView2");
            Directory.CreateDirectory(userData);

            var env = await CoreWebView2Environment.CreateAsync(null, userData);
            await _webWiki.EnsureCoreWebView2Async(env);

            ConfigureWebView(_webWiki, isEditor: false);

            // 把访问令牌注入到站点页面的 sessionStorage，而不是拼进 URL。
            //
            // 为什么不能拼 URL：URL 会进 WebView2 的浏览历史库、可能进
            // Referer 头、也会出现在任何"复制链接"操作里。令牌是"这个请求
            // 来自应用内部"的唯一凭据，泄露出去等于让本机任何程序都能借
            // 代理以登录用户身份操作。
            //
            // 站点的 js/host-detect.js 会先看 URL 参数、再看 sessionStorage
            // （键名 fw:hostToken）。所以这里注入 sessionStorage 之后，
            // URL 里就完全不需要令牌了。
            //
            // AddScriptToExecuteOnDocumentCreatedAsync 在每个文档创建时执行，
            // 早于页面任何脚本，所以 host-detect.js 读得到。
            if (_webWiki.CoreWebView2 is { } bootCore && _server is { } bootServer)
            {
                var port = bootServer.Port;
                var token = bootServer.Token;

                var bootstrap =
                    "(function(){try{"
                    + "sessionStorage.setItem('fw:hostPort','" + port + "');"
                    + "sessionStorage.setItem('fw:hostToken','" + token + "');"
                    + "}catch(e){}})();";

                await bootCore.AddScriptToExecuteOnDocumentCreatedAsync(bootstrap);
            }

            // 下载拦截：把从站点下的资源包直接落到 resourcepacks，
            // 用户点一下就能用，不用自己找下载文件夹再挪过来。
            //
            // 但"落进去"等于"下次启动会执行包里的代码"，所以：
            //   · 只接管本站来源（站外 zip 交给浏览器按正常方式下载）
            //   · 落盘前要用户明确确认
            // 详情见 PackDownloads 文件头的说明。
            if (_webWiki.CoreWebView2 is { } wikiCore)
            {
                PackDownloads.Attach(
                    wikiCore,
                    _packs,
                    OnPacksChanged,
                    new Uri(_homeUrl).Host,
                    ConfirmInstallPack
                );
            }

            _webWiki.Source = new Uri(WikiUrlWithHost());
        }
        catch (Exception ex)
        {
            ShowFallback(
                _webWiki,
                "无法启动内嵌浏览器",
                "WebView2 运行时可能没有安装。\n\n"
                    + "请安装后重试：\nhttps://go.microsoft.com/fwlink/p/?LinkId=2124703\n\n"
                    + "错误信息："
                    + ex.Message,
                _homeUrl
            );
        }
    }

    private async Task InitEditorAsync(WebView2 web, EditorServer server)
    {
        var userData = Path.Combine(StateDir, "WebView2Editor");
        Directory.CreateDirectory(userData);

        var env = await CoreWebView2Environment.CreateAsync(null, userData);
        await web.EnsureCoreWebView2Async(env);

        ConfigureWebView(web, isEditor: true);

        // 编辑器的消息通道。
        //
        // 编辑器与站点不同源，站点的认证 UI（js/account.js）没法被它直接
        // 复用。所以编辑器只表达"我要登录 / 我要退出"，由宿主切到维基视图、
        // 调用站点自己那套 fw.openAuth()，用户面对的是和网站完全同一个
        // 登录框。登录完成后宿主再把会话同步回编辑器并切回来。
        //
        // 为什么不让宿主主动推：编辑器页面加载完成之前，
        // window.__fwApplyHostTheme 还不存在，推过去的消息会丢。
        // 让它就绪后自己来要，宿主这里只负责应答。
        if (web.CoreWebView2 is { } editorCore)
        {
            editorCore.WebMessageReceived += (_, e) =>
            {
                try
                {
                    var raw = e.WebMessageAsJson;
                    if (raw is null) return;

                    if (raw.IndexOf("fw:need-theme", StringComparison.Ordinal) != -1)
                    {
                        PushThemeToEditor();
                        return;
                    }

                    if (raw.IndexOf("fw:open-site-auth", StringComparison.Ordinal) != -1)
                    {
                        var mode = raw.IndexOf("register", StringComparison.Ordinal) != -1
                            ? "register"
                            : "login";
                        _ = OpenSiteAuthAsync(mode);
                        return;
                    }

                    if (raw.IndexOf("fw:site-logout", StringComparison.Ordinal) != -1)
                    {
                        _ = SiteLogoutAsync();
                    }
                }
                catch (Exception ex)
                {
                    Log.Warn("处理编辑器消息失败", ex);
                }
            };
        }

        // 令牌注入 sessionStorage，而不是拼在 URL 里。
        //
        // 编辑器的 api.js 会从 sessionStorage 的 fw:editorToken 读令牌，
        // 之后所有 fetch 带请求头、所有 <link>/<script> 带查询参数。
        //
        // 为什么不再用 URL 参数（原先是 ?__fw_token=…）：
        //   · URL 会进 WebView2 的浏览历史库
        //   · 页面里的相对资源、跳转可能把它带到 Referer
        //   · 令牌是访问本地服务的唯一凭据，不该出现在这些地方
        //
        // 注入发生在文档创建时，早于页面脚本，所以 api.js 一定读得到。
        if (web.CoreWebView2 is { } bootCore)
        {
            var bootstrap =
                "(function(){try{"
                + "sessionStorage.setItem('fw:editorToken','" + server.Token + "');"
                + "}catch(e){}})();";

            await bootCore.AddScriptToExecuteOnDocumentCreatedAsync(bootstrap);
        }

        web.Source = new Uri($"http://127.0.0.1:{server.Port}/__editor/");
    }

    private void ConfigureWebView(WebView2 web, bool isEditor)
    {
        var core = web.CoreWebView2;
        if (core is null) return;

        var settings = core.Settings;

        // 去掉一切"这是个浏览器"的痕迹：
        //   右键菜单      → 关掉（默认菜单里有"检查""另存为""打印""查看源代码"）
        //   状态栏        → 关掉（左下角那条链接预览）
        //   自动填充      → 关掉（会弹浏览器的密码保存提示）
        //   密码保存      → 关掉（同上，弹窗是浏览器样式）
        settings.AreDefaultContextMenusEnabled = false;
        settings.IsStatusBarEnabled = false;
        settings.IsGeneralAutofillEnabled = false;
        settings.IsPasswordAutosaveEnabled = false;
        settings.IsSwipeNavigationEnabled = false;

        // 编辑器要能按 F12 排查问题（应用还没正式分发，先留着）；
        // 维基视图保持关闭，避免普通读者误触。
        settings.AreDevToolsEnabled = isEditor;

        // 保留：键盘快捷键（F5 / Ctrl+F / Ctrl+滚轮缩放）、缩放控制
        settings.AreBrowserAcceleratorKeysEnabled = true;
        settings.IsZoomControlEnabled = true;
        settings.IsPinchZoomEnabled = true;

        core.ContextMenuRequested += (_, e) => OnContextMenuRequested(web, e);

        // 网页里 postMessage 过来的信号（主题变化、标题变化）
        if (!isEditor)
        {
            core.WebMessageReceived += (_, e) =>
            {
                try
                {
                    var raw = e.WebMessageAsJson;
                    if (raw is null) return;

                    // 主题/标题变化
                    if (raw.IndexOf("fw:probe", StringComparison.Ordinal) != -1)
                    {
                        _ = SyncTitleFromWiki();
                        return;
                    }

                    // 账户区出现（登录状态可读了）
                    if (raw.IndexOf("fw:account", StringComparison.Ordinal) != -1)
                    {
                        // 稍等一下：账户区刚插进来时头像 <img> 可能还没解码完，
                        // SyncTitleFromWiki 里的取图脚本会自己重试。
                        _ = SyncTitleFromWiki();
                        return;
                    }

                    // 站点那边的登录框完成了登录（脚本注入的一次性 authchange 监听）
                    if (raw.IndexOf("fw:site-auth-done", StringComparison.Ordinal) != -1)
                    {
                        _ = OnSiteAuthDoneAsync();
                    }
                }
                catch (Exception ex)
                {
                    Log.Warn("处理网页消息失败", ex);
                }
            };
        }

        // 新窗口请求：站内链接在本窗口打开，站外交给系统浏览器。
        //
        // 这里曾经无条件 OpenExternal —— 注释写着"站内照常在本窗口打开"，
        // 代码却把每一个新窗口请求（包括站内链接的 target="_blank"）都
        // 推给了系统浏览器，用户点一个站内链接就被弹出应用。
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;

            // 站内：让当前 WebView 自己导航过去，留在应用里
            if (IsSiteUrl(e.Uri))
            {
                try
                {
                    core.Navigate(e.Uri);
                }
                catch (Exception ex)
                {
                    Log.Warn("站内新窗口导航失败", ex);
                }
                return;
            }

            OpenExternal(e.Uri);
        };

        if (!isEditor)
        {
            core.NavigationCompleted += async (_, e) =>
            {
                if (!e.IsSuccess)
                {
                    ShowFallback(
                        web,
                        "页面加载失败",
                        "没能连接到 Face's World 维基。\n\n"
                            + "可能是网络问题，或者站点正在维护。\n\n"
                            + "地址："
                            + _homeUrl,
                        _homeUrl
                    );
                    return;
                }

                // 网页自己的账户按钮在应用里是多余的：标题栏已经有账户区，
                // 而网页那个位置会被窗口按钮压住。顺带修正左侧栏定位。
                await ApplyAppStylesAsync(core);

                // 把维基窗口的会话 Cookie 同步给编辑器代理。
                //
                // 三套独立的 Cookie 存储：
                //   维基 WebView2 / 编辑器 WebView2 / EditorServer 的 CookieContainer
                // 用户在维基登录，编辑器那侧一点都收不到，于是永远显示"未登录"。
                // 这里在每次导航完成后同步一次 —— 登录、登出、切换账号都会
                // 触发导航，正好覆盖所有会话状态变化的时机。
                await SyncSessionToEditorAsync(core);

                // 观察主题/标题变化，让标题栏跟着变
                await InstallThemeWatcherAsync(core);

                // 读标题与主题，刷新自绘标题栏
                await SyncTitleFromWiki();

                // 账户区是异步渲染的：页面 onload 时 account.js 才开始
                // 请求 /api/account/bootstrap，拿到用户信息后才往 .account-area
                // 里插 .acc-user。所以在 NavigationCompleted 里同步一次
                // 只能读到"未登录"，要等它出现后再补一次。
                //
                // 用轮询而不是监听 DOM：账户区由站点自己的模块创建，
                // 应用这边没必要为它装一个 MutationObserver（主题观察器
                // 已经装了，但它监听的是 documentElement 与 head）。
                _ = SyncAccountWhenReadyAsync(core);
            };
        }
    }
    /// <summary>
    /// 注入应用内样式（仅美化项）。
    ///
    /// 只在应用内注入，浏览器访客不受影响。
    /// </summary>
    private static async Task ApplyAppStylesAsync(CoreWebView2 core)
    {
        var css = AppStyles.Build();

        var script =
            "(function(){"
            + "var id='__fw_app_styles';"
            + "var old=document.getElementById(id);"
            + "if(old)old.remove();"
            + "var s=document.createElement('style');"
            + "s.id=id;"
            + "s.textContent=" + JsonSerializer.Serialize(css) + ";"
            + "document.head.appendChild(s);"
            + "return 'ok';"
            + "})()";

        try
        {
            await core.ExecuteScriptAsync(script);
        }
        catch (Exception ex)
        {
            Log.Warn("注入应用内样式失败", ex);
        }
    }
}
