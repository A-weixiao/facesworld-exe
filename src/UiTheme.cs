// 应用主题：把网页的配色带给所有 WinForms 控件
//
// 为什么需要这一层：
//
//   站点的配色有三档 —— 深色、浅色、以及**用户自定义颜色**。
//   标题栏早先能跟随（它从网页读 CSS 变量），但右键菜单、站点下拉菜单
//   里写死了深色 (#1a1a1a / #c0c0c0)，于是：
//
//     · 切浅色主题时，菜单还是黑的
//     · 换自定义颜色时，菜单完全不跟
//
//   根源是"每处各自 new 一个 Color"，没有一个统一的调色板。
//
// 现在统一走这里：网页把 CSS 变量报给 C#，生成一个 UiTheme，
// 所有菜单/对话框从它取色。
//
// 注意与"纯美化注入"的区别：这是**宿主 UI 的配色**，不是往网页里塞
// 布局规则。网页本身仍然按原样渲染。

namespace FacesWorld;

internal sealed class UiTheme
{
    /// <summary>深色默认值。网页还没报上来之前用它。</summary>
    public static readonly UiTheme Dark =
        new(
            bg: Color.FromArgb(26, 26, 26),
            bgHover: Color.FromArgb(45, 45, 45),
            text: Color.FromArgb(212, 212, 212),
            textMuted: Color.FromArgb(136, 136, 136),
            border: Color.FromArgb(58, 58, 58),
            isLightBg: false
        );

    public Color Bg { get; }
    public Color BgHover { get; }
    public Color Text { get; }
    public Color TextMuted { get; }
    public Color Border { get; }

    /// <summary>底色是浅色（决定关闭按钮、图标等对比色怎么取）。</summary>
    public bool IsLightBg { get; }

    /// <summary>禁用项文字：在半透明里退一档。</summary>
    public Color TextDisabled => Blend(Text, Bg, 0.45f);

    /// <summary>菜单分隔线。</summary>
    public Color Separator => Blend(Border, Bg, 0.5f);

    public UiTheme(
        Color bg,
        Color bgHover,
        Color text,
        Color textMuted,
        Color border,
        bool isLightBg
    )
    {
        Bg = bg;
        BgHover = bgHover;
        Text = text;
        TextMuted = textMuted;
        Border = border;
        IsLightBg = isLightBg;
    }

    /// <summary>
    /// 按给定底色重建一套主题。
    ///
    /// 只用 bg 与 text 两个输入推其余颜色，好处是：网页只报了 --bg-nav 与
    /// --text-primary 时也能得到协调的一套，不会出现"背景记住了、边框还是
    /// 深色"这种半吊子状态。
    /// </summary>
    public static UiTheme From(Color bg, Color text, Color borderHint)
    {
        // 相对亮度判断深浅。用感知加权（人眼对绿最敏感），不是简单平均。
        var luma = (0.299 * bg.R + 0.587 * bg.G + 0.114 * bg.B) / 255.0;
        var isLight = luma > 0.55;

        // 悬停：浅底往暗走，深底往亮走。固定步长（28）在两端都够看。
        var hover = isLight ? Darken(bg, 22) : Lighten(bg, 26);

        // 次要文字：在正文色与底色之间取中
        var muted = Blend(text, bg, 0.45f);

        // 边框：底色偏离一点点就够，太强会显硬
        var border = borderHint != Color.Empty
            ? borderHint
            : (isLight ? Darken(bg, 30) : Lighten(bg, 24));

        return new UiTheme(bg, hover, text, muted, border, isLight);
    }

    // ---------- 颜色工具 ----------

    public static Color Lighten(Color c, int amount)
    {
        return Color.FromArgb(
            Math.Min(255, c.R + amount),
            Math.Min(255, c.G + amount),
            Math.Min(255, c.B + amount)
        );
    }

    public static Color Darken(Color c, int amount)
    {
        return Color.FromArgb(
            Math.Max(0, c.R - amount),
            Math.Max(0, c.G - amount),
            Math.Max(0, c.B - amount)
        );
    }

    /// <summary>按 t（0=全 a，1=全 b）线性混合两个颜色。</summary>
    public static Color Blend(Color a, Color b, float t)
    {
        var k = Math.Clamp(t, 0f, 1f);
        return Color.FromArgb(
            (int)(a.R + (b.R - a.R) * k),
            (int)(a.G + (b.G - a.G) * k),
            (int)(a.B + (b.B - a.B) * k)
        );
    }
}
