namespace ClipSync;

static class Program
{
    // Un seul ClipSync à la fois : deux exemplaires sur le même PC se renvoient
    // le presse-papiers (l'un écrit ce qu'il reçoit, l'autre le voit et le
    // renvoie). Relancé alors qu'il tourne déjà, ClipSync ouvre la fenêtre de
    // celui qui tourne et s'arrête.
    public const string ShowEventName = @"Local\ClipSync-afficher";
    private const string MutexName = @"Local\ClipSync-instance-unique";

    // Passé par la mise à jour automatique : la nouvelle version attend que
    // l'ancienne ait fini de quitter, au lieu de s'arrêter tout de suite.
    public const string AfterUpdateArg = "--apres-mise-a-jour";

    [STAThread]
    static void Main(string[] args)
    {
        var afterUpdate = args.Contains(AfterUpdateArg);
        using var single = new Mutex(false, MutexName);
        if (!Acquire(single, afterUpdate ? TimeSpan.FromSeconds(30) : TimeSpan.Zero))
        {
            if (!afterUpdate) AskRunningToShow();
            return;
        }

        try
        {
            ApplicationConfiguration.Initialize();
            Application.Run(new TrayApp());
        }
        finally
        {
            try { single.ReleaseMutex(); } catch { }
        }
    }

    private static bool Acquire(Mutex mutex, TimeSpan wait)
    {
        try { return mutex.WaitOne(wait); }
        catch (AbandonedMutexException) { return true; } // l'ancien s'est arrêté sans le rendre
    }

    private static void AskRunningToShow()
    {
        try
        {
            if (EventWaitHandle.TryOpenExisting(ShowEventName, out var show))
                using (show) show.Set();
        }
        catch { }
    }
}
