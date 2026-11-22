// 自绘标题栏
//
// 替换系统原生标题栏。布局：
//
//   ┌──────────────────────────────────────────────────────────────┐
//   │ 页面名称  站点▾                    [头像 用户名]  ─  □  ✕  │
//   └──────────────────────────────────────────────────────────────┘
//
// 为什么用 WinForms 自绘而不是把标题栏放进网页：
//
//   窗口最小化/最大化/关闭、拖动、边缘缩放，这些必须由宿主做。
//   用无边框窗体 + 自绘标题栏是 WinForms 里最稳的路径；
//   把窗口控制放进网页需要 app-region 之类的支持，出问题很难排查。
//
// 但**配色要从网页读**：站点支持深色/浅色/以及用户自定义颜色主题，
// 后者的色值只有网页自己算得出来。所以这里只负责绘制，颜色由外部
// 通过 SetTheme 注入（来源见 Program.cs 的 ThemeSync 脚本）。

namespace FacesWorld;

internal sealed class AppTitleBar : Control
{
    /// <summary>
    /// 标题栏高度。
    ///
    /// 网页里的注入样式需要知道这个值（要把左侧栏往下挪这么多），
    /// 所以放在这里作为唯一来源，避免两处各写一个 38。
    /// </summary>
    public const int DefaultHeight = 40;

    // ---------- 配色（由 SetTheme 注入，跟随网页主题） ----------
    //
    // 全部从 UiTheme 取，不再各自硬编码 —— 硬编码是"切了主题某些地方
    // 还是黑的"的根源。
    private UiTheme _theme = UiTheme.Dark;

    // ---------- 内容 ----------
    private string _title = "Face's World";
    private string _accountName = "";
    private Image? _avatarImage;
    private bool _loggedIn;
    private bool _maximized;

    // ---------- 命中区 ----------
    private Rectangle _titleRect;
    private Rectangle _siteRect;
    private Rectangle _accountRect;
    private Rectangle _minRect;
    private Rectangle _maxRect;
    private Rectangle _closeRect;

    /// <summary>当前鼠标悬停在哪个区域（0=无，1=站点，2=账户，3=最小化，4=最大化，5=关闭）</summary>
    private int _hover;

    public event EventHandler? SiteClicked;
    public event EventHandler? AccountClicked;
    public event EventHandler? MinimizeClicked;
    public event EventHandler? MaximizeClicked;
    public event EventHandler? CloseClicked;

