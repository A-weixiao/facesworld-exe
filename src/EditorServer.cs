// Face's World 编辑器 —— 本地资源服务与接口转发
//
// 为什么需要一个本地服务，而不是直接用 file:// 加载编辑器页面：
//
//   1. Monaco 的 Web Worker 在 file:// 下会被浏览器拒绝（跨源 Worker）。
//      没有 Worker 就没有语法校验和格式化，编辑器立刻退化。
//   2. 站点会话 Cookie 是 HttpOnly + SameSite=Lax。编辑器必须与站点**同源**
//      才能带上它；file:// 的源是 null，任何请求都不带 Cookie。
//   3. 自己写代理还能顺手解决两个现实问题：CSP 放行、以及把 /api/* 的
//      相对路径原样接到线上站点。
//
// 所以这里起一个只监听 127.0.0.1 的小服务：
//
//   GET /__editor/...   读内嵌资源（从 exe 里取，不落盘）
//   GET /__packs/...    读本地资源包（用户放在 resourcepacks 里的扩展）
//   GET /__packs.json   资源包清单，供编辑器与站点加载器读取
//   *   /api/...        反向代理到 https://facesworld.gn0.cc
//   *   其他路径        重定向到线上站点（静态资源如图片由站点直供）
//
// 只绑回环地址，不监听 0.0.0.0——这既避免防火墙弹窗，也避免把编辑器
// 暴露给局域网。

using System.Collections.Concurrent;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.Json;

namespace FacesWorld;

internal sealed class EditorServer : IDisposable
{
    /// <summary>编辑器页面与资源的前缀。与线上站点路径不冲突。</summary>
    public const string EditorPrefix = "/__editor/";

    /// <summary>资源包内容的前缀。与站点路径同样不冲突。</summary>
    public const string PacksPrefix = "/__packs/";

    /// <summary>线上站点。API 与会话都落在这里。</summary>
    private readonly string _siteOrigin;

    private readonly HttpListener _listener = new();
    private readonly CancellationTokenSource _cts = new();
    private readonly HttpClient _http;

    /// <summary>保留 handler 引用，用于注入会话 Cookie（见 SetSessionCookies）。</summary>
    private readonly HttpClientHandler _httpHandler;

    private readonly ResourcePackStore _packs;

    /// <summary>内嵌资源缓存：请求路径 → (字节, MIME)。资源不可变，直接常驻。</summary>
    private readonly ConcurrentDictionary<string, (byte[] Bytes, string Mime)> _assets = new();

    /// <summary>
    /// 访问令牌。每次启动随机生成，只发给编辑器页面与维基页面。
    ///
    /// 为什么需要它：这个服务会以"当前登录用户"的身份把请求转发到站点，
    /// 而它监听在 127.0.0.1 上——本机任何进程都能连。没有令牌的话，
    /// 任何一个程序（或网页发起的盲 CSRF）只要猜到端口，就能拿用户的
    /// 会话去删页面、改密码。
    ///
    /// 令牌怎么传到页面：**不放 URL**（会进历史记录、Referer、复制链接），
    /// 由 C# 在文档创建时用 AddScriptToExecuteOnDocumentCreatedAsync
    /// 注入 sessionStorage —— 站点侧读 fw:hostToken，编辑器读
    /// fw:editorToken。见 Program.cs 的 InitWikiAsync / InitEditorAsync。
    ///
    /// 查询参数这条通道仍然保留（CheckToken 会读 __fw_token），因为
    /// &lt;link&gt;/&lt;script&gt; 无法自定义请求头；但它只用于资源加载，
    /// 不再承载"页面入口的令牌传递"。
    /// </summary>
    public string Token { get; } = Convert.ToHexString(
        System.Security.Cryptography.RandomNumberGenerator.GetBytes(16)
    ).ToLowerInvariant();

    public int Port { get; }

