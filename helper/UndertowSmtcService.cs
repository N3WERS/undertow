// UndertowSmtcService — публикует текущий трек Undertow в системный оверлей
// Windows (System Media Transport Controls). Нужен потому, что Electron не
// выводит navigator.mediaSession в SMTC, а Wallpaper Engine (и медиа-оверлей)
// читают именно его.
//
// Как устроено:
//   * helper — отдельный процесс, чтобы не тащить WinRT-интероп в Electron;
//   * создаёт невидимое окно (SMTC для desktop-приложений выдаётся только на
//     HWND через ISystemMediaTransportControlsInterop::GetForWindow);
//   * слушает 127.0.0.1:<port> и принимает POST /state от main-процесса;
//   * кнопки play/pause/next/prev в оверлее превращает в мультимедийные клавиши,
//     которые Undertow и так перехватывает через globalShortcut.
//
// Безопасность (F16):
//   * токен НЕ аргумент командной строки (его видят другие процессы), а переменная
//     окружения UNDERTOW_SMTC_TOKEN, унаследованная от main-процесса; без токена
//     helper не стартует;
//   * слушаем только петлевой адрес, принимаем только GET /ping и POST /state,
//     проверяем размер тела и сравниваем токен без раннего выхода;
//   * процесс запускается от имени текущего пользователя, а сам токен знает только
//     его окружение — чужие учётки не могут ни прочитать токен, ни подделать трек.
//
// Сборка: scripts/build-helper.ps1 (csc.exe из .NET Framework 4.x).

using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Windows.Foundation;
using Windows.Media;
using Windows.Storage.Streams;

