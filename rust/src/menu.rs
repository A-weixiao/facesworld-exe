// 跟随主题的自绘弹出菜单（对齐 C# 的 ThemedMenuRenderer / CreateThemedMenu）。
//
// Win32 原生菜单默认是浅灰系统样式；这里用 owner-draw 菜单项（MFT_OWNERDRAW），
// 由宿主在 WM_MEASUREITEM / WM_DRAWITEM 里按当前 UiTheme 自己画。

use std::cell::RefCell;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::Controls::{
    DRAWITEMSTRUCT, MEASUREITEMSTRUCT, ODS_DISABLED, ODS_GRAYED, ODS_SELECTED, ODT_MENU,
};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::theme::{Color, UiTheme};

#[derive(Debug, Clone)]
pub enum MenuEntry {
    Item {
        label: String,
        id: u32,
        enabled: bool,
        /// true = 用正文色（当前站点、右键菜单）；false = 次要色（站点菜单里的其他项）
        accent: bool,
    },
    Separator,
}

impl MenuEntry {
    pub fn item_styled(label: &str, id: u32, enabled: bool, accent: bool) -> Self {
        MenuEntry::Item {
            label: label.to_string(),
            id,
            enabled,
            accent,
        }
    }
}

/// 菜单项对应的绘制数据，dwItemData 指向它的 Box。
struct ItemData {
    label: Vec<u16>,
    enabled: bool,
    accent: bool,
}

thread_local! {
    static ACTIVE_THEME: RefCell<UiTheme> = RefCell::new(UiTheme::DARK);
}

/// 弹出主题菜单，返回被选中的命令 id（0 = 未选择/取消）。
/// x/y 为屏幕坐标（菜单左上角）。
pub fn show_themed_menu(hwnd: HWND, theme: UiTheme, entries: &[MenuEntry], x: i32, y: i32) -> u32 {
    ACTIVE_THEME.with(|t| *t.borrow_mut() = theme);

    let hmenu = unsafe {
        match CreatePopupMenu() {
            Ok(h) => h,
            Err(_) => return 0,
        }
    };

    // 保留 ItemData 的所有权直到菜单关闭
    let mut keep: Vec<Box<ItemData>> = Vec::new();

    for (pos, entry) in entries.iter().enumerate() {
        match entry {
            MenuEntry::Separator => unsafe {
                let _ = AppendMenuW(hmenu, MF_SEPARATOR, 0, PCWSTR::null());
            },
            MenuEntry::Item {
                label,
                id,
                enabled,
                accent,
            } => {
                let wide: Vec<u16> = label.encode_utf16().collect();
                let cch = wide.len() as u32;
                let data = Box::new(ItemData {
                    label: wide.clone(),
                    enabled: *enabled,
                    accent: *accent,
                });
                let data_ptr = &*data as *const ItemData as usize;
                keep.push(data);
                // 让 hbmpItem 为空、fType = MFT_OWNERDRAW，dwTypeData 指向标签文本
                let text_ptr = keep.last().unwrap().label.as_ptr() as *mut u16;
                let mii = MENUITEMINFOW {
                    cbSize: std::mem::size_of::<MENUITEMINFOW>() as u32,
                    fMask: MIIM_FTYPE | MIIM_ID | MIIM_DATA | MIIM_STRING | MIIM_STATE,
                    fType: MFT_OWNERDRAW,
                    fState: if *enabled {
                        MENU_ITEM_STATE(MF_ENABLED.0)
                    } else {
                        MENU_ITEM_STATE(MF_GRAYED.0 | MF_DISABLED.0)
                    },
                    wID: *id,
                    hSubMenu: windows::Win32::UI::WindowsAndMessaging::HMENU::default(),
                    hbmpChecked: HBITMAP::default(),
                    hbmpUnchecked: HBITMAP::default(),
                    dwItemData: data_ptr,
                    dwTypeData: windows::core::PWSTR(text_ptr),
                    cch,
                    hbmpItem: HBITMAP::default(),
                };
                unsafe {
                    let _ = InsertMenuItemW(hmenu, pos as u32, true, &mii);
                }
            }
        }
    }

    unsafe {
        let _ = SetForegroundWindow(hwnd);
    }
    let cmd = unsafe {
        TrackPopupMenuEx(
            hmenu,
            (TPM_RETURNCMD.0 | TPM_RIGHTBUTTON.0 | TPM_LEFTALIGN.0 | TPM_TOPALIGN.0) as u32,
            x,
            y,
            hwnd,
            None,
        )
    };
    unsafe {
        let _ = DestroyMenu(hmenu);
        let _ = PostMessageW(Some(hwnd), WM_NULL, WPARAM(0), LPARAM(0));
    }
    cmd.0 as u32
}

