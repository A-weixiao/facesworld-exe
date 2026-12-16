namespace FacesWorld;

    [System.Runtime.InteropServices.StructLayout(
        System.Runtime.InteropServices.LayoutKind.Sequential)]
    internal struct MARGINS
    {
        public int cxLeftWidth;
        public int cxRightWidth;
        public int cyTopHeight;
        public int cyBottomHeight;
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
    /// 跟随主题的菜单渲染器。
    ///
    /// WinForms 默认菜单是浅灰系统样式，与站点完全不搭。早先这里写死了
    /// 一套深色常量（DarkMenuRenderer），结果是：切浅色主题时标题栏变了、
    /// 菜单还是黑的；换自定义颜色时菜单完全不动。
    ///
    /// 现在配色从 UiTheme 取，与标题栏同源。
    /// </summary>
    internal sealed class ThemedMenuRenderer : ToolStripProfessionalRenderer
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
    internal sealed class ThemedColorTable : ProfessionalColorTable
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

    internal sealed class SavedWindow
    {
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public bool Maximized { get; set; }
        public bool EditorMode { get; set; }
    }
