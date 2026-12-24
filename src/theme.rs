// 应用主题：把网页的配色带给宿主自绘的标题栏与菜单（对齐 src/UiTheme.cs）。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Color {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Color {
    pub const fn new(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b }
    }

    pub fn hex(self) -> String {
        format!("#{:02x}{:02x}{:02x}", self.r, self.g, self.b)
    }

    /// COLORREF (0x00BBGGRR)
    pub fn colorref(self) -> u32 {
        (self.r as u32) | ((self.g as u32) << 8) | ((self.b as u32) << 16)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UiTheme {
    pub bg: Color,
    pub bg_hover: Color,
    pub text: Color,
    pub text_muted: Color,
    pub border: Color,
    pub is_light_bg: bool,
}

impl UiTheme {
    /// 深色默认值。网页还没报上来之前用它。
    pub const DARK: UiTheme = UiTheme {
        bg: Color::new(26, 26, 26),
        bg_hover: Color::new(45, 45, 45),
        text: Color::new(212, 212, 212),
        text_muted: Color::new(136, 136, 136),
        border: Color::new(58, 58, 58),
        is_light_bg: false,
    };

    pub fn text_disabled(&self) -> Color {
        blend(self.text, self.bg, 0.45)
    }

    pub fn separator(&self) -> Color {
        blend(self.border, self.bg, 0.5)
    }

    /// 按给定底色重建一套主题（对齐 UiTheme.From）。
    pub fn from(bg: Color, text: Color, border_hint: Option<Color>) -> Self {
        let luma = (0.299 * bg.r as f64 + 0.587 * bg.g as f64 + 0.114 * bg.b as f64) / 255.0;
        let is_light = luma > 0.55;
        let hover = if is_light { darken(bg, 22) } else { lighten(bg, 26) };
        let muted = blend(text, bg, 0.45);
        let border = border_hint.unwrap_or_else(|| {
            if is_light {
                darken(bg, 30)
            } else {
                lighten(bg, 24)
            }
        });
        Self {
            bg,
            bg_hover: hover,
            text,
            text_muted: muted,
            border,
            is_light_bg: is_light,
        }
    }
}

pub fn lighten(c: Color, amount: i32) -> Color {
    Color::new(
        (c.r as i32 + amount).min(255).max(0) as u8,
        (c.g as i32 + amount).min(255).max(0) as u8,
        (c.b as i32 + amount).min(255).max(0) as u8,
    )
}

pub fn darken(c: Color, amount: i32) -> Color {
    Color::new(
        (c.r as i32 - amount).max(0) as u8,
        (c.g as i32 - amount).max(0) as u8,
        (c.b as i32 - amount).max(0) as u8,
    )
}

/// 按 t（0=全 a，1=全 b）线性混合两个颜色。
pub fn blend(a: Color, b: Color, t: f32) -> Color {
    let k = t.clamp(0.0, 1.0);
    Color::new(
        (a.r as f32 + (b.r as f32 - a.r as f32) * k) as u8,
        (a.g as f32 + (b.g as f32 - a.g as f32) * k) as u8,
        (a.b as f32 + (b.b as f32 - a.b as f32) * k) as u8,
    )
}

/// 解析网页给的色值：`#rgb` / `#rrggbb` / `#rrggbbaa` / `rgb(r, g, b)` / `rgba(...)`。
pub fn parse_color(s: &str) -> Option<Color> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(hex) = s.strip_prefix('#') {
        return match hex.len() {
            3 => {
                let r = u8::from_str_radix(&hex[0..1].repeat(2), 16).ok()?;
                let g = u8::from_str_radix(&hex[1..2].repeat(2), 16).ok()?;
                let b = u8::from_str_radix(&hex[2..3].repeat(2), 16).ok()?;
                Some(Color::new(r, g, b))
            }
            6 | 8 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                Some(Color::new(r, g, b))
            }
            _ => None,
        };
    }
    let open = s.find('(')?;
    let inner = s[open + 1..].trim_end_matches(')');
    let parts: Vec<&str> = inner.split(',').collect();
    if parts.len() < 3 {
        return None;
    }
    let r: i32 = parts[0].trim().parse().ok()?;
    let g: i32 = parts[1].trim().parse().ok()?;
    let b: i32 = parts[2].trim().parse().ok()?;
    if !(0..=255).contains(&r) || !(0..=255).contains(&g) || !(0..=255).contains(&b) {
        return None;
    }
    Some(Color::new(r as u8, g as u8, b as u8))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hex_three_six_eight() {
        assert_eq!(parse_color("#abc"), Some(Color::new(0xaa, 0xbb, 0xcc)));
        assert_eq!(parse_color("#1a2B3c"), Some(Color::new(0x1a, 0x2b, 0x3c)));
        assert_eq!(parse_color("#1a2b3c80"), Some(Color::new(0x1a, 0x2b, 0x3c)));
        assert_eq!(parse_color("#12345"), None);
        assert_eq!(parse_color("#xyzxyz"), None);
    }

    #[test]
    fn parse_rgb_and_rgba() {
        assert_eq!(parse_color("rgb(26, 26, 26)"), Some(Color::new(26, 26, 26)));
        assert_eq!(parse_color("rgba(245, 245, 245, 0.5)"), Some(Color::new(245, 245, 245)));
        assert_eq!(parse_color("rgb(300, 0, 0)"), None);
        assert_eq!(parse_color("hsl(0, 0%, 0%)"), None);
        assert_eq!(parse_color(""), None);
    }

    #[test]
    fn theme_from_dark_bg() {
        let t = UiTheme::from(Color::new(26, 26, 26), Color::new(212, 212, 212), Some(Color::new(42, 42, 42)));
        assert!(!t.is_light_bg);
        assert_eq!(t.bg_hover, Color::new(52, 52, 52)); // lighten by 26
        assert_eq!(t.border, Color::new(42, 42, 42)); // hint wins
        assert_eq!(t.text_muted, blend(Color::new(212, 212, 212), Color::new(26, 26, 26), 0.45));
    }

    #[test]
    fn theme_from_light_bg() {
        let t = UiTheme::from(Color::new(245, 245, 245), Color::new(34, 34, 34), None);
        assert!(t.is_light_bg);
        assert_eq!(t.bg_hover, Color::new(223, 223, 223)); // darken by 22
        assert_eq!(t.border, Color::new(215, 215, 215)); // darken by 30
    }

    #[test]
    fn lighten_darken_clamp() {
        assert_eq!(lighten(Color::new(250, 0, 128), 26), Color::new(255, 26, 154));
        assert_eq!(darken(Color::new(5, 0, 128), 22), Color::new(0, 0, 106));
    }

    #[test]
    fn hex_and_colorref() {
        assert_eq!(Color::new(0x1a, 0x2b, 0x3c).hex(), "#1a2b3c");
        assert_eq!(Color::new(0x1a, 0x2b, 0x3c).colorref(), 0x003c2b1a);
    }
}
