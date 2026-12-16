using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace FacesWorld;

internal sealed partial class ShellForm
{

    // ============================================================
    // 标题栏与网页的同步
    // ============================================================

    /// <summary>
    /// 等网页把账户区渲染出来，再同步一次标题栏。
    ///
    /// 有两个独立的异步过程，都要等：
    ///
    ///   1. /api/account/bootstrap → 拿到 currentUser → 创建 .acc-user
    ///   2. /api/meta/roles     → 拿到全站头像表 → renderAvatar 才能给出 &lt;img&gt;
    ///
    /// 如果只等第 1 个，account.js 里 currentUser.avatar_url 为空、roles
    /// 也还没到，renderAvatar 会画出首字母 div，标题栏就永远显示首字母——
    /// 表现出来就是"网页有头像，标题栏没有"。
    ///
    /// 这里等到"出现 &lt;img&gt;、或确认是 div 占位且 roles 已就绪"两种情况
    /// 之一才收工。
    /// </summary>
    private async Task SyncAccountWhenReadyAsync(CoreWebView2 core)
    {
        // 用"页面内观察 + 主动上报"而不是 C# 轮询。
        //
        // 轮询的问题：NavigationCompleted 触发时页面刚 onload，account.js
        // 还没请求完 /api/account/bootstrap；而轮询脚本跑在页面里，一旦页面发生
        // 导航（比如带 __fw_host 的那次重定向）就会被打断，C# 侧只会看到
        // 一串 pending 直到超时。
        //
        // 改成在页面里装一个 MutationObserver：账户区一出现就 postMessage
        // 通知宿主。这样与页面加载时序无关，导航后重新装一次即可。
        const string installScript = """
            (function () {
              if (window.__fwAccountWatcher) return 'exists';
              window.__fwAccountWatcher = true;

              var lastSent = 0;
              var timer = null;

              function report() {
                try {
                  var user = document.querySelector('.account-area .acc-user');
                  var btn = document.querySelector('.account-area .acc-btn');
                  if (!user && !btn) return;

                  // 节流：账户区一旦存在就没必要再报。
                  //
                  // 没有这道判断时，页面里任何 DOM 变化都会 postMessage，
                  // 宿主每次都跑一遍完整的同步（取头像 + 写日志），几秒内
                  // 能触发上百次 —— 日志被刷屏、CPU 白烧。
                  //
                  // 只在"从无到有"时报一次；之后交给主题观察器处理
                  // （它已经有节流）。
                  if (window.__fwAccountReported) return;
                  window.__fwAccountReported = true;

                  window.chrome.webview.postMessage({ type: 'fw:account' });
                  lastSent = Date.now();
                  void lastSent;
                } catch (e) {}
              }

              // 账户区会晚于 DOMContentLoaded 出现，用 body 的子树观察等它
              new MutationObserver(function () {
                if (timer) return;
                // 合并突变：账户区插入时往往伴随多个子节点变化
                timer = setTimeout(function () {
                  timer = null;
                  report();
                }, 120);
              }).observe(document.body, {
                childList: true,
                subtree: true,
              });

              // 首次立即试一次（账户区可能已经在）
              report();

              return 'ok';
            })()
            """;

        try
        {
            await core.ExecuteScriptAsync(installScript);
        }
        catch (Exception ex)
        {
            Log.Warn("安装账户区观察器失败", ex);
        }
    }

    /// <summary>
    /// 当前 UI 配色。网页还没报上来之前用深色默认值。
    ///
    /// 菜单、对话框都从这里取色 —— 早先它们各自 new Color，导致
    /// 切浅色时标题栏变了而菜单还是黑的。
    /// </summary>
    private UiTheme _theme = UiTheme.Dark;

    /// <summary>上次同步到的账户状态，用于只在变化时记日志。</summary>
    private bool _lastLoggedIn;
    private string _lastAccountName = "\u0000";

