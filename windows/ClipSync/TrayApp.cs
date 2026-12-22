using System.Text.Json;

namespace ClipSync;

// Application en zone de notification : icône + menu + vraie fenêtre.
// 1er lancement -> demande la phrase de couplage. Surveillance presse-papiers (envoi)
// et réception (écriture + notification). Chiffrement de bout en bout via RelayClient.
public sealed class TrayApp : ApplicationContext
{
    private sealed record DeviceInfo(string Name, string Platform, bool Online);

    private readonly Config _cfg;
    private readonly NotifyIcon _tray;
    private readonly ClipboardWatcher _watcher;
    private readonly Control _marshal = new();
    private readonly HotKey _hotkey = new();

    private RelayClient? _client;
    private MainForm? _mainForm;
    private bool _settingsOpen;

    private bool _connected;
    private List<DeviceInfo> _devices = new();
    private DateTime _suppressUntil = DateTime.MinValue;
    private string? _lastSavedFile;

    // Anti-boucle. Dernier contenu échangé avec les autres appareils (reçu ou
    // envoyé) : « t:<texte> » ou « i:<empreinte de l'image> ». Le voir revenir
    // dans le presse-papiers n'est pas une copie de l'utilisateur : on ne le
    // renvoie pas. Le délai seul (_suppressUntil) ne suffit pas : quand le
    // presse-papiers est occupé, l'écho arrive après et repart vers l'autre PC,
    // qui fait pareil, et ainsi de suite.
    private static readonly TimeSpan EchoWindow = TimeSpan.FromSeconds(10);
    private string? _lastSig;
    private DateTime _lastSigAt = DateTime.MinValue;

    private readonly EventWaitHandle _showSignal =
        new(false, EventResetMode.AutoReset, Program.ShowEventName);
    private readonly RegisteredWaitHandle _showWait;

    public TrayApp()
    {
        _ = _marshal.Handle; // handle UI pour BeginInvoke
        _cfg = Config.Load();
        Updater.CleanupLeftovers(); // supprime un ancien .exe laissé par une mise à jour

        var startupItem = new ToolStripMenuItem("Lancer au démarrage")
        {
            Checked = SafeIsStartupEnabled(),
            CheckOnClick = true,
        };
        startupItem.Click += (_, _) => { try { StartupManager.SetEnabled(startupItem.Checked); } catch { } };

        var menu = new ContextMenuStrip();
        menu.Items.Add(new ToolStripMenuItem("Ouvrir ClipSync", null, (_, _) => ShowMain()));
        menu.Items.Add(new ToolStripMenuItem("Réglages…", null, (_, _) => ShowSettings()));
        menu.Items.Add(startupItem);
        menu.Items.Add(new ToolStripMenuItem("Ajouter au démarrage (dossier)…", null, (_, _) => OpenStartupFolder()));
        menu.Items.Add(new ToolStripMenuItem("Rechercher une mise à jour…", null, (_, _) => _ = CheckForUpdatesAsync(prompt: true)));
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(new ToolStripMenuItem("Quitter", null, (_, _) => Quit()));

        _tray = new NotifyIcon
        {
            Icon = LoadAppIcon(),
            Visible = true,
            Text = "ClipSync",
            ContextMenuStrip = menu,
        };
        _tray.DoubleClick += (_, _) => ShowMain();
        _tray.BalloonTipClicked += (_, _) => OpenLastFile();

        // Icône masquée : ce raccourci global reste le moyen de rouvrir la fenêtre.
        _hotkey.Pressed += () => Post(ShowMain);

        // ClipSync relancé alors qu'il tourne déjà : on montre la fenêtre.
        _showWait = ThreadPool.RegisterWaitForSingleObject(
            _showSignal, (_, _) => Post(ShowMain), null, Timeout.Infinite, executeOnlyOnce: false);

        _watcher = new ClipboardWatcher();
        _watcher.ClipboardChanged += OnLocalClipboardChanged;

        if (_cfg.IsConfigured)
            StartClient();
        else
            Post(ShowSettings); // 1er lancement : demander la phrase une fois la boucle démarrée

        UpdateTray();
        ApplyTrayVisibility();

        if (_cfg.AutoUpdate)
            _ = CheckForUpdatesAsync(prompt: false); // vérification discrète au lancement
    }

