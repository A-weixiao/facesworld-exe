// 资源包：用户可安装的样式 / 脚本扩展
//
// 一个资源包就是一个 zip（或一个目录），根上有 pack.json：
//
//   {
//     "id": "mono-theme",
//     "name": "单色主题",
//     "version": "1.0.0",
//     "author": "某作者",
//     "description": "把所有彩色压成灰阶",
//     "site": { "css": ["theme.css"], "js": [] },     ← 注入维基页面
//     "app":  { "css": ["editor.css"], "js": [] }     ← 注入编辑器
//   }
//
// 为什么分 site / app 两组：
//   站点页面里能改的是「读起来什么样」，编辑器里能改的是「改起来什么样」。
//   两者加载时机与宿主都不同，混在一起会让包作者没法表达意图。
//
// 为什么解压到缓存目录而不是就地读 zip：
//   zip 里的 CSS 经常带 url(./bg.png) 这类相对路径，浏览器要能按相对路径
//   取到同目录的文件。解压成真实目录后，直接按路径提供服务即可，不用在
//   zip 里做偏移寻址。
//
// 缓存目录：%LOCALAPPDATA%\FacesWorld\packs\<包名>-<内容哈希>\
//   用内容哈希做后缀，包更新后旧目录自然失效，不会读到上一版残留。

using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace FacesWorld;

/// <summary>pack.json 的映射。字段缺失时全部给默认值，不让一个包写错就崩掉。</summary>
internal sealed class PackManifest
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Version { get; set; } = "";
    public string Author { get; set; } = "";
    public string Description { get; set; } = "";
    public PackAssets Site { get; set; } = new();
    public PackAssets App { get; set; } = new();
}

internal sealed class PackAssets
{
    public List<string> Css { get; set; } = new();
    public List<string> Js { get; set; } = new();
}

/// <summary>一个已加载的包：清单 + 解压后的目录。</summary>
internal sealed class LoadedPack
{
    public required PackManifest Manifest { get; init; }
    public required string Directory { get; init; }
    public required string SourcePath { get; init; }

    /// <summary>出问题的包：仍列出，但标记原因，让用户知道为什么没生效。</summary>
    public string? Error { get; init; }

    /// <summary>
    /// 包内容指纹（清单 + 各声明文件的哈希）。
    ///
    /// 用途：编辑器侧用 URL 判断"这个文件插过没有"。没有指纹时，改了包里的
    /// CSS 内容再点「重载资源包」，URL 不变 → 被判为已插过而跳过 → 改动
    /// 看起来不生效。把指纹拼进 URL，内容一变 URL 就变。
    /// </summary>
    public string ContentHash { get; init; } = "";

    public bool Ok => Error is null;
}

internal sealed class ResourcePackStore
{
    /// <summary>资源包目录。放在 exe 旁边，用户可见可拖拽。</summary>
    public string PacksDir { get; }

    private readonly string _cacheDir;
    private readonly List<LoadedPack> _packs = new();
    private readonly object _lock = new();

