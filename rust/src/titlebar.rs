// 自绘标题栏（Rust 版，对齐 src/AppTitleBar.cs）
//
// 布局（左 → 右）：页面名称  「站点 ▾」 … [头像 用户名]  最小化 最大化 关闭
// 整条标题栏画进一个 32 位 DIB，由窗口 WM_PAINT 用 BitBlt 贴到屏幕。

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, RECT};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::theme::{blend, Color, UiTheme};

pub const TITLEBAR_HEIGHT: i32 = 40;
const BTN_WIDTH: i32 = 46;
const SITE_WIDTH: i32 = 62;
const ACCOUNT_MAX_WIDTH: i32 = 150;

const HOVER_NONE: i32 = 0;
const HOVER_SITE: i32 = 1;
const HOVER_ACCOUNT: i32 = 2;
const HOVER_MIN: i32 = 3;
const HOVER_MAX: i32 = 4;
const HOVER_CLOSE: i32 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Self { x, y, w, h }
    }
    fn right(&self) -> i32 {
        self.x + self.w
    }
    fn bottom(&self) -> i32 {
        self.y + self.h
    }
    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && x < self.right() && y >= self.y && y < self.bottom()
    }
    fn inflate(&self, dx: i32, dy: i32) -> Self {
        Self::new(self.x - dx, self.y - dy, self.w + dx * 2, self.h + dy * 2)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct AvatarImage {
    pub width: i32,
    pub height: i32,
    /// 32 位 BGRA（预乘 alpha 不要求；按不透明处理）
    pub pixels: Vec<u8>,
}

pub struct TitleBar {
    theme: UiTheme,
    title: String,
    account_name: String,
    avatar: Option<AvatarImage>,
    logged_in: bool,
    maximized: bool,
    hover: i32,
    pub rect: Rect,

    title_rect: Rect,
    sub_rect: Rect,
    sub_visible: bool,
    site_rect: Rect,
    account_rect: Rect,
    min_rect: Rect,
    max_rect: Rect,
    close_rect: Rect,
}

impl TitleBar {
    pub fn new() -> Self {
        Self {
            theme: UiTheme::DARK,
            title: "Face's World".to_string(),
            account_name: String::new(),
            avatar: None,
            logged_in: false,
            maximized: false,
            hover: HOVER_NONE,
            rect: Rect::new(0, 0, 0, TITLEBAR_HEIGHT),
            title_rect: Rect::new(0, 0, 0, 0),
            sub_rect: Rect::new(0, 0, 0, 0),
            sub_visible: false,
            site_rect: Rect::new(0, 0, 0, 0),
            account_rect: Rect::new(0, 0, 0, 0),
            min_rect: Rect::new(0, 0, 0, 0),
            max_rect: Rect::new(0, 0, 0, 0),
            close_rect: Rect::new(0, 0, 0, 0),
        }
    }

    pub fn set_theme(&mut self, theme: UiTheme) {
        self.theme = theme;
    }

    pub fn set_title(&mut self, title: &str) {
        let v = if title.trim().is_empty() {
            "Face's World".to_string()
        } else {
            title.trim().to_string()
        };
        if self.title != v {
            self.title = v;
        }
    }

    pub fn set_account(&mut self, logged_in: bool, name: &str, avatar: Option<AvatarImage>) {
        self.logged_in = logged_in;
        self.account_name = name.to_string();
        self.avatar = avatar;
    }

    pub fn set_maximized(&mut self, maximized: bool) {
        self.maximized = maximized;
    }

    pub fn set_hover(&mut self, hover: i32) -> bool {
        if self.hover != hover {
            self.hover = hover;
            true
        } else {
            false
        }
    }

    pub fn hit_test(&self, x: i32, y: i32) -> i32 {
        if self.close_rect.contains(x, y) {
            return HOVER_CLOSE;
        }
        if self.max_rect.contains(x, y) {
            return HOVER_MAX;
        }
        if self.min_rect.contains(x, y) {
            return HOVER_MIN;
        }
        if self.account_rect.contains(x, y) {
            return HOVER_ACCOUNT;
        }
        if self.site_rect.contains(x, y) {
            return HOVER_SITE;
        }
        HOVER_NONE
    }

    /// 「站点」按钮的屏幕矩形（菜单贴着它弹出）。
    pub fn site_button_screen_rect(&self, hwnd: HWND) -> (i32, i32, i32, i32) {
        let mut pt = windows::Win32::Foundation::POINT {
            x: self.site_rect.x,
            y: self.site_rect.bottom(),
        };
        unsafe {
            let _ = ClientToScreen(hwnd, &mut pt);
        }
        (pt.x, pt.y, self.site_rect.w, 0)
    }

    // ============================================================
    // 布局
    // ============================================================

    fn text_width(&self, hdc: HDC, font: HFONT, s: &str) -> i32 {
        if s.is_empty() {
            return 0;
        }
        let wide: Vec<u16> = s.encode_utf16().collect();
        unsafe {
            let old = SelectObject(hdc, font.into());
            let mut size = windows::Win32::Foundation::SIZE::default();
            let _ = GetTextExtentPoint32W(hdc, &wide, &mut size);
            SelectObject(hdc, old);
            size.cx + 2
        }
    }

    fn recalc_layout(&mut self, hdc: HDC, font: HFONT) {
        let (w, h) = (self.rect.w, self.rect.h);
        let (title_main, title_sub) = split_title(&self.title);

        self.close_rect = Rect::new(w - BTN_WIDTH, 0, BTN_WIDTH, h);
        self.max_rect = Rect::new(w - BTN_WIDTH * 2, 0, BTN_WIDTH, h);
        self.min_rect = Rect::new(w - BTN_WIDTH * 3, 0, BTN_WIDTH, h);

        let acc_w = if self.logged_in {
            ACCOUNT_MAX_WIDTH.min(34 + self.text_width(hdc, font, &self.account_name) + 20)
        } else {
            self.text_width(hdc, font, "登录 · 注册") + 24
        };
        self.account_rect = Rect::new(self.min_rect.x - acc_w - 6, 0, acc_w, h);

        let title_space = 60.max(self.account_rect.x - SITE_WIDTH - 50);
        let main_w = self.text_width(hdc, font, title_main);
        let sub_text = format!(" · {}", title_sub);
        let sub_w = if title_sub.is_empty() {
            0
        } else {
            self.text_width(hdc, font, &sub_text)
        };
        let show_sub = !title_sub.is_empty() && main_w + sub_w <= title_space;
        self.title_rect = Rect::new(16, 0, (main_w + 2).min(title_space), h);
        self.sub_visible = show_sub;
        self.sub_rect = if show_sub {
            Rect::new(self.title_rect.right() + 2, 0, sub_w + 8, h)
        } else {
            Rect::new(0, 0, 0, 0)
        };
        let site_x = (if show_sub { self.sub_rect.right() } else { self.title_rect.right() }) + 12;
        let max_site_x = 16.max(self.account_rect.x - SITE_WIDTH - 8);
        self.site_rect = Rect::new(site_x.min(max_site_x), 0, SITE_WIDTH, h);
    }

    // ============================================================
    // 绘制
    // ============================================================

    /// 把整条标题栏画到 dst 上（dst 尺寸 = 标题栏尺寸）。
    pub fn paint(&mut self, dst: HDC, width: i32, height: i32) {
        self.rect = Rect::new(0, 0, width, height);
        if width <= 0 || height <= 0 {
            return;
        }
        let t = self.theme;
        let main_font = create_ui_font(-15, 400);
        let sub_font = create_ui_font(-14, 400);
        let bold_small_font = create_ui_font(-13, 700);
        self.recalc_layout(dst, main_font);

        unsafe {
            // 清底
            let bg_brush = CreateSolidBrush(COLORREF(t.bg.colorref()));
            let full = RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            };
            FillRect(dst, &full, bg_brush);
            let _ = DeleteObject(bg_brush.into());
            SetBkMode(dst, TRANSPARENT);
            let _ = SetTextCharacterExtra(dst, 0);

            // 底部分隔线
            let border_pen = CreatePen(PS_SOLID, 1, COLORREF(t.border.colorref()));
            let old_pen = SelectObject(dst, border_pen.into());
            let _ = MoveToEx(dst, 0, height - 1, None);
            let _ = LineTo(dst, width, height - 1);
            SelectObject(dst, old_pen);
            let _ = DeleteObject(border_pen.into());

            // 标题主文本
            draw_text_in_rect(
                dst,
                &title_main(&self.title),
                main_font,
                self.title_rect,
                t.text,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
            );

            // 副标题
            if self.sub_visible && self.sub_rect.w > 0 {
                let (_, sub) = split_title(&self.title);
                draw_text_in_rect(
                    dst,
                    &format!("· {}", sub),
                    sub_font,
                    self.sub_rect,
                    t.text_muted,
                    DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
                );
            }

            // 「站点 ▾」胶囊
            let pill = self.site_rect.inflate(-6, -7);
            if pill.w > 0 && pill.h > 0 {
                let fill = if self.hover == HOVER_SITE {
                    t.bg_hover
                } else {
                    Color::new(
                        (t.bg.r as i32 + if t.bg.r > 128 { -10 } else { 10 }).clamp(0, 255) as u8,
                        (t.bg.g as i32 + if t.bg.g > 128 { -10 } else { 10 }).clamp(0, 255) as u8,
                        (t.bg.b as i32 + if t.bg.b > 128 { -10 } else { 10 }).clamp(0, 255) as u8,
                    )
                };
                fill_pill(dst, pill, fill);
            }
            let site_text_color = if self.hover == HOVER_SITE { t.text } else { t.text_muted };
            draw_text_in_rect(
                dst,
                "站点",
                main_font,
                Rect::new(pill.x, 0, pill.w - 14, height),
                site_text_color,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            draw_chevron(dst, pill.right() - 9, height / 2, site_text_color);

            // 账户
            self.draw_account(dst, bold_small_font);

            // 窗口按钮
            self.draw_window_buttons(dst);

            let _ = DeleteObject(main_font.into());
            let _ = DeleteObject(sub_font.into());
            let _ = DeleteObject(bold_small_font.into());
        }
    }

    fn draw_account(&self, dst: HDC, small_font: HFONT) {
        let t = self.theme;
        let card = self.account_rect.inflate(-4, -6);
        if card.w <= 0 || card.h <= 0 {
            return;
        }
        if !self.logged_in {
            let label = if card.w >= 78 { "登录 · 注册" } else { "登录" };
            draw_card_background(dst, card, t, self.hover == HOVER_ACCOUNT);
            let main_font = create_ui_font(-15, 400);
            draw_text_in_rect(
                dst,
                label,
                main_font,
                card,
                if self.hover == HOVER_ACCOUNT { t.text } else { t.text_muted },
                DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            unsafe {
                let _ = DeleteObject(main_font.into());
            }
            return;
        }
        draw_card_background(dst, card, t, self.hover == HOVER_ACCOUNT);

        // 头像：22px 圆形，贴卡片左边
        let av = 22;
        let av_rect = Rect::new(card.x + 3, card.y + (card.h - av) / 2, av, av);
        match &self.avatar {
            Some(img) if img.width > 0 && img.height > 0 => {
                unsafe {
                    let mem = CreateCompatibleDC(Some(dst));
                    let bmp = CreateCompatibleBitmap(dst, av, av);
                    let old = SelectObject(mem, bmp.into());
                    // 透明底：先填标题栏底色
                    let bg = CreateSolidBrush(COLORREF(t.bg.colorref()));
                    let r = RECT {
                        left: 0,
                        top: 0,
                        right: av,
                        bottom: av,
                    };
                    FillRect(mem, &r, bg);
                    let _ = DeleteObject(bg.into());
                    // 把头像缩放到 22x22（BGRA 32 位 DIB，自下而上）
                    let pixels = scale_avatar(img, av as usize, av as usize);
                    let bi = BITMAPINFO {
                        bmiHeader: BITMAPINFOHEADER {
                            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                            biWidth: av,
                            biHeight: -av,
                            biPlanes: 1,
                            biBitCount: 32,
                            biCompression: BI_RGB.0,
                            ..Default::default()
                        },
                        ..Default::default()
                    };
                    let _ = SetDIBitsToDevice(
                        mem,
                        0,
                        0,
                        av as u32,
                        av as u32,
                        0,
                        0,
                        0,
                        av as u32,
                        pixels.as_ptr() as *const _,
                        &bi,
                        DIB_RGB_COLORS,
                    );
                    // 圆形遮罩：圆外的像素替换为标题栏底色
                    let mask = ellipse_mask(av as usize);
                    let bg_rgb = [t.bg.b, t.bg.g, t.bg.r];
                    let mut clipped = pixels.clone();
                    for (i, inside) in mask.iter().enumerate() {
                        if !inside {
                            clipped[i * 4] = bg_rgb[0];
                            clipped[i * 4 + 1] = bg_rgb[1];
                            clipped[i * 4 + 2] = bg_rgb[2];
                            clipped[i * 4 + 3] = 0;
                        }
                    }
                    let _ = SetDIBitsToDevice(
                        mem,
                        0,
                        0,
                        av as u32,
                        av as u32,
                        0,
                        0,
                        0,
                        av as u32,
                        clipped.as_ptr() as *const _,
                        &bi,
                        DIB_RGB_COLORS,
                    );
                    let _ = BitBlt(dst, av_rect.x, av_rect.y, av, av, Some(mem), 0, 0, SRCCOPY);
                    SelectObject(mem, old);
                    let _ = DeleteObject(bmp.into());
                    let _ = DeleteDC(mem);
                }
            }
            _ => {
                // 没有自定义头像：中性底 + 首字母
                let fill = blend(t.text_muted, t.bg, 0.55);
                fill_ellipse(dst, av_rect, fill);
                let initial: String = self
                    .account_name
                    .chars()
                    .next()
                    .map(|c| c.to_uppercase().collect())
                    .unwrap_or_else(|| "?".to_string());
                draw_text_in_rect(
                    dst,
                    &initial,
                    small_font,
                    av_rect,
                    t.bg,
                    DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
                );
            }
        }

        // 用户名
        let name_x = av_rect.right() + 6;
        let name_rect = Rect::new(name_x, card.y, (card.right() - name_x - 6).max(0), card.h);
        let main_font = create_ui_font(-15, 400);
        draw_text_in_rect(
            dst,
            &self.account_name,
            main_font,
            name_rect,
            if self.hover == HOVER_ACCOUNT { t.text } else { t.text_muted },
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
        );
        unsafe {
            let _ = DeleteObject(main_font.into());
        }
    }

    fn draw_window_buttons(&self, dst: HDC) {
        let t = self.theme;
        if self.hover == HOVER_MIN {
            fill_hover(dst, self.min_rect, t.bg_hover);
        }
        draw_min_glyph(dst, self.min_rect, t.text);
        if self.hover == HOVER_MAX {
            fill_hover(dst, self.max_rect, t.bg_hover);
        }
        draw_max_glyph(dst, self.max_rect, t.text, self.maximized);
        let close_hover = self.hover == HOVER_CLOSE;
        if close_hover {
            fill_hover(dst, self.close_rect, Color::new(196, 43, 28));
        }
        draw_close_glyph(dst, self.close_rect, if close_hover { Color::new(255, 255, 255) } else { t.text });
    }
}

pub fn split_title(raw: &str) -> (&str, &str) {
    match raw.find(" · ") {
        Some(sep) if sep > 0 => {
            let main = raw[..sep].trim();
            let sub = raw[sep + 3..].trim();
            if main.is_empty() {
                (raw, "")
            } else {
                (main, sub)
            }
        }
        _ => (raw, ""),
    }
}

fn title_main(raw: &str) -> String {
    split_title(raw).0.to_string()
}

// ============================================================
// GDI 辅助
// ============================================================

pub fn create_ui_font(height: i32, weight: i32) -> HFONT {
    unsafe {
        CreateFontW(
            height,
            0,
            0,
            0,
            weight,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY,
            0,
            w!("Microsoft YaHei UI"),
        )
    }
}

fn draw_text_in_rect(hdc: HDC, text: &str, font: HFONT, r: Rect, color: Color, format: DRAW_TEXT_FORMAT) {
    if text.is_empty() || r.w <= 0 || r.h <= 0 {
        return;
    }
    unsafe {
        let old = SelectObject(hdc, font.into());
        SetTextColor(hdc, COLORREF(color.colorref()));
        SetBkMode(hdc, TRANSPARENT);
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        let mut rc = RECT {
            left: r.x,
            top: r.y,
            right: r.right(),
            bottom: r.bottom(),
        };
        DrawTextW(hdc, &mut wide, &mut rc, format);
        SelectObject(hdc, old);
    }
}

fn fill_hover(hdc: HDC, r: Rect, color: Color) {
    unsafe {
        let brush = CreateSolidBrush(COLORREF(color.colorref()));
        let rc = RECT {
            left: r.x,
            top: r.y,
            right: r.right(),
            bottom: r.bottom(),
        };
        FillRect(hdc, &rc, brush);
        let _ = DeleteObject(brush.into());
    }
}

fn fill_round_rect(hdc: HDC, r: Rect, radius: i32, fill: Option<Color>, outline: Option<Color>) {
    unsafe {
        let old_brush;
        let old_pen;
        let mut brush = None;
        let mut pen = None;
        if let Some(c) = fill {
            let b = CreateSolidBrush(COLORREF(c.colorref()));
            old_brush = SelectObject(hdc, b.into());
            brush = Some(b);
        } else {
            old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        }
        if let Some(c) = outline {
            let p = CreatePen(PS_SOLID, 1, COLORREF(c.colorref()));
            old_pen = SelectObject(hdc, p.into());
            pen = Some(p);
        } else {
            old_pen = SelectObject(hdc, GetStockObject(NULL_PEN));
        }
        let _ = RoundRect(hdc, r.x, r.y, r.right() + 1, r.bottom() + 1, radius * 2, radius * 2);
        SelectObject(hdc, old_brush);
        SelectObject(hdc, old_pen);
        if let Some(b) = brush {
            let _ = DeleteObject(b.into());
        }
        if let Some(p) = pen {
            let _ = DeleteObject(p.into());
        }
    }
}

fn draw_card_background(hdc: HDC, r: Rect, t: UiTheme, hovered: bool) {
    let fill = if hovered {
        t.bg_hover
    } else {
        blend(t.bg, t.text, 0.06)
    };
    fill_round_rect(hdc, r, 3, Some(fill), Some(t.border));
}

fn fill_pill(hdc: HDC, r: Rect, color: Color) {
    if r.w <= 0 || r.h <= 0 {
        return;
    }
    let radius = r.h / 2;
    fill_round_rect(hdc, r, radius, Some(color), None);
}

fn draw_chevron(hdc: HDC, x: i32, y: i32, color: Color) {
    unsafe {
        let pen = CreatePen(PS_SOLID, 1, COLORREF(color.colorref()));
        let old = SelectObject(hdc, pen.into());
        let _ = MoveToEx(hdc, x - 3, y - 1, None);
        let _ = LineTo(hdc, x, y + 2);
        let _ = LineTo(hdc, x + 3, y - 1);
        SelectObject(hdc, old);
        let _ = DeleteObject(pen.into());
    }
}

fn draw_min_glyph(hdc: HDC, r: Rect, color: Color) {
    unsafe {
        let pen = CreatePen(PS_SOLID, 1, COLORREF(color.colorref()));
        let old = SelectObject(hdc, pen.into());
        let cx = r.x + r.w / 2;
        let cy = r.y + r.h / 2;
        let _ = MoveToEx(hdc, cx - 5, cy, None);
        let _ = LineTo(hdc, cx + 5, cy);
        SelectObject(hdc, old);
        let _ = DeleteObject(pen.into());
    }
}

fn draw_max_glyph(hdc: HDC, r: Rect, color: Color, maximized: bool) {
    unsafe {
        let pen = CreatePen(PS_SOLID, 1, COLORREF(color.colorref()));
        let old_pen = SelectObject(hdc, pen.into());
        let old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        let cx = r.x + r.w / 2;
        let cy = r.y + r.h / 2;
        if maximized {
            let _ = Rectangle(hdc, cx - 6, cy - 4, cx + 2, cy + 4);
            let _ = MoveToEx(hdc, cx - 4, cy - 6, None);
            let _ = LineTo(hdc, cx + 4, cy - 6);
            let _ = LineTo(hdc, cx + 4, cy + 2);
        } else {
            let _ = Rectangle(hdc, cx - 5, cy - 5, cx + 5, cy + 5);
        }
        SelectObject(hdc, old_brush);
        SelectObject(hdc, old_pen);
        let _ = DeleteObject(pen.into());
    }
}

fn draw_close_glyph(hdc: HDC, r: Rect, color: Color) {
    unsafe {
        let pen = CreatePen(PS_SOLID, 1, COLORREF(color.colorref()));
        let old = SelectObject(hdc, pen.into());
        let cx = r.x + r.w / 2;
        let cy = r.y + r.h / 2;
        let _ = MoveToEx(hdc, cx - 5, cy - 5, None);
        let _ = LineTo(hdc, cx + 5, cy + 5);
        let _ = MoveToEx(hdc, cx + 5, cy - 5, None);
        let _ = LineTo(hdc, cx - 5, cy + 5);
        SelectObject(hdc, old);
        let _ = DeleteObject(pen.into());
    }
}

fn fill_ellipse(hdc: HDC, r: Rect, color: Color) {
    unsafe {
        let brush = CreateSolidBrush(COLORREF(color.colorref()));
        let old_brush = SelectObject(hdc, brush.into());
        let old_pen = SelectObject(hdc, GetStockObject(NULL_PEN));
        let _ = Ellipse(hdc, r.x, r.y, r.right() + 1, r.bottom() + 1);
        SelectObject(hdc, old_brush);
        SelectObject(hdc, old_pen);
        let _ = DeleteObject(brush.into());
    }
}

fn ellipse_mask(size: usize) -> Vec<bool> {
    let mut mask = Vec::with_capacity(size * size);
    let c = (size as f32 - 1.0) / 2.0;
    let radius = size as f32 / 2.0;
    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 - c;
            let dy = y as f32 - c;
            mask.push(dx * dx + dy * dy <= radius * radius);
        }
    }
    mask
}

