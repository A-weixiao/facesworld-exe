// 诊断日志
//
// 为什么需要这个而不是直接用 Debug.WriteLine：
//
//   Debug.WriteLine 在 Release 构建里被 [Conditional("DEBUG")] 整体删除。
//   而 README 教用户 `dotnet publish -c Release` —— 于是所有失败路径
//   （服务起不来、包解压失败、下载拦截异常）在用户机器上全都无声无息，
//   表现成"点了没反应"。
//
// 这里做两件事：
//
//   1. 统一写进 %LOCALAPPDATA%\FacesWorld\logs\app.log（滚动，最多 4 个文件）
//   2. 保留 Debug 输出，调试时仍能在 VS 输出窗口看到
//
// 日志不记录任何用户数据（不写路径内容、不写令牌），只写事件与异常消息。

using System.Diagnostics;
using System.Text;

namespace FacesWorld;

internal static class Log
{
    private static readonly object Gate = new();
    private static readonly string LogDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "FacesWorld",
        "logs"
    );

    private const long MaxBytes = 512 * 1024;
    private const int MaxFiles = 4;

    /// <summary>关掉写文件（比如日志目录不可写时），避免每次调用都失败一次。</summary>
    private static bool _fileDisabled;

    public static void Info(string message)
    {
        Write("INFO", message, null);
    }

    public static void Warn(string message, Exception? ex = null)
    {
        Write("WARN", message, ex);
    }

    public static void Error(string message, Exception? ex = null)
    {
        Write("ERROR", message, ex);
    }

    private static void Write(string level, string message, Exception? ex)
    {
        var line =
            DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff")
            + " ["
            + level
            + "] "
            + message
            + (ex is null ? "" : " | " + ex.GetType().Name + ": " + ex.Message);

        // 调试时仍进 VS 输出窗口
        Debug.WriteLine(line);

        if (_fileDisabled) return;

        try
        {
            lock (Gate)
            {
                Directory.CreateDirectory(LogDir);
                var path = Path.Combine(LogDir, "app.log");
                Rotate(path);
                File.AppendAllText(path, line + Environment.NewLine, Encoding.UTF8);
            }
        }
        catch (Exception)
        {
            // 日志写不进去不是什么大事，但别每次都重试一遍
            _fileDisabled = true;
        }
    }

    /// <summary>
    /// 简单滚动：超过阈值就把 app.log 挪成 app.1.log、app.1 → app.2…
    ///
    /// 不用日志库：一个桌面小工具，多带一个依赖不划算。
    /// </summary>
    private static void Rotate(string path)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.Length < MaxBytes) return;

            var dir = Path.GetDirectoryName(path)!;
            var stem = Path.GetFileNameWithoutExtension(path);
            var ext = Path.GetExtension(path);

            // 最老的那个直接删
            var oldest = Path.Combine(dir, stem + "." + (MaxFiles - 1) + ext);
            if (File.Exists(oldest)) File.Delete(oldest);

            // 依次后移
            for (var i = MaxFiles - 2; i >= 1; i--)
            {
                var from = Path.Combine(dir, stem + "." + i + ext);
                var to = Path.Combine(dir, stem + "." + (i + 1) + ext);
                if (File.Exists(from)) File.Move(from, to, overwrite: true);
            }

            File.Move(path, Path.Combine(dir, stem + ".1" + ext), overwrite: true);
        }
        catch (Exception)
        {
            // 滚动失败不影响写入（顶多文件一直变大）
        }
    }
}
