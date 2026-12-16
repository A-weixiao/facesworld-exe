using System.Diagnostics;
using Microsoft.Web.WebView2.WinForms;

namespace FacesWorld;

internal sealed partial class ShellForm
{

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
}
