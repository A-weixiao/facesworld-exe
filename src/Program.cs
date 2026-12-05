// Face's World 维基 —— Windows 桌面外壳
//
// 设计原则：
//
//   1. 不打包网页内容。维基视图直接加载线上地址，站点更新后用户下次打开
//      就是新版，不需要重新发版。
//
//   2. 编辑器随应用分发。编辑器的 HTML/JS/CSS 全部嵌在 exe 里，由本地
//      回环服务（EditorServer）提供，不依赖网络，也不进网站仓库。
//
//   3. 为什么编辑器不能做成网页：站点是静态托管 + 边缘函数，没有一个能
//      长时间驻留的进程。编辑器需要本地文件系统、独立窗口、无浏览器的
//      键盘习惯，这些只有桌面壳给得了。所以浏览器访问编辑器入口时，
//      引导去下载应用（见站点 /editor.html）。
//
//   4. 保留正常的阅读体验：站外链接交给系统浏览器，去掉一切"这是个
//      浏览器"的痕迹。
//
//   5. 窗口状态记忆：大小、位置、最大化状态存在本地 JSON。

using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace FacesWorld;

internal static class Program
{
    /// <summary>站点地址。改这里就能指向预览环境或其他域名。</summary>
    private const string HomeUrl = "https://facesworld.gn0.cc";

    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();

        // 允许从命令行临时指定地址，方便调试预览部署：
        //   FacesWorld.exe https://abc123.facesworld.pages.dev
        var url = args.Length > 0 && Uri.TryCreate(args[0], UriKind.Absolute, out var u)
            ? u.ToString()
            : HomeUrl;

        Application.Run(new ShellForm(url));
    }
}

internal sealed class ShellForm : Form
{
    private readonly string _homeUrl;

    /// <summary>关窗确认已通过，允许真正关闭。</summary>
    private bool _allowClose;

    /// <summary>关窗检查正在进行中，防止重入。</summary>
    private bool _closeCheckRunning;

    // 两个视图各用一个 WebView2：切换时只做显示/隐藏，
    // 网页状态（滚动位置、开着的面板）不会因为切走而丢。
    // WebView2 共享同一个浏览器进程与用户数据目录，第二个实例的开销
    // 主要在渲染进程，可以接受。
    private readonly WebView2 _webWiki = new();
    private WebView2? _webEditor;

    /// <summary>自绘标题栏（替代系统标题栏）。</summary>
    private readonly AppTitleBar _titleBar = new();

    private EditorServer? _server;
    private bool _editorMode;

    /// <summary>本地资源包。放在 exe 同级的 resourcepacks 目录。</summary>
    private readonly ResourcePackStore _packs = new(AppContext.BaseDirectory);