    /// <summary>
    /// 把维基窗口的站点 Cookie 同步给编辑器代理。
    ///
    /// 为什么必须有这一步：
    ///
    ///   应用里有**三套互相独立的 Cookie 存储**：
    ///
    ///     1. 维基窗口的 WebView2（用户在这里登录）
    ///     2. 编辑器窗口的 WebView2（它自己的浏览器配置）
    ///     3. EditorServer 的 CookieContainer（/api 转发时用它）
    ///
    ///   编辑器页面的 fetch 打到本地服务，本地服务再转发到站点 —— 用的是
    ///   第 3 套。用户在第 1 套里登录，第 3 套一无所知，于是编辑器永远
    ///   显示"未登录"、拉不到草稿列表。
    ///
    /// 取哪些 Cookie：
    ///   只取站点域下的。WebView2 的 CookieManager 会返回这个配置里所有的
    ///   Cookie（可能包含 Cloudflare 的、别的域的），全塞进去没意义。
    ///
    /// 调用时机：维基每次导航完成。登录、登出、换账号都会触发导航，
    /// 正好覆盖所有会话状态变化的时刻。
    /// </summary>
    private async Task SyncSessionToEditorAsync(CoreWebView2 core)
    {
        var server = _server;
        if (server is null) return;

        try
        {
            var cookies = await core.CookieManager.GetCookiesAsync(_homeUrl);
            var pairs = new List<(string, string)>();

            foreach (var c in cookies)
            {
                // 只要站点自己的域。子站（sandbox./admin.）也算：
                // 会话 Cookie 的 domain 是 .facesworld.gn0.cc 这类共享域。
                if (!c.Domain.EndsWith(new Uri(_homeUrl).Host, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                pairs.Add((c.Name, c.Value));
            }

            server.SetSessionCookies(pairs);
        }
        catch (Exception ex)
        {
            // 同步失败不该影响阅读。代价是编辑器里仍显示未登录，
            // 用户可以去编辑器里手动登录一次。
            Log.Warn("同步会话到编辑器失败", ex);
        }
    }

    /// <summary>
    /// 把当前主题推给编辑器。
    ///
    /// 编辑器与站点不同源（127.0.0.1 vs facesworld.gn0.cc），读不到站点的
    /// localStorage，所以主题偏好只能由宿主转达。
    ///
    /// 传的是**计算好的色值**而不是"深色/浅色"这个标签：
    /// 用户可能设了自定义颜色（紫色、绿色…），编辑器要跟着一起变，
    /// 不能只切深浅。编辑器侧收到后直接写 CSS 变量，不需要再算一遍。
    ///
    /// 编辑器还没打开时什么都不做 —— 它启动时会通过 window.__fwHostTheme
    /// 主动取一次（见 app.js 的 initThemeFromHost）。
    /// </summary>
    private void PushThemeToEditor()
    {
        var core = _webEditor?.CoreWebView2;
        if (core is null)
        {
            // 编辑器还没打开。它启动时会自己来要一次（fw:need-theme），
            // 所以这里不必排队，直接返回。
            return;
        }

        // 颜色转成 #rrggbb 字符串，编辑器侧直接写进 CSS 变量。
        var payload = JsonSerializer.Serialize(
            new
            {
                bg = ToHex(_theme.Bg),
                bgHover = ToHex(_theme.BgHover),
                text = ToHex(_theme.Text),
                textMuted = ToHex(_theme.TextMuted),
                border = ToHex(_theme.Border),
                isLight = _theme.IsLightBg,
            }
        );

        // 颜色没变就不重复推。
        //
        // 同步会在每次导航、每次切视图时触发，无条件推送会让编辑器反复
        // 重设 CSS 变量（视觉上可能闪一下），日志也会被刷满。
        if (payload == _lastPushedTheme) return;
        _lastPushedTheme = payload;

        Log.Info("推送主题到编辑器：" + payload);

        _ = core.ExecuteScriptAsync(
            "window.__fwApplyHostTheme && window.__fwApplyHostTheme(" + payload + ");"
        );
    }

    /// <summary>上次推给编辑器的主题 JSON，用于去重。</summary>
    private string _lastPushedTheme = "";

    /// <summary>Color → "#rrggbb"。编辑器侧用 CSS 变量，需要字符串形式。</summary>
    private static string ToHex(Color c)
    {
        return $"#{c.R:x2}{c.G:x2}{c.B:x2}";
    }

    /// <summary>
    /// 从网页读标题与配色，刷新自绘标题栏。
    ///
    /// 为什么配色要从网页读而不是在 C# 里维护一套：
    /// 站点支持深色、浅色、以及**用户自定义颜色主题**。最后一种的色值是
    /// 用户自己写的 CSS（--bg-card / --text-primary 等变量被覆盖），
    /// 只有网页自己算出来的 computedStyle 才是准的。
    ///
    /// 取值时机：页面加载完成、以及主题切换后（站点切换主题不重新加载页面，
    /// 所以还要监听 MutationObserver —— 见下面的注入脚本）。
    /// </summary>
    private async Task SyncTitleFromWiki()
    {
        var core = _webWiki.CoreWebView2;
        if (core is null) return;

        try
        {
            var json = await core.ExecuteScriptAsync(ThemeProbeScript);
            // ExecuteScriptAsync 返回的是 JSON 编码后的字符串
            var raw = JsonSerializer.Deserialize<string>(json);
            if (string.IsNullOrEmpty(raw)) return;

            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;

            var title = root.TryGetProperty("title", out var t) ? t.GetString() : null;
            if (!string.IsNullOrWhiteSpace(title)) _titleBar.TitleText = title;

            var loggedIn = root.TryGetProperty("loggedIn", out var li) && li.GetBoolean();
            var name = root.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";

            // 头像：网页里给的是相对路径（/avatars/user-1.png）或 data URI。
            // 标题栏在宿主进程里，拿不到网页的 URL 解析上下文，所以这里
            // 要么拿到绝对地址、要么拿到 base64，都不能就直接画首字母。
            var avatarUrl = root.TryGetProperty("avatar", out var av) ? av.GetString() ?? "" : "";
            var avatarImage = await LoadAvatarAsync(core, avatarUrl);

            _titleBar.SetAccount(loggedIn, name, avatarImage);

            // 账户状态变化时记一笔：排查"标题栏显示未登录但网页已登录"
            // 这类问题时需要知道 C# 侧到底读到了什么。
            if (loggedIn != _lastLoggedIn || name != _lastAccountName)
            {
                _lastLoggedIn = loggedIn;
                _lastAccountName = name;
                Log.Info(
                    "标题栏账户同步：loggedIn=" + loggedIn
                    + " name=" + (name.Length == 0 ? "(空)" : name)
                    + " avatar=" + (avatarImage is null ? "(无)" : "已加载")
                );
            }

            if (root.TryGetProperty("theme", out var th) && th.ValueKind == JsonValueKind.Object)
            {
                // 只从网页取两个"基准色"，其余由 UiTheme 推导。
                //
                // 为什么不多取几个：自定义主题下有些变量可能没定义（用户
                // 只覆盖了 --bg-nav 与 --text-primary），取不到的会落到
                // 默认值，结果是一半跟随一半不跟随 —— 那正是"有些东西
                // 颜色是固定的"的成因。
                var bg = ParseColor(th, "bg", Color.Empty);
                var text = ParseColor(th, "text", Color.Empty);
                var border = ParseColor(th, "border", Color.Empty);

                if (bg != Color.Empty && text != Color.Empty)
                {
                    _theme = UiTheme.From(bg, text, border);
                    _titleBar.SetTheme(_theme);

                    // 把主题告诉编辑器。
                    //
                    // 编辑器在 127.0.0.1 上，与站点不同源，**读不到站点的
                    // localStorage**（站点的 theme 偏好存在那里）。所以只能
                    // 由宿主转达：这里拿到什么就推给编辑器，让两边的
                    // 深浅色 / 自定义配色保持一致。
                    PushThemeToEditor();
                }
            }
        }
        catch (Exception ex)
        {
            Log.Warn("同步标题栏失败（不影响使用）", ex);
        }
    }

    /// <summary>
    /// 把网页给的色值解析成 Color。
    ///
    /// 要同时认三种形态：
    ///
    ///   #c0c0c0                  站点 :root 里定义的就是十六进制
    ///   rgb(192, 192, 192)       浏览器规范化后可能是这个
    ///   rgba(192, 192, 192, 0.5) 带 alpha
    ///
    /// 只认 rgb() 是不够的 —— 站点 CSS 变量本身就是 #rrggbb，
    /// getPropertyValue 会原样返回，那样每次都命中回退值，
    /// 表现就是"切了浅色主题，标题栏还是黑的"。
    /// </summary>
    /// <summary>上次记录的头像尺寸，用于避免重复写日志。</summary>
    private static string _lastAvatarDesc = "";

    /// <summary>
    /// 取头像图片。
    ///
    /// 为什么不是直接给 Image 一个 URL：
    ///
    ///   网页里的头像 src 是相对路径（/avatars/user-1.png），宿主进程
    ///   没有网页的 URL 上下文，解析不出绝对地址；直接 new Uri(相对路径)
    ///   会抛异常。而站点还要求带 __fw_host 之类的参数才能正常取图。
    ///
    /// 所以走"让网页自己读成 data URI"这条路：网页里已经有这张图了，
    /// 读进 canvas 转 base64 最省事，也不用在宿主里重放 Cookie。
    ///
    /// 失败就返回 null —— 标题栏会退化成画首字母的圆形底，不会崩。
    /// </summary>
    private static async Task<Image?> LoadAvatarAsync(CoreWebView2 core, string avatarUrl)
    {
        if (string.IsNullOrWhiteSpace(avatarUrl)) return null;

        // data URI 直接用，省一次往返
        if (avatarUrl.StartsWith("data:image/", StringComparison.OrdinalIgnoreCase))
        {
            return TryDecodeDataUri(avatarUrl);
        }

        // 第一步：在页面里发起取图，把结果放到全局变量。
        //
        // 为什么分两步：ExecuteScriptAsync 遇到返回 Promise 的脚本时，
        // 会把这个 Promise 序列化成 {}，拿不到最终值。所以这里只"发起"，
        // 结果写进 window.__fwAvatar，然后由 C# 轮询读取。
        const string startScript = """
            (function () {
              try {
                var user = window.fw && window.fw.getCurrentUser ? window.fw.getCurrentUser() : null;
                if (!user) {
                  window.__fwAvatar = { state: 'none', data: '', diag: 'no-currentUser' };
                  return 'started';
                }

                // 头像地址优先从站点自己的数据源取，而不是读 DOM。
                //
                // 为什么：账户区里那张图什么时候出现、是 <img> 还是首字母
                // <div>，取决于 /api/meta/roles 什么时候到、以及站点有没有重画
                // 账户区 —— 这是纯时序问题，抓 DOM 时好时坏（实测 5 次里
                // 失败 1 次）。而 fw.roles.avatarsById 是稳定数据源，
                // 只要它到了就一定有值。
                //
                // 顺带避开另一个坑：我们注入了
                // `.site-header .account-area { display:none }`，那个元素
                // 布局尺寸是 0×0，用 canvas 从它 drawImage 出来是空白
                // （表现就是标题栏只剩两条竖线）。这里直接 fetch 图片字节。
                var url = user.avatar_url || '';
                if (!url) {
                  var r = window.fw.roles;
                  if (r && r.avatarsById && user.id != null) url = r.avatarsById[user.id] || '';
                  if (!url && r && r.avatars) url = r.avatars[user.username] || '';
                }

                if (!url) {
                  window.__fwAvatar = {
                    state: 'none',
                    data: '',
                    diag: 'roles=' + (window.fw.roles ? 'yes' : 'no'),
                  };
                  return 'started';
                }

                fetch(url, { credentials: 'same-origin' })
                  .then(function (resp) {
                    if (!resp.ok) throw new Error('http-' + resp.status);
                    return resp.blob();
                  })
                  .then(function (blob) {
                    return new Promise(function (resolve, reject) {
                      var fr = new FileReader();
                      fr.onload = function () { resolve(fr.result); };
                      fr.onerror = function () { reject(new Error('read')); };
                      fr.readAsDataURL(blob);
                    });
                  })
                  .then(function (dataUri) {
                    window.__fwAvatar = { state: 'ok', data: dataUri };
                  })
                  .catch(function (e) {
                    window.__fwAvatar = { state: 'err', data: String(e && e.message) };
                  });

                return 'started';
              } catch (e) {
                window.__fwAvatar = { state: 'err', data: String(e && e.message) };
                return 'started';
              }
            })()
            """;

        // 第二步：轮询读结果。取图通常几十毫秒，最多等 2 秒。
        const string pollScript =
            "(function(){ return JSON.stringify(window.__fwAvatar || {state:'none',data:''}); })()";

        try
        {
            await core.ExecuteScriptAsync(startScript);

            string? dataUri = null;
            for (var i = 0; i < 40; i++)
            {
                await Task.Delay(100);

                var json = await core.ExecuteScriptAsync(pollScript);
                var inner = JsonSerializer.Deserialize<string>(json);
                if (string.IsNullOrEmpty(inner)) continue;
                using var doc = JsonDocument.Parse(inner);
                var state = doc.RootElement.TryGetProperty("state", out var st)
                    ? st.GetString()
                    : "none";
                var data = doc.RootElement.TryGetProperty("data", out var dt)
                    ? dt.GetString() ?? ""
                    : "";

                if (state == "ok")
                {
                    dataUri = data;
                    break;
                }
                if (state == "pending")
                {
                    // 图片还没加载完：重新触发一次取图，
                    // 它这次会把状态推进到 ok 或 err。
                    // 200ms 一次，最多 2 秒（10 次）。
                    if (i % 2 == 1)
                    {
                        await core.ExecuteScriptAsync(startScript);
                    }
                    continue;
                }
                if (state == "err")
                {
                    Log.Warn("读取头像出错：" + data);
                    return null;
                }

                if (state == "none")
                {
                    // "none" 有两种含义，必须分开：
                    //
                    //   a) roles 还没到        → 继续等（几秒后通常就有了）
                    //   b) roles 已到但没有此人的头像 → 真的没有，收工
                    //
                    // 早先不看 diag 就直接放弃，于是 roles 稍慢一点就误判成
                    // "无头像"，表现出来就是 5 次里失败 1 次。
                    var diag = doc.RootElement.TryGetProperty("diag", out var dg)
                        ? dg.GetString() ?? ""
                        : "";

                    if (diag == "no-currentUser")
                    {
                        // 连用户都没有：真的未登录
                        return null;
                    }

                    if (diag == "roles=yes")
                    {
                        // roles 到了，但没有这个人的头像 → 真的没有
                        Log.Info("用户没有自定义头像，标题栏用首字母");
                        return null;
                    }

                    // roles 还没到：重跑一次取图脚本（它内部会重新检查
                    // fw.roles 是否就绪），下一轮再看。
                    await core.ExecuteScriptAsync(startScript);
                    continue;
                }
            }

            if (string.IsNullOrEmpty(dataUri))
            {
                Log.Warn("等待头像超时，标题栏用首字母");
                return null;
            }

            var img = TryDecodeDataUri(dataUri);
            if (img is null)
            {
                Log.Warn("头像 data URI 解码失败，长度 " + dataUri.Length);
                return null;
            }

            // 只在尺寸变化时记一笔。同步会被反复触发（主题切换、DOM 变化），
            // 每次都写日志会把 app.log 刷屏，真正的问题反而被淹掉。
            if (_lastAvatarDesc != img.Width + "×" + img.Height)
            {
                _lastAvatarDesc = img.Width + "×" + img.Height;
                Log.Info("头像已解码：" + _lastAvatarDesc);
            }
            return img;
        }
        catch (Exception ex)
        {
            Log.Warn("读取头像失败（标题栏退回首字母）", ex);
            return null;
        }
    }

    /// <summary>把 data:image/png;base64,... 解成 Image。失败返回 null。</summary>
    private static Image? TryDecodeDataUri(string dataUri)
    {
        try
        {
            var comma = dataUri.IndexOf(',');
            if (comma < 0) return null;

            var b64 = dataUri.Substring(comma + 1);
            var bytes = Convert.FromBase64String(b64);
            using var ms = new MemoryStream(bytes);
            // 用 Bitmap 复制一份再返回：直接 Image.FromStream 要求流在
            // 图片生命周期内保持打开，这里用 using 会提前关掉。
            using var tmp = Image.FromStream(ms);
            return new Bitmap(tmp);
        }
        catch (Exception)
        {
            return null;
        }
    }

    /// <summary>
    /// 把网页给的色值解析成 Color。
    ///
    /// **约定：网页侧必须先把颜色归一成 rgb()/rgba()**（见 ThemeProbeScript
    /// 里的 norm 函数）。这里只负责最简解析：
    ///
    ///   #c0c0c0                  站点 :root 里定义的就是十六进制
    ///   rgb(192, 192, 192)       浏览器规范化后的形态
    ///   rgba(192, 192, 192, 0.5) 带 alpha
    ///
    /// 为什么不在这里兼容 hsl()：
    ///   用户设自定义颜色时，custom-color.js 往 :root 写的是 hsl(...)，
    ///   而同一个变量在默认主题下是 #hex —— 格式随主题变。
    ///   在 C# 里穷举 CSS 颜色语法是做不完的，而浏览器本身就有解析能力。
    ///   所以让网页用"赋给临时元素再读回 computedStyle"的方式转一次，
    ///   C# 只需认一种格式。
    ///
    ///   曾经这里只认 #hex 与 rgb()，自定义主题下解析失败静默回退到
    ///   默认深色 —— 表现就是"顶部栏不跟随自定义颜色"。
    /// </summary>
    private static Color ParseColor(JsonElement obj, string key, Color fallback)
    {
        if (!obj.TryGetProperty(key, out var v)) return fallback;
        var s = v.GetString();
        if (string.IsNullOrWhiteSpace(s)) return fallback;

        s = s.Trim();

        try
        {
            // ---- #rgb / #rrggbb / #rrggbbaa ----
            if (s[0] == '#')
            {
                var hex = s.Substring(1);
                if (hex.Length == 3)
                {
                    var r3 = Convert.ToInt32(new string(hex[0], 2), 16);
                    var g3 = Convert.ToInt32(new string(hex[1], 2), 16);
                    var b3 = Convert.ToInt32(new string(hex[2], 2), 16);
                    return Color.FromArgb(r3, g3, b3);
                }
                if (hex.Length is 6 or 8)
                {
                    var r6 = Convert.ToInt32(hex.Substring(0, 2), 16);
                    var g6 = Convert.ToInt32(hex.Substring(2, 2), 16);
                    var b6 = Convert.ToInt32(hex.Substring(4, 2), 16);
                    return Color.FromArgb(r6, g6, b6);
                }
                return fallback;
            }

            // ---- rgb() / rgba() ----
            var open = s.IndexOf('(');
            if (open < 0) return fallback;

            var inner = s.Substring(open + 1).TrimEnd(')');
            var parts = inner.Split(',');
            if (parts.Length < 3) return fallback;

            var r = int.Parse(parts[0].Trim(), System.Globalization.CultureInfo.InvariantCulture);
            var g = int.Parse(parts[1].Trim(), System.Globalization.CultureInfo.InvariantCulture);
            var b = int.Parse(parts[2].Trim(), System.Globalization.CultureInfo.InvariantCulture);
            return Color.FromArgb(r, g, b);
        }
        catch (Exception)
        {
            return fallback;
        }
    }

    /// <summary>
    /// 在网页里读取标题与 CSS 变量的脚本。
    ///
    /// 只读不写 —— 不修改页面任何东西，避免影响站点自身逻辑。
    ///
    /// 返回的是"打包成字符串的 JSON"：ExecuteScriptAsync 会对返回值再做
    /// 一次 JSON 编码，所以这里先 stringify，C# 侧再 Decode 一次。
    /// </summary>
    private const string ThemeProbeScript = """
        (function () {
          try {
            var cs = getComputedStyle(document.documentElement);

            /**
             * 把任意 CSS 颜色规范成 "rgb(r, g, b)"。
             *
             * 为什么必须在这里归一，而不是让 C# 去解析：
             *
             *   getPropertyValue('--bg-nav') 返回的是**原始书写形式**。
             *   站点默认主题写的是 #1a1a1a，但用户设了自定义颜色后，
             *   custom-color.js 往 :root 里写的是 hsl(...) —— 于是同一个
             *   变量在不同主题下返回完全不同的格式。
             *
             *   C# 那边只认 #hex 与 rgb()，遇到 hsl() 就解析失败、回退到
             *   默认深色 —— 表现出来就是"顶部栏不跟随自定义颜色"。
             *
             *   在浏览器里借助浏览器的颜色解析能力转一次最省事：
             *   把这些值赋给一个临时元素的 color，再读回 computedStyle，
             *   浏览器会统一输出 rgb() / rgba()。
             */
            var probeEl = document.createElement('span');
            probeEl.style.display = 'none';
            document.documentElement.appendChild(probeEl);

            function norm(name, fallback) {
              var raw = cs.getPropertyValue(name).trim();
              if (!raw) return fallback;

              try {
                probeEl.style.color = '';
                probeEl.style.color = raw;
                // 赋值失败时 color 会是空串，说明浏览器不认这个值
                if (!probeEl.style.color) return fallback;
                return getComputedStyle(probeEl).color || fallback;
              } catch (e) {
                return fallback;
              }
            }

            var bg = norm('--bg-nav', 'rgb(26, 26, 26)');
            var text = norm('--text-primary', 'rgb(212, 212, 212)');
            var border = norm('--border-light', 'rgb(42, 42, 42)');

            probeEl.remove();

            var acc = document.querySelector('.account-area .acc-name');
            var av = document.querySelector('.account-area .acc-avatar');
            return JSON.stringify({
              title: document.title || '',
              loggedIn: !!document.querySelector('.account-area .acc-user'),
              name: acc ? acc.textContent.trim() : '',
              avatar: av ? (av.currentSrc || av.src || '') : '',
              theme: {
                bg: bg,
                text: text,
                border: border
              },
              colorScheme: document.documentElement.getAttribute('data-theme') || ''
            });
          } catch (e) {
            return JSON.stringify({ title: document.title || '' });
          }
        })()
        """;

    /// <summary>
    /// 装一个观察器：主题切换 / 标题变化时通知宿主刷新标题栏。
    ///
    /// 为什么需要它：站点切换深浅色**不重新加载页面**（只改
    /// documentElement 的 data-theme 属性），自定义颜色主题同理。
    /// 只靠 NavigationCompleted 同步的话，用户切主题后标题栏还是旧颜色，
    /// 看起来像两个程序拼在一起。
    ///
    /// 通过 window.chrome.webview.postMessage 把信号送回 C#，
    /// 由宿主决定是否真的重绘（避免每个 DOM 变动都触发一次）。
    /// </summary>
    private static async Task InstallThemeWatcherAsync(CoreWebView2 core)
    {
        const string script = """
            (function () {
              if (window.__fwTitlebarWatcher) return 'exists';
              window.__fwTitlebarWatcher = true;

              var pending = null;
              function notify() {
                // 合并短时间内的多次变动：切换主题会连续改多个属性
                if (pending) clearTimeout(pending);
                pending = setTimeout(function () {
                  pending = null;
                  try {
                    window.chrome.webview.postMessage({ type: 'fw:probe' });
                  } catch (e) {}
                }, 80);
              }

              // 1. data-theme 属性变化（深浅色切换、自定义主题切换）
              new MutationObserver(notify).observe(document.documentElement, {
                attributes: true,
                attributeFilter: ['data-theme', 'style', 'class'],
              });

              // 2. 内联样式表变化（自定义颜色是往 documentElement 写 CSS 变量）
              var head = document.head || document.documentElement;
              new MutationObserver(notify).observe(head, {
                childList: true,
                subtree: true,
                characterData: true,
              });

              // 3. 标题变化（SPA 切换页面）
              var titleEl = document.querySelector('title');
              if (titleEl) {
                new MutationObserver(notify).observe(titleEl, {
                  childList: true,
                  characterData: true,
                  subtree: true,
                });
              }

              return 'ok';
            })()
            """;

        try
        {
            await core.ExecuteScriptAsync(script);
        }
        catch (Exception ex)
        {
            Log.Warn("安装主题观察器失败（标题栏不会自动跟随主题）", ex);
        }
    }

    /// <summary>
    /// 点标题栏上的账户区。
    ///
    /// 应用内不显示网页右上的用户按钮（会被标题栏挡住，也重复），
    /// 所以点这里就等于走那套逻辑：已登录 → 个人主页，未登录 → 弹登录框。
    /// </summary>
    private async Task OnAccountClickedAsync()
    {
        if (_editorMode)
        {
            // 编辑器里没有网页账户区，切回维基再去
            await SwitchViewAsync(false);
        }

        var core = _webWiki.CoreWebView2;
        if (core is null) return;

        const string script = """
            (function () {
              try {
                var u = document.querySelector('.account-area .acc-user');
                if (u && u.href) { location.href = u.href; return 'profile'; }
                var login = document.getElementById('accLogin');
                if (login) { login.click(); return 'login'; }
                if (window.fw && window.fw.openAuth) { window.fw.openAuth('login'); return 'login'; }
                return 'none';
              } catch (e) { return 'error:' + e.message; }
            })()
            """;

        try
        {
            await core.ExecuteScriptAsync(script);
        }
        catch (Exception ex)
        {
            Log.Warn("打开账户区失败", ex);
        }
    }
}
