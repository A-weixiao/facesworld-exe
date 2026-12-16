using Microsoft.Web.WebView2.Core;

namespace FacesWorld;

internal sealed partial class ShellForm
{

    // ============================================================
    // 标题栏
    // ============================================================

    /// <summary>
    /// 装配自绘标题栏并接线。
    ///
    /// 布局（左 → 右）：
    ///   页面名称  「站点 ▾」 … [头像 用户名]  最小化 最大化 关闭
    ///
    /// 「站点」是一个下拉菜单而不是按钮组：站点有主站/沙盒/下载/职员/其他
    /// 五个入口，平铺会把标题栏挤满，做成一个下拉最省地方，也符合
    /// "左上角那个应用菜单按钮"的直觉。
    /// </summary>
    private void BuildTitleBar()
    {
        _titleBar.Dock = DockStyle.Top;
        _titleBar.Height = AppTitleBar.DefaultHeight;

        _titleBar.SiteClicked += (_, _) => ShowSiteMenu();
        _titleBar.AccountClicked += async (_, _) => await OnAccountClickedAsync();
        _titleBar.MinimizeClicked += (_, _) => WindowState = FormWindowState.Minimized;

        _titleBar.MaximizeClicked += (_, _) =>
        {
            WindowState =
                WindowState == FormWindowState.Maximized
                    ? FormWindowState.Normal
                    : FormWindowState.Maximized;
        };

        _titleBar.CloseClicked += (_, _) => Close();
        _titleBar.DragRequested += (_, _) => StartDragMove();

        Controls.Add(_titleBar);

        // 不要 BringToFront()。
        //
        // WinForms 的停靠按 Controls 集合的**逆序**解析（index 大的先停），
        // 而 BringToFront() 会把控件挪到 index 0 → 它变成最后停靠的那个。
        // Dock.Top 的标题栏一旦最后停靠，就拿不到顶部空间，只能浮在
        // 已经铺满的 WebView 上 —— 网页顶部 40px 被永久盖住。
        //
        // 现在的顺序：Add(_webWiki) 在前、Add(_titleBar) 在后，
        // 于是标题栏先停靠、占走顶部 40px，WebView 用剩余的 Fill。
    }

    /// <summary>
    /// 「站点」下拉菜单。
    ///
    /// 直接导航到各子站首页。用当前窗口打开而不是外部浏览器——
    /// 这是同一个站点的不同分区，跳出去再跳回来体验很割裂。
    /// </summary>
    private void ShowSiteMenu()
    {
        var menu = CreateThemedMenu();

        void Add(string text, string url, bool isCurrent = false)
        {
            var item = new ToolStripMenuItem(text)
            {
                // 当前站点用正文色标出来，其余用次要色
                ForeColor = isCurrent ? _theme.Text : _theme.TextMuted,
            };
            item.Click += (_, _) => NavigateWiki(url);
            menu.Items.Add(item);
        }

        var host = new Uri(_homeUrl).Host;
        var currentSite = SiteOf(host);

        Add("主站", _homeUrl, currentSite == "");
        Add("沙盒站", SubUrl("sandbox"), currentSite == "sandbox");
        Add("下载站", SubUrl("download"), currentSite == "download");
        Add("职员站", SubUrl("admin"), currentSite == "admin");
        Add("其他站点", SubUrl("other"), currentSite == "other");

        menu.Items.Add(new ToolStripSeparator());
        Add("页面搜索", _homeUrl.TrimEnd('/') + "/search");
        Add("用户搜索", _homeUrl.TrimEnd('/') + "/users");

        menu.Items.Add(new ToolStripSeparator());

        var editorItem = new ToolStripMenuItem(_editorMode ? "回到维基" : "打开编辑器")
        {
            ForeColor = _theme.TextMuted,
        };
        editorItem.Click += async (_, _) => await SwitchViewAsync(!_editorMode);
        menu.Items.Add(editorItem);

        // 菜单贴着标题栏上的「站点」按钮弹出。
        //
        // 用按钮的实际屏幕矩形，不要写死坐标 —— 标题长度随页面变化，
        // 按钮位置也跟着变，写死会让菜单贴在窗口左边而不是按钮下面。
        menu.Show(SiteMenuAnchor());
    }