    /// <summary>
    /// 把站点会话 Cookie 同步进代理的 CookieContainer。
    ///
    /// 为什么需要这个入口：
    ///
    ///   维基窗口与编辑器是两个 WebView2 实例，各自的 Cookie 存储独立；
    ///   而编辑器的 /api 请求由本服务用 CookieContainer 转发到站点 ——
    ///   那是**第三个**存储。三者互不相通。
    ///
    ///   结果是：用户在维基窗口登录了，切到编辑器却显示"未登录"，
    ///   因为代理手里一个 Cookie 都没有。
    ///
    /// 调用时机由宿主决定（见 Program.cs 的 SyncSessionToEditorAsync）：
    ///   维基导航完成、以及编辑器切到前台之前。都是"登录状态可能变了"的时刻。
    ///
    /// 只接受站点域下的 Cookie —— WebView2 的 CookieManager 可能返回别的域的
    /// 条目，塞给 HttpClient 也只会被忽略，不如挡在外面。
    /// </summary>
    public void SetSessionCookies(IEnumerable<(string Name, string Value)> cookies)
    {
        var handler = _httpHandler;
        if (handler is null) return;

        var uri = new Uri(_siteOrigin);

        // 先清空再写入。
        //
        // 原先只有 Add、没有 Clear，而登出时调用方传进来的是一个**空集合** ——
        // foreach 体一次都不执行，旧的 sid 原样留在容器里。于是：
        //
        //   · 用户点了登出，编辑器仍以旧身份转发 /api 请求
        //   · 用户换成另一个账号登录，容器里可能同时留着两个会话 Cookie，
        //     实际生效的是哪个取决于 Cookie 容器的匹配规则
        //
        // 这不是显示问题，是账号串号：写入操作会落到上一个账号名下。
        //
        // 清空后按新集合重建，语义变成"当前会话的快照"，与调用方的意图一致。
        handler.CookieContainer = new CookieContainer();

        var added = 0;

        foreach (var (name, value) in cookies)
        {
            if (string.IsNullOrWhiteSpace(name)) continue;

            try
            {
                handler.CookieContainer.Add(
                    new Cookie(name, value)
                    {
                        Domain = uri.Host,
                        Path = "/",
                        // 站点下发的是 Secure，这里也标上；
                        // HttpOnly 是服务端属性，客户端加不加都不影响发送。
                        Secure = uri.Scheme == Uri.UriSchemeHttps,
                    }
                );
                added++;
            }
            catch (Exception)
            {
                // 名字或值非法（比如含逗号）时 Add 会抛异常。
                // 单个 Cookie 失败不该影响其余的。
            }
        }

        Log.Info("已同步 " + added + " 个会话 Cookie 给编辑器代理");
    }

    /// <summary>
    /// 清空代理持有的会话 Cookie。登出时调用。
    ///
    /// 单独开一个方法而不是让调用方传空集合：传空集合在旧实现里是"什么都不做"，
    /// 这个语义太容易写错。显式的方法名让"清空"变成能被看见的动作。
    /// </summary>
    public void ClearSessionCookies()
    {
        var handler = _httpHandler;
        if (handler is null) return;
        handler.CookieContainer = new CookieContainer();
        Log.Info("已清空编辑器代理的会话 Cookie");
    }

    public EditorServer(string siteOrigin, ResourcePackStore packs)
    {
        _siteOrigin = siteOrigin.TrimEnd('/');
        _packs = packs;

        Port = FindFreePort();
        _listener.Prefixes.Add($"http://127.0.0.1:{Port}/");

        // Cookie 要跨请求保留，所以必须让 HttpClient 持有 CookieContainer。
        // 站点登录写的是 sid=…，后续所有 /api/* 请求靠它鉴权。
        //
        // 保留 handler 引用：会话 Cookie 需要由宿主从维基窗口同步进来
        // （见 SetSessionCookies）。两个 WebView2 与我们这个代理是三套
        // 独立的 Cookie 存储，不同步的话编辑器永远是"未登录"。
        _httpHandler = new HttpClientHandler
        {
            UseCookies = true,
            CookieContainer = new CookieContainer(),
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.All,
        };

        _http = new HttpClient(_httpHandler)
        {
            Timeout = TimeSpan.FromSeconds(60),
        };

        // 伪装成普通浏览器：GitHub 与 CF 都会看 UA，缺了容易被当成爬虫拦掉。
        _http.DefaultRequestHeaders.TryAddWithoutValidation(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                + "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 FacesWorldEditor/1.0");
    }

    // ============================================================
    // 端口
    // ============================================================

