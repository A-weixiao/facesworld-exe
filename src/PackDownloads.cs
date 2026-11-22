// 下载拦截：把从下载中心下的 zip 自动放进 resourcepacks
//
// 为什么要在应用里接管下载：
//
//   资源包只有落到 resourcepacks 目录才会被加载。让用户自己找"下载"
//   文件夹、再手动挪到应用目录，是一道纯粹的人为障碍——尤其应用可能是
//   绿色版，装在哪用户自己都未必记得。
//
// ── 但这曾经是一个严重的安全问题 ──────────────────────────────
//
// 原实现只看扩展名：任何 .zip 下载都会被落进 resourcepacks，下载完成后
// 立即 Reload() → 解压 → 把包里的 app.js 以 <script> 插进编辑器页面。
// 而那个页面是 http://127.0.0.1:<port>，持有会话 Cookie 副本和本地令牌。
//
// 于是链条是：网页上任意一个指向 .zip 的链接 → 用户点一下 → 本地代码执行
// → 会话劫持。不需要用户做错任何事，也没有任何确认步骤。
//
// 现在加两道闸：
//
//   1. 来源限制：只接管来自本站（含子站）的下载。
//      站外链接本来就是交给系统浏览器的，不该由应用代收。
//
//   2. 明确确认：即使在站内，也要用户点"安装"才落进 resourcepacks。
//      默认按钮是"取消"——资源包会执行代码，这跟装软件是一个级别的事。
//
// 拒绝时只是不接管（e.Handled 保持 false），文件按浏览器的正常方式
// 存到下载目录，用户仍然手动放进去 —— 但没有自动执行。

using Microsoft.Web.WebView2.Core;

namespace FacesWorld;

internal static class PackDownloads
{
    /// <summary>被视为资源包的扩展名。.fwpack 是给将来自定义格式留的位。</summary>
    private static readonly string[] PackExtensions = { ".zip", ".fwpack" };

    /// <summary>
    /// 判断是否本站地址。只有本站的下载才可能被当成资源包接管。
    ///
    /// 用后缀匹配而不是 Contains：facesworld.gn0.cc.evil.com 这类
    /// 形似域名必须判为站外。
    /// </summary>
    private static bool IsSiteUrl(string? url, string siteHost)
    {
        if (string.IsNullOrEmpty(url)) return false;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return false;

        return uri.Host.Equals(siteHost, StringComparison.OrdinalIgnoreCase)
            || uri.Host.EndsWith("." + siteHost, StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsPackFile(string? pathOrUrl)
    {
        if (string.IsNullOrWhiteSpace(pathOrUrl)) return false;

        var name = pathOrUrl;
        // URL 可能带查询串；取路径部分再取文件名
        var q = name.IndexOfAny(new[] { '?', '#' });
        if (q >= 0) name = name.Substring(0, q);

        foreach (var ext in PackExtensions)
        {
            if (name.EndsWith(ext, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    /// <summary>
    /// 给下载操作挂上拦截。
    ///
    /// siteHost / confirm 都由调用方注入，便于单独验证判定逻辑。
    /// confirm 返回 false 表示用户拒绝：不接管，交给浏览器按默认方式下载。
    /// </summary>
    public static void Attach(
        CoreWebView2 core,
        ResourcePackStore packs,
        Action onPacksChanged,
        string siteHost,
        Func<string, bool> confirm)
    {
        core.DownloadStarting += (_, e) =>
        {
            var op = e.DownloadOperation;
            var uri = op.Uri;

            // 文件名优先取 WebView2 的建议名，拿不到再从 URL 末段猜
            var fileName = op.ResultFilePath;
            fileName = string.IsNullOrWhiteSpace(fileName)
                ? GuessName(uri)
                : Path.GetFileName(fileName);

            if (!IsPackFile(fileName) && !IsPackFile(uri))
            {
                // 不是资源包：不插手
                return;
            }

            // 闸门一：只接管本站下载。
            //
            // 站外链接本应由系统浏览器处理（见 Program.OpenExternal），
            // 走到这里说明是站内页面直接链了一个第三方 zip —— 那更不该
            // 自动装进 resourcepacks。
            if (!IsSiteUrl(uri, siteHost))
            {
                System.Diagnostics.Debug.WriteLine(
                    "[packs] 站外 zip，不自动安装：" + uri);
                return;
            }

            // 闸门二：装包等于执行代码，必须用户点头。
            var name = string.IsNullOrWhiteSpace(fileName) ? GuessName(uri) : fileName;
            if (!confirm(name))
            {
                return;
            }

            string target;
            try
            {
                Directory.CreateDirectory(packs.PacksDir);
                target = UniquePath(packs.PacksDir, name);
            }
            catch (Exception)
            {
                // 目录建不出来就让浏览器按默认方式下，至少文件不会丢
                return;
            }

            e.Handled = true;
            e.ResultFilePath = target;

            op.StateChanged += (_, _) =>
            {
                if (op.State != CoreWebView2DownloadState.Completed) return;

                // 下载完才重载：解压与校验都要读完整文件
                try
                {
                    packs.Reload();
                }
                catch (Exception)
                {
                    // 重载失败不影响已下载的文件
                }

                onPacksChanged();
            };
        };
    }

    private static string GuessName(string uri)
    {
        try
        {
            var path = new Uri(uri).AbsolutePath;
            var name = Path.GetFileName(path);
            return string.IsNullOrWhiteSpace(name) ? "pack.zip" : name;
        }
        catch (Exception)
        {
            return "pack.zip";
        }
    }

    /// <summary>
    /// 生成不冲突的落盘路径：name.zip 已存在就用 name (2).zip、name (3).zip…
    ///
    /// 不覆盖是刻意的：用户可能同时装了同一个包的两个版本，覆盖会让旧版本
    /// 无声消失。多出来的那份在面板里会显示为重复 id，一眼能看出来。
    /// </summary>
    private static string UniquePath(string dir, string fileName)
    {
        var safe = SanitizeFileName(fileName);
        var candidate = Path.Combine(dir, safe);
        if (!File.Exists(candidate)) return candidate;

        var stem = Path.GetFileNameWithoutExtension(safe);
        var ext = Path.GetExtension(safe);

        for (var i = 2; i < 1000; i++)
        {
            candidate = Path.Combine(dir, stem + " (" + i + ")" + ext);
            if (!File.Exists(candidate)) return candidate;
        }

        // 极端情况：全被占了，用时间戳兜底
        return Path.Combine(dir, stem + "-" + DateTime.Now.ToString("yyyyMMddHHmmss") + ext);
    }

    /// <summary>去掉文件名里的非法字符。中文保留，只挡 Windows 不允许的那些。</summary>
    private static string SanitizeFileName(string name)
    {
        var invalid = Path.GetInvalidFileNameChars();
        var sb = new System.Text.StringBuilder(name.Length);
        foreach (var ch in name)
        {
            sb.Append(Array.IndexOf(invalid, ch) >= 0 ? '_' : ch);
        }
        var cleaned = sb.ToString().Trim();
        if (cleaned.Length == 0) cleaned = "pack.zip";
        return cleaned;
    }
}
