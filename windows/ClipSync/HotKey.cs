using System.Runtime.InteropServices;

namespace ClipSync;

// Raccourci clavier global (Ctrl+Alt+V) pour rouvrir la fenêtre quand l'icône
// de la zone de notification est masquée. Une fenêtre cachée reçoit le message
// Windows : aucun processus en plus, rien de visible.
public sealed class HotKey : NativeWindow, IDisposable
{
    private const int WM_HOTKEY = 0x0312;
    private const int HOTKEY_ID = 0xC19C; // identifiant propre à ClipSync
    private const uint MOD_ALT = 0x0001, MOD_CONTROL = 0x0002, MOD_NOREPEAT = 0x4000;
    private const uint VK_V = 0x56;

    [DllImport("user32.dll")] private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll")] private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    private bool _registered;

    public event Action? Pressed;

    public HotKey() => CreateHandle(new CreateParams());

    // Enregistre Ctrl+Alt+V. Renvoie false si le raccourci est déjà pris ailleurs.
    public bool Register()
    {
        if (_registered) return true;
        _registered = RegisterHotKey(Handle, HOTKEY_ID, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_V);
        return _registered;
    }

    public void Unregister()
    {
        if (!_registered) return;
        try { UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
        _registered = false;
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID)
            Pressed?.Invoke();
        base.WndProc(ref m);
    }

    public void Dispose()
    {
        Unregister();
        DestroyHandle();
    }
}