    public ResourcePackStore(string baseDir)
    {
        PacksDir = Path.Combine(baseDir, "resourcepacks");
        _cacheDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "FacesWorld",
            "packs"
        );
    }

    /// <summary>当前已加载的包（快照，调用方可以安全遍历）。</summary>
    public IReadOnlyList<LoadedPack> Packs
    {
        get
        {
            lock (_lock)
            {
                return _packs.ToArray();
            }
        }
    }

    // ============================================================
    // 扫描
    // ============================================================

    /// <summary>
    /// 重新扫描 resourcepacks 目录。
    ///
    /// 单个包出错不会影响其他包——坏 zip、JSON 语法错、缺 pack.json
    /// 都只让那一个包落进"加载失败"状态。
    /// </summary>
    public void Reload()
    {
        var result = new List<LoadedPack>();

        try
        {
            Directory.CreateDirectory(PacksDir);
        }
        catch (Exception)
        {
            // 目录建不出来（只读介质等）：保持空列表，应用照常跑
            lock (_lock) _packs.Clear();
            return;
        }

        // 1. 目录形态的包：resourcepacks/<name>/pack.json
        foreach (var dir in SafeEnumerate(PacksDir, SearchOption.TopDirectoryOnly))
        {
            if (!Directory.Exists(dir)) continue;
            var manifestPath = Path.Combine(dir, "pack.json");
            if (!File.Exists(manifestPath)) continue;

            result.Add(LoadFromDirectory(dir, manifestPath));
        }

        // 2. zip 形态的包：resourcepacks/*.zip
        foreach (var file in SafeEnumerate(PacksDir, SearchOption.TopDirectoryOnly))
        {
            if (!File.Exists(file)) continue;
            if (!file.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) continue;

            result.Add(LoadFromZip(file));
        }

        // 3. 按 id 去重：重名时保留先加载的那个，后面的跳过。
        //
        //    加载顺序是"先目录、后 zip"（见上面第 1、2 步），所以同一个 id
        //    同时存在目录形态与 zip 形态时，**目录优先**。
        //
        //    这里曾经注释成"zip 优先（下载来的包更新更可信）"，与代码相反。
        //    两者其实没有谁更可信：目录也可能是从 zip 解压出来的，而本地
        //    开发者更希望自己的目录版本生效。保持现状（目录优先），
        //    把注释改成实际行为。
        var deduped = new List<LoadedPack>();
        var seen = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in result.OrderBy(p => p.Ok ? 0 : 1))
        {
            var key = string.IsNullOrEmpty(p.Manifest.Id) ? p.SourcePath : p.Manifest.Id;
            if (seen.TryGetValue(key, out var prev))
            {
                // 已有一个同 id 的包：后来的这个不加载
                continue;
            }
            seen[key] = p.SourcePath;
            deduped.Add(p);
        }

        lock (_lock)
        {
            _packs.Clear();
            _packs.AddRange(deduped);
        }
    }

    private static IEnumerable<string> SafeEnumerate(string dir, SearchOption option)
    {
        try
        {
            return Directory.EnumerateFileSystemEntries(dir, "*", option).ToArray();
        }
        catch (Exception)
        {
            return Array.Empty<string>();
        }
    }

    // ============================================================
    // 加载：目录
    // ============================================================

    private LoadedPack LoadFromDirectory(string dir, string manifestPath)
    {
        try
        {
            var manifest = ParseManifest(File.ReadAllText(manifestPath));
            if (manifest is null)
            {
                return ErrorPack(dir, dir, "pack.json 解析失败");
            }
            if (string.IsNullOrWhiteSpace(manifest.Id))
            {
                return ErrorPack(dir, dir, "pack.json 缺少 id");
            }
            var bad = ValidateManifest(manifest, dir);
            if (bad is not null) return ErrorPack(dir, dir, bad);

            return new LoadedPack
            {
                Manifest = manifest,
                Directory = dir,
                SourcePath = dir,
                ContentHash = ComputeContentHash(dir, manifest, manifestPath),
            };
        }
        catch (Exception ex)
        {
            return ErrorPack(dir, dir, ex.Message);
        }
    }

    // ============================================================
    // 加载：zip
    // ============================================================

    private LoadedPack LoadFromZip(string zipPath)
    {
        try
        {
            // 用文件内容哈希做缓存键：包换了内容就是新目录，旧版残留不会被读到
            var hash = HashFile(zipPath);
            var name = Path.GetFileNameWithoutExtension(zipPath);
            var target = Path.Combine(_cacheDir, SafeName(name) + "-" + hash);

            if (!Directory.Exists(target) || !File.Exists(Path.Combine(target, "pack.json")))
            {
                ExtractTo(zipPath, target);
            }

            var manifestPath = Path.Combine(target, "pack.json");
            if (!File.Exists(manifestPath))
            {
                return ErrorPack(target, zipPath, "压缩包根目录缺少 pack.json");
            }

            var manifest = ParseManifest(File.ReadAllText(manifestPath));
            if (manifest is null)
            {
                return ErrorPack(target, zipPath, "pack.json 解析失败");
            }
            if (string.IsNullOrWhiteSpace(manifest.Id))
            {
                return ErrorPack(target, zipPath, "pack.json 缺少 id");
            }
            var bad = ValidateManifest(manifest, target);
            if (bad is not null) return ErrorPack(target, zipPath, bad);

            return new LoadedPack
            {
                Manifest = manifest,
                Directory = target,
                SourcePath = zipPath,
                // zip 的缓存目录名已经带内容哈希，直接复用它即可
                ContentHash = hash,
            };
        }
        catch (Exception ex)
        {
            return ErrorPack(_cacheDir, zipPath, "解压失败：" + ex.Message);
        }
    }

    /// <summary>
    /// 解压到目标目录。
    ///
    /// 逐条校验目标路径必须落在目标目录内——zip 里的文件名可以是
    /// "../../../windows/system32/x.dll"，不校验就是任意文件写入。
    /// </summary>
    private static void ExtractTo(string zipPath, string target)
    {
        Directory.CreateDirectory(target);
        var root = Path.GetFullPath(target) + Path.DirectorySeparatorChar;

        using var archive = ZipFile.OpenRead(zipPath);
        foreach (var entry in archive.Entries)
        {
            // 目录条目：名字以 / 结尾，且没有内容
            if (string.IsNullOrEmpty(entry.Name)) continue;

            var dest = Path.GetFullPath(Path.Combine(target, entry.FullName));
            if (!dest.StartsWith(root, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("压缩包内含非法路径：" + entry.FullName);
            }

            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            entry.ExtractToFile(dest, overwrite: true);
        }
    }

    private static string HashFile(string path)
    {
        using var stream = File.OpenRead(path);
        var bytes = SHA256.HashData(stream);
        return Convert.ToHexString(bytes, 0, 6).ToLowerInvariant();
    }

    /// <summary>
    /// 算一个包的内容指纹：清单文本 + 每个声明文件的哈希。
    ///
    /// 用短哈希（6 字节十六进制）就够——它只需要在"用户改了内容"这件事
    /// 上产生不同值，不需要抗碰撞。
    ///
    /// 文件读不到时跳过而不报错：ValidateManifest 已经确认过文件存在，
    /// 走到这里读失败只可能是并发删除，让指纹少一个分量即可。
    /// </summary>
    private static string ComputeContentHash(string dir, PackManifest manifest, string manifestPath)
    {
        var sb = new System.Text.StringBuilder();

        try
        {
            sb.Append(HashFile(manifestPath));
        }
        catch (Exception)
        {
            sb.Append("nomanifest");
        }

        var declared = new List<string>();
        declared.AddRange(manifest.Site.Css ?? new List<string>());
        declared.AddRange(manifest.Site.Js ?? new List<string>());
        declared.AddRange(manifest.App.Css ?? new List<string>());
        declared.AddRange(manifest.App.Js ?? new List<string>());

        foreach (var rel in declared)
        {
            try
            {
                var full = Path.GetFullPath(Path.Combine(dir, rel));
                if (File.Exists(full)) sb.Append(':').Append(HashFile(full));
            }
            catch (Exception)
            {
                // 单个文件读失败不影响整体指纹
            }
        }

        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString()));
        return Convert.ToHexString(bytes, 0, 6).ToLowerInvariant();
    }

    private static string SafeName(string name)
    {
        var cleaned = Regex.Replace(name.ToLowerInvariant(), "[^a-z0-9_-]+", "-");
        return cleaned.Length == 0 ? "pack" : cleaned;
    }

    // ============================================================
    // 清单
    // ============================================================

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        AllowTrailingCommas = true,
        ReadCommentHandling = JsonCommentHandling.Skip,
    };

    private static PackManifest? ParseManifest(string json)
    {
        try
        {
            return JsonSerializer.Deserialize<PackManifest>(json, JsonOpts);
        }
        catch (Exception)
        {
            return null;
        }
    }

    /// <summary>
    /// 校验清单。返回 null 表示没问题，否则返回给用户看的原因。
    ///
    /// 严格校验目标是"文件必须真的在包里"：作者把 theme.css 写成 css/theme.css
    /// 却忘了建目录，早点报错比上线后一片空白好。
    /// </summary>
    private static string? ValidateManifest(PackManifest m, string dir)
    {
        if (!Regex.IsMatch(m.Id, "^[a-z0-9][a-z0-9-]{0,63}$"))
        {
            return "id 只能用小写字母、数字和连字符（不能以连字符开头，最长 64）";
        }

        foreach (var (group, assets) in new[] { ("site", m.Site), ("app", m.App) })
        {
            foreach (var rel in assets.Css.Concat(assets.Js))
            {
                if (string.IsNullOrWhiteSpace(rel)) continue;
                if (rel.Contains("..", StringComparison.Ordinal))
                {
                    return group + " 里的路径不能包含 ..";
                }
                var full = Path.Combine(dir, rel.Replace('/', Path.DirectorySeparatorChar));
                if (!File.Exists(full))
                {
                    return group + " 里声明的文件不存在：" + rel;
                }
            }
        }

        return null;
    }

    private LoadedPack ErrorPack(string dir, string source, string message)
    {
        var name = Path.GetFileNameWithoutExtension(source);
        return new LoadedPack
        {
            Manifest = new PackManifest { Id = name, Name = name },
            Directory = dir,
            SourcePath = source,
            Error = message,
        };
    }

    // ============================================================
    // 对外读取
    // ============================================================

    /// <summary>
    /// 按 id 取包内文件的真实路径。找不到或越界返回 null。
    /// </summary>
    public string? ResolveFile(string packId, string relative)
    {
        LoadedPack? pack;
        lock (_lock)
        {
            pack = _packs.FirstOrDefault(p =>
                p.Ok && string.Equals(p.Manifest.Id, packId, StringComparison.OrdinalIgnoreCase)
            );
        }
        if (pack is null) return null;

        var rel = relative.Replace('/', Path.DirectorySeparatorChar);
        if (rel.Contains("..", StringComparison.Ordinal)) return null;

        var root = Path.GetFullPath(pack.Directory);
        var full = Path.GetFullPath(Path.Combine(root, rel));
        if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            return null;
        if (!File.Exists(full)) return null;

        return full;
    }

    /// <summary>包的文件列表（供 manifest 接口暴露，前端据此知道能加载什么）。</summary>
    public static List<string> ListFiles(string dir)
    {
        try
        {
            return Directory
                .EnumerateFiles(dir, "*", SearchOption.AllDirectories)
                .Select(f => Path.GetRelativePath(dir, f).Replace('\\', '/'))
                .OrderBy(f => f)
                .ToList();
        }
        catch (Exception)
        {
            return new List<string>();
        }
    }
}