/// 在窗口过程里处理 WM_MEASUREITEM。返回 true 表示已处理。
pub fn handle_measure_item(lparam: isize) -> bool {
    if lparam == 0 {
        return false;
    }
    let mis = unsafe { &mut *(lparam as *mut MEASUREITEMSTRUCT) };
    if mis.CtlType != ODT_MENU {
        return false;
    }
    let is_sep = mis.itemID == 0xFFFF_FFFF;
    mis.itemWidth = if is_sep { 160 } else { 210 };
    mis.itemHeight = if is_sep { 9 } else { 28 };
    true
}

/// 在窗口过程里处理 WM_DRAWITEM。返回 true 表示已处理。
pub fn handle_draw_item(lparam: isize) -> bool {
    if lparam == 0 {
        return false;
    }
    let dis = unsafe { &*(lparam as *const DRAWITEMSTRUCT) };
    if dis.CtlType != ODT_MENU {
        return false;
    }
    let theme = ACTIVE_THEME.with(|t| *t.borrow());
    let hdc = dis.hDC;
    let rc = dis.rcItem;

    unsafe {
        SetBkMode(hdc, TRANSPARENT);
        // 分隔线
        if dis.itemID == 0xFFFF_FFFF {
            let brush = CreateSolidBrush(COLORREF(theme.bg.colorref()));
            FillRect(hdc, &rc, brush);
            let _ = DeleteObject(brush.into());
            let pen = CreatePen(PS_SOLID, 1, COLORREF(theme.separator().colorref()));
            let old = SelectObject(hdc, pen.into());
            let y = (rc.top + rc.bottom) / 2;
            let _ = MoveToEx(hdc, rc.left + 8, y, None);
            let _ = LineTo(hdc, rc.right - 8, y);
            SelectObject(hdc, old);
            let _ = DeleteObject(pen.into());
            return true;
        }

        let data = dis.itemData as *const ItemData;
        if data.is_null() {
            return false;
        }
        let data = &*data;
        let selected = (dis.itemState.0 & ODS_SELECTED.0) != 0;
        let disabled = !data.enabled
            || (dis.itemState.0 & (ODS_DISABLED.0 | ODS_GRAYED.0)) != 0;

        let bg = if selected { theme.bg_hover } else { theme.bg };
        let brush = CreateSolidBrush(COLORREF(bg.colorref()));
        FillRect(hdc, &rc, brush);
        let _ = DeleteObject(brush.into());

        // 左右外框线；首尾项补上下线，形成 1px 菜单边框
        let border_pen = CreatePen(PS_SOLID, 1, COLORREF(theme.border.colorref()));
        let old_pen = SelectObject(hdc, border_pen.into());
        let _ = MoveToEx(hdc, rc.left, rc.top, None);
        let _ = LineTo(hdc, rc.left, rc.bottom);
        let _ = MoveToEx(hdc, rc.right - 1, rc.top, None);
        let _ = LineTo(hdc, rc.right - 1, rc.bottom);
        if (dis.itemID as u32) == 0xFFFF_FFFE {
            // 无意义编号占位（保留）
        }
        SelectObject(hdc, old_pen);
        let _ = DeleteObject(border_pen.into());

        let text_color = if disabled {
            theme.text_disabled()
        } else if selected || data.accent {
            theme.text
        } else {
            theme.text_muted
        };
        let font = crate::titlebar::create_ui_font(-14, 400);
        let old_font = SelectObject(hdc, font.into());
        SetTextColor(hdc, COLORREF(text_color.colorref()));
        let mut rc_text = RECT {
            left: rc.left + 14,
            top: rc.top,
            right: rc.right - 14,
            bottom: rc.bottom,
        };
        let mut wide = data.label.clone();
        DrawTextW(
            hdc,
            &mut wide,
            &mut rc_text,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS,
        );
        SelectObject(hdc, old_font);
        let _ = DeleteObject(font.into());
    }
    true
}

#[allow(dead_code)]
fn _unused(_: Color) {}