    public AppTitleBar()
    {
        SetStyle(
            ControlStyles.AllPaintingInWmPaint
                | ControlStyles.UserPaint
                | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.ResizeRedraw,
            true
        );
        Dock = DockStyle.Top;
        Height = DefaultHeight;
        BackColor = _theme.Bg;

        // 标题栏字号略大于正文字号：太小会显得像系统状态栏
        Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Regular);
    }

    /// <summary>标题文本（页面 title）。</summary>
    public string TitleText
    {
        get => _title;
        set
        {
            var v = string.IsNullOrWhiteSpace(value) ? "Face's World" : value.Trim();
            if (_title == v) return;
            _title = v;
            Invalidate();
        }
    }

    /// <summary>
    /// 把「首页 · Face's World维基」这类标题压成更短的形式。
    ///
    /// 站点给每个页面的 title 都是「页面名 · Face's World维基」。
    /// 标题栏只有几十像素宽，直接放整串会被截成
    /// 「首页 · Face's World...」—— 真正有用的页面名反而模糊了。
    ///
    /// 所以拆成两段：
    ///   主标题   页面名（首页 / 搜索结果 / 某页面标题）
    ///   副标题   站点名，只在空间够的时候画
    /// </summary>
    private string _titleSub = "";

    private void SplitTitle()
    {
        var raw = _title;
        var sep = raw.IndexOf(" · ", StringComparison.Ordinal);

        if (sep <= 0)
        {
            _titleMain = raw;
            _titleSub = "";
            return;
        }

        _titleMain = raw.Substring(0, sep).Trim();
        _titleSub = raw.Substring(sep + 3).Trim();

        if (_titleMain.Length == 0)
        {
            _titleMain = raw;
            _titleSub = "";
        }
    }

    private string _titleMain = "";

    /// <summary>账户区状态。loggedIn=false 时显示「登录」，否则显示头像 + 用户名。</summary>
    public void SetAccount(bool loggedIn, string name, Image? avatar)
    {
        var changed = _loggedIn != loggedIn || _accountName != name;
        _loggedIn = loggedIn;
        _accountName = name ?? "";
        _avatarImage = avatar;
        if (changed) Invalidate();
    }

    /// <summary>
    /// 「站点」按钮的屏幕矩形。菜单要贴着它弹出。
    ///
    /// 不能把弹出点写死成 (14, Height) —— 那个 x 是标题左边缘，
    /// 不是按钮位置。标题长度随页面变化，按钮位置也跟着变，
    /// 写死的坐标会让菜单永远贴在窗口最左边（与按钮脱节）。
    /// </summary>
    public Rectangle SiteButtonScreenRect
    {
        get
        {
            RecalcLayout();
            var p = PointToScreen(new Point(_siteRect.X, _siteRect.Bottom));
            return new Rectangle(p.X, p.Y, _siteRect.Width, 0);
        }
    }

    /// <summary>最大化状态影响中间那个按钮画「还原」还是「最大化」。</summary>
    public bool Maximized
    {
        get => _maximized;
        set
        {
            if (_maximized == value) return;
            _maximized = value;
            Invalidate();
        }
    }

    /// <summary>
    /// 由外部注入配色。
    ///
    /// 为什么要外部注入：站点支持深/浅/自定义三种主题，自定义主题的色值
    /// 是用户自己写的 CSS，只有网页算得出来。见 Program.cs 的取色脚本。
    /// </summary>
    /// <summary>
    /// 由外部注入整套配色。
    ///
    /// 为什么不在这里自己算：站点支持深/浅/自定义三档主题。前两档可以
    /// 写死两套常量，但**自定义颜色**是用户往 CSS 变量里写的任意值，
    /// 只有网页算得出来。所以配色统一从网页读，包装成 UiTheme 传进来。
    ///
    /// 换主题时连带菜单、对话框一起换 —— 它们也都从 UiTheme 取色，
    /// 不会再出现"标题栏变了、菜单还是黑的"。
    /// </summary>
    public void SetTheme(UiTheme theme)
    {
        _theme = theme;
        BackColor = theme.Bg;
        Invalidate();
    }

    // ============================================================
    // 布局计算
    // ============================================================

    private const int BtnWidth = 46;
    private const int SiteWidth = 62;
    private const int AccountMaxWidth = 150;

    private void RecalcLayout()
    {
        // 拆分标题：页面名 / 站点名
        SplitTitle();

        // 窗口按钮贴右
        _closeRect = new Rectangle(Width - BtnWidth, 0, BtnWidth, Height);
        _maxRect = new Rectangle(Width - BtnWidth * 2, 0, BtnWidth, Height);
        _minRect = new Rectangle(Width - BtnWidth * 3, 0, BtnWidth, Height);

        // 账户区在窗口按钮左侧
        //
        // 未登录时宽度按文案量出来而不是写死 64：文案是「登录 · 注册」，
        // 写死会让文字被裁成「登录 · 注」。已登录时按用户名长度算，
        // 但有上限（AccountMaxWidth），避免长名字把标题挤没。
        var accW = _loggedIn
            ? Math.Min(AccountMaxWidth, 34 + TextWidth(_accountName) + 20)
            : TextWidth("登录 · 注册") + 24;
        _accountRect = new Rectangle(_minRect.X - accW - 6, 0, accW, Height);

        // 标题可用宽度（给「站点」按钮留出位置）
        var titleSpace = Math.Max(60, _accountRect.X - SiteWidth - 50);

        var mainW = TextWidth(_titleMain);
        var subW = _titleSub.Length > 0 ? TextWidth(" · " + _titleSub) : 0;

        // 优先保证页面名完整；副标题只在剩余空间够时才显示
        var showSub = mainW + subW <= titleSpace;

        _titleRect = new Rectangle(16, 0, Math.Min(mainW + 2, titleSpace), Height);
        _subVisible = showSub;
        _subRect = showSub
            ? new Rectangle(_titleRect.Right + 2, 0, subW + 8, Height)
            : Rectangle.Empty;

        var siteX = (showSub ? _subRect.Right : _titleRect.Right) + 12;
        var maxSiteX = Math.Max(16, _accountRect.X - SiteWidth - 8);
        _siteRect = new Rectangle(Math.Min(siteX, maxSiteX), 0, SiteWidth, Height);
    }

    private bool _subVisible;
    private Rectangle _subRect;

    /// <summary>
    /// 量文字宽度。
    ///
    /// 必须用 TextRenderer.MeasureText，不能用 Graphics.MeasureString：
    /// 绘制走的是 TextRenderer.DrawText（GDI），而 MeasureString 是 GDI+，
    /// 两者对中文与字距的处理不同 —— 混用会量偏小，导致文字明明放得下
    /// 却被 EndEllipsis 截成「首…」。
    ///
    /// 再加 2px 余量：GDI 测量在 ClearType 下偶尔差一两个像素。
    /// </summary>
    private int TextWidth(string s)
    {
        if (string.IsNullOrEmpty(s)) return 0;
        return TextRenderer.MeasureText(s, Font, new Size(int.MaxValue, Height), TextFormatFlags.NoPrefix).Width + 2;
    }

    // ============================================================
    // 绘制
    // ============================================================

    protected override void OnPaint(PaintEventArgs e)
    {
        RecalcLayout();

        var g = e.Graphics;
        g.Clear(_theme.Bg);

        // 高 DPI 下抗锯齿，字形不然会有毛边
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

        // 底部分隔线
        using (var pen = new Pen(_theme.Border))
        {
            g.DrawLine(pen, 0, Height - 1, Width, Height - 1);
        }

        // ---- 标题：页面名（主） + 站点名（次，空间够才画）----
        TextRenderer.DrawText(
            g,
            _titleMain,
            Font,
            _titleRect,
            _theme.Text,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix
        );

        if (_subVisible && _subRect.Width > 0)
        {
            // 副标题用更小、更暗的字，形成层次而不是堆在一起
            using var subFont = new Font(Font.FontFamily, Font.Size - 1.0f, FontStyle.Regular);
            TextRenderer.DrawText(
                g,
                "· " + _titleSub,
                subFont,
                _subRect,
                _theme.TextMuted,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix
            );
        }

        // ---- 「站点 ▾」----
        //
        // 做成一个圆角胶囊而不是裸文字：裸文字贴在标题右边，视觉上会跟
        // 标题连成一句（"页面名 站点"），看不出是个按钮。
        // 胶囊有底、有内边距、悬停变色，一看就是可点的。
        var pill = Rectangle.Inflate(_siteRect, -2, -10);
        if (pill.Width > 0 && pill.Height > 0)
        {
            if (_hover == 1)
            {
                using var hb = new SolidBrush(_theme.BgHover);
                FillPill(g, pill, hb);
            }
            else
            {
                // 常态给一层很淡的底色，暗示"这里有个控件"
                using var nb = new SolidBrush(Color.FromArgb(
                    Math.Min(255, _theme.Bg.R + (_theme.Bg.R > 128 ? -10 : 10)),
                    Math.Min(255, _theme.Bg.G + (_theme.Bg.G > 128 ? -10 : 10)),
                    Math.Min(255, _theme.Bg.B + (_theme.Bg.B > 128 ? -10 : 10))));
                FillPill(g, pill, nb);
            }
        }

        var siteTextColor = _hover == 1 ? _theme.Text : _theme.TextMuted;
        TextRenderer.DrawText(
            g,
            "站点",
            Font,
            new Rectangle(pill.X, 0, pill.Width - 14, Height),
            siteTextColor,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix
        );
        DrawChevron(g, new Point(pill.Right - 9, Height / 2), siteTextColor);

        // ---- 账户 ----
        DrawAccount(g);

        // ---- 窗口按钮 ----
        DrawWindowButtons(g);
    }

    /// <summary>填充胶囊形（悬停/常态底色用）。</summary>
    private static void FillPill(Graphics g, Rectangle r, Brush brush)
    {
        if (r.Width <= 0 || r.Height <= 0) return;

        // 半径取高的一半 → 完整胶囊
        var radius = r.Height / 2;
        using var path = new System.Drawing.Drawing2D.GraphicsPath();
        var d = radius * 2;

        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();

        g.FillPath(brush, path);
    }

    /// <summary>画下拉箭头 ▾</summary>
    private static void DrawChevron(Graphics g, Point center, Color color)
    {
        using var pen = new Pen(color, 1.4f);
        var x = center.X;
        var y = center.Y;
        g.DrawLine(pen, x - 3, y - 1, x, y + 2);
        g.DrawLine(pen, x, y + 2, x + 3, y - 1);
    }

    /// <summary>
    /// 账户区：做成站点 `.acc-user` 卡片的缩小版。
    ///
    /// 站点的账户卡片是（见 css/common.css 的 .acc-user）：
    ///   圆角 4、1px 边框、bg-card 底、padding 4px 10px 4px 4px、
    ///   头像 26px 圆形、与文字间距 8px。
    ///
    /// 标题栏只有 40px 高，等比缩到：
    ///   圆角 3、头像 22px、内缩 4/6px、间距 6px。
    /// 这样它看起来和网页里那张卡是同一个东西，而不是"一个头像加名字"。
    /// </summary>
    private void DrawAccount(Graphics g)
    {
        var card = Rectangle.Inflate(_accountRect, -4, -6);
        if (card.Width <= 0 || card.Height <= 0) return;

        if (!_loggedIn)
        {
            // 未登录：卡片样式的「登录」按钮。
            //
            // 为什么不并排放「注册」：
            //   标题栏只有 40px 高，两个按钮会把右侧挤满，而且
            //   "登录 / 注册" 这种双入口在窄窗口下会先被压掉。
            //
            // 注册入口在哪：点「登录」后打开的是带标签页的面板
            // （登录 / 注册两页），不会让人找不到。
            //
            // 为了让这一点可见，文案写成「登录 · 注册」而不是「登录」——
            // 用户一眼能看出这里包含注册。
            var label = card.Width >= 78 ? "登录 · 注册" : "登录";
            DrawCardBackground(g, card);
            TextRenderer.DrawText(
                g,
                label,
                Font,
                card,
                _hover == 2 ? _theme.Text : _theme.TextMuted,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix
            );
            return;
        }

        DrawCardBackground(g, card);

        // 头像：22px 圆形，贴卡片左边
        const int av = 22;
        var avRect = new Rectangle(card.X + 3, card.Y + (card.Height - av) / 2, av, av);

        if (_avatarImage is not null)
        {
            // 圆形裁剪 + 显式源/目标矩形缩放。
            //
            // 两个坑（都踩过）：
            //   1. 必须用 SetClip，否则圆外会露出方角
            //   2. DrawImage(image, rect) 不会拉伸填满，只把原始尺寸画到
            //      rect 左上角 —— 22px 的坑里塞 256px 的图，看到的是左上角
            //      一小块（这就是之前"两条竖线"的成因）。
            //      必须用 DrawImage(image, destRect, srcRect, unit)。
            var oldMode = g.InterpolationMode;
            var oldClip = g.Clip;
            try
            {
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;

                using var path = new System.Drawing.Drawing2D.GraphicsPath();
                path.AddEllipse(avRect);
                g.SetClip(path, System.Drawing.Drawing2D.CombineMode.Replace);

                g.DrawImage(
                    _avatarImage,
                    avRect,
                    new Rectangle(0, 0, _avatarImage.Width, _avatarImage.Height),
                    GraphicsUnit.Pixel
                );
            }
            finally
            {
                g.Clip = oldClip;
                g.InterpolationMode = oldMode;
            }
        }
        else
        {
            // 没有自定义头像：中性底 + 首字母，颜色跟随主题
            using var b = new SolidBrush(UiTheme.Blend(_theme.TextMuted, _theme.Bg, 0.55f));
            g.FillEllipse(b, avRect);

            var initial = string.IsNullOrEmpty(_accountName)
                ? "?"
                : _accountName.Substring(0, 1).ToUpperInvariant();

            using var smallFont = new Font(Font.FontFamily, Font.Size - 1.5f, FontStyle.Bold);
            TextRenderer.DrawText(
                g,
                initial,
                smallFont,
                avRect,
                _theme.Bg,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix
            );
        }

        // 用户名：紧跟头像
        var nameX = avRect.Right + 6;
        var nameRect = new Rectangle(nameX, card.Y, Math.Max(0, card.Right - nameX - 6), card.Height);
        TextRenderer.DrawText(
            g,
            _accountName,
            Font,
            nameRect,
            _hover == 2 ? _theme.Text : _theme.TextMuted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix
        );
    }

    /// <summary>画卡片底：圆角矩形 + 1px 边框，配色跟随主题。</summary>
    private void DrawCardBackground(Graphics g, Rectangle r)
    {
        using var path = RoundedRect(r, 3);

        // 底色比标题栏略微偏向文字色一点点（对应站点的 bg-card），
        // 悬停时再提一档。
        using var fill = new SolidBrush(
            _hover == 2 ? _theme.BgHover : UiTheme.Blend(_theme.Bg, _theme.Text, 0.06f)
        );
        g.FillPath(fill, path);

        using var pen = new Pen(_theme.Border);
        g.DrawPath(pen, path);
    }

    /// <summary>构造圆角矩形路径。</summary>
    private static System.Drawing.Drawing2D.GraphicsPath RoundedRect(Rectangle r, int radius)
    {
        var path = new System.Drawing.Drawing2D.GraphicsPath();
        var d = radius * 2;
        if (d <= 0 || r.Width <= d || r.Height <= d)
        {
            path.AddRectangle(r);
            return path;
        }

        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    private void DrawWindowButtons(Graphics g)
    {
        // 最小化
        if (_hover == 3) FillHover(g, _minRect, _theme.BgHover);
        DrawMinGlyph(g, _minRect, _theme.Text);

        // 最大化 / 还原
        if (_hover == 4) FillHover(g, _maxRect, _theme.BgHover);
        DrawMaxGlyph(g, _maxRect, _theme.Text, _maximized);

        // 关闭（悬停变红）
        if (_hover == 5) FillHover(g, _closeRect, Color.FromArgb(196, 43, 28));
        DrawCloseGlyph(g, _closeRect, _hover == 5 ? Color.White : _theme.Text);
    }

    private static void FillHover(Graphics g, Rectangle r, Color c)
    {
        using var b = new SolidBrush(c);
        g.FillRectangle(b, r);
    }

    private static void DrawMinGlyph(Graphics g, Rectangle r, Color c)
    {
        using var pen = new Pen(c, 1f);
        var cx = r.X + r.Width / 2;
        var cy = r.Y + r.Height / 2;
        g.DrawLine(pen, cx - 5, cy, cx + 5, cy);
    }

    private static void DrawMaxGlyph(Graphics g, Rectangle r, Color c, bool maximized)
    {
        using var pen = new Pen(c, 1f);
        var cx = r.X + r.Width / 2;
        var cy = r.Y + r.Height / 2;

        if (maximized)
        {
            // 还原：两个叠起来的小方框
            g.DrawRectangle(pen, cx - 6, cy - 4, 8, 8);
            g.DrawLine(pen, cx - 4, cy - 6, cx + 4, cy - 6);
            g.DrawLine(pen, cx + 4, cy - 6, cx + 4, cy + 2);
        }
        else
        {
            g.DrawRectangle(pen, cx - 5, cy - 5, 10, 10);
        }
    }

    private static void DrawCloseGlyph(Graphics g, Rectangle r, Color c)
    {
        using var pen = new Pen(c, 1f);
        var cx = r.X + r.Width / 2;
        var cy = r.Y + r.Height / 2;
        g.DrawLine(pen, cx - 5, cy - 5, cx + 5, cy + 5);
        g.DrawLine(pen, cx + 5, cy - 5, cx - 5, cy + 5);
    }

    // ============================================================
    // 命中测试
    // ============================================================

    /// <summary>返回 0=空白（可拖动），1=站点，2=账户，3=最小化，4=最大化，5=关闭</summary>
    private int HitTest(Point p)
    {
        if (_closeRect.Contains(p)) return 5;
        if (_maxRect.Contains(p)) return 4;
        if (_minRect.Contains(p)) return 3;
        if (_accountRect.Contains(p)) return 2;
        if (_siteRect.Contains(p)) return 1;
        return 0;
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        var h = HitTest(e.Location);
        if (h != _hover)
        {
            _hover = h;
            Invalidate();
        }
        Cursor = h == 0 ? Cursors.Default : Cursors.Hand;
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        if (_hover != 0)
        {
            _hover = 0;
            Invalidate();
        }
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (e.Button != MouseButtons.Left) return;

        switch (HitTest(e.Location))
        {
            case 1:
                SiteClicked?.Invoke(this, EventArgs.Empty);
                break;
            case 2:
                AccountClicked?.Invoke(this, EventArgs.Empty);
                break;
            case 3:
                MinimizeClicked?.Invoke(this, EventArgs.Empty);
                break;
            case 4:
                MaximizeClicked?.Invoke(this, EventArgs.Empty);
                break;
            case 5:
                CloseClicked?.Invoke(this, EventArgs.Empty);
                break;
            default:
                // 空白区：交给宿主拖动窗口（见 Program.cs）
                DragRequested?.Invoke(this, EventArgs.Empty);
                break;
        }
    }

    protected override void OnDoubleClick(EventArgs e)
    {
        base.OnDoubleClick(e);

        // 双击标题栏空白处 = 最大化/还原（Windows 惯例）
        var p = PointToClient(Cursor.Position);
        if (HitTest(p) == 0)
        {
            MaximizeClicked?.Invoke(this, EventArgs.Empty);
        }
    }

    /// <summary>请求拖动窗口。由宿主处理（ReleaseCapture + WM_NCLBUTTONDOWN）。</summary>
    public event EventHandler? DragRequested;
}