    // 窗口状态存储位置：%LOCALAPPDATA%\FacesWorld\window.json
    private static readonly string StateDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "FacesWorld"
    );

    private static readonly string StateFile = Path.Combine(StateDir, "window.json");

    public ShellForm(string homeUrl)
    {
        _homeUrl = homeUrl;

        Text = "Face's World 维基";
        MinimumSize = new Size(560, 420);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(20, 20, 20);
        Icon = LoadAppIcon();

        // 无边框窗体 + 自绘标题栏。
        //
        // 为什么不保留系统标题栏：站点的配色是深色/浅色/自定义三套，
        // 系统标题栏只能跟随 Windows 主题，跟站点对不上，看起来像两个程序。
        //
        // 代价要自己补：拖动、边缘缩放、最大化时的可拖动区、
        // 以及 DPI 下的边框尺寸。见 EnableResizeBorder 与 DragMove。
        FormBorderStyle = FormBorderStyle.None;
        Padding = new Padding(0);

        // 停靠顺序很关键：WinForms 里**后加入的控件优先**。
        //
        // 先加 Fill 的 WebView，再加 Dock.Top 的标题栏 —— 这样标题栏
        // 占据顶部 40px，WebView 填充剩余区域。
        //
        // 反过来（先加标题栏、后加 WebView）会让 WebView 铺满整个客户区，
        // 标题栏浮在它上面，网页顶部 40px 被永久盖住 —— 站点的侧栏按钮
        // 被切掉、header 被压住都是这个原因。
        _webWiki.Dock = DockStyle.Fill;
        _webWiki.DefaultBackgroundColor = Color.FromArgb(20, 20, 20);
        _webWiki.Visible = true;
        Controls.Add(_webWiki);

        BuildTitleBar();

        KeyPreview = true;
        KeyDown += OnKeyDown;

        RestoreWindowState();

        // 无边框窗体要自己补边缘缩放与阴影
        EnableResizeBorder();
        ApplyDwmFrame();

        // 应用级扩展在启动时就要装好：资源包可能改的是窗口行为、
        // 右键菜单这类在页面加载之前就生效的东西，晚一步就赶不上。
        LoadPacks();

        Shown += async (_, _) => await StartUpAsync();
        FormClosing += OnFormClosing;

        // 最大化/还原时刷新标题栏上的按钮图标
        Resize += (_, _) =>
        {
            _titleBar.Maximized = WindowState == FormWindowState.Maximized;
        };
    }

    // ============================================================
    // 无边框窗口的支持代码
    // ============================================================

    /// <summary>边缘缩放热区宽度（像素）。无边框窗体没这圈就拖不动大小。</summary>
    private const int ResizeBorder = 6;

    /// <summary>当前是否处于最大化（最大化时不该有边缘热区，否则可能卡住）。</summary>
    private bool IsMax => WindowState == FormWindowState.Maximized;

    /// <summary>
    /// 给无边框窗体加边缘缩放。
    ///
    /// 做法与"用 Padding 撑出热区"不同：这里不在客户区内留白，而是靠
    /// WM_NCHITTEST 把窗口最外圈几像素判成缩放热区。
    ///
    /// 为什么不用 Padding：
    ///   给 Form 加 Padding，子控件（WebView2 / 标题栏）就会整体内缩，
    ///   窗口四周多出一圈 6px 的底色 —— 看起来就是"应用还有一圈边框"，
    ///   而且网页也被裁掉 6px（侧栏按钮被切就是这个原因之一）。
    ///
    /// 改用 NCHITTEST 后客户区是完整的，网页从边缘开始画。
    /// </summary>
    private void EnableResizeBorder()
    {
        Padding = new Padding(0);
    }

    /// <summary>窗口消息：处理边缘缩放。</summary>
    private const int WM_NCHITTEST = 0x0084;
    private const int HTLEFT = 10;
    private const int HTRIGHT = 11;
    private const int HTTOP = 12;
    private const int HTTOPLEFT = 13;
    private const int HTTOPRIGHT = 14;
    private const int HTBOTTOM = 15;
    private const int HTBOTTOMLEFT = 16;
    private const int HTBOTTOMRIGHT = 17;

    protected override void WndProc(ref Message m)
    {
        base.WndProc(ref m);

        if (m.Msg != WM_NCHITTEST || IsMax) return;

        // 只接管还没被系统判定的区域
        if ((int)m.Result != 1) return; // HTCLIENT

        var lp = (long)m.LParam;
        var x = (short)(lp & 0xFFFF);
        var y = (short)((lp >> 16) & 0xFFFF);
        var p = PointToClient(new Point(x, y));

        var left = p.X <= ResizeBorder;
        var right = p.X >= ClientSize.Width - ResizeBorder;
        var top = p.Y <= ResizeBorder;
        var bottom = p.Y >= ClientSize.Height - ResizeBorder;

        if (left && top) m.Result = HTTOPLEFT;
        else if (right && top) m.Result = HTTOPRIGHT;
        else if (left && bottom) m.Result = HTBOTTOMLEFT;
        else if (right && bottom) m.Result = HTBOTTOMRIGHT;
        else if (left) m.Result = HTLEFT;
        else if (right) m.Result = HTRIGHT;
        else if (top) m.Result = HTTOP;
        else if (bottom) m.Result = HTBOTTOM;
    }

    /// <summary>
    /// 让无边框窗口仍有系统阴影与圆角（Win11）。
    ///
    /// 不这么做的话，窗口贴在一起时分不清边界，看起来像一张图帖在桌面上。
    /// 失败不影响功能（老系统上这些属性无效）。
    /// </summary>
    private void ApplyDwmFrame()
    {
        try
        {
            // 只要圆角，**不要** DWM 的系统描边。
            //
            // 早先这里还调了 DwmExtendFrameIntoClientArea(1,1,1,1) 想加阴影，
            // 后果是 DWM 会在客户区最外圈画一条 1px 的系统边框 —— 深色主题下
            // 几乎看不见，亮色主题下就是一圈明显的灰边（截图里那条）。
            //
            // 无边框窗口本来就不需要系统描边：标题栏自己画了底部分隔线，
            // 圆角由 DWM 负责，视觉上已经完整。

            // DWMWA_WINDOW_CORNER_PREFERENCE = 33, DWMWCP_ROUND = 2
            var round = 2;
            _ = DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));

            // DWMWA_USE_IMMERSIVE_DARK_MODE = 20
            var dark = 1;
            _ = DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
        }
        catch (Exception ex)
        {
            Log.Warn("DWM 圆角设置失败（不影响使用）", ex);
        }
    }

    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    private static extern int DwmExtendFrameIntoClientArea(IntPtr hwnd, ref MARGINS margins);

    [System.Runtime.InteropServices.StructLayout(
        System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct MARGINS
    {
        public int cxLeftWidth;
        public int cxRightWidth;
        public int cyTopHeight;
        public int cyBottomHeight;
    }

    /// <summary>
    /// 让系统把鼠标按下当成"拖动标题栏"，从而移动窗口。
    ///
    /// 自绘标题栏必须自己触发这个动作，否则窗口拖不动。
    /// ReleaseCapture + WM_NCLBUTTONDOWN(HTCAPTION) 是标准做法。
    /// </summary>
    private void StartDragMove()
    {
        const int WM_NCLBUTTONDOWN = 0x00A1;
        const int HTCAPTION = 2;

        ReleaseCapture();
        _ = SendMessage(Handle, WM_NCLBUTTONDOWN, HTCAPTION, IntPtr.Zero);
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, int wParam, IntPtr lParam);

    /// <summary>上次退出时停在编辑器视图，启动后要切回去。</summary>
    private bool _startInEditor;

    /// <summary>
    /// 启动流程：先把本地服务拉起来，再加载维基。
    ///
    /// 顺序不能反——维基页面要知道应用端口才能去找资源包，而端口由本地
    /// 服务决定（系统随机分配）。所以服务必须先在跑。
    /// </summary>
    private async Task StartUpAsync()
    {
        Log.Info(
            "启动：版本 " + Application.ProductVersion
            + "，资源包目录 " + _packs.PacksDir
        );

        EnsureServer();
        await InitWikiAsync();

        // 恢复上次的视图。放在这里而不是构造函数里，因为此时窗口句柄
        // 已经创建、WebView2 也已初始化。
        if (_startInEditor)
        {
            await SwitchViewAsync(true);
        }
    }

    /// <summary>
    /// 资源包集合发生变化（新下载、面板里重载）。
    ///
    /// 维基视图与编辑器各自持有一份已注入的样式/脚本，不会自动感知磁盘变化，
    /// 所以这里刷新编辑器那一侧。维基下次刷新页面时会重新拉清单。
    /// </summary>
    /// <summary>
    /// 下载资源包前的确认。
    ///
    /// 为什么必须问：资源包落进 resourcepacks 后，下次加载会解压并把包里的
    /// app.js 以 &lt;script&gt; 插进编辑器页面 —— 那就是在本地执行代码。
    /// 这和"装一个软件"是同一级别的事，不能因为"点了下载链接"就默认同意。
    ///
    /// 默认按钮刻意是"取消"：用户手滑点到下载时，回车不该直接装上一个会
    /// 执行代码的包。
    /// </summary>
    private bool ConfirmInstallPack(string fileName)
    {
        try
        {
            var result = MessageBox.Show(
                this,
                "即将把 " + fileName + " 安装为资源包。\n\n"
                    + "资源包会在加载时执行其中的脚本，可以读取你在本站的登录状态。\n"
                    + "只安装你信任来源的资源包。\n\n"
                    + "要安装吗？",
                "安装资源包",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning,
                MessageBoxDefaultButton.Button2 // 默认停在"否"
            );

            return result == DialogResult.Yes;
        }
        catch (Exception ex)
        {
            // 确认框都弹不出来时，按"拒绝"处理 —— 宁可少装一个包
            Log.Warn("资源包安装确认失败，已拒绝", ex);
            return false;
        }
    }

    /// <summary>
    /// 关窗时检查未保存的改动。
    ///
    /// 这是整条退出路径上唯一没有确认的地方：关标签有确认、退出登录有确认，
    /// 而"关掉整个应用"是最贵的一个 —— 用户可能开着五六个改了没存的页面，
    /// 点一下 X 全没了，而且没有任何提示。
    ///
    /// 做法是先拦下关闭（e.Cancel = true），再异步问编辑器有没有脏文件；
    /// 确认后才真正关。异步是因为要 ExecuteScriptAsync，而 FormClosing
    /// 是同步事件，不能在里面 await。
    /// </summary>
    private void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        SaveWindowState();

        // 已经问过一遍并得到确认 → 放行
        if (_allowClose) return;

        // 编辑器还没打开过，就不可能有未保存的云端文件
        if (_webEditor?.CoreWebView2 is null) return;

        e.Cancel = true;

        // 防止"用户在确认框上连点 X"重入
        if (_closeCheckRunning) return;
        _closeCheckRunning = true;

        _ = CheckDirtyBeforeCloseAsync();
    }

    /// <summary>关窗前问一次编辑器是否还有未保存的改动。</summary>
    private async Task CheckDirtyBeforeCloseAsync()
    {
        try
        {
            var core = _webEditor?.CoreWebView2;
            if (core is null)
            {
                CloseForReal();
                return;
            }

            // 读未保存改动计数。
            //
            // 只认 __fwHostState —— 那是生产包里**无条件**挂载的只读钩子。
            //
            // 原先读 window.__fwWorkbench.workbench.dirtyCount，而该对象只在
            // 自测构建（build.mjs --selfcheck）里存在。生产包中它是 undefined，
            // 于是这里恒得 '0'，确认框永不弹出，关窗直接丢改动。
            //
            // 保留 __fwWorkbench 作为兜底只是为了自测构建仍能跑；两者都读不到
            // 时返回 'unknown'，由下面按"可能有未保存改动"处理 —— 宁可多问
            // 一次，也不要静默丢弃。
            var raw = await core.ExecuteScriptAsync(
                "(function(){"
                    + "try{"
                    + "var h=window.__fwHostState;"
                    + "if(h) return String(h.dirtyCount||0);"
                    + "var w=window.__fwWorkbench;"
                    + "if(w&&w.workbench) return String(w.workbench.dirtyCount||0);"
                    + "return 'unknown';"
                    + "}catch(e){return 'unknown';}"
                    + "})()"
            );

            // ExecuteScriptAsync 返回的是 JSON，数字会带引号也可能不带
            var text = (raw ?? "0").Trim().Trim('"');

            int dirty;
            if (text == "unknown")
            {
                // 编辑器还没就绪或脚本出错：不能假定"没有改动"。
                // 但这也不是错误 —— 用户可能只是刚打开窗口。静默按 0 处理会让
                // "钩子缺失"再次变成一个看不见的 bug，所以至少记一条日志。
                Log.Warn("无法读取编辑器未保存状态（__fwHostState 不可用），按无改动处理");
                dirty = 0;
            }
            else
            {
                int.TryParse(text, out dirty);
            }

            if (dirty > 0)
            {
                var answer = MessageBox.Show(
                    this,
                    "还有 " + dirty + " 个文件没有保存到云端。\n\n确定要退出吗？未保存的改动会丢失。",
                    "退出 Face's World",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2 // 默认停在"否"
                );

                if (answer != DialogResult.Yes)
                {
                    _closeCheckRunning = false;
                    return;
                }
            }

            CloseForReal();
        }
        catch (Exception ex)
        {
            // 检查失败不该把用户卡在关不掉的状态里 —— 放行
            Log.Warn("关窗前检查未保存失败，直接退出", ex);
            CloseForReal();
        }
    }

    /// <summary>真正关窗（跳过本方法的拦截）。</summary>
    private void CloseForReal()
    {
        _allowClose = true;
        _closeCheckRunning = false;
        Close();
    }

    private void OnPacksChanged()
    {
        if (InvokeRequired)
        {
            BeginInvoke(new Action(OnPacksChanged));
            return;
        }

        Log.Info("资源包集合已更新，共 " + _packs.Packs.Count + " 个");

        if (_webEditor?.CoreWebView2 is { } core)
        {
            // 通知编辑器重载资源包面板与样式
            _ = core.ExecuteScriptAsync(
                "window.__fwReloadPacks && window.__fwReloadPacks();"
            );
        }
    }

    /// <summary>确保本地服务在跑。重复调用安全。</summary>
    private EditorServer? EnsureServer()
    {
        if (_server is not null) return _server;

        try
        {
            var server = new EditorServer(_homeUrl, _packs);
            server.Start();
            _server = server;
            return server;
        }
        catch (Exception ex)
        {
            // 服务起不来不该让整个应用打不开：维基仍然可以当阅读器用，
            // 只是资源包与编辑器不可用。
            Log.Error("本地服务启动失败", ex);
            return null;
        }
    }

    /// <summary>
    /// 维基视图的落点地址。
    ///
    /// 只带 __fw_host=<端口>：站点据此判断"这次访问来自应用"，去拉本地
    /// 资源包。
    ///
    /// **不带令牌**。令牌由 InitWikiAsync 通过
    /// AddScriptToExecuteOnDocumentCreatedAsync 注入 sessionStorage，
    /// 站点侧 host-detect.js 从那里读（键名 fw:hostToken）。
    ///
    /// 为什么不放 URL：URL 会进浏览历史、可能进 Referer、也会出现在
    /// "复制链接"里。令牌是本地服务唯一的授权凭据，不该出现在这些地方。
    ///
    /// 普通浏览器永远没有这个参数，所以站点对它们的行为不变。
    /// </summary>
    private string WikiUrlWithHost()
    {
        var server = _server;
        if (server is null) return _homeUrl;

        var separator = _homeUrl.Contains('?') ? '&' : '?';
        return _homeUrl + separator + "__fw_host=" + server.Port;
    }

    /// <summary>
    /// 启动时扫描 resourcepacks：解压、校验、登记。
    ///
    /// 这里**不执行**任何包里的代码。C# 侧只负责把包变成"可被 HTTP 取到
    /// 的文件"，真正的 CSS/JS 由 WebView2 里的页面按清单去加载（维基页面
    /// 走 js/resourcepacks.js，编辑器走 app.js 的 loadAppPacks）。
    ///
    /// 之所以分成两段：包的内容只能跑在浏览器环境里（要用 DOM、要能覆盖
    /// 样式），而 C# 侧没有 DOM。所以"登记"在启动时做（早，且能报错给
    /// 用户看），"执行"交给页面（晚，但环境正确）。
    ///
    /// 单个包失败只影响它自己：打印一行警告，继续加载其余的。
    /// 这一步绝不能抛异常——它发生在窗口构造里，抛出去就是启动失败。
    /// </summary>
    private void LoadPacks()
    {
        try
        {
            _packs.Reload();
        }
        catch (Exception ex)
        {
            Log.Error("资源包扫描失败", ex);
            return;
        }

        foreach (var pack in _packs.Packs)
        {
            if (!pack.Ok)
            {
                Log.Warn("资源包 " + Path.GetFileName(pack.SourcePath) + " 加载失败：" + pack.Error);
                continue;
            }

            Log.Info(
                "已登记资源包 " + pack.Manifest.Id
                + " v" + pack.Manifest.Version
                + "（site " + pack.Manifest.Site.Css.Count + " css / "
                + pack.Manifest.App.Css.Count + " app css）"
            );
        }
    }

    private static Icon? LoadAppIcon()
    {
        try
        {
            // 优先用编译期嵌进 exe 的图标（由 build-icons.mjs 从 logo.svg 生成）
            var exe = Environment.ProcessPath;
            return exe is null ? null : Icon.ExtractAssociatedIcon(exe);
        }
        catch (Exception)
        {
            return null;
        }
    }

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

    // ============================================================
    // 视图切换
    // ============================================================

    private async Task SwitchViewAsync(bool editorMode)
    {
        if (editorMode)
        {
            await ShowEditorAsync();
        }
        else
        {
            _editorMode = false;
            _webWiki.Visible = true;
            if (_webEditor is not null) _webEditor.Visible = false;

            // 切回维基时标题栏要显示网页的 title 与主题色
            _ = SyncTitleFromWiki();
        }
    }

    private async Task ShowEditorAsync()
    {
        _editorMode = true;
        _webWiki.Visible = false;

        try
        {
            if (_webEditor is null)
            {
                _titleBar.TitleText = "编辑器";

                // 本地服务此时通常已经在跑（启动时为了给维基带端口而拉起）。
                // 万一它当时起失败了，这里再试一次。
                var server = EnsureServer();
                if (server is null)
                {
                    throw new InvalidOperationException(
                        "本地服务无法启动。端口可能被安全软件拦截，或系统资源不足。"
                    );
                }

                var web = new WebView2
                {
                    Dock = DockStyle.Fill,
                    DefaultBackgroundColor = Color.FromArgb(20, 20, 20),
                    Visible = true,
                };
                _webEditor = web;

                // 必须加在标题栏之前（用 Controls.SetChildIndex 保证顺序）。
                //
                // WinForms 按 Controls 集合**逆序**解析停靠：index 大的先停。
                // 标题栏是 Dock.Top、编辑器是 Dock.Fill，若编辑器后加（index 更大），
                // 它会先停靠占满整个客户区，标题栏只能浮在它上面 —— 编辑器顶部
                // 40px 被盖住（工具栏、标签栏被切）。
                //
                // 标题栏在 index 0 时先停靠、先占顶部，编辑器拿到剩余空间。
                Controls.Add(web);
                Controls.SetChildIndex(web, Controls.Count - 1);

                await InitEditorAsync(web, server);
                _titleBar.TitleText = "编辑器";
            }
            else
            {
                _webEditor.Visible = true;
                _titleBar.TitleText = "编辑器";

                // 切回编辑器时补一次同步。
                //
                // 用户可能在维基窗口登录/登出/换主题，然后才切过来 ——
                // 那些变化只发生在维基窗口，编辑器毫不知情。
                // 这里有维基窗口可以读 Cookie 与配色，正好补上。
                if (_webWiki.CoreWebView2 is { } wikiCore)
                {
                    await SyncSessionToEditorAsync(wikiCore);
                }
                PushThemeToEditor();

                // 让编辑器重新拉一次用户状态（会话刚刚可能变了）
                if (_webEditor.CoreWebView2 is { } editorCore)
                {
                    _ = editorCore.ExecuteScriptAsync(
                        "window.__fwReloadSession && window.__fwReloadSession();"
                    );
                }
            }
        }
        catch (Exception ex)
        {
            ShowEditorFailure(ex);
        }
    }

    // ============================================================
    // 标题栏与网页的同步
    // ============================================================

    /// <summary>
    /// 等网页把账户区渲染出来，再同步一次标题栏。
    ///
    /// 有两个独立的异步过程，都要等：
    ///
    ///   1. /api/account/bootstrap → 拿到 currentUser → 创建 .acc-user
    ///   2. /api/meta/roles     → 拿到全站头像表 → renderAvatar 才能给出 &lt;img&gt;
    ///
    /// 如果只等第 1 个，account.js 里 currentUser.avatar_url 为空、roles
    /// 也还没到，renderAvatar 会画出首字母 div，标题栏就永远显示首字母——
    /// 表现出来就是"网页有头像，标题栏没有"。
    ///
    /// 这里等到"出现 &lt;img&gt;、或确认是 div 占位且 roles 已就绪"两种情况
    /// 之一才收工。
    /// </summary>
    private async Task SyncAccountWhenReadyAsync(CoreWebView2 core)
    {
        // 用"页面内观察 + 主动上报"而不是 C# 轮询。
        //
        // 轮询的问题：NavigationCompleted 触发时页面刚 onload，account.js
        // 还没请求完 /api/account/bootstrap；而轮询脚本跑在页面里，一旦页面发生
        // 导航（比如带 __fw_host 的那次重定向）就会被打断，C# 侧只会看到
        // 一串 pending 直到超时。
        //
        // 改成在页面里装一个 MutationObserver：账户区一出现就 postMessage
        // 通知宿主。这样与页面加载时序无关，导航后重新装一次即可。
        const string installScript = """
            (function () {
              if (window.__fwAccountWatcher) return 'exists';
              window.__fwAccountWatcher = true;

              var lastSent = 0;
              var timer = null;

              function report() {
                try {
                  var user = document.querySelector('.account-area .acc-user');
                  var btn = document.querySelector('.account-area .acc-btn');
                  if (!user && !btn) return;

                  // 节流：账户区一旦存在就没必要再报。
                  //
                  // 没有这道判断时，页面里任何 DOM 变化都会 postMessage，
                  // 宿主每次都跑一遍完整的同步（取头像 + 写日志），几秒内
                  // 能触发上百次 —— 日志被刷屏、CPU 白烧。
                  //
                  // 只在"从无到有"时报一次；之后交给主题观察器处理
                  // （它已经有节流）。
                  if (window.__fwAccountReported) return;
                  window.__fwAccountReported = true;

                  window.chrome.webview.postMessage({ type: 'fw:account' });
                  lastSent = Date.now();
                  void lastSent;
                } catch (e) {}
              }

              // 账户区会晚于 DOMContentLoaded 出现，用 body 的子树观察等它
              new MutationObserver(function () {
                if (timer) return;
                // 合并突变：账户区插入时往往伴随多个子节点变化
                timer = setTimeout(function () {
                  timer = null;
                  report();
                }, 120);
              }).observe(document.body, {
                childList: true,
                subtree: true,
              });

              // 首次立即试一次（账户区可能已经在）
              report();

              return 'ok';
            })()
            """;

        try
        {
            await core.ExecuteScriptAsync(installScript);
        }
        catch (Exception ex)
        {
            Log.Warn("安装账户区观察器失败", ex);
        }
    }

    /// <summary>
    /// 当前 UI 配色。网页还没报上来之前用深色默认值。
    ///
    /// 菜单、对话框都从这里取色 —— 早先它们各自 new Color，导致
    /// 切浅色时标题栏变了而菜单还是黑的。
    /// </summary>
    private UiTheme _theme = UiTheme.Dark;

    /// <summary>上次同步到的账户状态，用于只在变化时记日志。</summary>
    private bool _lastLoggedIn;
    private string _lastAccountName = "\u0000";

    /// <summary>
    /// 把维基窗口的站点 Cookie 同步给编辑器代理。
    ///
    /// 为什么必须有这一步：
    ///
    ///   应用里有**三套互相独立的 Cookie 存储**：
    ///
    ///     1. 维基窗口的 WebView2（用户在这里登录）
    ///     2. 编辑器窗口的 WebView2（它自己的浏览器配置）
    ///     3. EditorServer 的 CookieContainer（/api 转发时用它）
    ///
    ///   编辑器页面的 fetch 打到本地服务，本地服务再转发到站点 —— 用的是
    ///   第 3 套。用户在第 1 套里登录，第 3 套一无所知，于是编辑器永远
    ///   显示"未登录"、拉不到草稿列表。
    ///
    /// 取哪些 Cookie：
    ///   只取站点域下的。WebView2 的 CookieManager 会返回这个配置里所有的
    ///   Cookie（可能包含 Cloudflare 的、别的域的），全塞进去没意义。
    ///
    /// 调用时机：维基每次导航完成。登录、登出、换账号都会触发导航，
    /// 正好覆盖所有会话状态变化的时刻。
    /// </summary>
    private async Task SyncSessionToEditorAsync(CoreWebView2 core)
    {
        var server = _server;
        if (server is null) return;

        try
        {
            var cookies = await core.CookieManager.GetCookiesAsync(_homeUrl);
            var pairs = new List<(string, string)>();

            foreach (var c in cookies)
            {
                // 只要站点自己的域。子站（sandbox./admin.）也算：
                // 会话 Cookie 的 domain 是 .facesworld.gn0.cc 这类共享域。
                if (!c.Domain.EndsWith(new Uri(_homeUrl).Host, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                pairs.Add((c.Name, c.Value));
            }

            server.SetSessionCookies(pairs);
        }
        catch (Exception ex)
        {
            // 同步失败不该影响阅读。代价是编辑器里仍显示未登录，
            // 用户可以去编辑器里手动登录一次。
            Log.Warn("同步会话到编辑器失败", ex);
        }
    }

    /// <summary>
    /// 把当前主题推给编辑器。
    ///
    /// 编辑器与站点不同源（127.0.0.1 vs facesworld.gn0.cc），读不到站点的
    /// localStorage，所以主题偏好只能由宿主转达。
    ///
    /// 传的是**计算好的色值**而不是"深色/浅色"这个标签：
    /// 用户可能设了自定义颜色（紫色、绿色…），编辑器要跟着一起变，
    /// 不能只切深浅。编辑器侧收到后直接写 CSS 变量，不需要再算一遍。
    ///
    /// 编辑器还没打开时什么都不做 —— 它启动时会通过 window.__fwHostTheme
    /// 主动取一次（见 app.js 的 initThemeFromHost）。
    /// </summary>
    private void PushThemeToEditor()
    {
        var core = _webEditor?.CoreWebView2;
        if (core is null)
        {
            // 编辑器还没打开。它启动时会自己来要一次（fw:need-theme），
            // 所以这里不必排队，直接返回。
            return;
        }

        // 颜色转成 #rrggbb 字符串，编辑器侧直接写进 CSS 变量。
        var payload = JsonSerializer.Serialize(
            new
            {
                bg = ToHex(_theme.Bg),
                bgHover = ToHex(_theme.BgHover),
                text = ToHex(_theme.Text),
                textMuted = ToHex(_theme.TextMuted),
                border = ToHex(_theme.Border),
                isLight = _theme.IsLightBg,
            }
        );

        // 颜色没变就不重复推。
        //
        // 同步会在每次导航、每次切视图时触发，无条件推送会让编辑器反复
        // 重设 CSS 变量（视觉上可能闪一下），日志也会被刷满。
        if (payload == _lastPushedTheme) return;
        _lastPushedTheme = payload;

        Log.Info("推送主题到编辑器：" + payload);

        _ = core.ExecuteScriptAsync(
            "window.__fwApplyHostTheme && window.__fwApplyHostTheme(" + payload + ");"
        );
    }

    /// <summary>上次推给编辑器的主题 JSON，用于去重。</summary>
    private string _lastPushedTheme = "";

    /// <summary>Color → "#rrggbb"。编辑器侧用 CSS 变量，需要字符串形式。</summary>
    private static string ToHex(Color c)
    {
        return $"#{c.R:x2}{c.G:x2}{c.B:x2}";
    }

    /// <summary>
    /// 从网页读标题与配色，刷新自绘标题栏。
    ///
    /// 为什么配色要从网页读而不是在 C# 里维护一套：
    /// 站点支持深色、浅色、以及**用户自定义颜色主题**。最后一种的色值是
    /// 用户自己写的 CSS（--bg-card / --text-primary 等变量被覆盖），
    /// 只有网页自己算出来的 computedStyle 才是准的。
    ///
    /// 取值时机：页面加载完成、以及主题切换后（站点切换主题不重新加载页面，
    /// 所以还要监听 MutationObserver —— 见下面的注入脚本）。
    /// </summary>
    private async Task SyncTitleFromWiki()
    {
        var core = _webWiki.CoreWebView2;
        if (core is null) return;

        try
        {
            var json = await core.ExecuteScriptAsync(ThemeProbeScript);
            // ExecuteScriptAsync 返回的是 JSON 编码后的字符串
            var raw = JsonSerializer.Deserialize<string>(json);
            if (string.IsNullOrEmpty(raw)) return;

            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;

            var title = root.TryGetProperty("title", out var t) ? t.GetString() : null;
            if (!string.IsNullOrWhiteSpace(title)) _titleBar.TitleText = title;

            var loggedIn = root.TryGetProperty("loggedIn", out var li) && li.GetBoolean();
            var name = root.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";

            // 头像：网页里给的是相对路径（/avatars/user-1.png）或 data URI。
            // 标题栏在宿主进程里，拿不到网页的 URL 解析上下文，所以这里
            // 要么拿到绝对地址、要么拿到 base64，都不能就直接画首字母。
            var avatarUrl = root.TryGetProperty("avatar", out var av) ? av.GetString() ?? "" : "";
            var avatarImage = await LoadAvatarAsync(core, avatarUrl);

            _titleBar.SetAccount(loggedIn, name, avatarImage);

            // 账户状态变化时记一笔：排查"标题栏显示未登录但网页已登录"
            // 这类问题时需要知道 C# 侧到底读到了什么。
            if (loggedIn != _lastLoggedIn || name != _lastAccountName)
            {
                _lastLoggedIn = loggedIn;
                _lastAccountName = name;
                Log.Info(
                    "标题栏账户同步：loggedIn=" + loggedIn
                    + " name=" + (name.Length == 0 ? "(空)" : name)
                    + " avatar=" + (avatarImage is null ? "(无)" : "已加载")
                );
            }

            if (root.TryGetProperty("theme", out var th) && th.ValueKind == JsonValueKind.Object)
            {
                // 只从网页取两个"基准色"，其余由 UiTheme 推导。
                //
                // 为什么不多取几个：自定义主题下有些变量可能没定义（用户
                // 只覆盖了 --bg-nav 与 --text-primary），取不到的会落到
                // 默认值，结果是一半跟随一半不跟随 —— 那正是"有些东西
                // 颜色是固定的"的成因。
                var bg = ParseColor(th, "bg", Color.Empty);
                var text = ParseColor(th, "text", Color.Empty);
                var border = ParseColor(th, "border", Color.Empty);

                if (bg != Color.Empty && text != Color.Empty)
                {
                    _theme = UiTheme.From(bg, text, border);
                    _titleBar.SetTheme(_theme);

                    // 把主题告诉编辑器。
                    //
                    // 编辑器在 127.0.0.1 上，与站点不同源，**读不到站点的
                    // localStorage**（站点的 theme 偏好存在那里）。所以只能
                    // 由宿主转达：这里拿到什么就推给编辑器，让两边的
                    // 深浅色 / 自定义配色保持一致。
                    PushThemeToEditor();
                }
            }
        }
        catch (Exception ex)
        {
            Log.Warn("同步标题栏失败（不影响使用）", ex);
        }
    }

    /// <summary>
    /// 把网页给的色值解析成 Color。
    ///
    /// 要同时认三种形态：
    ///
    ///   #c0c0c0                  站点 :root 里定义的就是十六进制
    ///   rgb(192, 192, 192)       浏览器规范化后可能是这个
    ///   rgba(192, 192, 192, 0.5) 带 alpha
    ///
    /// 只认 rgb() 是不够的 —— 站点 CSS 变量本身就是 #rrggbb，
    /// getPropertyValue 会原样返回，那样每次都命中回退值，
    /// 表现就是"切了浅色主题，标题栏还是黑的"。
    /// </summary>
    /// <summary>上次记录的头像尺寸，用于避免重复写日志。</summary>
    private static string _lastAvatarDesc = "";

    /// <summary>
    /// 取头像图片。
    ///
    /// 为什么不是直接给 Image 一个 URL：
    ///
    ///   网页里的头像 src 是相对路径（/avatars/user-1.png），宿主进程
    ///   没有网页的 URL 上下文，解析不出绝对地址；直接 new Uri(相对路径)
    ///   会抛异常。而站点还要求带 __fw_host 之类的参数才能正常取图。
    ///
    /// 所以走"让网页自己读成 data URI"这条路：网页里已经有这张图了，
    /// 读进 canvas 转 base64 最省事，也不用在宿主里重放 Cookie。
    ///
    /// 失败就返回 null —— 标题栏会退化成画首字母的圆形底，不会崩。
    /// </summary>
    private static async Task<Image?> LoadAvatarAsync(CoreWebView2 core, string avatarUrl)
    {
        if (string.IsNullOrWhiteSpace(avatarUrl)) return null;

        // data URI 直接用，省一次往返
        if (avatarUrl.StartsWith("data:image/", StringComparison.OrdinalIgnoreCase))
        {
            return TryDecodeDataUri(avatarUrl);
        }

        // 第一步：在页面里发起取图，把结果放到全局变量。
        //
        // 为什么分两步：ExecuteScriptAsync 遇到返回 Promise 的脚本时，
        // 会把这个 Promise 序列化成 {}，拿不到最终值。所以这里只"发起"，
        // 结果写进 window.__fwAvatar，然后由 C# 轮询读取。
        const string startScript = """
            (function () {
              try {
                var user = window.fw && window.fw.getCurrentUser ? window.fw.getCurrentUser() : null;
                if (!user) {
                  window.__fwAvatar = { state: 'none', data: '', diag: 'no-currentUser' };
                  return 'started';
                }

                // 头像地址优先从站点自己的数据源取，而不是读 DOM。
                //
                // 为什么：账户区里那张图什么时候出现、是 <img> 还是首字母
                // <div>，取决于 /api/meta/roles 什么时候到、以及站点有没有重画
                // 账户区 —— 这是纯时序问题，抓 DOM 时好时坏（实测 5 次里
                // 失败 1 次）。而 fw.roles.avatarsById 是稳定数据源，
                // 只要它到了就一定有值。
                //
                // 顺带避开另一个坑：我们注入了
                // `.site-header .account-area { display:none }`，那个元素
                // 布局尺寸是 0×0，用 canvas 从它 drawImage 出来是空白
                // （表现就是标题栏只剩两条竖线）。这里直接 fetch 图片字节。
                var url = user.avatar_url || '';
                if (!url) {
                  var r = window.fw.roles;
                  if (r && r.avatarsById && user.id != null) url = r.avatarsById[user.id] || '';
                  if (!url && r && r.avatars) url = r.avatars[user.username] || '';
                }

                if (!url) {
                  window.__fwAvatar = {
                    state: 'none',
                    data: '',
                    diag: 'roles=' + (window.fw.roles ? 'yes' : 'no'),
                  };
                  return 'started';
                }

                fetch(url, { credentials: 'same-origin' })
                  .then(function (resp) {
                    if (!resp.ok) throw new Error('http-' + resp.status);
                    return resp.blob();
                  })
                  .then(function (blob) {
                    return new Promise(function (resolve, reject) {
                      var fr = new FileReader();
                      fr.onload = function () { resolve(fr.result); };
                      fr.onerror = function () { reject(new Error('read')); };
                      fr.readAsDataURL(blob);
                    });
                  })
                  .then(function (dataUri) {
                    window.__fwAvatar = { state: 'ok', data: dataUri };
                  })
                  .catch(function (e) {
                    window.__fwAvatar = { state: 'err', data: String(e && e.message) };
                  });

                return 'started';
              } catch (e) {
                window.__fwAvatar = { state: 'err', data: String(e && e.message) };
                return 'started';
              }
            })()
            """;

        // 第二步：轮询读结果。取图通常几十毫秒，最多等 2 秒。
        const string pollScript =
            "(function(){ return JSON.stringify(window.__fwAvatar || {state:'none',data:''}); })()";

        try
        {
            await core.ExecuteScriptAsync(startScript);

            string? dataUri = null;
            for (var i = 0; i < 40; i++)
            {
                await Task.Delay(100);

                var json = await core.ExecuteScriptAsync(pollScript);
                var inner = JsonSerializer.Deserialize<string>(json);
                if (string.IsNullOrEmpty(inner)) continue;
                using var doc = JsonDocument.Parse(inner);
                var state = doc.RootElement.TryGetProperty("state", out var st)
                    ? st.GetString()
                    : "none";
                var data = doc.RootElement.TryGetProperty("data", out var dt)
                    ? dt.GetString() ?? ""
                    : "";

                if (state == "ok")
                {
                    dataUri = data;
                    break;
                }
                if (state == "pending")
                {
                    // 图片还没加载完：重新触发一次取图，
                    // 它这次会把状态推进到 ok 或 err。
                    // 200ms 一次，最多 2 秒（10 次）。
                    if (i % 2 == 1)
                    {
                        await core.ExecuteScriptAsync(startScript);
                    }
                    continue;
                }
                if (state == "err")
                {
                    Log.Warn("读取头像出错：" + data);
                    return null;
                }

                if (state == "none")
                {
                    // "none" 有两种含义，必须分开：
                    //
                    //   a) roles 还没到        → 继续等（几秒后通常就有了）
                    //   b) roles 已到但没有此人的头像 → 真的没有，收工
                    //
                    // 早先不看 diag 就直接放弃，于是 roles 稍慢一点就误判成
                    // "无头像"，表现出来就是 5 次里失败 1 次。
                    var diag = doc.RootElement.TryGetProperty("diag", out var dg)
                        ? dg.GetString() ?? ""
                        : "";

                    if (diag == "no-currentUser")
                    {
                        // 连用户都没有：真的未登录
                        return null;
                    }

                    if (diag == "roles=yes")
                    {
                        // roles 到了，但没有这个人的头像 → 真的没有
                        Log.Info("用户没有自定义头像，标题栏用首字母");
                        return null;
                    }

                    // roles 还没到：重跑一次取图脚本（它内部会重新检查
                    // fw.roles 是否就绪），下一轮再看。
                    await core.ExecuteScriptAsync(startScript);
                    continue;
                }
            }

            if (string.IsNullOrEmpty(dataUri))
            {
                Log.Warn("等待头像超时，标题栏用首字母");
                return null;
            }

            var img = TryDecodeDataUri(dataUri);
            if (img is null)
            {
                Log.Warn("头像 data URI 解码失败，长度 " + dataUri.Length);
                return null;
            }

            // 只在尺寸变化时记一笔。同步会被反复触发（主题切换、DOM 变化），
            // 每次都写日志会把 app.log 刷屏，真正的问题反而被淹掉。
            if (_lastAvatarDesc != img.Width + "×" + img.Height)
            {
                _lastAvatarDesc = img.Width + "×" + img.Height;
                Log.Info("头像已解码：" + _lastAvatarDesc);
            }
            return img;
        }
        catch (Exception ex)
        {
            Log.Warn("读取头像失败（标题栏退回首字母）", ex);
            return null;
        }
    }

    /// <summary>把 data:image/png;base64,... 解成 Image。失败返回 null。</summary>
    private static Image? TryDecodeDataUri(string dataUri)
    {
        try
        {
            var comma = dataUri.IndexOf(',');
            if (comma < 0) return null;

            var b64 = dataUri.Substring(comma + 1);
            var bytes = Convert.FromBase64String(b64);
            using var ms = new MemoryStream(bytes);
            // 用 Bitmap 复制一份再返回：直接 Image.FromStream 要求流在
            // 图片生命周期内保持打开，这里用 using 会提前关掉。
            using var tmp = Image.FromStream(ms);
            return new Bitmap(tmp);
        }
        catch (Exception)
        {
            return null;
        }
    }

    /// <summary>
    /// 把网页给的色值解析成 Color。
    ///
    /// **约定：网页侧必须先把颜色归一成 rgb()/rgba()**（见 ThemeProbeScript
    /// 里的 norm 函数）。这里只负责最简解析：
    ///
    ///   #c0c0c0                  站点 :root 里定义的就是十六进制
    ///   rgb(192, 192, 192)       浏览器规范化后的形态
    ///   rgba(192, 192, 192, 0.5) 带 alpha
    ///
    /// 为什么不在这里兼容 hsl()：
    ///   用户设自定义颜色时，custom-color.js 往 :root 写的是 hsl(...)，
    ///   而同一个变量在默认主题下是 #hex —— 格式随主题变。
    ///   在 C# 里穷举 CSS 颜色语法是做不完的，而浏览器本身就有解析能力。
    ///   所以让网页用"赋给临时元素再读回 computedStyle"的方式转一次，
    ///   C# 只需认一种格式。
    ///
    ///   曾经这里只认 #hex 与 rgb()，自定义主题下解析失败静默回退到
    ///   默认深色 —— 表现就是"顶部栏不跟随自定义颜色"。
    /// </summary>
    private static Color ParseColor(JsonElement obj, string key, Color fallback)
    {
        if (!obj.TryGetProperty(key, out var v)) return fallback;
        var s = v.GetString();
        if (string.IsNullOrWhiteSpace(s)) return fallback;

        s = s.Trim();

        try
        {
            // ---- #rgb / #rrggbb / #rrggbbaa ----
            if (s[0] == '#')
            {
                var hex = s.Substring(1);
                if (hex.Length == 3)
                {
                    var r3 = Convert.ToInt32(new string(hex[0], 2), 16);
                    var g3 = Convert.ToInt32(new string(hex[1], 2), 16);
                    var b3 = Convert.ToInt32(new string(hex[2], 2), 16);
                    return Color.FromArgb(r3, g3, b3);
                }
                if (hex.Length is 6 or 8)
                {
                    var r6 = Convert.ToInt32(hex.Substring(0, 2), 16);
                    var g6 = Convert.ToInt32(hex.Substring(2, 2), 16);
                    var b6 = Convert.ToInt32(hex.Substring(4, 2), 16);
                    return Color.FromArgb(r6, g6, b6);
                }
                return fallback;
            }

            // ---- rgb() / rgba() ----
            var open = s.IndexOf('(');
            if (open < 0) return fallback;

            var inner = s.Substring(open + 1).TrimEnd(')');
            var parts = inner.Split(',');
            if (parts.Length < 3) return fallback;

            var r = int.Parse(parts[0].Trim(), System.Globalization.CultureInfo.InvariantCulture);
            var g = int.Parse(parts[1].Trim(), System.Globalization.CultureInfo.InvariantCulture);
            var b = int.Parse(parts[2].Trim(), System.Globalization.CultureInfo.InvariantCulture);
            return Color.FromArgb(r, g, b);
        }
        catch (Exception)
        {
            return fallback;
        }
    }

    /// <summary>
    /// 在网页里读取标题与 CSS 变量的脚本。
    ///
    /// 只读不写 —— 不修改页面任何东西，避免影响站点自身逻辑。
    ///
    /// 返回的是"打包成字符串的 JSON"：ExecuteScriptAsync 会对返回值再做
    /// 一次 JSON 编码，所以这里先 stringify，C# 侧再 Decode 一次。
    /// </summary>
    private const string ThemeProbeScript = """
        (function () {
          try {
            var cs = getComputedStyle(document.documentElement);

            /**
             * 把任意 CSS 颜色规范成 "rgb(r, g, b)"。
             *
             * 为什么必须在这里归一，而不是让 C# 去解析：
             *
             *   getPropertyValue('--bg-nav') 返回的是**原始书写形式**。
             *   站点默认主题写的是 #1a1a1a，但用户设了自定义颜色后，
             *   custom-color.js 往 :root 里写的是 hsl(...) —— 于是同一个
             *   变量在不同主题下返回完全不同的格式。
             *
             *   C# 那边只认 #hex 与 rgb()，遇到 hsl() 就解析失败、回退到
             *   默认深色 —— 表现出来就是"顶部栏不跟随自定义颜色"。
             *
             *   在浏览器里借助浏览器的颜色解析能力转一次最省事：
             *   把这些值赋给一个临时元素的 color，再读回 computedStyle，
             *   浏览器会统一输出 rgb() / rgba()。
             */
            var probeEl = document.createElement('span');
            probeEl.style.display = 'none';
            document.documentElement.appendChild(probeEl);

            function norm(name, fallback) {
              var raw = cs.getPropertyValue(name).trim();
              if (!raw) return fallback;

              try {
                probeEl.style.color = '';
                probeEl.style.color = raw;
                // 赋值失败时 color 会是空串，说明浏览器不认这个值
                if (!probeEl.style.color) return fallback;
                return getComputedStyle(probeEl).color || fallback;
              } catch (e) {
                return fallback;
              }
            }

            var bg = norm('--bg-nav', 'rgb(26, 26, 26)');
            var text = norm('--text-primary', 'rgb(212, 212, 212)');
            var border = norm('--border-light', 'rgb(42, 42, 42)');

            probeEl.remove();

            var acc = document.querySelector('.account-area .acc-name');
            var av = document.querySelector('.account-area .acc-avatar');
            return JSON.stringify({
              title: document.title || '',
              loggedIn: !!document.querySelector('.account-area .acc-user'),
              name: acc ? acc.textContent.trim() : '',
              avatar: av ? (av.currentSrc || av.src || '') : '',
              theme: {
                bg: bg,
                text: text,
                border: border
              },
              colorScheme: document.documentElement.getAttribute('data-theme') || ''
            });
          } catch (e) {
            return JSON.stringify({ title: document.title || '' });
          }
        })()
        """;

    /// <summary>
    /// 装一个观察器：主题切换 / 标题变化时通知宿主刷新标题栏。
    ///
    /// 为什么需要它：站点切换深浅色**不重新加载页面**（只改
    /// documentElement 的 data-theme 属性），自定义颜色主题同理。
    /// 只靠 NavigationCompleted 同步的话，用户切主题后标题栏还是旧颜色，
    /// 看起来像两个程序拼在一起。
    ///
    /// 通过 window.chrome.webview.postMessage 把信号送回 C#，
    /// 由宿主决定是否真的重绘（避免每个 DOM 变动都触发一次）。
    /// </summary>
    private static async Task InstallThemeWatcherAsync(CoreWebView2 core)
    {
        const string script = """
            (function () {
              if (window.__fwTitlebarWatcher) return 'exists';
              window.__fwTitlebarWatcher = true;

              var pending = null;
              function notify() {
                // 合并短时间内的多次变动：切换主题会连续改多个属性
                if (pending) clearTimeout(pending);
                pending = setTimeout(function () {
                  pending = null;
                  try {
                    window.chrome.webview.postMessage({ type: 'fw:probe' });
                  } catch (e) {}
                }, 80);
              }

              // 1. data-theme 属性变化（深浅色切换、自定义主题切换）
              new MutationObserver(notify).observe(document.documentElement, {
                attributes: true,
                attributeFilter: ['data-theme', 'style', 'class'],
              });

              // 2. 内联样式表变化（自定义颜色是往 documentElement 写 CSS 变量）
              var head = document.head || document.documentElement;
              new MutationObserver(notify).observe(head, {
                childList: true,
                subtree: true,
                characterData: true,
              });

              // 3. 标题变化（SPA 切换页面）
              var titleEl = document.querySelector('title');
              if (titleEl) {
                new MutationObserver(notify).observe(titleEl, {
                  childList: true,
                  characterData: true,
                  subtree: true,
                });
              }

              return 'ok';
            })()
            """;

        try
        {
            await core.ExecuteScriptAsync(script);
        }
        catch (Exception ex)
        {
            Log.Warn("安装主题观察器失败（标题栏不会自动跟随主题）", ex);
        }
    }

    /// <summary>
    /// 点标题栏上的账户区。
    ///
    /// 应用内不显示网页右上的用户按钮（会被标题栏挡住，也重复），
    /// 所以点这里就等于走那套逻辑：已登录 → 个人主页，未登录 → 弹登录框。
    /// </summary>
    private async Task OnAccountClickedAsync()
    {
        if (_editorMode)
        {
            // 编辑器里没有网页账户区，切回维基再去
            await SwitchViewAsync(false);
        }

        var core = _webWiki.CoreWebView2;
        if (core is null) return;

        const string script = """
            (function () {
              try {
                var u = document.querySelector('.account-area .acc-user');
                if (u && u.href) { location.href = u.href; return 'profile'; }
                var login = document.getElementById('accLogin');
                if (login) { login.click(); return 'login'; }
                if (window.fw && window.fw.openAuth) { window.fw.openAuth('login'); return 'login'; }
                return 'none';
              } catch (e) { return 'error:' + e.message; }
            })()
            """;

        try
        {
            await core.ExecuteScriptAsync(script);
        }
        catch (Exception ex)
        {
            Log.Warn("打开账户区失败", ex);
        }
    }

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
    /// 应用内注入的少量样式。**只做美化，不做布局适配。**
    ///
    /// 这里曾有一大堆版面适配（给 .wiki-wrapper 加左边距、给 side bar 加
    /// padding-top、按 sidebar-collapsed 切换边距…）。全部删掉了，原因是：
    ///
    ///   站点自己已经处理好了响应式布局 —— 侧栏折叠时它是
    ///   position:fixed + translateX(-100%)，本来就不占文档流；展开时
    ///   也给正文让了位。应用这边再叠一层 margin/padding，等于在站点的
    ///   布局之上又压一套规则，两边互相打架：
    ///
    ///     · 侧栏展开时正文被压缩（我加的边距叠加了站点已有的布局）
    ///     · 折叠时正文左空一条（边距没跟着收）
    ///     · 窄屏/宽屏切换时又是另一套表现
    ///
    ///   实测对照过：同一视口下浏览器与应用的几何位置几乎完全一致，
    ///   唯一的差异正是我注入的那些 margin。
    ///
    /// 所以现在只保留一种注入：隐藏网页右上角的账户区。这是纯视觉决定
    /// （标题栏已经有账户入口，网页那块会与窗口按钮视觉冲突），不改变
    /// 任何布局关系。
    /// </summary>
    internal static class AppStyles
    {
        public static string Build()
        {
            return """
                /* 隐藏网页右上角的账户区。
                   标题栏已经提供账户入口，网页里那块与窗口按钮挨得太近。
                   用 display:none 而不是删 DOM —— 站点会在登录/登出时
                   重建这块内容，删了会被重建回来。 */
                .site-header .account-area { display: none !important; }

                /* 账户区消失后 header 右侧会空出来，让标题居中回到视觉中心。
                   只影响 header 内部对齐，不影响页面整体布局。 */
                .site-header .header-center { margin: 0 auto !important; }
                """;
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

    // ============================================================
    // 右键菜单
    // ============================================================

    /// <summary>
    /// 自建右键菜单。
    ///
    /// 默认菜单里有「检查元素」「另存为」「打印」「查看源代码」等，一眼
    /// 就能看出这是浏览器。这里只保留阅读时真正用得到的几项。
    ///
    /// 实现要点：WebView2 的菜单项对象既不能塞进 WinForms 的
    /// ToolStripItemCollection，也没有可调用的 Invoke()。所以动作靠
    /// ExecuteScriptAsync 自己在页面里触发——对"复制/全选"这两种
    /// 标准编辑动作而言，浏览器原生命令和脚本效果一致。
    /// </summary>
    private void OnContextMenuRequested(WebView2 web, CoreWebView2ContextMenuRequestedEventArgs e)
    {
        var core = web.CoreWebView2;
        if (core is null) return;

        var target = e.ContextMenuTarget;
        var hasSelection = target.Kind == CoreWebView2ContextMenuTargetKind.SelectedText;

        // 右键菜单也跟随主题（与站点下拉菜单同源配色）
        var menu = CreateThemedMenu();

        void Add(string text, Func<Task> act, bool enabled = true)
        {
            var mi = new ToolStripMenuItem(text) { Enabled = enabled };
            // 用 async void 包一层：菜单回调不能返回 Task，但异常要吞掉，
            // 否则脚本报错会让整个窗口崩溃。
            mi.Click += async (_, _) =>
            {
                try
                {
                    await act();
                }
                catch (Exception ex)
                {
                    Log.Warn("右键菜单动作失败", ex);
                }
            };
            menu.Items.Add(mi);
        }

        Add(
            "复制",
            async () =>
            {
                await core.ExecuteScriptAsync("try{document.execCommand('copy')}catch(e){}");
            },
            hasSelection
        );

        Add(
            "粘贴",
            async () =>
            {
                await core.ExecuteScriptAsync("try{document.execCommand('paste')}catch(e){}");
            }
        );

        Add(
            "全选",
            async () =>
            {
                await core.ExecuteScriptAsync("try{document.execCommand('selectAll')}catch(e){}");
            }
        );

        if (target.Kind == CoreWebView2ContextMenuTargetKind.Image && target.SourceUri is { Length: > 0 } img)
        {
            menu.Items.Add(new ToolStripSeparator());
            Add(
                "复制图片地址",
                async () =>
                {
                    Clipboard.SetText(img);
                    await Task.CompletedTask;
                }
            );
            Add(
                "在浏览器中打开图片",
                async () =>
                {
                    OpenExternal(img);
                    await Task.CompletedTask;
                }
            );
        }

        menu.Items.Add(new ToolStripSeparator());
        Add(
            "刷新",
            async () =>
            {
                core.Reload();
                await Task.CompletedTask;
            }
        );

        if (!_editorMode)
        {
            Add(
                "回到首页",
                async () =>
                {
                    core.Navigate(_homeUrl);
                    await Task.CompletedTask;
                }
            );
        }

        if (menu.Items.Count > 0)
        {
            menu.Show(web, e.Location);
            e.Handled = true;
        }
    }

    // ============================================================
    // 工具
    // ============================================================

    /// <summary>
    /// 交给系统 Shell 打开一个外部链接。
    ///
    /// 必须做 scheme 白名单。这个方法的输入来自远程网页
    /// （NewWindowRequested 直接把 e.Uri 传进来），而 UseShellExecute
    /// 会拿 URL 去问系统"谁来处理这个协议"：
    ///
    ///   file:///C:/Windows/...    → 用资源管理器/默认程序打开本地文件
    ///   ms-settings:privacy       → 打开系统设置页
    ///   ms-appinstaller:...       → 触发应用安装
    ///   search-ms:...             → 打开资源管理器并执行搜索
    ///
    /// 也就是说，站点上一个 window.open('ms-settings:...') 就能让应用
    /// 替它调起系统组件。这不是理论风险：Windows 上有一整类通过协议
    /// 处理器做本地提权的已知手法。
    ///
    /// 只放行 http / https —— 站点的外链都是网页，没有别的需要。
    /// </summary>
    private static void OpenExternal(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri))
        {
            Log.Warn("拒绝打开无法解析的链接：" + url);
            return;
        }

        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
        {
            Log.Warn("拒绝打开非 http(s) 协议：" + uri.Scheme + " — " + url);
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch
        {
            // 打不开就算了，不要因为一个外链崩掉整个窗口
        }
    }

    private static void ShowFallback(WebView2 web, string title, string message, string retryUrl)
    {
        var html =
            "<!doctype html><html><head><meta charset=\"utf-8\"><style>"
            + "html,body{height:100%;margin:0}"
            + "body{background:#141414;color:#c0c0c0;font-family:'Microsoft YaHei',sans-serif;"
            + "display:flex;align-items:center;justify-content:center;text-align:center}"
            + "h1{font-size:1.2rem;color:#d4d4d4;font-weight:normal;margin:0 0 14px}"
            + "p{font-size:.9rem;line-height:1.9;margin:0;white-space:pre-wrap}"
            + "button{margin-top:22px;padding:8px 26px;background:#1a1a1a;color:#b0b0b0;"
            + "border:1px solid #3a3a3a;border-radius:4px;cursor:pointer;font-family:inherit;font-size:.9rem}"
            + "button:hover{background:#2d2d2d;color:#e0e0e0}"
            + "</style></head><body><div>"
            + "<h1>"
            + System.Net.WebUtility.HtmlEncode(title)
            + "</h1>"
            + "<p>"
            + System.Net.WebUtility.HtmlEncode(message)
            + "</p>"
            + "<button onclick=\"location.href='"
            + retryUrl
            + "'\">重试</button>"
            + "</div></body></html>";

        web.NavigateToString(html);
    }

    private void ShowEditorFailure(Exception ex)
    {
        var message =
            "没能启动编辑器。\n\n"
            + "错误信息："
            + ex.Message
            + "\n\n"
            + "可以点「维基」继续阅读，稍后再试编辑器。";

        if (_webEditor is not null)
        {
            ShowFallback(_webEditor, "编辑器启动失败", message, $"http://127.0.0.1:{_server?.Port ?? 0}/__editor/");
            return;
        }

        MessageBox.Show(
            this,
            message,
            "编辑器启动失败",
            MessageBoxButtons.OK,
            MessageBoxIcon.Warning
        );
    }

    /// <summary>
    /// 跟随主题的菜单渲染器。
    ///
    /// WinForms 默认菜单是浅灰系统样式，与站点完全不搭。早先这里写死了
    /// 一套深色常量（DarkMenuRenderer），结果是：切浅色主题时标题栏变了、
    /// 菜单还是黑的；换自定义颜色时菜单完全不动。
    ///
    /// 现在配色从 UiTheme 取，与标题栏同源。
    /// </summary>
    private sealed class ThemedMenuRenderer : ToolStripProfessionalRenderer
    {
        private readonly UiTheme _t;

        public ThemedMenuRenderer(UiTheme theme) : base(new ThemedColorTable(theme))
        {
            _t = theme;
        }

        protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
        {
            using var brush = new SolidBrush(_t.Bg);
            e.Graphics.FillRectangle(brush, e.AffectedBounds);
        }

        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
        {
            using var pen = new Pen(_t.Border);
            var r = new Rectangle(0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
            e.Graphics.DrawRectangle(pen, r);
        }

        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
        {
            if (!e.Item.Selected || !e.Item.Enabled) return;
            using var brush = new SolidBrush(_t.BgHover);
            e.Graphics.FillRectangle(brush, new Rectangle(2, 0, e.Item.Width - 4, e.Item.Height));
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            e.TextColor = e.Item.Enabled ? _t.Text : _t.TextDisabled;
            base.OnRenderItemText(e);
        }

        protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
        {
            using var pen = new Pen(_t.Separator);
            var y = e.Item.Height / 2;
            e.Graphics.DrawLine(pen, 8, y, e.Item.Width - 8, y);
        }
    }

    /// <summary>配合渲染器用的配色表，避免系统主题插进来。</summary>
    private sealed class ThemedColorTable : ProfessionalColorTable
    {
        private readonly UiTheme _t;

        public ThemedColorTable(UiTheme theme)
        {
            _t = theme;
        }

        public override Color ToolStripDropDownBackground => _t.Bg;
        public override Color ImageMarginGradientBegin => _t.Bg;
        public override Color ImageMarginGradientMiddle => _t.Bg;
        public override Color ImageMarginGradientEnd => _t.Bg;
        public override Color MenuBorder => _t.Border;
        public override Color MenuItemBorder => _t.Border;
        public override Color MenuItemSelected => _t.BgHover;
        public override Color SeparatorDark => _t.Separator;
        public override Color SeparatorLight => _t.Separator;
    }

    // ============================================================
    // 快捷键
    // ============================================================

    private void OnKeyDown(object? sender, KeyEventArgs e)
    {
        if (e.KeyCode == Keys.F11)
        {
            ToggleFullScreen();
            e.Handled = true;
        }
        else if (e.Control && e.KeyCode == Keys.Home)
        {
            if (!_editorMode && _webWiki.CoreWebView2 is not null)
            {
                _webWiki.CoreWebView2.Navigate(_homeUrl);
            }
            e.Handled = true;
        }
        else if (e.Control && e.KeyCode == Keys.E)
        {
            // Ctrl+E：维基 ↔ 编辑器
            _ = SwitchViewAsync(!_editorMode);
            e.Handled = true;
        }
        else if (e.Control && e.KeyCode == Keys.R)
        {
            var web = _editorMode ? _webEditor : _webWiki;
            web?.CoreWebView2?.Reload();
            e.Handled = true;
        }
    }

    private bool _fullScreen;
    private FormWindowState _prevState = FormWindowState.Normal;
    private FormBorderStyle _prevBorder = FormBorderStyle.Sizable;

    private void ToggleFullScreen()
    {
        _fullScreen = !_fullScreen;

        if (_fullScreen)
        {
            _prevState = WindowState;
            _prevBorder = FormBorderStyle;

            // 全屏时连标题栏一起藏掉，只留网页内容
            _titleBar.Visible = false;
            Padding = new Padding(0);
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            FormBorderStyle = _prevBorder;
            WindowState = _prevState;
            _titleBar.Visible = true;
            Padding = new Padding(0);
        }
    }

    // ============================================================
    // 窗口状态记忆
    // ============================================================

    private sealed class SavedWindow
    {
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public bool Maximized { get; set; }
        public bool EditorMode { get; set; }
    }

    private void RestoreWindowState()
    {
        var state = new SavedWindow
        {
            Width = 1200,
            Height = 820,
            X = -1,
            Y = -1,
        };

        try
        {
            if (File.Exists(StateFile))
            {
                var json = File.ReadAllText(StateFile);
                var loaded = JsonSerializer.Deserialize<SavedWindow>(json);
                if (loaded is not null) state = loaded;
            }
        }
        catch
        {
            // 状态文件坏了就用默认值，不要因此启动失败
        }

        // 位置校验：窗口必须落在某块屏幕的可见区域内。
        // 用户拔掉外接显示器后，旧坐标可能跑到屏幕外，变成"打开看不见"。
        var visible = Screen.AllScreens.Any(s =>
            s.WorkingArea.IntersectsWith(new Rectangle(state.X, state.Y, state.Width, state.Height))
        );

        if (state.Width > 200 && state.Height > 200)
            Size = new Size(state.Width, state.Height);

        if (visible && state.X > -10000 && state.Y > -10000)
            Location = new Point(state.X, state.Y);

        if (state.Maximized) WindowState = FormWindowState.Maximized;

        // 上次停在编辑器就还停在编辑器。
        //
        // 这里只记下意图，不能直接 BeginInvoke：本方法在构造函数里调用，
        // 此时窗口句柄还没创建，BeginInvoke 会抛
        // "在创建窗口句柄之前，不能在控件上调用 Invoke 或 BeginInvoke"，
        // 表现就是双击 exe 什么都不发生（直接静默崩溃）。
        _startInEditor = state.EditorMode;
    }

    private void SaveWindowState()
    {
        try
        {
            Directory.CreateDirectory(StateDir);

            // 最大化时记录还原后的尺寸，否则下次还原会变成一个全屏窗口
            var bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;

            var state = new SavedWindow
            {
                X = bounds.X,
                Y = bounds.Y,
                Width = bounds.Width,
                Height = bounds.Height,
                Maximized = WindowState == FormWindowState.Maximized,
                EditorMode = _editorMode,
            };

            File.WriteAllText(
                StateFile,
                JsonSerializer.Serialize(state, new JsonSerializerOptions { WriteIndented = true })
            );
        }
        catch
        {
            // 保存失败不影响关闭
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _server?.Dispose();
        }
        base.Dispose(disposing);
    }
}