    // Mise à jour : compare à la dernière release GitHub. prompt=true affiche
    // aussi « déjà à jour » (vérification manuelle depuis le menu).
    private async Task CheckForUpdatesAsync(bool prompt)
    {
        var release = await Updater.CheckAsync();
        if (release != null) Post(() => PromptUpdate(release));
        else if (prompt) Post(() => MessageBox.Show(
            $"ClipSync est à jour (version {Updater.CurrentVersionString}).",
            "ClipSync", MessageBoxButtons.OK, MessageBoxIcon.Information));
    }

    private void PromptUpdate(Updater.ReleaseInfo release)
    {
        var answer = MessageBox.Show(
            $"ClipSync {release.Tag} est disponible (tu as la {Updater.CurrentVersionString}).\r\n\r\n" +
            "L'installer et redémarrer ClipSync maintenant ?",
            "ClipSync — mise à jour", MessageBoxButtons.YesNo, MessageBoxIcon.Information);
        if (answer == DialogResult.Yes) _ = ApplyUpdateAsync(release);
    }

    private async Task ApplyUpdateAsync(Updater.ReleaseInfo release)
    {
        var ok = await Updater.DownloadAndApplyAsync(release);
        if (ok) { Post(Quit); return; } // la nouvelle version est déjà lancée
        Post(() =>
        {
            if (MessageBox.Show(
                "La mise à jour n'a pas pu s'installer toute seule. Ouvrir la page de téléchargement ?",
                "ClipSync", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) == DialogResult.Yes)
                TryOpen(Updater.ReleasesUrl);
        });
    }

