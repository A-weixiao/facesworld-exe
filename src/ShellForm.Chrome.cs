namespace FacesWorld;

internal sealed partial class ShellForm
{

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
}
