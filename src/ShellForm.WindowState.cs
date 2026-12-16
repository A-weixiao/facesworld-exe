using System.Text.Json;

namespace FacesWorld;

internal sealed partial class ShellForm
{

    // ============================================================
    // 窗口状态记忆
    // ============================================================
    private void RestoreWindowState()
    {
        var state = new SavedWindow
        {
            Width = 1200,
            Height = 820,
            X = -1,
            Y = -1,
        };

        try
        {
            if (File.Exists(StateFile))
            {
                var json = File.ReadAllText(StateFile);
                var loaded = JsonSerializer.Deserialize<SavedWindow>(json);
                if (loaded is not null) state = loaded;
            }
        }
        catch
        {
            // 状态文件坏了就用默认值，不要因此启动失败
        }

        // 位置校验：窗口必须落在某块屏幕的可见区域内。
        // 用户拔掉外接显示器后，旧坐标可能跑到屏幕外，变成"打开看不见"。
        var visible = Screen.AllScreens.Any(s =>
            s.WorkingArea.IntersectsWith(new Rectangle(state.X, state.Y, state.Width, state.Height))
        );

        if (state.Width > 200 && state.Height > 200)
            Size = new Size(state.Width, state.Height);

        if (visible && state.X > -10000 && state.Y > -10000)
            Location = new Point(state.X, state.Y);

        if (state.Maximized) WindowState = FormWindowState.Maximized;

        // 上次停在编辑器就还停在编辑器。
        //
        // 这里只记下意图，不能直接 BeginInvoke：本方法在构造函数里调用，
        // 此时窗口句柄还没创建，BeginInvoke 会抛
        // "在创建窗口句柄之前，不能在控件上调用 Invoke 或 BeginInvoke"，
        // 表现就是双击 exe 什么都不发生（直接静默崩溃）。
        _startInEditor = state.EditorMode;
    }

    private void SaveWindowState()
    {
        try
        {
            Directory.CreateDirectory(StateDir);

            // 最大化时记录还原后的尺寸，否则下次还原会变成一个全屏窗口
            var bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;

            var state = new SavedWindow
            {
                X = bounds.X,
                Y = bounds.Y,
                Width = bounds.Width,
                Height = bounds.Height,
                Maximized = WindowState == FormWindowState.Maximized,
                EditorMode = _editorMode,
            };

            File.WriteAllText(
                StateFile,
                JsonSerializer.Serialize(state, new JsonSerializerOptions { WriteIndented = true })
            );
        }
        catch
        {
            // 保存失败不影响关闭
        }
    }
}