    private static void TryOpen(string url)
    {
        try
        {
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
            {
                FileName = url,
                UseShellExecute = true,
            });
        }
        catch { }
    }

    // Icône visible (+ menu), ou masquée (+ raccourci global Ctrl+Alt+V pour
    // rouvrir la fenêtre). Dans les deux cas : aucun script, aucun processus
    // en plus. Masquer l'icône ne change que l'affichage, pas ce que voient le
    // Gestionnaire des tâches ou l'antivirus.
    private void ApplyTrayVisibility()
    {
        var hidden = _cfg.HideTrayIcon;
        _tray.Visible = !hidden;
        if (hidden)
        {
            if (!_hotkey.Register())
                Console.WriteLine("[ClipSync] Raccourci Ctrl+Alt+V indisponible (déjà pris par une autre app).");
        }
        else _hotkey.Unregister();
    }

    // Avertit l'utilisateur. Icône visible : bulle classique de la zone de
    // notification. Icône masquée : petite notification « maison » (une icône
    // masquée ne peut plus afficher de bulle). toastClick : action au clic.
    private void Notify(string title, string body, int durationMs, Action? toastClick = null)
    {
        if (_tray.Visible)
            _tray.ShowBalloonTip(durationMs, title, body, ToolTipIcon.Info);
        else
            Toast.Show(title, body, toastClick, durationMs);
    }

    private static bool SafeIsStartupEnabled()
    {
        try { return StartupManager.IsEnabled(); } catch { return false; }
    }

    // Icône de l'app (le logo embarqué) pour la zone de notification.
    private static Icon LoadAppIcon()
    {
        try
        {
            using var s = System.Reflection.Assembly.GetExecutingAssembly()
                .GetManifestResourceStream("ClipSync.clipsync.ico");
            if (s != null) return new Icon(s, SystemInformation.SmallIconSize);
        }
        catch { }
        try
        {
            var exe = Environment.ProcessPath;
            if (exe != null) { var i = Icon.ExtractAssociatedIcon(exe); if (i != null) return i; }
        }
        catch { }
        return SystemIcons.Application;
    }

    // (Re)crée le client réseau avec la config courante.
    private void StartClient()
    {
        _client?.Dispose();
        _connected = false;
        _devices = new();
        _client = new RelayClient(_cfg);
        _client.ConnectionChanged += c => Post(() => { _connected = c; UpdateTray(); _mainForm?.SetConnected(c); });
        _client.DevicesUpdated += d => Post(() => { ParseDevices(d); UpdateTray(); PushDevices(); });
        _client.ClipReceived += clip => Post(() => OnRemoteClip(clip));
        _client.Log += msg => Console.WriteLine("[ClipSync] " + msg);
        _client.Start();
    }

    private void ShowSettings()
    {
        if (_settingsOpen) return;
        _settingsOpen = true;
        try
        {
            using var form = new SetupForm(_cfg.Phrase, _cfg.DeviceName, _cfg.HideTrayIcon, _cfg.AutoUpdate);
            if (form.ShowDialog() == DialogResult.OK)
            {
                _cfg.Phrase = form.Phrase;
                _cfg.DeviceName = form.DeviceNameValue;
                _cfg.HideTrayIcon = form.HideTrayIconValue;
                _cfg.AutoUpdate = form.AutoUpdateValue;
                _cfg.Save();
                ApplyTrayVisibility();
                StartClient(); // reconnexion avec la nouvelle phrase
                UpdateTray();
                _mainForm?.SetConnected(false);
            }
        }
        finally { _settingsOpen = false; }
    }

    private void ShowMain()
    {
        if (_mainForm is null || _mainForm.IsDisposed)
        {
            _mainForm = new MainForm(_cfg.DeviceName);
            _mainForm.SettingsRequested += ShowSettings;
            _mainForm.QuitRequested += Quit;
        }
        _mainForm.SetConnected(_connected);
        PushDevices();
        _mainForm.Show();
        _mainForm.WindowState = FormWindowState.Normal;
        _mainForm.Activate();
    }

    private void PushDevices()
    {
        _mainForm?.SetDevices(_devices.Select(x => (x.Name, x.Platform, x.Online)));
    }

    private void Post(Action action)
    {
        try { if (_marshal.IsHandleCreated) _marshal.BeginInvoke(action); }
        catch { /* fermeture en cours */ }
    }

    private void ParseDevices(JsonElement array)
    {
        var list = new List<DeviceInfo>();
        foreach (var e in array.EnumerateArray())
        {
            var name = e.TryGetProperty("name", out var n) ? n.GetString() ?? "?" : "?";
            var platform = e.TryGetProperty("platform", out var p) ? p.GetString() ?? "" : "";
            var online = e.TryGetProperty("online", out var o) && o.GetBoolean();
            list.Add(new DeviceInfo(name, platform, online));
        }
        _devices = list;
    }

    private void UpdateTray()
    {
        if (!_cfg.IsConfigured) { _tray.Text = "ClipSync — à configurer"; return; }
        var online = _devices.Count(d => d.Online);
        _tray.Text = _connected
            ? $"ClipSync — connecté · {online} en ligne"
            : "ClipSync — hors ligne";
    }

    // ---- Envoi : presse-papiers Windows modifié -----------------------------
    private void OnLocalClipboardChanged()
    {
        if (_client is null) return;
        if (DateTime.UtcNow < _suppressUntil) return; // écho de notre propre écriture
        try
        {
            if (Clipboard.ContainsText())
            {
                var text = Clipboard.GetText();
                if (string.IsNullOrEmpty(text)) return;
                var sig = TextSig(text);
                if (IsEcho(sig)) return; // ce qu'on vient de recevoir ou d'envoyer
                Remember(sig);
                _ = _client.SendClipText(text);
                return;
            }

            if (Clipboard.ContainsImage())
            {
                var image = ReadClipboardImage();
                if (image is null) return;
                var (png, width, height) = image.Value;
                var sig = ImageSig(png);
                if (IsEcho(sig)) return;
                Remember(sig);
                _ = _client.SendImage(png, width, height); // chiffré dans RelayClient
            }
        }
        catch { /* presse-papiers verrouillé par une autre app : on ignore */ }
    }

    private static string TextSig(string text) => "t:" + text;

    private static string ImageSig(byte[] png) =>
        "i:" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(png));

    private void Remember(string sig)
    {
        _lastSig = sig;
        _lastSigAt = DateTime.UtcNow;
    }

    private bool IsEcho(string sig) => sig == _lastSig && DateTime.UtcNow - _lastSigAt < EchoWindow;

    // Image du presse-papiers en PNG, lue toujours de la même façon pour que
    // l'empreinte d'une même image soit la même à l'écriture et à la relecture.
    private static (byte[] Png, int Width, int Height)? ReadClipboardImage()
    {
        using var img = Clipboard.GetImage();
        if (img is null) return null;
        using var ms = new MemoryStream();
        img.Save(ms, System.Drawing.Imaging.ImageFormat.Png);
        return (ms.ToArray(), img.Width, img.Height);
    }

    // Le presse-papiers contient-il déjà ce texte ? (illisible : on dit non)
    private static bool ClipboardHasText(string text)
    {
        try { return Clipboard.ContainsText() && Clipboard.GetText() == text; }
        catch { return false; }
    }

    // ---- Réception : clip reçu du relais ------------------------------------
    private void OnRemoteClip(JsonElement clip)
    {
        if (_client is null) return;
        try
        {
            var type = clip.GetProperty("contentType").GetString();
            var from = clip.TryGetProperty("from", out var f) && f.TryGetProperty("name", out var n)
                ? n.GetString() ?? "un appareil" : "un appareil";

            if (type == "text" && clip.TryGetProperty("text", out var t))
            {
                var text = _client.DecryptText(t.GetString() ?? "");
                if (string.IsNullOrEmpty(text)) return;
                Remember(TextSig(text));
                // Déjà dans le presse-papiers (souvent un écho de ce qu'on vient
                // d'envoyer) : rien à écrire, rien à annoncer.
                if (ClipboardHasText(text)) return;
                _suppressUntil = DateTime.UtcNow.AddMilliseconds(800);
                Clipboard.SetText(text);
                Notify("ClipSync", $"Texte reçu de {from} — prêt à coller (Ctrl+V)", 4000);
            }
            else if (type == "image" && clip.TryGetProperty("fileId", out var fid))
            {
                var fileId = fid.GetString();
                if (string.IsNullOrEmpty(fileId)) return;
                _ = Task.Run(async () =>
                {
                    var png = await _client.DownloadImage(fileId); // téléchargé + déchiffré
                    if (png is null) return;
                    Post(() => ApplyImage(png, from));
                });
            }
            else if (type == "file" && clip.TryGetProperty("fileId", out var ffid))
            {
                var fileId = ffid.GetString();
                if (string.IsNullOrEmpty(fileId)) return;
                var filename = clip.TryGetProperty("meta", out var mt) && mt.TryGetProperty("filename", out var fn)
                    ? fn.GetString() ?? "fichier" : "fichier";
                _ = Task.Run(async () =>
                {
                    var bytes = await _client.DownloadImage(fileId); // télécharge + déchiffre (octets génériques)
                    if (bytes is null) return;
                    Post(() => SaveIncomingFile(bytes, filename, from));
                });
            }
        }
        catch { }
    }

    private void ApplyImage(byte[] bytes, string from)
    {
        try
        {
            using var ms = new MemoryStream(bytes);
            using var img = Image.FromStream(ms);
            _suppressUntil = DateTime.UtcNow.AddMilliseconds(800);
            Clipboard.SetImage(img);
            // Empreinte relue dans le presse-papiers, comme à l'envoi, pour
            // reconnaître cette image si elle « change » à nouveau.
            try
            {
                var back = ReadClipboardImage();
                if (back is not null) Remember(ImageSig(back.Value.Png));
            }
            catch { }
            Notify("ClipSync", $"Image reçue de {from} — prête à coller (Ctrl+V)", 4000);
        }
        catch { }
    }

    // Enregistre un fichier reçu dans Téléchargements\ClipSync + notification cliquable.
    private void SaveIncomingFile(byte[] bytes, string filename, string from)
    {
        try
        {
            var dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "ClipSync");
            Directory.CreateDirectory(dir);
            var safe = string.Concat(filename.Split(Path.GetInvalidFileNameChars()));
            if (string.IsNullOrWhiteSpace(safe)) safe = "fichier";
            var path = UniquePath(Path.Combine(dir, safe));
            File.WriteAllBytes(path, bytes);
            _lastSavedFile = path;
            Notify("ClipSync", $"Fichier reçu de {from} : {Path.GetFileName(path)} (cliquer pour ouvrir)", 6000, OpenLastFile);
        }
        catch { }
    }

    private void OpenLastFile()
    {
        try
        {
            if (_lastSavedFile is null || !File.Exists(_lastSavedFile)) return;
            System.Diagnostics.Process.Start("explorer.exe", $"/select,\"{_lastSavedFile}\"");
        }
        catch { }
    }

    // Ouvre le dossier Démarrage + met un raccourci vers l'exe dans le presse-papiers,
    // prêt à coller (Ctrl+V) — méthode simple et sans risque antivirus (c'est l'utilisateur qui colle).
    private void OpenStartupFolder()
    {
        var startup = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
        try
        {
            var exe = Environment.ProcessPath;
            var progId = Type.GetTypeFromProgID("WScript.Shell");
            if (exe is not null && progId is not null)
            {
                var tmp = Path.Combine(Path.GetTempPath(), "ClipSync");
                Directory.CreateDirectory(tmp);
                var lnk = Path.Combine(tmp, "ClipSync.lnk");
                dynamic shell = Activator.CreateInstance(progId)!;
                var sc = shell.CreateShortcut(lnk);
                sc.TargetPath = exe;
                sc.WorkingDirectory = Path.GetDirectoryName(exe) ?? "";
                sc.Description = "ClipSync — presse-papiers partagé";
                sc.Save();

                _suppressUntil = DateTime.UtcNow.AddMilliseconds(1500); // ne pas synchroniser ce presse-papiers
                Clipboard.SetFileDropList(new System.Collections.Specialized.StringCollection { lnk });
                _tray.ShowBalloonTip(7000, "ClipSync",
                    "Colle (Ctrl+V) le raccourci dans le dossier qui s'ouvre → ClipSync se lancera au démarrage.",
                    ToolTipIcon.Info);
            }
        }
        catch { }
        try { System.Diagnostics.Process.Start("explorer.exe", startup); } catch { }
    }

    private static string UniquePath(string path)
    {
        if (!File.Exists(path)) return path;
        var dir = Path.GetDirectoryName(path)!;
        var name = Path.GetFileNameWithoutExtension(path);
        var ext = Path.GetExtension(path);
        for (int i = 1; ; i++)
        {
            var candidate = Path.Combine(dir, $"{name} ({i}){ext}");
            if (!File.Exists(candidate)) return candidate;
        }
    }

    private void Quit()
    {
        _tray.Visible = false;
        _showWait.Unregister(null);
        _showSignal.Dispose();
        _hotkey.Dispose();
        _watcher.Dispose();
        _client?.Dispose();
        _mainForm?.Dispose();
        ExitThread();
    }
}