/// 把头像缩放成 w×h 的 32 位 BGRA（自上而下）。
fn scale_avatar(img: &AvatarImage, w: usize, h: usize) -> Vec<u8> {
    let mut out = vec![0u8; w * h * 4];
    let sw = img.width as usize;
    let sh = img.height as usize;
    if sw == 0 || sh == 0 || img.pixels.len() < sw * sh * 4 {
        return out;
    }
    for y in 0..h {
        let sy = (y * sh / h).min(sh - 1);
        for x in 0..w {
            let sx = (x * sw / w).min(sw - 1);
            let si = (sy * sw + sx) * 4;
            let di = (y * w + x) * 4;
            out[di] = img.pixels[si];
            out[di + 1] = img.pixels[si + 1];
            out[di + 2] = img.pixels[si + 2];
            out[di + 3] = img.pixels[si + 3];
        }
    }
    out
}

/// 把 data:image/...;base64,... 解码成 BGRA 像素。
pub fn decode_data_uri(data_uri: &str) -> Option<AvatarImage> {
    let comma = data_uri.find(',')?;
    let b64 = &data_uri[comma + 1..];
    let bytes = base64_decode(b64)?;
    let img = image::load_from_memory(&bytes).ok()?;
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut pixels = Vec::with_capacity((w * h * 4) as usize);
    for px in rgba.pixels() {
        let [r, g, b, a] = px.0;
        pixels.push(b);
        pixels.push(g);
        pixels.push(r);
        pixels.push(a);
    }
    Some(AvatarImage {
        width: w as i32,
        height: h as i32,
        pixels,
    })
}

fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits = 0;
    for b in clean {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => return None,
        };
        buf = (buf << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Some(out)
}

// 供 main 中处理窗口绘制时引用
pub fn hwnd_client_rect(hwnd: HWND) -> Rect {
    let mut rc = RECT::default();
    unsafe {
        let _ = GetClientRect(hwnd, &mut rc);
    }
    Rect::new(rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top)
}

#[allow(dead_code)]
fn _unused(_: PCWSTR) {}
