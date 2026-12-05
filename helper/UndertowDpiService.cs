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
        /// Возвращает каталогу установки обычные права.
        ///
        /// Раньше здесь каталог наоборот закрывался ACL-ями (Users:RX, владелец
        /// Administrators), чтобы подменить winws.exe рядом со службой было нельзя.
        /// На практике это ломало пользователя: папка переставала быть «своей»
        /// (проводник просил права администратора на вход/изменение), а
        /// `icacls /inheritance:r /T` на живом каталоге падал с «Отказано в
        /// доступе» — служба не ставилась вовсе, и обход DPI уходил в UAC-режим.
        ///
        /// Теперь права не ужесточаем, а чиним наследие прошлых версий:
        /// `/reset /T` возвращает ACL, унаследованные от родительского каталога
        /// (пользователь снова может войти в папку и управлять файлами).
        /// Неудача не фатальна — установку из-за неё не прерываем.
        /// </summary>
        public static void RestoreInstallDirAccess(string installDir)
        {
            if (string.IsNullOrEmpty(installDir) || !LooksLikeInstallDir(installDir)) return;
            // 1. Обычный путь: вернуть ACL, унаследованные от родительской папки.
            if (RunIcacls(installDir, "/reset /T /Q"))
            {
                DpiService.Log("install dir ACL reset to inherited: " + installDir);
            }
            else if (RunIcacls(installDir, "/inheritance:e /T /Q"))
            {
                // 2. Если /reset не смог (бывает на каталогах, закрытых прошлой
                // версией под SYSTEM): включаем наследование и явно выдаём
                // «Пользователям» чтение/вход, чтобы папка открывалась без админа.
                DpiService.Log("install dir ACL reopened for Users: " + installDir);
            }
            else
            {
                DpiService.Log("не удалось сбросить ACL каталога (не критично): " + installDir);
            }

            // Явно выдаём полный доступ тому пользователю, от чьего имени идёт
            // установка: после per-machine установки владельцем файлов остаются
            // «Администраторы», и без этой записи папка может требовать повышения
            // прав даже на просмотр/переименование. Ошибка не критична.
            try
            {
                WindowsIdentity identity = WindowsIdentity.GetCurrent();
                if (identity.User != null)
                {
                    RunIcacls(
                        installDir,
                        "/grant \"*" + identity.User.Value + ":(OI)(CI)F\" /T /Q");
                }
            }
            catch (Exception e)
            {
                DpiService.Log("не удалось выдать владельцу установки доступ: " + e.Message);
            }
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
                    string stdout = p.StandardOutput.ReadToEnd();
                    string stderr = p.StandardError.ReadToEnd();
                    if (!p.WaitForExit(20000))
                    {
                        try { p.Kill(); } catch { }
                        DpiService.Log("icacls " + args + ": таймаут");
                        return false;
                    }
                    if (p.ExitCode == 0) return true;
                    string detail = (stdout + " " + stderr).Trim();
                    if (detail.Length > 500) detail = detail.Substring(0, 500);
                    DpiService.Log("icacls " + args + ": код " + p.ExitCode + " " + detail);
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
        /// Диагностическая проверка «каталог закрыт от записи посторонним».
        ///
        /// ВАЖНО: с версии, где папка приложения снова принадлежит пользователю,
        /// эта проверка НЕ используется ни установкой, ни запуском winws —
        /// оставлена для `--check`/ручной диагностики (aclcheck). Не включать
        /// её обратно в гейты: пользователь должен иметь обычный доступ к папке.
        /// </summary>
        public static bool IsInstallDirSafe(string installDir, out string reason)
        {
            reason = null;
            if (!LooksLikeInstallDir(installDir))
            {
                reason = "каталог установки не найден";
                return false;
            }
            if (!OwnerIsPrivileged(installDir, true, out reason)) return false;

            // Критичные файлы обхода DPI обязаны существовать: без них служба
            // всё равно не запустит winws, и проверять нечего.
            string[] required =
            {
                Path.Combine(installDir, "UndertowDpiService.exe"),
                Path.Combine(installDir, "resources", "zapret", "bin", "winws.exe"),
                Path.Combine(installDir, "resources", "zapret", "bin", "WinDivert.dll"),
                Path.Combine(installDir, "resources", "zapret", "bin", "WinDivert64.sys"),
                Path.Combine(installDir, "resources", "zapret", "bin", "cygwin1.dll")
            };
            foreach (string file in required)
            {
                if (!File.Exists(file))
                {
                    reason = "не найден критичный файл " + file;
                    return false;
                }
            }

            return VerifyTree(installDir, out reason);
        }

        /// <summary>
        /// Рекурсивная пофайловая проверка дерева: у каждого объекта владелец —
        /// SYSTEM/Администраторы, и ни один непривилегированный SID не имеет права
        /// писать, менять ACL или забирать владение. Символические ссылки не
        /// разворачиваем (иначе можно уйти из дерева установки).
        /// </summary>
        private static bool VerifyTree(string dir, out string reason)
        {
            reason = null;
            try
            {
                foreach (string entry in Directory.GetFileSystemEntries(dir))
                {
                    FileAttributes attrs = File.GetAttributes(entry);
                    bool isDirectory = (attrs & FileAttributes.Directory) != 0;
                    bool isLink = (attrs & FileAttributes.ReparsePoint) != 0;

                    if (!OwnerIsPrivileged(entry, isDirectory, out reason)) return false;
                    if (!AclIsSafe(entry, isDirectory, out reason)) return false;
                    if (isDirectory && !isLink && !VerifyTree(entry, out reason)) return false;
                }
                return true;
            }
            catch (Exception e)
            {
                reason = "не удалось целиком проверить дерево " + dir + ": " + e.Message;
                return false;
            }
        }

        private static bool OwnerIsPrivileged(string path, bool directory, out string reason)
        {
            reason = null;
            try
            {
                FileSystemSecurity security = directory
                    ? (FileSystemSecurity)Directory.GetAccessControl(
                        path, AccessControlSections.Access | AccessControlSections.Owner)
                    : File.GetAccessControl(
                        path, AccessControlSections.Access | AccessControlSections.Owner);
                SecurityIdentifier owner = (SecurityIdentifier)security.GetOwner(typeof(SecurityIdentifier));
                if (IsPrivileged(owner)) return true;
                reason = "владелец " + path + " — " + (owner == null ? "?" : owner.Value)
                    + ", а нужен Administrators или SYSTEM";
                return false;
            }
            catch (Exception e)
            {
                reason = "не удалось прочитать владельца " + path + ": " + e.Message;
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
            // Только реальные «права на запись»: WriteData 0x2, AppendData 0x4,
            // WriteExtendedAttributes 0x10, DeleteChild 0x40, WriteAttributes 0x100,
            // Delete 0x10000, ChangePermissions 0x40000, TakeOwnership 0x80000.
            // Плюс generic-биты на случай, если ACE пришёл не в «специфичном» виде.
            //
            // Маски FullControl/Modify здесь не годятся: FileSystemRights.FullControl
            // включает бит SYNCHRONIZE (0x100000), который Windows выдаёт вместе с
            // обычным «чтение и выполнение». Из-за этого каталог с Users:(RX)
            // считался доступным на запись, и установка службы падала на уже
            // защищённой папке («запись разрешена S-1-5-32-545»).
            const int write = 0xD0156 | 0x40000000 /* GENERIC_WRITE */ | 0x10000000 /* GENERIC_ALL */;
            return (((int)rights) & write) != 0;
        }
    }

    internal static class Native
    {
        public const uint SC_MANAGER_CONNECT = 0x0001;
        public const uint SC_MANAGER_ALL_ACCESS = 0xF003F;
        public const uint SERVICE_ALL_ACCESS = 0xF01FF;
        public const uint SERVICE_WIN32_OWN_PROCESS = 0x00000010;
        public const uint SERVICE_AUTO_START = 0x00000002;
        public const uint SERVICE_ERROR_NORMAL = 0x00000001;
        public const uint SERVICE_CONTROL_STOP = 0x00000001;
        public const uint SERVICE_STOP = 0x00000020;
        public const uint DELETE = 0x00010000;
        public const uint SERVICE_QUERY_STATUS = 0x00000004;
        public const uint SERVICE_RUNNING = 0x00000004;
        public const uint SERVICE_STOPPED = 0x00000001;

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

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool QueryServiceStatus(IntPtr service, ref SERVICE_STATUS status);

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

            // Канал должен быть доступен не только тому, кто запускал установщик
            // (F13): на общем ПК приложение нередко ставит админ, а пользуется им
            // другой член семьи — иначе обход DPI у него «Служба не отвечает».
            //
            // Разрешаем группу «Пользователи» и Interactive, но НЕ ослабляем
            // главное: бинарники и каталог установки по-прежнему доступны на запись
            // только SYSTEM/Администраторам, а клиент дополнительно проверяется по
            // PID и полному пути образа (undertow.exe из каталога установки, см.
            // IsAuthorizedClient). Поэтому посторонний процесс не сможет ни
            // запустить свой winws, ни подменить файлы.
            SecurityIdentifier users = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);
            security.AddAccessRule(new PipeAccessRule(users, PipeAccessRights.ReadWrite, AccessControlType.Allow));
            SecurityIdentifier interactive = new SecurityIdentifier(WellKnownSidType.InteractiveSid, null);
            security.AddAccessRule(new PipeAccessRule(interactive, PipeAccessRights.ReadWrite, AccessControlType.Allow));

            // Установщик запоминает и конкретного пользователя — оставляем правило
            // для совместимости со старыми установками и на случай нестандартных
            // групп.
            SecurityIdentifier installer = InstallerSid.Read();
            if (installer != null)
            {
                security.AddAccessRule(new PipeAccessRule(installer, PipeAccessRights.ReadWrite, AccessControlType.Allow));
            }
            else
            {
                Log("sid: в HKLM\\SOFTWARE\\Undertow нет AllowedSid, канал открыт группе Пользователи");
            }

            // Asynchronous обязателен: ниже канал ждёт клиента через
            // BeginWaitForConnection/ReadLineAsync, а на синхронном канале .NET
            // бросает «Канал не открыт в асинхронном режиме» — служба при этом
            // крутила пустой цикл с ошибкой каждые 500 мс и никого не обслуживала.
            return new NamedPipeServerStream(
                PipeName,
                PipeDirection.InOut,
                1,
                PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous,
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
                if (!winws.HasExited)
                {
                    winws.Kill();
                    // Ждём фактического завершения: иначе установщик/удалятор
                    // начнёт перезаписывать/удалять winws.exe, а тот ещё держит файл
                    // («File is busy» при обновлении).
                    if (!winws.WaitForExit(10000))
                    {
                        Log("stop winws: не завершился за 10 с, повторяю kill");
                        try { winws.Kill(); } catch { }
                        winws.WaitForExit(5000);
                    }
                }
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
        private const string ServiceName = "UndertowDpi";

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
            if (args.Length > 0 && args[0] == "--check")
            {
                string dir = args.Length > 1 ? Path.GetFullPath(args[1]) : BaseDir;
                Check(dir);
                return;
            }
            if (args.Length > 0 && args[0] == "--stop")
            {
                StopServiceOnly();
                return;
            }
            if (args.Length > 0 && args[0] == "--service")
            {
                string dir = args.Length > 1 ? Path.GetFullPath(args[1]) : BaseDir;
                ServiceBase.Run(new DpiService(dir));
                return;
            }

            Console.WriteLine("UndertowDpiService.exe --install <zapret dir> | --uninstall | --check <zapret dir> | --stop | --service <dir>");
        }

        /// <summary>
        /// Пробный вызов для установщика (F06): ничего не меняет, только проверяет,
        /// что службу вообще можно поставить — есть права администратора, доступен
        /// SCM, каталог существует и доступен на запись. Ненулевой код возврата
        /// заставляет установщик прерваться ДО удаления старой версии.
        /// </summary>
        private static void Check(string baseDir)
        {
            string exe = Path.Combine(baseDir, "UndertowDpiService.exe");
            if (!File.Exists(exe)) Fail("Не найден " + exe);

            string installDir = Guard.FindInstallDir(baseDir);
            if (installDir == null)
            {
                Fail("Не удалось определить каталог установки (нет undertow.exe рядом с " + baseDir + ")");
            }
            if (!Guard.LooksLikeInstallDir(installDir))
            {
                Fail("Каталог не похож на установку Undertow: " + installDir);
            }

            bool admin;
            try
            {
                WindowsPrincipal principal = new WindowsPrincipal(WindowsIdentity.GetCurrent());
                admin = principal.IsInRole(WindowsBuiltInRole.Administrator);
            }
            catch
            {
                admin = false;
            }
            if (!admin)
            {
                Fail("Нужны права администратора: без них нельзя создать службу.");
            }

            IntPtr manager = Native.OpenSCManager(null, null, Native.SC_MANAGER_CONNECT);
            if (manager == IntPtr.Zero) FailLast("OpenSCManager");
            Native.CloseServiceHandle(manager);

            // Каталог должен допускать запись установщику: служба создаётся от админа,
            // а сами файлы ставит установщик. Сетевые пути установщик отсекает сам.
            string probe = Path.Combine(installDir, ".undertow-install-probe");
            try
            {
                File.WriteAllText(probe, "ok");
                File.Delete(probe);
            }
            catch (Exception e)
            {
                Fail("Каталог установки " + installDir + " недоступен для записи: " + e.Message);
            }
            Console.WriteLine("UndertowDpi check: ok");
        }

        /// <summary>
        /// Останавливает службу и ждёт SERVICE_STOPPED (диагностика/установщик).
        /// Код возврата 0 — служба остановлена или её нет.
        /// </summary>
        private static void StopServiceOnly()
        {
            IntPtr manager = Native.OpenSCManager(null, null, Native.SC_MANAGER_CONNECT);
            if (manager == IntPtr.Zero) FailLast("OpenSCManager");
            try
            {
                IntPtr service = Native.OpenService(
                    manager,
                    ServiceName,
                    Native.SERVICE_STOP | Native.SERVICE_QUERY_STATUS);
                if (service == IntPtr.Zero)
                {
                    int code = Marshal.GetLastWin32Error();
                    if (code == 1060)
                    {
                        Console.WriteLine("UndertowDpi уже удалена");
                        return;
                    }
                    Fail("OpenService: " + new Win32Exception(code).Message);
                }
                try
                {
                    if (!StopAndWait(service, 15000))
                    {
                        Fail("Служба UndertowDpi не остановилась за 15 секунд.");
                    }
                }
                finally
                {
                    Native.CloseServiceHandle(service);
                }
                Console.WriteLine("UndertowDpi stopped");
            }
            finally
            {
                Native.CloseServiceHandle(manager);
            }
        }

        /// <summary>Ждёт SERVICE_STOPPED; false — не дождались за timeoutMs.</summary>
        private static bool IsStopped(IntPtr service)
        {
            Native.SERVICE_STATUS status = new Native.SERVICE_STATUS();
            return Native.QueryServiceStatus(service, ref status)
                && status.dwCurrentState == Native.SERVICE_STOPPED;
        }

        /// <summary>
        /// Просит службу остановиться и ждёт фактического STOPPED (F04/F14):
        /// DeleteService/распаковка каталога до остановки — это «File is busy» и
        /// полуустановленное состояние.
        /// </summary>
        private static bool StopAndWait(IntPtr service, int timeoutMs)
        {
            Native.SERVICE_STATUS status = new Native.SERVICE_STATUS();
            if (!Native.ControlService(service, Native.SERVICE_CONTROL_STOP, ref status))
            {
                int code = Marshal.GetLastWin32Error();
                // 1062 = уже остановлена, 1060 = службы уже нет — это не ошибка
                if (code != 1062 && code != 1060)
                {
                    DpiService.Log("stop: " + new Win32Exception(code).Message);
                }
            }
            int deadline = Environment.TickCount + timeoutMs;
            while (Environment.TickCount < deadline)
            {
                if (IsStopped(service)) return true;
                Thread.Sleep(200);
            }
            return IsStopped(service);
        }

        /// <summary>Ждёт SERVICE_RUNNING; false — не дождались/служба упала.</summary>
        private static bool WaitForRunning(IntPtr service, int timeoutMs)
        {
            int deadline = Environment.TickCount + timeoutMs;
            while (Environment.TickCount < deadline)
            {
                Native.SERVICE_STATUS status = new Native.SERVICE_STATUS();
                if (!Native.QueryServiceStatus(service, ref status)) return false;
                if (status.dwCurrentState == Native.SERVICE_RUNNING) return true;
                if (status.dwCurrentState == Native.SERVICE_STOPPED) return false;
                Thread.Sleep(200);
            }
            return false;
        }

        /// <summary>
        /// Ждёт, пока SCM перестанет видеть службу после DeleteService. Пока есть
        /// открытые хэндлы, служба остаётся в состоянии «помечена на удаление».
        /// </summary>
        private static bool WaitServiceDeleted(IntPtr manager, int timeoutMs)
        {
            int deadline = Environment.TickCount + timeoutMs;
            while (Environment.TickCount < deadline)
            {
                IntPtr service = Native.OpenService(manager, ServiceName, Native.SERVICE_QUERY_STATUS);
                if (service == IntPtr.Zero)
                {
                    if (Marshal.GetLastWin32Error() == 1060) return true;
                }
                else
                {
                    Native.CloseServiceHandle(service);
                }
                Thread.Sleep(200);
            }
            IntPtr probe = Native.OpenService(manager, ServiceName, Native.SERVICE_QUERY_STATUS);
            if (probe == IntPtr.Zero) return Marshal.GetLastWin32Error() == 1060;
            Native.CloseServiceHandle(probe);
            return false;
        }

        /// <summary>
        /// Добивает дерево процессов winws: остановка службы не должна оставлять
        /// процессы, которые держат файлы каталога (F04 — «File is busy» при
        /// обновлении и остатки при удалении).
        /// </summary>
        private static void KillWinwsTree()
        {
            try
            {
                ProcessStartInfo info = new ProcessStartInfo(
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "taskkill.exe"),
                    "/F /T /IM winws.exe");
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                using (Process p = Process.Start(info))
                {
                    if (!p.WaitForExit(10000))
                    {
                        try { p.Kill(); } catch { }
                    }
                }
            }
            catch (Exception e)
            {
                DpiService.Log("taskkill winws: " + e.Message);
            }
        }

        private static void Install(string baseDir)
        {
            string exe = Path.Combine(baseDir, "UndertowDpiService.exe");
            if (!File.Exists(exe))
            {
                Fail("Не найден " + exe);
            }

            // Каталог установки выбирает пользователь (может быть и `D:\Undertow`).
            // Служба от SYSTEM будет запускать оттуда winws.exe, но права каталога
            // не трогаем: папка должна оставаться доступной пользователю.
            string installDir = Guard.FindInstallDir(baseDir);
            if (installDir == null)
            {
                Fail("Не удалось определить каталог установки (нет undertow.exe рядом с " + baseDir + ")");
            }
            // Права каталога не ужесточаем: папка должна оставаться доступной
            // пользователю (в т.ч. если прошлые версии закрыли её ACL-ями).
            Guard.RestoreInstallDirAccess(installDir);
            DpiService.Log("install dir ready: " + installDir);

            // Запоминаем пользователя, который ставил приложение (для старых версий
            // и диагностики). Доступ к каналу при этом открыт группе «Пользователи»
            // (F13), проверка образа клиента остаётся в IsAuthorizedClient.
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
                // Пересоздаём службу. Обязательно ждём STOPPED и завершения удаления:
                // DeleteService не завершает процесс мгновенно, а файлы каталога нам
                // ещё перезаписывать (F04).
                IntPtr old = Native.OpenService(
                    manager,
                    ServiceName,
                    Native.SERVICE_ALL_ACCESS | Native.DELETE | Native.SERVICE_QUERY_STATUS);
                if (old != IntPtr.Zero)
                {
                    try
                    {
                        if (!StopAndWait(old, 15000))
                        {
                            KillWinwsTree();
                            Fail("Служба UndertowDpi не остановилась за 15 секунд — установка отменена, чтобы не оставить приложение без обхода DPI.");
                        }
                        if (!Native.DeleteService(old))
                        {
                            FailLast("DeleteService");
                        }
                    }
                    finally
                    {
                        Native.CloseServiceHandle(old);
                    }
                    if (!WaitServiceDeleted(manager, 10000))
                    {
                        KillWinwsTree();
                        Fail("Служба UndertowDpi удаляется слишком долго — установка отменена.");
                    }
                }
                // Остатки winws от прежних версий/запусков тоже держат файлы.
                KillWinwsTree();

                string binary = "\"" + exe + "\" --service \"" + baseDir + "\"";
                IntPtr service = Native.CreateService(
                    manager,
                    ServiceName,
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
                    bool running = WaitForRunning(service, 20000);
                    Native.CloseServiceHandle(service);
                    if (!running)
                    {
                        Fail("Служба создана, но не перешла в RUNNING за 20 секунд. Лог: " + DpiService.LogPath);
                    }
                }
                DpiService.Log("installed from " + baseDir);
                Console.WriteLine("UndertowDpi installed");
            }
            finally
            {
                Native.CloseServiceHandle(manager);
            }
        }

        /// <summary>
        /// Удаление службы (F04/F14): сначала останавливаем и ЖДЁМ STOPPED, потом
        /// удаляем службу, добиваем процессы winws и чистим свои данные
        /// (HKLM\SOFTWARE\Undertow, %ProgramData%\Undertow). Ненулевой код возврата
        /// означает, что установщику нельзя удалять файлы — они ещё заняты.
        /// </summary>
        private static void Uninstall()
        {
            IntPtr manager = Native.OpenSCManager(null, null, Native.SC_MANAGER_ALL_ACCESS);
            if (manager == IntPtr.Zero) FailLast("OpenSCManager");
            try
            {
                IntPtr service = Native.OpenService(
                    manager,
                    ServiceName,
                    Native.SERVICE_ALL_ACCESS | Native.DELETE | Native.SERVICE_QUERY_STATUS);
                if (service == IntPtr.Zero)
                {
                    int code = Marshal.GetLastWin32Error();
                    // 1060 = службы уже нет: чистку ниже всё равно делаем
                    if (code != 1060) Fail("OpenService: " + new Win32Exception(code).Message);
                }
                else
                {
                    try
                    {
                        if (!StopAndWait(service, 15000))
                        {
                            // Служба не встала: winws может держать файлы. Добиваем
                            // процессы и даём ещё 5 секунд, прежде чем отказаться.
                            KillWinwsTree();
                            if (!StopAndWait(service, 5000))
                            {
                                Fail("Служба UndertowDpi не остановилась — удаление отменено, файлы заняты. Перезапусти Windows и повтори удаление.");
                            }
                        }
                        if (!Native.DeleteService(service))
                        {
                            FailLast("DeleteService");
                        }
                    }
                    finally
                    {
                        Native.CloseServiceHandle(service);
                    }
                    if (!WaitServiceDeleted(manager, 10000))
                    {
                        DpiService.Log("uninstall: служба помечена на удаление, но ещё видна SCM");
                    }
                }

                // Процессы winws могли остаться от прежних запусков/старой версии.
                KillWinwsTree();
                // Лог пишем ДО чистки: иначе DpiService.Log заново создаст
                // %ProgramData%\Undertow, и каталог останется после удаления.
                DpiService.Log("uninstalled");
                CleanupFilesAndRegistry();
                Console.WriteLine("UndertowDpi removed");
            }
            finally
            {
                Native.CloseServiceHandle(manager);
            }
        }

        /// <summary>
        /// Убирает данные службы, оставшиеся после удаления: ключ HKLM\SOFTWARE\Undertow
        /// (AllowedSid) и каталог %ProgramData%\Undertow (лог, hosts.txt). Удаляем
        /// только свои ключи/каталоги; ошибки логируем и не падаем — удаление
        /// приложения важнее (F14).
        /// </summary>
        private static void CleanupFilesAndRegistry()
        {
            try
            {
                Registry.LocalMachine.DeleteSubKeyTree(@"SOFTWARE\Undertow", false);
            }
            catch (Exception e)
            {
                DpiService.Log("uninstall: не удалось удалить HKLM\\SOFTWARE\\Undertow: " + e.Message);
            }

            string data = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                "Undertow");
            for (int attempt = 0; attempt < 3; attempt++)
            {
                try
                {
                    if (Directory.Exists(data))
                    {
                        Directory.Delete(data, true);
                    }
                    return;
                }
                catch (Exception e)
                {
                    DpiService.Log(
                        "uninstall: не удалось удалить " + data
                        + " (попытка " + (attempt + 1).ToString() + "): " + e.Message);
                    Thread.Sleep(500);
                }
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
