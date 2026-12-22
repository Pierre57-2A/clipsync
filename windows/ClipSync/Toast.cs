using System.Drawing;

namespace ClipSync;

// Petite notification « maison », en bas à droite, quand l'icône de la zone de
// notification est masquée : les bulles classiques passent par l'icône, qui
// n'existe plus. Se ferme toute seule ; un clic déclenche l'action fournie.
public sealed class Toast : Form
{
    private readonly System.Windows.Forms.Timer _life = new();

    private Toast(string title, string body, Action? onClick, int durationMs)
    {
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        TopMost = true;
        BackColor = Color.FromArgb(32, 32, 32);
        Size = new Size(340, 96);
        Font = new Font("Segoe UI", 9f);

        var lblTitle = new Label
        {
            Text = title,
            ForeColor = Color.White,
            Location = new Point(16, 14),
            Size = new Size(308, 20),
            Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
        };
        var lblBody = new Label
        {
            Text = body,
            ForeColor = Color.Gainsboro,
            Location = new Point(16, 38),
            Size = new Size(308, 46),
        };
        Controls.Add(lblTitle);
        Controls.Add(lblBody);

        void OnClick(object? s, EventArgs e) { try { onClick?.Invoke(); } catch { } Close(); }
        if (onClick != null)
        {
            Cursor = Cursors.Hand;
            Click += OnClick;
            lblTitle.Click += OnClick;
            lblBody.Click += OnClick;
        }

        var area = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1280, 720);
        Location = new Point(area.Right - Width - 16, area.Bottom - Height - 16);

        _life.Interval = Math.Max(1500, durationMs);
        _life.Tick += (_, _) => Close();
    }

    // Affichée sans prendre le focus (ne coupe pas la frappe en cours).
    protected override bool ShowWithoutActivation => true;

    // À appeler sur le thread UI.
    public static void Show(string title, string body, Action? onClick, int durationMs)
    {
        var toast = new Toast(title, body, onClick, durationMs);
        toast.Show();
        toast._life.Start();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) _life.Dispose();
        base.Dispose(disposing);
    }
}
