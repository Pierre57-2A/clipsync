using System.Text.Json;

namespace ClipSync;

// Mise à jour automatique. Au lancement, compare la version locale à la
// dernière release GitHub ; si plus récent, télécharge le bon .exe, se met en
// place et redémarre. Aucun script ni processus permanent en plus : le .exe en
// cours est simplement renommé (Windows l'autorise), puis remplacé.
public static class Updater
{
    private const string LatestApi = "https://api.github.com/repos/Pierre57-2A/clipsync/releases/latest";
    private const string ReleasesPage = "https://github.com/Pierre57-2A/clipsync/releases/latest";
    private const string LegerAsset = "ClipSync.exe";
    private const string AutonomeAsset = "ClipSync-autonome.exe";

    public sealed record ReleaseInfo(Version Version, string Tag, string LegerUrl, string AutonomeUrl);

    public static string CurrentVersionString => CurrentVersion().ToString();
    public static string ReleasesUrl => ReleasesPage;

    // Nettoie les fichiers laissés par une mise à jour précédente (.old, .new).
    // À appeler au démarrage. L'ancien .exe reste verrouillé tant que l'ancien
    // processus tourne : on réessaie quelques secondes en tâche de fond.
    public static void CleanupLeftovers()
    {
        var exe = Environment.ProcessPath;
        if (string.IsNullOrEmpty(exe)) return;
        var old = exe + ".old";
        var fresh = exe + ".new";
        _ = Task.Run(async () =>
        {
            for (var i = 0; i < 12; i++)
            {
                TryDelete(fresh);
                TryDelete(old);
                if (!File.Exists(old) && !File.Exists(fresh)) return;
                await Task.Delay(2500);
            }
        });
    }

    // Vérifie la dernière release. Renvoie null si à jour, si l'appel échoue
    // (réseau coupé, limite GitHub…) ou si la version ne se lit pas.
    public static async Task<ReleaseInfo?> CheckAsync()
    {
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
            http.DefaultRequestHeaders.UserAgent.ParseAdd("ClipSync-Updater");
            http.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");

            var json = await http.GetStringAsync(LatestApi);
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;

            var tag = root.TryGetProperty("tag_name", out var t) ? t.GetString() ?? "" : "";
            if (!TryParseTag(tag, out var version)) return null;
            if (version <= CurrentVersion()) return null;

            string leger = "", autonome = "";
            if (root.TryGetProperty("assets", out var assets))
            {
                foreach (var a in assets.EnumerateArray())
                {
                    var name = a.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";
                    var url = a.TryGetProperty("browser_download_url", out var u) ? u.GetString() ?? "" : "";
                    if (name == LegerAsset) leger = url;
                    else if (name == AutonomeAsset) autonome = url;
                }
            }
            if (leger.Length == 0 && autonome.Length == 0) return null;

            return new ReleaseInfo(version, tag, leger, autonome);
        }
        catch { return null; }
    }

    // Télécharge le binaire adapté, le met en place et lance la nouvelle version.
    // Renvoie false et ne casse rien si ça échoue (dossier non inscriptible,
    // réseau coupé, antivirus…). L'appelant quitte seulement si true.
    public static async Task<bool> DownloadAndApplyAsync(ReleaseInfo release)
    {
        var exe = Environment.ProcessPath;
        if (string.IsNullOrEmpty(exe)) return false;

        var newPath = exe + ".new";
        var oldPath = exe + ".old";
        var movedToOld = false;
        try
        {
            // L'exe autonome pèse ~68 Mo, le léger ~0,5 Mo : on remplace par le
            // même type que celui qui tourne.
            var isAutonome = new FileInfo(exe).Length > 10L * 1024 * 1024;
            var url = isAutonome ? release.AutonomeUrl : release.LegerUrl;
            if (string.IsNullOrEmpty(url)) url = isAutonome ? release.LegerUrl : release.AutonomeUrl;
            if (string.IsNullOrEmpty(url)) return false;

            using var http = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };
            http.DefaultRequestHeaders.UserAgent.ParseAdd("ClipSync-Updater");
            var bytes = await http.GetByteArrayAsync(url);
            if (bytes.Length == 0) return false;

            TryDelete(newPath);
            TryDelete(oldPath);
            await File.WriteAllBytesAsync(newPath, bytes);

            File.Move(exe, oldPath);   // renommer un .exe en cours : autorisé par Windows
            movedToOld = true;
            File.Move(newPath, exe);   // la nouvelle version prend la place

            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
            {
                FileName = exe,
                Arguments = Program.AfterUpdateArg, // attend que celui-ci ait quitté
                UseShellExecute = true,
            });
            return true;
        }
        catch
        {
            // On remet l'ancien exe à sa place s'il a été déplacé mais pas remplacé.
            try { if (movedToOld && !File.Exists(exe) && File.Exists(oldPath)) File.Move(oldPath, exe); }
            catch { }
            TryDelete(newPath);
            return false;
        }
    }

    private static void TryDelete(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); } catch { }
    }

    private static Version CurrentVersion()
    {
        var v = System.Reflection.Assembly.GetExecutingAssembly().GetName().Version ?? new Version(0, 0, 0);
        return new Version(v.Major, v.Minor, Math.Max(0, v.Build));
    }

    private static bool TryParseTag(string tag, out Version version)
    {
        version = new Version(0, 0, 0);
        tag = tag.Trim().TrimStart('v', 'V').Trim();
        if (Version.TryParse(tag, out var v))
        {
            version = new Version(v.Major, v.Minor, Math.Max(0, v.Build));
            return true;
        }
        return false;
    }
}
