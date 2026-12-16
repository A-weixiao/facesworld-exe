using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace FacesWorld;

internal sealed partial class ShellForm
{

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
}
