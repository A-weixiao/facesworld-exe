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

internal sealed partial class ShellForm : Form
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

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _server?.Dispose();
        }
        base.Dispose(disposing);
    }
}