    /// <summary>
    /// 找一个空闲的回环端口。
    ///
    /// 由系统分配而不是写死：写死端口一旦被别的程序占用，应用就起不来，
    /// 而这类冲突在用户机器上很常见（开发工具、本地代理都爱占端口）。
    /// </summary>
    private static int FindFreePort()
    {
        var l = new TcpListener(IPAddress.Loopback, 0);
        l.Start();
        try
        {
            return ((IPEndPoint)l.LocalEndpoint).Port;
        }
        finally
        {
            l.Stop();
        }
    }

    // ============================================================
    // 生命周期
    // ============================================================

    public void Start()
    {
        LoadEmbeddedAssets();
        _listener.Start();
        _ = Task.Run(AcceptLoopAsync);
    }

    private async Task AcceptLoopAsync()
    {
        while (!_cts.IsCancellationRequested)
        {
            HttpListenerContext ctx;
            try
            {
                ctx = await _listener.GetContextAsync().ConfigureAwait(false);
            }
            catch (Exception) when (_cts.IsCancellationRequested)
            {
                return;
            }
            catch (HttpListenerException)
            {
                // 监听器被关闭时的正常异常
                return;
            }
            catch (ObjectDisposedException)
            {
                return;
            }

            _ = Task.Run(() => HandleAsync(ctx));
        }
    }

    // ============================================================
    // 内嵌资源
    // ============================================================

    /// <summary>
    /// 把 exe 里打包的编辑器资源读进内存。
    ///
    /// 全部常驻而不是每次现读：总量约 7 MB，一次性读进内存后每个请求零 IO，
    /// 编辑器加载会明显快一截。资源名形如 "editor/dist/app.js"。
    /// </summary>
    private void LoadEmbeddedAssets()
    {
        var asm = Assembly.GetExecutingAssembly();
        foreach (var name in asm.GetManifestResourceNames())
        {
            if (!name.StartsWith("editor/", StringComparison.Ordinal)) continue;

            // 去掉 "editor/" 前缀，再把 MSBuild 产出的反斜杠归一成正斜杠。
            //
            // MSBuild 的 %(RecursiveDir) 在 Windows 上带反斜杠，资源名会变成
            // "editor/worker\css.js"。请求路径永远是正斜杠，不归一会全部 404
            // ——Monaco 的 Worker 就此静默失效，语言服务退化。
            var rel = NormalizeName(name.Substring("editor/".Length));
            if (rel.StartsWith("dist/", StringComparison.Ordinal)) rel = rel.Substring("dist/".Length);

            using var stream = asm.GetManifestResourceStream(name);
            if (stream is null) continue;

            using var ms = new MemoryStream();
            stream.CopyTo(ms);
            _assets[rel] = (ms.ToArray(), MimeFor(rel));
        }
    }

    /// <summary>把资源名里的反斜杠换成正斜杠，并去掉开头的斜杠。</summary>
    private static string NormalizeName(string name)
    {
        return name.Replace('\\', '/').TrimStart('/');
    }