    /// <summary>
    /// 新建一个跟随当前主题的菜单。
    ///
    /// 两个菜单（站点下拉、右键菜单）共用，避免各自写一套配色 ——
    /// 那正是"切主题后有些地方还是黑的"的来源。
    /// </summary>
    private ContextMenuStrip CreateThemedMenu()
    {
        return new ContextMenuStrip
        {
            BackColor = _theme.Bg,
            ForeColor = _theme.Text,
            ShowImageMargin = false,
            Renderer = new ThemedMenuRenderer(_theme),
            Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular),
        };
    }

    /// <summary>
    /// 计算菜单弹出点：站点按钮的左下角。
    ///
    /// 菜单是 WinForms 控件，Show(Point) 收的是**屏幕坐标**，
    /// 而 _siteRect 是相对标题栏的客户坐标，必须换算。
    /// </summary>
    private Point SiteMenuAnchor()
    {
        var r = _titleBar.SiteButtonScreenRect;
        return new Point(r.Left, r.Bottom);
    }

    /// <summary>从 host 判断属于哪个子站，主站返回空串。</summary>
    private static string SiteOf(string host)
    {
        foreach (var prefix in new[] { "sandbox", "download", "admin", "other" })
        {
            if (host.StartsWith(prefix + ".", StringComparison.OrdinalIgnoreCase)) return prefix;
        }
        return "";
    }

    /// <summary>
    /// 判断一个 URL 是否属于本应用所服务的站点（含子站）。
    ///
    /// 用后缀匹配而不是 Contains/StartsWith：后者会把
    /// facesworld.gn0.cc.evil.com 这种"形似域名"误判成站内，
    /// 而这里正是决定"留在应用内还是交给系统"的地方 —— 判错的代价
    /// 是把攻击者页面当成站内页面留在 WebView 里。
    /// </summary>
    private bool IsSiteUrl(string? url)
    {
        if (string.IsNullOrEmpty(url)) return false;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return false;

        var siteHost = new Uri(_homeUrl).Host;
        var host = uri.Host;

        return host.Equals(siteHost, StringComparison.OrdinalIgnoreCase)
            || host.EndsWith("." + siteHost, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>拼出子站地址。用主站 host 推导，不额外硬编码域名。</summary>
    private string SubUrl(string prefix)
    {
        try
        {
            var u = new Uri(_homeUrl);
            var host = u.Host;
            // 已经带子站前缀时先剥掉，避免 sandbox.sandbox.…
            foreach (var p in new[] { "sandbox.", "download.", "admin.", "other." })
            {
                if (host.StartsWith(p, StringComparison.OrdinalIgnoreCase))
                {
                    host = host.Substring(p.Length);
                    break;
                }
            }
            var b = new UriBuilder(u) { Host = prefix + "." + host };
            return b.Uri.ToString();
        }
        catch (Exception)
        {
            return _homeUrl;
        }
    }

    /// <summary>
    /// 在维基视图里导航。
    ///
    /// 只补 __fw_host=<端口>。令牌不进 URL —— 它由
    /// AddScriptToExecuteOnDocumentCreatedAsync 注入 sessionStorage，
    /// 每次文档创建都会重新注入，站内跳转后依然可用。
    ///
    /// 这是"站内跳转后仍然认得应用"的关键，且不把凭据写进历史记录。
    /// </summary>
    private void NavigateWiki(string url)
    {
        var core = _webWiki.CoreWebView2;
        if (core is null) return;

        var server = _server;
        if (server is not null)
        {
            var sep = url.Contains('?') ? '&' : '?';
            url = url + sep + "__fw_host=" + server.Port;
        }

        core.Navigate(url);
    }
}
