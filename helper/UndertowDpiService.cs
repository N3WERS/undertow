using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using Microsoft.Win32;

namespace UndertowDpi
{
    /// <summary>Разрешённый пользователь канала — из HKLM, только чтение.</summary>
    internal static class InstallerSid
    {
        private const string KeyPath = @"SOFTWARE\Undertow";
        private const string ValueName = "AllowedSid";

        public static SecurityIdentifier Read()
        {
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(KeyPath, false))
                {
                    if (key == null) return null;
                    string value = key.GetValue(ValueName) as string;
                    if (string.IsNullOrEmpty(value)) return null;
                    return new SecurityIdentifier(value);
                }
            }
            catch
            {
                return null;
            }
        }
    }

    /// <summary>
    /// Каталог установки и его защищённость.
    ///
    /// Служба работает от SYSTEM и запускает `winws.exe` из каталога программы, а
    /// установщик позволяет выбрать этот каталог (в том числе `D:\Undertow`).
    /// Значит каталог не должен быть доступен на запись обычному пользователю: иначе
    /// подмена `winws.exe` (или подкладывание DLL рядом с ним) даёт выполнение кода
    /// от SYSTEM в момент включения обхода DPI.
    ///
    /// Проверка fail-closed: не смогли подтвердить, что каталог закрыт — winws не
    /// запускаем и говорим об этом в лог, а не «молча работаем без обхода».
    /// </summary>
    internal static class Guard
    {
        private const string AppExe = "undertow.exe";

        // Кто вправе писать в каталог программы: локальная система, Администраторы
        // и доверенный установщик. Запись от любого другого SID — дыра.
        //
        // В .NET Framework нужных WellKnownSidType нет (TrustedInstaller,
        // OWNER RIGHTS), поэтому сверяем по строке SID.
        private const string TrustedInstallerSid = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
        private const string OwnerRightsSid = "S-1-3-4";
        private const string CreatorOwnerSid = "S-1-3-0";

        public static bool IsPrivileged(SecurityIdentifier sid)
        {
            if (sid == null) return false;
            return sid.IsWellKnown(WellKnownSidType.LocalSystemSid)
                || sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)
                || string.Equals(sid.Value, TrustedInstallerSid, StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// SID, которые не являются «посторонним пользователем»: CREATOR OWNER и
        /// OWNER RIGHTS действуют только для владельца, а владельца мы проверяем
        /// отдельно (он обязан быть Администраторами).
        /// </summary>
        private static bool IsOwnerIndirectSid(SecurityIdentifier sid)
        {
            if (sid == null) return false;
            return string.Equals(sid.Value, CreatorOwnerSid, StringComparison.OrdinalIgnoreCase)
                || string.Equals(sid.Value, OwnerRightsSid, StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// Каталог программы: поднимаемся от `resources\zapret` вверх, пока не найдём
        /// `undertow.exe`. Путь не угадываем по Program Files — установка может быть
        /// в любом локальном каталоге.
        /// </summary>
        public static string FindInstallDir(string baseDir)
        {
            try
            {
                string dir = Path.GetFullPath(baseDir).TrimEnd(Path.DirectorySeparatorChar);
                for (int i = 0; i < 4 && !string.IsNullOrEmpty(dir); i++)
                {
                    if (File.Exists(Path.Combine(dir, AppExe))) return dir;
                    DirectoryInfo parent = Directory.GetParent(dir);
                    if (parent == null) break;
                    dir = parent.FullName.TrimEnd(Path.DirectorySeparatorChar);
                }
            }
            catch
            {
                // путь битый — считаем, что каталога нет
            }
            return null;
        }

        /// <summary>
        /// Каталог действительно похож на папку установки, а не на корень диска или
        /// служебную папку: в нём лежит `undertow.exe`, и это не корень тома.
        /// Имя папки не проверяем: установщик позволяет выбрать любой каталог.
        /// </summary>
        public static bool LooksLikeInstallDir(string dir)
        {
            if (string.IsNullOrEmpty(dir)) return false;
            string full;
            try
            {
                full = Path.GetFullPath(dir).TrimEnd(Path.DirectorySeparatorChar);
            }
            catch
            {
                return false;
            }
            // Корень диска (`D:\`) и корень UNC трогать нельзя.
            if (full.Length <= 3) return false;
            return File.Exists(Path.Combine(full, AppExe));
        }

        /// <summary>
        /// Закрывает каталог установки: владелец — Администраторы, SYSTEM и
        /// Администраторы пишут везде, Пользователи только читают и запускают.
        ///
        /// Порядок важен: сначала `icacls /reset`, чтобы выкинуть все явные ACE,
        /// которые могли остаться от прежних установок и ручных прав, потом явные
        /// разрешения, потом снятие наследования (иначе права из родительского
        /// каталога, например `D:\` с `Пользователи:(F)`, вернутся назад), потом
        /// смена владельца — владелец всегда может переписать ACL.
        /// </summary>
        public static bool LockInstallDir(string installDir, out string error)
        {
            error = null;
            if (!LooksLikeInstallDir(installDir))
            {
                error = "не похоже на каталог Undertow: " + (installDir ?? "<null>");
                return false;
            }

            if (!RunIcacls(installDir, "/reset /T /C /Q"))
            {
                error = "icacls /reset завершилась с ошибкой";
                return false;
            }
            // Наследование снимаем ПЕРЕД выдачей прав. Если сделать наоборот,
            // /inheritance:r /T удалит у файлов те ACE, которые пришли к ним
            // наследованием от каталога, и файлы останутся с пустым DACL.
            if (!RunIcacls(installDir, "/inheritance:r /T /C /Q"))
            {
                error = "icacls /inheritance:r завершилась с ошибкой";
                return false;
            }
            // Явные права каждому объекту дерева: SYSTEM и Администраторы пишут,
            // Пользователи только читают и запускают. `(OI)(CI)` нужно для
            // каталогов; для файлов icacls отбрасывает флаги наследования.
            if (!RunIcacls(installDir, "/grant:r \"*S-1-5-18:(OI)(CI)F\" \"*S-1-5-32-544:(OI)(CI)F\" \"*S-1-5-32-545:(OI)(CI)RX\" /T /C /Q"))
            {
                error = "icacls /grant:r завершилась с ошибкой";
                return false;
            }
            // `/inheritance:r /T` обходит дерево сверху вниз и у вложенных каталогов
            // сначала попадает в режим «наследование отключено», а потом сам
            // добавляет себя в цепочку — из-за этого вложенные объекты могут
            // остаться без ACE. Поэтому права выдаём ещё раз: idempotent.
            if (!RunIcacls(installDir, "/grant:r \"*S-1-5-18:(OI)(CI)F\" \"*S-1-5-32-544:(OI)(CI)F\" \"*S-1-5-32-545:(OI)(CI)RX\" /T /C /Q"))
            {
                error = "не удалось выдать права всему дереву каталога";
                return false;
            }

            // Владелец проверяется последним: он может переписать ACL в любой
            // момент, поэтому это последний рубеж валидации.
            if (!RunIcacls(installDir, "/setowner \"*S-1-5-32-544\" /T /C /Q"))
            {
                error = "не удалось сменить владельца каталога (нужны права администратора)";
                return false;
            }
            return IsInstallDirSafe(installDir, out error);
        }

        private static bool RunIcacls(string dir, string args)
        {
            try
            {
                ProcessStartInfo info = new ProcessStartInfo(
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "icacls.exe"),
                    "\"" + dir + "\" " + args);
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.RedirectStandardOutput = true;
                info.RedirectStandardError = true;
                using (Process p = Process.Start(info))
                {
                    p.StandardOutput.ReadToEnd();
                    p.StandardError.ReadToEnd();
                    if (!p.WaitForExit(20000))
                    {
                        try { p.Kill(); } catch { }
                        return false;
                    }
                    if (p.ExitCode == 0) return true;
                    DpiService.Log("icacls " + args + ": код " + p.ExitCode);
                    return false;
                }
            }
            catch (Exception e)
            {
                DpiService.Log("icacls: " + e.Message);
                return false;
            }
        }

        /// <summary>
        /// Каталог и бинарь обхода DPI закрыты от записи посторонним. Проверяем и
        /// владельца: владелец может вернуть себе права в любой момент.
        /// </summary>
        public static bool IsInstallDirSafe(string installDir, out string reason)
        {
            reason = null;
            if (!LooksLikeInstallDir(installDir))
            {
                reason = "каталог установки не найден";
                return false;
            }
            if (!OwnerIsPrivileged(installDir, out reason)) return false;
            if (!AclIsSafe(installDir, true, out reason)) return false;
            string winws = Path.Combine(installDir, "resources", "zapret", "bin", "winws.exe");
            if (!AclIsSafe(winws, false, out reason)) return false;
            return true;
        }

        private static bool OwnerIsPrivileged(string path, out string reason)
        {
            reason = null;
            try
            {
                DirectorySecurity security = Directory.GetAccessControl(
                    path,
                    AccessControlSections.Access | AccessControlSections.Owner);
                SecurityIdentifier owner = (SecurityIdentifier)security.GetOwner(typeof(SecurityIdentifier));
                if (IsPrivileged(owner)) return true;
                reason = "владелец каталога — " + (owner == null ? "?" : owner.Value)
                    + ", а нужен Administrators или SYSTEM";
                return false;
            }
            catch (Exception e)
            {
                reason = "не удалось прочитать владельца: " + e.Message;
                return false;
            }
        }

        private static bool AclIsSafe(string path, bool directory, out string reason)
        {
            reason = null;
            try
            {
                if (!File.Exists(path) && !Directory.Exists(path))
                {
                    reason = "не найден " + path;
                    return false;
                }
                AuthorizationRuleCollection rules = directory
                    ? Directory.GetAccessControl(path).GetAccessRules(true, true, typeof(SecurityIdentifier))
                    : File.GetAccessControl(path).GetAccessRules(true, true, typeof(SecurityIdentifier));
                foreach (FileSystemAccessRule rule in rules)
                {
                    if (rule.AccessControlType != AccessControlType.Allow) continue;
                    // InheritOnly действует на детей, а не на сам объект.
                    if ((rule.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
                    if (!GrantsWrite(rule.FileSystemRights)) continue;
                    SecurityIdentifier sid = rule.IdentityReference as SecurityIdentifier;
                    if (IsPrivileged(sid) || IsOwnerIndirectSid(sid)) continue;
                    reason = path + ": запись разрешена " + (sid == null ? "неизвестному SID" : sid.Value);
                    return false;
                }
                return true;
            }
            catch (Exception e)
            {
                reason = "не удалось прочитать ACL " + path + ": " + e.Message;
                return false;
            }
        }

        private static bool GrantsWrite(FileSystemRights rights)
        {
            const FileSystemRights write = FileSystemRights.Write
                | FileSystemRights.Modify
                | FileSystemRights.FullControl
                | FileSystemRights.TakeOwnership
                | FileSystemRights.ChangePermissions;
            return (rights & write) != 0;
        }
    }

    internal static class Native
    {
        public const uint SC_MANAGER_ALL_ACCESS = 0xF003F;
        public const uint SERVICE_ALL_ACCESS = 0xF01FF;
        public const uint SERVICE_WIN32_OWN_PROCESS = 0x00000010;
        public const uint SERVICE_AUTO_START = 0x00000002;
        public const uint SERVICE_ERROR_NORMAL = 0x00000001;
        public const uint SERVICE_CONTROL_STOP = 0x00000001;
        public const uint SERVICE_STOP = 0x00000020;
        public const uint DELETE = 0x00010000;
        public const uint SERVICE_QUERY_STATUS = 0x00000004;

        [StructLayout(LayoutKind.Sequential)]
        public struct SERVICE_STATUS
        {
            public uint dwServiceType;
            public uint dwCurrentState;
            public uint dwControlsAccepted;
            public uint dwWin32ExitCode;
            public uint dwServiceSpecificExitCode;
            public uint dwCheckPoint;
            public uint dwWaitHint;
        }

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr OpenSCManager(string machine, string database, uint access);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateService(
            IntPtr manager,
            string name,
            string displayName,
            uint access,
            uint type,
            uint startType,
            uint errorControl,
            string binaryPath,
            string loadOrderGroup,
            IntPtr tagId,
            string dependencies,
            string account,
            string password);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr OpenService(IntPtr manager, string name, uint access);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool CloseServiceHandle(IntPtr handle);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool DeleteService(IntPtr service);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool StartService(IntPtr service, int argc, string[] argv);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool ControlService(IntPtr service, uint control, ref SERVICE_STATUS status);

        /// <summary>PID процесса на другом конце named pipe (клиента).</summary>
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint clientPid);
    }

    internal sealed class DpiService : ServiceBase
    {
        private const string PipeName = "UndertowDpi";
        private const string AppExe = "undertow.exe";
        private const int MaxConnectIdleMs = 5000;
        private const int MaxCommandChars = 256;
        private const string Hosts = "youtube.com\nyoutu.be\nyoutube-nocookie.com\nyoutubekids.com\nyoutubei.googleapis.com\nyoutube.googleapis.com\nyoutubeembeddedplayer.googleapis.com\ngooglevideo.com\nredirector.googlevideo.com\nytimg.com\nyt3.ggpht.com\nyt4.ggpht.com\nyt3.googleusercontent.com\ngoogleusercontent.com\ngoogleapis.com\ngstatic.com\n";

        private static readonly object LogLock = new object();
        private readonly object gate = new object();
        private readonly string baseDir;
        private Thread pipeThread;
        private Timer appWatch;
        private Process winws;
        private volatile int appPid;
        private volatile bool stopping;
        // Каталог установки (родитель baseDir) пригоден для запуска winws от SYSTEM.
        // Проверяется при старте службы: если каталог доступен на запись обычному
        // пользователю, подменить winws.exe смог бы любой — тогда winws не стартуем.
        private volatile bool installDirSafe;

        public DpiService(string baseDir)
        {
            this.baseDir = baseDir;
            ServiceName = "UndertowDpi";
            CanStop = true;
            CanShutdown = true;
            AutoLog = true;
        }

        public static string LogPath
        {
            get
            {
                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                    "Undertow",
                    "dpi-service.log");
            }
        }

        public static void Log(string message)
        {
            try
            {
                string path = LogPath;
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                lock (LogLock)
                {
                    File.AppendAllText(
                        path,
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + Environment.NewLine,
                        Encoding.UTF8);
                }
            }
            catch
            {
                // лог не должен ронять службу
            }
        }

        protected override void OnStart(string[] args)
        {
            stopping = false;
            Log("service started, base=" + baseDir);

            // Каталог установки проверяем один раз при старте службы: права меняются
            // только установщиком, а гонять icacls на каждый запрос незачем.
            string installDir = Guard.FindInstallDir(baseDir);
            string unsafeReason;
            installDirSafe = Guard.IsInstallDirSafe(installDir, out unsafeReason);
            if (!installDirSafe)
            {
                Log("install dir unsafe, winws disabled: " + unsafeReason);
            }

            pipeThread = new Thread(PipeLoop);
            pipeThread.IsBackground = true;
            pipeThread.Name = "undertow-dpi-pipe";
            pipeThread.Start();
            appWatch = new Timer(WatchApp, null, 1000, 1000);
        }

        protected override void OnStop()
        {
            stopping = true;
            if (appWatch != null)
            {
                appWatch.Dispose();
                appWatch = null;
            }
            StopWinws();
            Log("service stopped");
        }

        protected override void OnShutdown()
        {
            OnStop();
            base.OnShutdown();
        }

        private void WatchApp(object state)
        {
            int pid = appPid;
            if (pid <= 0) return;
            if (ProcessExists(pid)) return;

            lock (gate)
            {
                if (appPid == pid)
                {
                    Log("app " + pid + " exited, stopping winws");
                    StopWinwsLocked();
                }
            }
        }

        private static bool ProcessExists(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid))
                {
                    return !p.HasExited;
                }
            }
            catch
            {
                return false;
            }
        }

        private void PipeLoop()
        {
            while (!stopping)
            {
                try
                {
                    using (NamedPipeServerStream pipe = CreatePipe())
                    {
                        if (!WaitForConnection(pipe)) continue;
                        using (StreamReader reader = new StreamReader(pipe, Encoding.UTF8))
                        using (StreamWriter writer = new StreamWriter(pipe, new UTF8Encoding(false)))
                        {
                            writer.AutoFlush = true;
                            string line = ReadCommand(reader, pipe);
                            string reply = Handle(line, pipe);
                            writer.WriteLine(reply);
                        }
                    }
                }
                catch (Exception e)
                {
                    Log("pipe error: " + e.Message);
                    Thread.Sleep(500);
                }
            }
        }

        /// <summary>
        /// Ждёт клиента ограниченное время: иначе один «висящий» коннект
        /// блокирует единственный экземпляр канала навсегда.
        /// </summary>
        private bool WaitForConnection(NamedPipeServerStream pipe)
        {
            IAsyncResult wait = pipe.BeginWaitForConnection(null, null);
            try
            {
                if (!wait.AsyncWaitHandle.WaitOne(MaxConnectIdleMs)) return false;
                pipe.EndWaitForConnection(wait);
                return true;
            }
            catch (Exception e)
            {
                Log("pipe wait: " + e.Message);
                return false;
            }
        }

        private static string ReadCommand(StreamReader reader, NamedPipeServerStream pipe)
        {
            System.Threading.Tasks.Task<string> read = reader.ReadLineAsync();
            try
            {
                if (!read.Wait(MaxConnectIdleMs))
                {
                    pipe.Disconnect();
                    return null;
                }
                return read.Result;
            }
            catch (Exception e)
            {
                Log("pipe read: " + e.Message);
                return null;
            }
        }

        private NamedPipeServerStream CreatePipe()
        {
            SecurityIdentifier system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            PipeSecurity security = new PipeSecurity();
            security.AddAccessRule(new PipeAccessRule(system, PipeAccessRights.FullControl, AccessControlType.Allow));

            // Канал доступен ТОЛЬКО пользователю, который устанавливал приложение.
            // Раньше сюда пускали любого аутентифицированного пользователя, а
            // служба работает от SYSTEM — то есть любой локальный пользователь
            // мог запускать/останавливать winws.
            SecurityIdentifier owner = InstallerSid.Read();
            if (owner != null)
            {
                security.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.ReadWrite, AccessControlType.Allow));
            }
            else
            {
                Log("sid: не найден разрешённый пользователь в HKLM\\SOFTWARE\\Undertow, канал только для SYSTEM");
            }

            return new NamedPipeServerStream(
                PipeName,
                PipeDirection.InOut,
                1,
                PipeTransmissionMode.Byte,
                PipeOptions.None,
                4096,
                4096,
                security);
        }

        /// <summary>
        /// Проверяет, что клиент — Undertow, запущенный из каталога установки службы.
        ///
        /// Раньше здесь требовалось «undertow.exe лежит в Program Files». Теперь
        /// каталог выбирает пользователь (например, `D:\Undertow`), поэтому сверяем
        /// путь с каталогом, из которого установлена служба, — служба запускается
        /// установщиком из этого же каталога.
        /// </summary>
        private bool IsAuthorizedClient(NamedPipeServerStream pipe)
        {
            uint clientPid;
            if (!Native.GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out clientPid) || clientPid == 0)
            {
                Log("auth: не удалось определить PID клиента");
                return false;
            }
            try
            {
                using (Process client = Process.GetProcessById((int)clientPid))
                {
                    string image;
                    try
                    {
                        image = client.MainModule.FileName;
                    }
                    catch (Exception e)
                    {
                        Log("auth: не удалось прочитать образ pid=" + clientPid + ": " + e.Message);
                        return false;
                    }
                    string name = Path.GetFileName(image);
                    if (!string.Equals(name, AppExe, StringComparison.OrdinalIgnoreCase))
                    {
                        Log("auth: отклонён клиент pid=" + clientPid + " image=" + image);
                        return false;
                    }
                    string full = Path.GetFullPath(image);
                    string dir = Guard.FindInstallDir(baseDir);
                    if (dir == null)
                    {
                        Log("auth: каталог установки не определён (base=" + baseDir + ")");
                        return false;
                    }
                    string expected = Path.GetFullPath(Path.Combine(dir, AppExe));
                    if (!string.Equals(full, expected, StringComparison.OrdinalIgnoreCase))
                    {
                        Log("auth: undertow.exe не из каталога установки: " + full + " (ожидался " + expected + ")");
                        return false;
                    }
                    return true;
                }
            }
            catch (Exception e)
            {
                Log("auth: процесс pid=" + clientPid + " недоступен: " + e.Message);
                return false;
            }
        }

        private string Handle(string line, NamedPipeServerStream pipe)
        {
            if (line == null || line.Length == 0) return "err empty";
            if (line.Length > MaxCommandChars) return "err too long";
            // Первым делом — кто к нам подключился. Неизвестному клиенту не
            // отвечаем даже «err unknown command»: иначе канал можно
            // прощупывать командами.
            if (!IsAuthorizedClient(pipe)) return "err unauthorized";

            string command = line.Trim();
            // В лог попадает только глагол: аргументы могут содержать чужие пути.
            Log("command: " + command.Split(' ')[0]);

            try
            {
                if (command == "status")
                {
                    lock (gate)
                    {
                        bool alive = IsWinwsRunning();
                        return string.Format(
                            "ok running={0} pid={1} app={2}",
                            alive ? 1 : 0,
                            alive ? winws.Id : 0,
                            appPid);
                    }
                }

                if (command.StartsWith("start", StringComparison.OrdinalIgnoreCase))
                {
                    int pid = 0;
                    string[] parts = command.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length > 1) int.TryParse(parts[1], out pid);
                    // PID из команды не должен быть произвольным: принимаем его
                    // только если это и есть процесс на другом конце канала.
                    if (pid > 0 && !ClientIsPipeOwner(pipe, pid))
                    {
                        return "err pid mismatch";
                    }
                    lock (gate)
                    {
                        appPid = pid;
                        if (!IsWinwsRunning())
                        {
                            StartWinwsLocked();
                        }
                        return "ok pid=" + winws.Id;
                    }
                }

                if (command == "stop" || command == "shutdown")
                {
                    lock (gate)
                    {
                        StopWinwsLocked();
                    }
                    return "ok";
                }

                return "err unknown command";
            }
            catch (Exception e)
            {
                Log("command failed: " + e.Message);
                return "err " + e.Message.Replace("\r", " ").Replace("\n", " ");
            }
        }

        private static bool ClientIsPipeOwner(NamedPipeServerStream pipe, int expectedPid)
        {
            uint clientPid;
            return Native.GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out clientPid)
                && clientPid == (uint)expectedPid;
        }

        private bool IsWinwsRunning()
        {
            if (winws == null) return false;
            try
            {
                if (winws.HasExited)
                {
                    winws.Dispose();
                    winws = null;
                    return false;
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        private void StartWinwsLocked()
        {
            string bin = Path.Combine(baseDir, "bin");
            string exe = Path.Combine(bin, "winws.exe");
            if (!File.Exists(exe)) throw new Exception("Не найден " + exe);

            // winws запускается от SYSTEM: перед каждым запуском убеждаемся, что
            // каталог установки не стал доступен на запись посторонним.
            string unsafeReason;
            string installDir = Guard.FindInstallDir(baseDir);
            installDirSafe = Guard.IsInstallDirSafe(installDir, out unsafeReason);
            if (!installDirSafe)
            {
                Log("refuse to start winws, install dir unsafe: " + unsafeReason);
                throw new Exception(
                    "Каталог установки Undertow доступен на запись обычному пользователю, "
                    + "поэтому запуск обхода DPI заблокирован. Переустанови Undertow.");
            }

            string hosts = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                "Undertow",
                "hosts.txt");
            Directory.CreateDirectory(Path.GetDirectoryName(hosts));
            File.WriteAllText(hosts, Hosts, new UTF8Encoding(false));

            string quic = Path.Combine(bin, "quic_initial_www_google_com.bin");
            string tls = Path.Combine(bin, "tls_clienthello_www_google_com.bin");
            if (!File.Exists(quic)) throw new Exception("Не найден QUIC-паттерн");
            if (!File.Exists(tls)) throw new Exception("Не найден TLS-паттерн");

            string args =
                "--wf-tcp=443 --wf-udp=443 " +
                "--filter-udp=443 --hostlist=" + Quote(hosts) +
                " --dpi-desync=fake --dpi-desync-repeats=6 --dpi-desync-fake-quic=" + Quote(quic) +
                " --new " +
                "--filter-tcp=443 --hostlist=" + Quote(hosts) +
                " --ip-id=zero --dpi-desync=multisplit --dpi-desync-split-seqovl=681 --dpi-desync-split-pos=1" +
                " --dpi-desync-split-seqovl-pattern=" + Quote(tls);

            ProcessStartInfo info = new ProcessStartInfo(exe, args);
            info.WorkingDirectory = bin;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.WindowStyle = ProcessWindowStyle.Hidden;

            Process p = Process.Start(info);
            Thread.Sleep(800);
            if (p.HasExited)
            {
                int code = p.ExitCode;
                p.Dispose();
                throw new Exception("winws завершился с кодом " + code);
            }
            winws = p;
            Log("winws started pid=" + p.Id + " app=" + appPid);
        }

        private void StopWinwsLocked()
        {
            appPid = 0;
            if (winws == null) return;
            try
            {
                if (!winws.HasExited) winws.Kill();
                winws.WaitForExit(5000);
            }
            catch (Exception e)
            {
                Log("stop winws: " + e.Message);
            }
            finally
            {
                try { winws.Dispose(); } catch { }
                winws = null;
            }
            Log("winws stopped");
        }

        private void StopWinws()
        {
            lock (gate)
            {
                StopWinwsLocked();
            }
        }

        private static string Quote(string value)
        {
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }
    }

    internal static class Program
    {
        private static string BaseDir
        {
            get { return AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\'); }
        }

        private static void Main(string[] args)
        {
            if (args.Length > 0 && args[0] == "--install")
            {
                string dir = args.Length > 1 ? Path.GetFullPath(args[1]) : BaseDir;
                Install(dir);
                return;
            }
            if (args.Length > 0 && args[0] == "--uninstall")
            {
                Uninstall();
                return;
            }
            if (args.Length > 0 && args[0] == "--service")
            {
                string dir = args.Length > 1 ? Path.GetFullPath(args[1]) : BaseDir;
                ServiceBase.Run(new DpiService(dir));
                return;
            }

            Console.WriteLine("UndertowDpiService.exe --install <zapret dir> | --uninstall | --service <dir>");
        }

        private static void Install(string baseDir)
        {
            string exe = Path.Combine(baseDir, "UndertowDpiService.exe");
            if (!File.Exists(exe))
            {
                Fail("Не найден " + exe);
            }

            // Каталог установки выбирает пользователь (может быть и `D:\Undertow`).
            // Служба от SYSTEM будет запускать оттуда winws.exe, поэтому до создания
            // службы каталог закрываем от записи обычным пользователям. Не вышло —
            // отказываемся ставить: «обход без защиты каталога» — это дыра.
            string installDir = Guard.FindInstallDir(baseDir);
            if (installDir == null)
            {
                Fail("Не удалось определить каталог установки (нет undertow.exe рядом с " + baseDir + ")");
            }
            string lockError;
            if (!Guard.LockInstallDir(installDir, out lockError))
            {
                Fail("Не удалось защитить каталог установки " + installDir + ": " + lockError);
            }
            DpiService.Log("install dir locked: " + installDir);

            // Запоминаем, какому пользователю разрешён канал службы. Установщик
            // запущен от его имени с повышением прав, поэтому текущий SID —
            // именно тот, кому нужно дать доступ.
            try
            {
                WindowsIdentity identity = WindowsIdentity.GetCurrent();
                using (RegistryKey key = Registry.LocalMachine.CreateSubKey(@"SOFTWARE\Undertow"))
                {
                    if (key != null && identity.User != null)
                    {
                        key.SetValue("AllowedSid", identity.User.Value, RegistryValueKind.String);
                    }
                }
            }
            catch (Exception e)
            {
                DpiService.Log("не удалось сохранить AllowedSid: " + e.Message);
            }

            IntPtr manager = Native.OpenSCManager(null, null, Native.SC_MANAGER_ALL_ACCESS);
            if (manager == IntPtr.Zero) FailLast("OpenSCManager");

            try
            {
                IntPtr old = Native.OpenService(
                    manager,
                    "UndertowDpi",
                    Native.SERVICE_ALL_ACCESS | Native.DELETE);
                if (old != IntPtr.Zero)
                {
                    Native.SERVICE_STATUS status = new Native.SERVICE_STATUS();
                    Native.ControlService(old, Native.SERVICE_CONTROL_STOP, ref status);
                    Native.DeleteService(old);
                    Native.CloseServiceHandle(old);
                    Thread.Sleep(500);
                }

                string binary = "\"" + exe + "\" --service \"" + baseDir + "\"";
                IntPtr service = Native.CreateService(
                    manager,
                    "UndertowDpi",
                    "Undertow DPI Helper",
                    Native.SERVICE_ALL_ACCESS,
                    Native.SERVICE_WIN32_OWN_PROCESS,
                    Native.SERVICE_AUTO_START,
                    Native.SERVICE_ERROR_NORMAL,
                    binary,
                    null,
                    IntPtr.Zero,
                    null,
                    null,
                    null);
                if (service == IntPtr.Zero) FailLast("CreateService");

                bool started = Native.StartService(service, 0, null);
                if (!started)
                {
                    int code = Marshal.GetLastWin32Error();
                    Native.CloseServiceHandle(service);
                    // 1056 = служба уже запущена, это не ошибка
                    if (code != 1056) Fail("StartService: " + new Win32Exception(code).Message);
                }
                else
                {
                    Native.CloseServiceHandle(service);
                }
                DpiService.Log("installed from " + baseDir);
                Console.WriteLine("UndertowDpi installed");
            }
            finally
            {
                Native.CloseServiceHandle(manager);
            }
        }

        private static void Uninstall()
        {
            IntPtr manager = Native.OpenSCManager(null, null, Native.SC_MANAGER_ALL_ACCESS);
            if (manager == IntPtr.Zero) FailLast("OpenSCManager");
            try
            {
                IntPtr service = Native.OpenService(
                    manager,
                    "UndertowDpi",
                    Native.SERVICE_ALL_ACCESS | Native.DELETE);
                if (service == IntPtr.Zero)
                {
                    int code = Marshal.GetLastWin32Error();
                    if (code == 1060) return; // службы уже нет
                    Fail("OpenService: " + new Win32Exception(code).Message);
                }
                Native.SERVICE_STATUS status = new Native.SERVICE_STATUS();
                Native.ControlService(service, Native.SERVICE_CONTROL_STOP, ref status);
                if (!Native.DeleteService(service))
                {
                    FailLast("DeleteService");
                }
                Native.CloseServiceHandle(service);
                DpiService.Log("uninstalled");
                Console.WriteLine("UndertowDpi removed");
            }
            finally
            {
                Native.CloseServiceHandle(manager);
            }
        }

        private static void Fail(string message)
        {
            Console.Error.WriteLine(message);
            Environment.Exit(1);
        }

        private static void FailLast(string operation)
        {
            int code = Marshal.GetLastWin32Error();
            Fail(operation + ": " + new Win32Exception(code).Message);
        }
    }
}