[assembly: AssemblyTitle("Undertow")]
[assembly: AssemblyProduct("Undertow")]
[assembly: AssemblyDescription("Undertow SMTC helper")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace UndertowSmtc
{
    internal static class Program
    {
        private const string Aumid = "ai.n3wers.undertow";
        private const string TokenHeader = "x-undertow-token";
        // Имя переменной окружения, откуда берём токен (F16). Аргументом командной
        // строки токен не передаём: список процессов с командной строкой доступен
        // другим пользователям.
        private const string TokenEnv = "UNDERTOW_SMTC_TOKEN";
        // Больше этого тело запроса не бывает: защита от раздувания памяти.
        private const int MaxBodyBytes = 64 * 1024;
        private const int MaxHeaderLineChars = 4096;

        private static int port;
        private static string token = "";
        private static string logPath;
        private static int parentPid;
        private static Smtc smtc;
        private static Form window;
        private static volatile bool stopping;

        [STAThread]
        private static void Main(string[] args)
        {
            try
            {
                ParseArgs(args);
                token = ReadToken();
                SetCurrentProcessExplicitAppUserModelID(Aumid);
                CreateWindow();
                smtc = Smtc.Create(window.Handle);
                StartListener();
                WatchParent();
                Application.Run(window);
            }
            catch (Exception ex)
            {
                Log("fatal: " + ex.GetType().Name + ": " + ex.Message);
                Environment.Exit(1);
            }
        }

        private static void ParseArgs(string[] args)
        {
            for (int i = 0; i < args.Length - 1; i++)
            {
                string key = args[i];
                string value = args[i + 1];
                if (key == "--port") int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out port);
                else if (key == "--log") logPath = value;
                else if (key == "--parent-pid") int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out parentPid);
            }
            if (port <= 0) throw new ArgumentException("--port is required");
        }

        /// <summary>
        /// Токен приходит только через переменную окружения UNDERTOW_SMTC_TOKEN.
        /// Нет токена — не стартуем: без него localhost-канал смог бы наполнять
        /// системный оверлей любой локальный процесс.
        /// </summary>
        private static string ReadToken()
        {
            string value = Environment.GetEnvironmentVariable(TokenEnv);
            if (string.IsNullOrEmpty(value))
            {
                throw new InvalidOperationException(
                    "не задана переменная окружения " + TokenEnv + " — helper не запускается");
            }
            return value;
        }

        private static void CreateWindow()
        {
            // Окно нужно только как HWND для SMTC. Держим его за пределами
            // экрана и полностью прозрачным: пользователь его не видит и не
            // найдёт в панели задач.
            window = new Form();
            window.Text = "Undertow SMTC";
            window.ShowInTaskbar = false;
            window.FormBorderStyle = FormBorderStyle.None;
            window.StartPosition = FormStartPosition.Manual;
            window.Location = new System.Drawing.Point(-4000, -4000);
            window.Size = new System.Drawing.Size(1, 1);
            window.Opacity = 0;
            window.Show();
            window.Handle.ToString();
        }

        private static void WatchParent()
        {
            if (parentPid <= 0) return;
            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = 3000;
            timer.Tick += delegate
            {
                try
                {
                    Process.GetProcessById(parentPid);
                }
                catch
                {
                    // Electron закрылся — helper не должен пережить его.
                    stopping = true;
                    try { window.BeginInvoke(new Action(Application.Exit)); } catch { }
                }
            };
            timer.Start();
        }

        /* ------------------------------ HTTP ---------------------------------- */

        private static void StartListener()
        {
            TcpListener listener;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, port);
                listener.Start();
            }
            catch (Exception ex)
            {
                Log("bind failed: " + ex.Message);
                Environment.Exit(1);
                return;
            }
            Thread thread = new Thread(delegate ()
            {
                while (!stopping)
                {
                    TcpClient client;
                    try
                    {
                        client = listener.AcceptTcpClient();
                    }
                    catch
                    {
                        break;
                    }
                    ThreadPool.QueueUserWorkItem(delegate (object state) { Handle((TcpClient)state); }, client);
                }
            });
            thread.IsBackground = true;
            thread.Start();
        }

        private static void Handle(TcpClient client)
        {
            try
            {
                using (client)
                {
                    client.ReceiveTimeout = 5000;
                    client.SendTimeout = 5000;

                    // Слушаем только 127.0.0.1 (StartListener), но проверяем ещё раз:
                    // состояние SMTC должен менять только локальный main-процесс.
                    IPEndPoint remote = client.Client.RemoteEndPoint as IPEndPoint;
                    if (remote == null || !IPAddress.IsLoopback(remote.Address))
                    {
                        Log("request: отклонён не-локальный клиент " + (remote == null ? "?" : remote.ToString()));
                        return;
                    }

                    NetworkStream stream = client.GetStream();
                    StreamReader reader = new StreamReader(stream, Encoding.ASCII, false, 1024, true);

                    string request = reader.ReadLine();
                    if (string.IsNullOrEmpty(request)) return;
                    if (request.Length > MaxHeaderLineChars)
                    {
                        Reply(stream, "413 Payload Too Large", "no");
                        return;
                    }

                    int contentLength = 0;
                    string requestToken = null;
                    string line;
                    while (!string.IsNullOrEmpty(line = reader.ReadLine()))
                    {
                        if (line.Length > MaxHeaderLineChars) return;
                        int colon = line.IndexOf(':');
                        if (colon <= 0) continue;
                        string name = line.Substring(0, colon).Trim().ToLowerInvariant();
                        string value = line.Substring(colon + 1).Trim();
                        if (name == "content-length") int.TryParse(value, out contentLength);
                        else if (name == TokenHeader) requestToken = value;
                    }

                    string[] parts = request.Split(' ');
                    string method = parts.Length > 0 ? parts[0].ToUpperInvariant() : "";
                    string path = parts.Length > 1 ? parts[1].Split('?')[0] : "";

                    // Единственный метод без токена — проверка живости: GET /ping
                    // ничего не меняет и не отдаёт данных. Всё остальное — 403/405.
                    if (path == "/ping")
                    {
                        if (method != "GET")
                        {
                            Reply(stream, "405 Method Not Allowed", "no");
                            return;
                        }
                        Reply(stream, "200 OK", "undertow-smtc");
                        return;
                    }
                    if (path == "/audio-default")
                    {
                        if (method != "GET")
                        {
                            Reply(stream, "405 Method Not Allowed", "no");
                            return;
                        }
                        if (!TokenMatches(requestToken))
                        {
                            Reply(stream, "403 Forbidden", "no");
                            return;
                        }
                        Reply(stream, "200 OK", AudioEndpoint.DefaultRenderLine());
                        return;
                    }
                    if (path != "/state")
                    {
                        Reply(stream, "404 Not Found", "no");
                        return;
                    }
                    if (method != "POST")
                    {
                        Reply(stream, "405 Method Not Allowed", "no");
                        return;
                    }
                    if (!TokenMatches(requestToken))
                    {
                        Log("request: /state с неверным токеном");
                        Reply(stream, "403 Forbidden", "no");
                        return;
                    }
                    if (contentLength < 0 || contentLength > MaxBodyBytes)
                    {
                        Reply(stream, "413 Payload Too Large", "no");
                        return;
                    }

                    string body = contentLength > 0 ? ReadBody(reader, contentLength) : "";
                    Apply(ParseFields(body));
                    Reply(stream, "200 OK", "ok");
                }
            }
            catch (Exception ex)
            {
                Log("request failed: " + ex.Message);
            }
        }

        /// <summary>
        /// Сравнение токена без раннего выхода: длина и первый несовпавший символ
        /// не должны утекать по времени ответа.
        /// </summary>
        private static bool TokenMatches(string supplied)
        {
            if (string.IsNullOrEmpty(token) || supplied == null) return false;
            int diff = token.Length ^ supplied.Length;
            int n = Math.Min(token.Length, supplied.Length);
            for (int i = 0; i < n; i++) diff |= token[i] ^ supplied[i];
            return diff == 0;
        }

        private static string ReadBody(StreamReader reader, int length)
        {
            char[] buffer = new char[length];
            int read = 0;
            while (read < length)
            {
                int n = reader.Read(buffer, read, length - read);
                if (n <= 0) break;
                read += n;
            }
            return new string(buffer, 0, read);
        }

        private static void Reply(NetworkStream stream, string status, string body)
        {
            byte[] payload = Encoding.UTF8.GetBytes(body);
            string head = "HTTP/1.1 " + status + "\r\n" +
                          "Content-Type: text/plain; charset=utf-8\r\n" +
                          "Content-Length: " + payload.Length.ToString(CultureInfo.InvariantCulture) + "\r\n" +
                          "Connection: close\r\n\r\n";
            byte[] headBytes = Encoding.ASCII.GetBytes(head);
            stream.Write(headBytes, 0, headBytes.Length);
            if (payload.Length > 0) stream.Write(payload, 0, payload.Length);
            stream.Flush();
        }

        private static System.Collections.Generic.Dictionary<string, string> ParseFields(string body)
        {
            System.Collections.Generic.Dictionary<string, string> fields =
                new System.Collections.Generic.Dictionary<string, string>(StringComparer.Ordinal);
            if (string.IsNullOrEmpty(body)) return fields;
            foreach (string pair in body.Split('&'))
            {
                if (pair.Length == 0) continue;
                int eq = pair.IndexOf('=');
                string rawKey = eq >= 0 ? pair.Substring(0, eq) : pair;
                string rawValue = eq >= 0 ? pair.Substring(eq + 1) : "";
                string key = Uri.UnescapeDataString(rawKey.Replace("+", " "));
                string value = Uri.UnescapeDataString(rawValue.Replace("+", " "));
                fields[key] = value;
            }
            return fields;
        }

        /* ------------------------------ SMTC ---------------------------------- */

        private static void Apply(System.Collections.Generic.Dictionary<string, string> fields)
        {
            string title = Field(fields, "title");
            string artist = Field(fields, "artist");
            string album = Field(fields, "album");
            string cover = Field(fields, "cover");
            bool playing = Field(fields, "playing") == "1";
            double position = Number(fields, "pos");
            double duration = Number(fields, "dur");

            if (window == null || window.IsDisposed) return;
            try
            {
                window.BeginInvoke(new Action(delegate
                {
                    try
                    {
                        smtc.Apply(title, artist, album, cover, playing, position, duration);
                    }
                    catch (Exception ex)
                    {
                        Log("apply failed: " + ex.Message);
                    }
                }));
            }
            catch
            {
                /* окно уже закрывается */
            }
        }

        private static string Field(System.Collections.Generic.Dictionary<string, string> fields, string name)
        {
            string value;
            return fields.TryGetValue(name, out value) ? value : "";
        }

        private static double Number(System.Collections.Generic.Dictionary<string, string> fields, string name)
        {
            double value;
            string raw = Field(fields, name);
            if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out value)) return value;
            return 0;
        }

        private static void Log(string message)
        {
            if (string.IsNullOrEmpty(logPath)) return;
            try
            {
                File.AppendAllText(logPath, DateTime.Now.ToString("o") + " " + message + Environment.NewLine);
            }
            catch
            {
                /* лог не критичен */
            }
        }

        /* --------------------------- Win32 interop ---------------------------- */

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        [DllImport("user32.dll")]
        private static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

        [ComImport]
        [Guid("ddb0472d-c911-4a1f-86d9-dc3d71a95f5a")]
        [InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
        private interface ISystemMediaTransportControlsInterop
        {
            [PreserveSig]
            int GetForWindow(IntPtr appWindow, ref Guid riid, [MarshalAs(UnmanagedType.IInspectable)] out object mediaTransportControl);
        }

        [DllImport("combase.dll")]
        private static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid, out IntPtr factory);

        [DllImport("combase.dll")]
        private static extern int WindowsCreateString([MarshalAs(UnmanagedType.LPWStr)] string sourceString, int length, out IntPtr hstring);

        /// <summary>Тонкая обёртка над SystemMediaTransportControls.</summary>
        private sealed class Smtc
        {
            private const byte VkMediaNext = 0xB0;
            private const byte VkMediaPrev = 0xB1;
            private const byte VkMediaPlayPause = 0xB3;

            private readonly SystemMediaTransportControls controls;
            private readonly MethodInfo updateTimeline;
            private string lastCover = "";

            private Smtc(SystemMediaTransportControls controls)
            {
                this.controls = controls;
                updateTimeline = typeof(SystemMediaTransportControls).GetMethod("UpdateTimelineProperties");
                SubscribeButtons();
            }

            public static Smtc Create(IntPtr hwnd)
            {
                string className = "Windows.Media.SystemMediaTransportControls";
                IntPtr hstring;
                int hr = WindowsCreateString(className, className.Length, out hstring);
                if (hr != 0) throw new InvalidOperationException("WindowsCreateString: 0x" + hr.ToString("X8"));

                Guid iidInterop = new Guid("ddb0472d-c911-4a1f-86d9-dc3d71a95f5a");
                IntPtr factoryPtr;
                hr = RoGetActivationFactory(hstring, ref iidInterop, out factoryPtr);
                if (hr != 0) throw new InvalidOperationException("RoGetActivationFactory: 0x" + hr.ToString("X8"));

                ISystemMediaTransportControlsInterop interop =
                    (ISystemMediaTransportControlsInterop)Marshal.GetObjectForIUnknown(factoryPtr);
                Guid iid = typeof(SystemMediaTransportControls).GetInterfaces()[0].GUID;
                object instance;
                hr = interop.GetForWindow(hwnd, ref iid, out instance);
                if (hr != 0 || instance == null) throw new InvalidOperationException("GetForWindow: 0x" + hr.ToString("X8"));

                return new Smtc((SystemMediaTransportControls)instance);
            }

            private void SubscribeButtons()
            {
                try
                {
                    TypedEventHandler<SystemMediaTransportControls, SystemMediaTransportControlsButtonPressedEventArgs> handler =
                        new TypedEventHandler<SystemMediaTransportControls, SystemMediaTransportControlsButtonPressedEventArgs>(
                            OnButtonPressed);
                    MethodInfo add = typeof(SystemMediaTransportControls).GetMethod("add_ButtonPressed");
                    if (add != null) add.Invoke(controls, new object[] { handler });
                }
                catch
                {
                    /* кнопки оверлея не обязательны: клавиши всё равно работают */
                }
            }

            private static void OnButtonPressed(SystemMediaTransportControls sender, SystemMediaTransportControlsButtonPressedEventArgs args)
            {
                byte key;
                switch (args.Button)
                {
                    case SystemMediaTransportControlsButton.Play:
                    case SystemMediaTransportControlsButton.Pause:
                    case SystemMediaTransportControlsButton.Stop:
                        key = VkMediaPlayPause;
                        break;
                    case SystemMediaTransportControlsButton.Next:
                        key = VkMediaNext;
                        break;
                    case SystemMediaTransportControlsButton.Previous:
                        key = VkMediaPrev;
                        break;
                    default:
                        return;
                }
                keybd_event(key, 0, 0, UIntPtr.Zero);
                keybd_event(key, 0, 2, UIntPtr.Zero);
            }

            public void Apply(string title, string artist, string album, string cover, bool playing, double position, double duration)
            {
                if (string.IsNullOrEmpty(title))
                {
                    controls.IsEnabled = false;
                    controls.PlaybackStatus = MediaPlaybackStatus.Stopped;
                    lastCover = "";
                    return;
                }

                controls.IsEnabled = true;
                controls.IsPlayEnabled = true;
                controls.IsPauseEnabled = true;
                controls.IsNextEnabled = true;
                controls.IsPreviousEnabled = true;

                SystemMediaTransportControlsDisplayUpdater updater = controls.DisplayUpdater;
                updater.Type = MediaPlaybackType.Music;
                updater.MusicProperties.Title = title;
                updater.MusicProperties.Artist = artist ?? "";
                updater.MusicProperties.AlbumTitle = album ?? "";
                if (!string.IsNullOrEmpty(cover) && cover != lastCover)
                {
                    try
                    {
                        updater.Thumbnail = RandomAccessStreamReference.CreateFromUri(new Uri(cover));
                        lastCover = cover;
                    }
                    catch
                    {
                        /* битая обложка не должна ломать метаданные */
                    }
                }
                else if (string.IsNullOrEmpty(cover))
                {
                    updater.Thumbnail = null;
                    lastCover = "";
                }
                updater.Update();

                controls.PlaybackStatus = playing ? MediaPlaybackStatus.Playing : MediaPlaybackStatus.Paused;

                if (updateTimeline != null && duration > 0)
                {
                    try
                    {
                        SystemMediaTransportControlsTimelineProperties timeline = new SystemMediaTransportControlsTimelineProperties();
                        timeline.StartTime = TimeSpan.Zero;
                        timeline.EndTime = TimeSpan.FromSeconds(duration);
                        timeline.MinSeekTime = TimeSpan.Zero;
                        timeline.MaxSeekTime = TimeSpan.FromSeconds(duration);
                        timeline.Position = TimeSpan.FromSeconds(Math.Max(0, Math.Min(position, duration)));
                        updateTimeline.Invoke(controls, new object[] { timeline });
                    }
                    catch
                    {
                        /* старые сборки Windows без UpdateTimelineProperties */
                    }
                }
            }
        }
    }
}
namespace UndertowSmtc
{
    [System.Runtime.InteropServices.ComImport]
    [System.Runtime.InteropServices.Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [System.Runtime.InteropServices.InterfaceType(System.Runtime.InteropServices.ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [System.Runtime.InteropServices.PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        [System.Runtime.InteropServices.PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
        [System.Runtime.InteropServices.PreserveSig] int GetDevice([System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.LPWStr)] string id, out IMMDevice device);
        [System.Runtime.InteropServices.PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
        [System.Runtime.InteropServices.PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
    }

    [System.Runtime.InteropServices.ComImport]
    [System.Runtime.InteropServices.Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [System.Runtime.InteropServices.InterfaceType(System.Runtime.InteropServices.ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [System.Runtime.InteropServices.PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.IUnknown)] out object iface);
        [System.Runtime.InteropServices.PreserveSig] int OpenPropertyStore(int access, out IPropertyStore store);
        [System.Runtime.InteropServices.PreserveSig] int GetId([System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.LPWStr)] out string id);
        [System.Runtime.InteropServices.PreserveSig] int GetState(out int state);
    }

    [System.Runtime.InteropServices.ComImport]
    [System.Runtime.InteropServices.Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    [System.Runtime.InteropServices.InterfaceType(System.Runtime.InteropServices.ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPropertyStore
    {
        [System.Runtime.InteropServices.PreserveSig] int GetCount(out int count);
        [System.Runtime.InteropServices.PreserveSig] int GetAt(int index, out PropertyKey key);
        [System.Runtime.InteropServices.PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
        [System.Runtime.InteropServices.PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant value);
        [System.Runtime.InteropServices.PreserveSig] int Commit();
    }

    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    internal struct PropertyKey
    {
        public Guid fmtid;
        public int pid;
    }

    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Explicit, Size = 24)]
    internal struct PropVariant
    {
        [System.Runtime.InteropServices.FieldOffset(0)] public ushort vt;
        [System.Runtime.InteropServices.FieldOffset(8)] public IntPtr ptr;
    }

    internal static class AudioEndpoint
    {
        [System.Runtime.InteropServices.DllImport("ole32.dll")]
        private static extern int PropVariantClear(ref PropVariant pv);

        public static string DefaultRenderLine()
        {
            IMMDeviceEnumerator enumerator = null;
            IMMDevice device = null;
            IPropertyStore store = null;
            try
            {
                Type type = Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"));
                enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(type);
                if (enumerator.GetDefaultAudioEndpoint(0, 0, out device) != 0 || device == null) return "";
                string id;
                if (device.GetId(out id) != 0 || string.IsNullOrEmpty(id)) return "";
                string name = "";
                try
                {
                    if (device.OpenPropertyStore(0, out store) == 0 && store != null)
                    {
                        PropertyKey key = new PropertyKey();
                        key.fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0");
                        key.pid = 14;
                        PropVariant value;
                        if (store.GetValue(ref key, out value) == 0)
                        {
                            try
                            {
                                if (value.vt == 31 && value.ptr != IntPtr.Zero)
                                    name = System.Runtime.InteropServices.Marshal.PtrToStringUni(value.ptr) ?? "";
                            }
                            finally { PropVariantClear(ref value); }
                        }
                    }
                }
                catch { name = ""; }
                name = name.Replace("\t", " ").Replace("\r", " ").Replace("\n", " ");
                return id.Replace("\t", " ").Replace("\r", " ").Replace("\n", " ") + "\t" + name;
            }
            catch { return ""; }
            finally
            {
                if (store != null) Marshal.ReleaseComObject(store);
                if (device != null) Marshal.ReleaseComObject(device);
                if (enumerator != null) Marshal.ReleaseComObject(enumerator);
            }
        }
    }
}
