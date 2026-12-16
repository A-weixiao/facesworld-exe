using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace FacesWorld;

internal sealed partial class ShellForm
{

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
}
