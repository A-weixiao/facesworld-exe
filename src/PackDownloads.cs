// 下载拦截：把从下载中心下的 zip 自动放进 resourcepacks
//
// 为什么要在应用里接管下载：
//
//   资源包只有落到 resourcepacks 目录才会被加载。让用户自己找"下载"
//   文件夹、再手动挪到应用目录，是一道纯粹的人为障碍——尤其应用可能是
//   绿色版，装在哪用户自己都未必记得。
//
// 规则：
//
//   .zip 或 .fwpack  → 存进 resourcepacks/<文件名>，并自动重载包列表
//   其他文件          → 交给 WebView2 默认行为（存到用户的下载目录）
//
// 不弹"另存为"对话框：下载中心点一下就该完成，中间再让人选路径是多余的。
// 文件名冲突时自动加序号，不覆盖已有包。

using Microsoft.Web.WebView2.Core;

namespace FacesWorld;

internal static class PackDownloads
{
    /// <summary>被视为资源包的扩展名。.fwpack 是给将来自定义格式留的位。</summary>
    private static readonly string[] PackExtensions = { ".zip", ".fwpack" };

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
    /// 只有判定为资源包的下载才接管；其余完全不动，保持浏览器的正常行为。
    /// </summary>
    public static void Attach(CoreWebView2 core, ResourcePackStore packs, Action onPacksChanged)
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

            string target;
            try
            {
                Directory.CreateDirectory(packs.PacksDir);
                target = UniquePath(packs.PacksDir, string.IsNullOrWhiteSpace(fileName) ? GuessName(uri) : fileName);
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