    private static string MimeFor(string path)
    {
        return Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".html" => "text/html; charset=utf-8",
            ".js" or ".mjs" => "text/javascript; charset=utf-8",
            ".css" => "text/css; charset=utf-8",
            ".json" or ".map" => "application/json; charset=utf-8",
            ".ttf" => "font/ttf",
            ".woff" => "font/woff",
            ".woff2" => "font/woff2",
            ".svg" => "image/svg+xml",
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".ico" => "image/x-icon",
            _ => "application/octet-stream",
        };
    }

    /// <summary>
    /// 校验访问令牌。
    ///
    /// 接受两个来源：
    ///   X-FW-Token  请求头（编辑器自己的 fetch 会带，URL 里不出现）
    ///   ?__fw_token 查询参数（够用于 &lt;link&gt;/&lt;script&gt; 这类
    ///               无法自定义请求头的标签——资源包注入就走这条）
    ///
    /// 比较用固定时间算法。这里时钟攻击其实不现实（回环、且令牌随机），
    /// 但代价为零，顺手做对。
    /// </summary>
    private bool CheckToken(HttpListenerRequest req)
    {
        var provided = req.Headers["X-FW-Token"];

        if (string.IsNullOrEmpty(provided))
        {
            provided = req.QueryString["__fw_token"];
        }

        if (string.IsNullOrEmpty(provided)) return false;

        var a = Encoding.UTF8.GetBytes(provided);
        var b = Encoding.UTF8.GetBytes(Token);
        if (a.Length != b.Length) return false;
        return System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(a, b);
    }

    /// <summary>
    /// 跨源访问本地服务需要的响应头。
    ///
    /// 为什么需要：维基视图的源是 https://facesworld.gn0.cc，而服务在
    /// 127.0.0.1 —— 天然跨源。浏览器会拦下没有 CORS 头的响应，资源包的
    /// CSS/JS 就加载不到。
    ///
    /// 为什么敢放行任意源：真正的授权是令牌，不是 Origin。
    /// 没有令牌时（即使 Origin 合法）请求照样被 CheckToken 拒绝；
    /// 有令牌就说明请求来自应用自己打开的页面。
    ///
    /// 自定义头（X-FW-Token）会触发预检，所以必须处理 OPTIONS 并且
    /// 把该头列进 Allow-Headers。
    /// </summary>
    private static void ApplyCors(HttpListenerContext ctx, string? allowOrigin)
    {
        ctx.Response.AddHeader("Access-Control-Allow-Origin", allowOrigin ?? "*");
        ctx.Response.AddHeader("Access-Control-Allow-Headers", "X-FW-Token, Content-Type");
        ctx.Response.AddHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        ctx.Response.AddHeader("Access-Control-Max-Age", "600");
        // 跨源且要带凭据时不能用 *，必须回显具体源
        if (allowOrigin is not null)
        {
            ctx.Response.AddHeader("Access-Control-Allow-Credentials", "true");
        }
        ctx.Response.AddHeader("Vary", "Origin");
    }

    // ============================================================
    // 请求分发
    // ============================================================

    private async Task HandleAsync(HttpListenerContext ctx)
    {
        try
        {
            var req = ctx.Request;
            var path = req.Url?.AbsolutePath ?? "/";
            var origin = req.Headers["Origin"];

            // 预检。浏览器在发带自定义头（X-FW-Token）或非简单方法的请求前
            // 会先问一句。这一步不做鉴权——它本身不携带任何数据，
            // 真正的关在后面的 CheckToken。
            if (req.HttpMethod == "OPTIONS")
            {
                ApplyCors(ctx, origin);
                ctx.Response.StatusCode = 204;
                return;
            }

            // 编辑器静态资源不需要令牌：它们是公开的 UI 资源，不含任何
            // 用户数据，也不代表用户身份。要求令牌反而会让 Worker 之类的
            // 子资源加载变复杂（Worker 请求不会自动带 Query 参数）。
            if (path.StartsWith(EditorPrefix, StringComparison.OrdinalIgnoreCase))
            {
                ServeEditorAsset(ctx, path.Substring(EditorPrefix.Length));
                return;
            }

            // 以下三类都涉及"以当前登录用户身份做事"，必须校验令牌：
            //   /__packs.json   暴露用户装了哪些包
            //   /__packs/*      读取用户本地文件
            //   /api/*          **代理到站点，携带会话 Cookie**
            //
            // 没有这道校验时，本机任意进程（或任意网页发起的盲 CSRF）
            // 都能借这个代理以登录用户身份调 /api/page/delete。
            if (!CheckToken(req))
            {
                ApplyCors(ctx, origin);
                ctx.Response.StatusCode = 403;
                ctx.Response.ContentType = "text/plain; charset=utf-8";
                var deny = Encoding.UTF8.GetBytes("缺少或无效的访问令牌");
                ctx.Response.OutputStream.Write(deny, 0, deny.Length);
                return;
            }

            // 资源包清单。放在内容路由之前，避免与名为 json 的包重名。
            if (path.Equals("/__packs.json", StringComparison.OrdinalIgnoreCase))
            {
                // 清单请求顺带触发一次重新扫描。
                //
                // 为什么把重载挂在这里，而不是单独做一个 POST 接口：
                // 前端点「重载资源包」时本来就要重新拉清单，重扫一次磁盘
                // 正好凑成"按钮按下去就生效"。代价是每次拉清单都扫一遍目录，
                // 目录通常只有几个包，开销可忽略。
                if (req.HttpMethod == "GET")
                {
                    try
                    {
                        _packs.Reload();
                    }
                    catch (Exception)
                    {
                        // 扫描失败就用上一次的结果，不清空
                    }
                }

                ServePacksManifest(ctx, origin);
                return;
            }

            if (path.StartsWith(PacksPrefix, StringComparison.OrdinalIgnoreCase))
            {
                ServePackFile(ctx, path.Substring(PacksPrefix.Length), origin);
                return;
            }

            if (path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase))
            {
                await ProxyAsync(ctx, origin).ConfigureAwait(false);
                return;
            }

            // 其余路径（图片、字体、favicon…）直接重定向到线上站点。
            // 不转发是因为这些是纯静态资源，让浏览器去站点拿能吃到 CDN 缓存，
            // 也省掉一层流量。
            Redirect(ctx, _siteOrigin + req.RawUrl);
        }
        catch (Exception ex)
        {
            TryWriteError(ctx, ex);
        }
        finally
        {
            try
            {
                ctx.Response.Close();
            }
            catch
            {
                // 客户端提前断开，忽略
            }
        }
    }

    // ============================================================
    // 静态资源
    // ============================================================

    private void ServeEditorAsset(HttpListenerContext ctx, string rel)
    {
        if (string.IsNullOrEmpty(rel) || rel == "/") rel = "index.html";
        rel = rel.TrimStart('/');

        // 目录穿越防护：内嵌资源里不可能有 ..，但请求里可以带
        if (rel.Contains("..", StringComparison.Ordinal))
        {
            ctx.Response.StatusCode = 400;
            return;
        }

        if (!_assets.TryGetValue(rel, out var asset))
        {
            ctx.Response.StatusCode = 404;
            ctx.Response.ContentType = "text/plain; charset=utf-8";
            var msg = Encoding.UTF8.GetBytes("资源不存在：" + rel);
            ctx.Response.OutputStream.Write(msg);
            return;
        }

        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = asset.Mime;
        ctx.Response.AddHeader("Cache-Control", "no-cache");

        // Worker 需要同源策略放行。SAMEORIGIN 不够——Worker 要求
        // 资源与创建它的文档同源，这里本来就是同源，加上是为了防止
        // 被别的页面嵌入。
        ctx.Response.AddHeader("X-Content-Type-Options", "nosniff");

        ctx.Response.ContentLength64 = asset.Bytes.Length;
        ctx.Response.OutputStream.Write(asset.Bytes, 0, asset.Bytes.Length);
    }

    // ============================================================
    // 资源包
    // ============================================================

    /// <summary>
    /// 资源包清单。
    ///
    /// 站点加载器与应用编辑器都读这一份，据此决定要加载哪些 CSS/JS。
    /// 出错的包也列出来（带 error 字段），前端可以显示"为什么没生效"，
    /// 而不是静默消失。
    /// </summary>
    private void ServePacksManifest(HttpListenerContext ctx, string? origin)
    {
        var packs = _packs
            .Packs.Select(p => new
            {
                id = p.Manifest.Id,
                name = string.IsNullOrWhiteSpace(p.Manifest.Name) ? p.Manifest.Id : p.Manifest.Name,
                version = p.Manifest.Version,
                author = p.Manifest.Author,
                description = p.Manifest.Description,
                site = new { css = p.Manifest.Site.Css, js = p.Manifest.Site.Js },
                app = new { css = p.Manifest.App.Css, js = p.Manifest.App.Js },
                error = p.Error,
                source = Path.GetFileName(p.SourcePath),
                // 内容指纹。
                //
                // 编辑器侧用 URL 做"这个文件插过没有"的去重键。没有指纹时，
                // 用户改了包里的 CSS 内容、点「重载资源包」，URL 没变 →
                // 被判为"已插过"而跳过，改动看起来完全不生效。
                //
                // 把内容哈希拼进 URL 后，内容一变 URL 就变，重载才会真的
                // 重新加载。这正是文档里承诺的行为。
                rev = p.ContentHash,
            })
            .ToArray();

        var json = JsonSerializer.Serialize(
            new
            {
                host = "app",
                packs,
            },
            new JsonSerializerOptions { WriteIndented = true }
        );

        var bytes = Encoding.UTF8.GetBytes(json);
        ApplyCors(ctx, origin);
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json; charset=utf-8";
        ctx.Response.AddHeader("Cache-Control", "no-store");

        // 不再发 Access-Control-Allow-Origin: *。
        //
        // 原来无条件允许任意源读取这份清单，等于把"用户装了哪些资源包"
        // 暴露给任何网页。现在清单本身要求令牌，跨源读取也就没有意义了；
        // 万一有跨源需求，靠令牌而非 ACAO 来授权。
        ctx.Response.AddHeader("X-Content-Type-Options", "nosniff");

        ctx.Response.ContentLength64 = bytes.Length;
        ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
    }

    /// <summary>
    /// 资源包内的文件：/__packs/&lt;包 id&gt;/&lt;包内相对路径&gt;
    ///
    /// 路径校验在 ResourcePackStore.ResolveFile 里做（必须落在包目录内），
    /// 这里只负责按扩展名给 MIME 并输出。
    /// </summary>
    private void ServePackFile(HttpListenerContext ctx, string rel, string? origin)
    {
        rel = rel.TrimStart('/');
        var slash = rel.IndexOf('/');
        if (slash <= 0 || slash == rel.Length - 1)
        {
            ApplyCors(ctx, origin);
            ctx.Response.StatusCode = 404;
            return;
        }

        var packId = rel.Substring(0, slash);
        var inner = rel.Substring(slash + 1);

        var file = _packs.ResolveFile(packId, inner);
        if (file is null)
        {
            ApplyCors(ctx, origin);
            ctx.Response.StatusCode = 404;
            ctx.Response.ContentType = "text/plain; charset=utf-8";
            var msg = Encoding.UTF8.GetBytes("资源包文件不存在：" + rel);
            ctx.Response.OutputStream.Write(msg, 0, msg.Length);
            return;
        }

        byte[] bytes;
        try
        {
            bytes = File.ReadAllBytes(file);
        }
        catch (Exception ex)
        {
            ctx.Response.StatusCode = 500;
            ctx.Response.ContentType = "text/plain; charset=utf-8";
            var msg = Encoding.UTF8.GetBytes("读取失败：" + ex.Message);
            ctx.Response.OutputStream.Write(msg, 0, msg.Length);
            return;
        }

        ApplyCors(ctx, origin);
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = MimeFor(inner);
        // 包内容按内容哈希缓存过目录名，所以可以放心缓存；
        // 用 no-cache 让"改了包再刷新"能立刻生效，代价只是每次一个 304 往返。
        ctx.Response.AddHeader("Cache-Control", "no-cache");
        ctx.Response.AddHeader("X-Content-Type-Options", "nosniff");
        ctx.Response.ContentLength64 = bytes.Length;
        ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
    }

    // ============================================================
    // 反向代理
    // ============================================================

    private async Task ProxyAsync(HttpListenerContext ctx, string? origin)
    {
        var req = ctx.Request;
        var target = _siteOrigin + req.RawUrl;

        using var upstream = new HttpRequestMessage(new HttpMethod(req.HttpMethod), target);

        // 请求体：登录、保存等 POST 都要。
        //
        // 这里必须把内容读成 byte[] 而不是 StreamContent 包一个 MemoryStream。
        // 后者会在 using 作用域结束时被释放，而 HttpClient 是之后才真正读取
        // 内容的，于是抛 "Error while copying content to a stream"。
        byte[]? bodyBytes = null;
        if (req.HasEntityBody)
        {
            using var ms = new MemoryStream();
            req.InputStream.CopyTo(ms);
            bodyBytes = ms.ToArray();
            upstream.Content = new ByteArrayContent(bodyBytes);
        }

        // 逐个头转发。跳过几个由 HttpClient 自己管的，重复设置会报错。
        foreach (string? key in req.Headers.AllKeys)
        {
            if (key is null) continue;
            if (key.Equals("Host", StringComparison.OrdinalIgnoreCase)) continue;
            if (key.Equals("Connection", StringComparison.OrdinalIgnoreCase)) continue;
            if (key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) continue;
            if (key.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase)) continue;
            if (key.Equals("Accept-Encoding", StringComparison.OrdinalIgnoreCase)) continue;

            var values = req.Headers.GetValues(key);
            if (values is null) continue;

            if (key.Equals("Content-Type", StringComparison.OrdinalIgnoreCase))
            {
                if (upstream.Content is not null)
                {
                    upstream.Content.Headers.TryAddWithoutValidation(key, values);
                }
                continue;
            }

            // Cookie 由 CookieContainer 统一管理，这里跳过，否则会和
            // 容器里的会话打架。
            if (key.Equals("Cookie", StringComparison.OrdinalIgnoreCase)) continue;

            // 本地访问令牌绝对不能转发到上游。
            //
            // 它是「本机请求来自应用内部」的凭据，只在 127.0.0.1 这一侧
            // 有意义。转发出去会落到线上站点的日志里（Cloudflare 会记录
            // 请求头），等于把一个本机凭据写进第三方的日志系统。
            //
            // 上游也不需要它：代理用的是自己的 CookieContainer 会话。
            if (key.Equals("X-FW-Token", StringComparison.OrdinalIgnoreCase)) continue;

            upstream.Headers.TryAddWithoutValidation(key, values);
        }

        // CSRF：站点校验 Origin 必须是自己的域名之一。编辑器页面的源是
        // http://127.0.0.1:<port>，不在白名单里，所以这里改写成站点源。
        // 这不是"绕过安全"——本地服务只对回环可用，且会话 Cookie 同样
        // 只在回环上流转。
        upstream.Headers.Remove("Origin");
        upstream.Headers.TryAddWithoutValidation("Origin", _siteOrigin);

        using var resp = await _http.SendAsync(
            upstream,
            HttpCompletionOption.ResponseHeadersRead,
            _cts.Token
        ).ConfigureAwait(false);

        ApplyCors(ctx, origin);
        ctx.Response.StatusCode = (int)resp.StatusCode;

        foreach (var header in resp.Headers)
        {
            if (header.Key.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase)) continue;
            if (header.Key.Equals("Content-Encoding", StringComparison.OrdinalIgnoreCase)) continue;
            if (header.Key.Equals("Connection", StringComparison.OrdinalIgnoreCase)) continue;
            if (header.Key.Equals("Set-Cookie", StringComparison.OrdinalIgnoreCase)) continue;
            ctx.Response.Headers[header.Key] = string.Join(", ", header.Value);
        }

        foreach (var header in resp.Content.Headers)
        {
            if (header.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) continue;
            if (header.Key.Equals("Content-Encoding", StringComparison.OrdinalIgnoreCase)) continue;
            ctx.Response.Headers[header.Key] = string.Join(", ", header.Value);
        }

        // Set-Cookie 需要逐条写，不能逗号拼接（Cookie 的 Expires 里也有逗号）。
        //
        // 另外要把 Domain 去掉：站点下发的是 Domain=.facesworld.gn0.cc，
        // 浏览器收到 127.0.0.1 的响应里带这个 Domain 会直接丢弃该 Cookie。
        // 改写成 host-only，Cookie 就落在 127.0.0.1 上，正好由本地代理持有。
        if (resp.Headers.TryGetValues("Set-Cookie", out var cookies))
        {
            foreach (var cookie in cookies)
            {
                ctx.Response.AppendHeader("Set-Cookie", StripDomain(cookie));
            }
        }

        await using var body = await resp.Content.ReadAsStreamAsync().ConfigureAwait(false);
        await body.CopyToAsync(ctx.Response.OutputStream).ConfigureAwait(false);
    }

    /// <summary>去掉 Set-Cookie 里的 Domain 属性，让 Cookie 落在本地回环上。</summary>
    private static string StripDomain(string setCookie)
    {
        var parts = setCookie.Split(';');
        var kept = new List<string>();
        foreach (var raw in parts)
        {
            var part = raw.Trim();
            if (part.Length == 0) continue;
            if (part.StartsWith("Domain=", StringComparison.OrdinalIgnoreCase)) continue;
            kept.Add(part);
        }
        return string.Join("; ", kept);
    }

    private static void Redirect(HttpListenerContext ctx, string location)
    {
        ctx.Response.StatusCode = 302;
        ctx.Response.RedirectLocation = location;
        ctx.Response.AddHeader("Cache-Control", "no-store");
    }

    private static void TryWriteError(HttpListenerContext ctx, Exception ex)
    {
        try
        {
            ctx.Response.StatusCode = 500;
            ctx.Response.ContentType = "text/plain; charset=utf-8";
            var bytes = Encoding.UTF8.GetBytes("本地服务出错：" + ex.Message);
            ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
        }
        catch
        {
            // 响应头已经发出去了，无能为力
        }
    }

    public void Dispose()
    {
        try
        {
            _cts.Cancel();
            _listener.Stop();
            _listener.Close();
        }
        catch
        {
            // 关闭失败不影响退出
        }

        _http.Dispose();
        _cts.Dispose();
    }
}
