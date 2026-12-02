// <dshell> Native Windows input + process helper.
//
// Design notes for whoever maintains this next:
//   * Keys are injected as *scan codes* (KEYEVENTF_SCANCODE) so DirectInput /
//     Unity / game-like apps that ignore virtual-key messages still see them.
//     Text without a scan code (CJK, emoji, ...) falls back to KEYEVENTF_UNICODE.
//   * Mouse movement uses absolute virtual-desktop coordinates (so multi-monitor
//     and DPI scaling behave); relative deltas are pure SendInput moves.
//   * Everything is a single-shot command: argv in, one JSON line out. No state
//     lives in this process, so the harness can kill it at any time.
//   * Command line:  dshell <command> name=value name=value ...
//     A value may also be a JSON object; its members are merged as arguments.
//     (A shell-stripped bare token like {"x":5} still parses.)
//   * Exit codes: 0 = ok, 1 = runtime failure, 2 = usage error.
//
// Compiled with the in-box C# 5 compiler (csc.exe under
// %WINDIR%\Microsoft.NET\Framework64\v4.0.30319) -- no C# 6+ syntax, and no
// System.Text.Json (that would need a NuGet reference).

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Threading;
using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

internal static class DshShellControl
{
    // ---- Win32 -----------------------------------------------------------

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;

    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x1000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;

    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const uint KEYEVENTF_SCANCODE = 0x0008;

    private const uint MAPVK_VK_TO_VSC_EX = 4;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;

    private const uint GA_ROOT = 2;
    private const uint SW_RESTORE = 9;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern uint MapVirtualKey(uint uCode, uint uMapType);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, uint nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    private const uint WM_CLOSE = 0x0010;
    private const uint WM_CHAR = 0x0102; // [wmchar-v1]
    // [enter-as-key-v1] Submitting a line is a keystroke, not a character.
    private const uint WM_KEYDOWN = 0x0100;
    private const uint WM_KEYUP = 0x0101;

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern short VkKeyScanW(char ch); // [vkscan-v1]

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);


    // ---- Output ----------------------------------------------------------

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    // ---- Screenshot + console launch natives ------------------------------

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);


    private static void Emit(string json, int exitCode)
    {
        Console.Out.Write(json);
        Console.Out.Flush();
        Environment.Exit(exitCode);
    }

    private static string Quote(string text)
    {
        if (text == null) return "null";
        var sb = new StringBuilder(text.Length + 2);
        sb.Append('"');
        foreach (char ch in text)
        {
            switch (ch)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (ch < ' ') sb.Append("\\u").Append(((int)ch).ToString("x4"));
                    else sb.Append(ch);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static void Fail(string code, string message, int exitCode)
    {
        Emit("{\"ok\":false,\"error\":{\"code\":" + Quote(code) + ",\"message\":" + Quote(message) + "}}", exitCode);
    }

    private static string Kv(string key, string value)
    {
        return Quote(key) + ":" + Quote(value);
    }

    // ---- Argument parsing ------------------------------------------------
    // Accepts:  name=value   name=<json object>   <json object>   --name[=value]
    // Repeated keys keep the last value. Unknown keys are ignored by commands.

    private sealed class Args
    {
        private readonly Dictionary<string, object> values =
            new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);

        public static Args Parse(string[] argv)
        {
            var args = new Args();
            for (int i = 0; i < argv.Length; i++)
            {
                string token = argv[i];
                if (token == null) continue;
                token = token.Trim();
                if (token.Length == 0) continue;

                if (token[0] == '{')
                {
                    args.MergeJson(token);
                    continue;
                }

                int eq = token.IndexOf('=');
                if (eq > 0)
                {
                    string name = token.Substring(0, eq);
                    string raw = token.Substring(eq + 1);
                    args.Set(name, DecodeScalar(raw));
                    continue;
                }

                if (token.StartsWith("--", StringComparison.Ordinal))
                {
                    string flag = token.TrimStart('-');
                    if (flag.Length > 0) args.Set(flag, true);
                    continue;
                }
            }
            return args;
        }

        private static object DecodeScalar(string raw)
        {
            if (raw == null) return null;
            string trimmed = raw.Trim();
            if (trimmed.StartsWith("{", StringComparison.Ordinal))
            {
                var inner = new Args();
                inner.MergeJson(trimmed);
                return inner;
            }
            if (trimmed == "true") return true;
            if (trimmed == "false") return false;
            if (trimmed == "null") return null;

            // Unquote a JSON string literal.
            if (trimmed.Length >= 2 && trimmed[0] == '"' && trimmed[trimmed.Length - 1] == '"')
            {
                int i = 0;
                return ReadString(trimmed, ref i);
            }

            double number;
            if (double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out number))
                return number;
            return raw;
        }

        private void MergeJson(string json)
        {
            int i = 0;
            SkipWs(json, ref i);
            if (i < json.Length && json[i] == '{') i++;
            while (i < json.Length)
            {
                SkipWs(json, ref i);
                if (i >= json.Length || json[i] == '}') break;
                if (json[i] == ',') { i++; continue; }
                if (json[i] != '"') break;
                string key = ReadString(json, ref i);
                SkipWs(json, ref i);
                if (i < json.Length && json[i] == ':') i++;
                SkipWs(json, ref i);
                if (i >= json.Length) break;

                object value;
                if (json[i] == '"')
                {
                    value = ReadString(json, ref i);
                }
                else if (json[i] == '{')
                {
                    int start = i;
                    int depth = 0;
                    while (i < json.Length)
                    {
                        if (json[i] == '{') depth++;
                        else if (json[i] == '}')
                        {
                            depth--;
                            if (depth == 0) { i++; break; }
                        }
                        i++;
                    }
                    var nested = new Args();
                    nested.MergeJson(json.Substring(start, i - start));
                    value = nested;
                }
                else if (json[i] == 't' || json[i] == 'f' || json[i] == 'n')
                {
                    int start = i;
                    while (i < json.Length && char.IsLetter(json[i])) i++;
                    string word = json.Substring(start, i - start);
                    value = word == "true" ? (object)true : word == "false" ? (object)false : null;
                }
                else
                {
                    int start = i;
                    while (i < json.Length && ("0123456789+-.eE".IndexOf(json[i]) >= 0)) i++;
                    double number;
                    double.TryParse(json.Substring(start, i - start), NumberStyles.Float,
                                    CultureInfo.InvariantCulture, out number);
                    value = number;
                }
                Set(key, value);
            }
        }

        private static void SkipWs(string json, ref int i)
        {
            while (i < json.Length && (json[i] == ' ' || json[i] == '\t' || json[i] == '\n' || json[i] == '\r')) i++;
        }

        private static string ReadString(string json, ref int i)
        {
            int start = i;
            i++; // opening quote
            var sb = new StringBuilder();
            bool closed = false;
            while (i < json.Length)
            {
                char ch = json[i];
                if (ch == '"') { closed = true; i++; break; }
                if (ch == '\\' && i + 1 < json.Length)
                {
                    i++;
                    char esc = json[i];
                    switch (esc)
                    {
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'u':
                            if (i + 4 < json.Length)
                            {
                                int code;
                                if (int.TryParse(json.Substring(i + 1, 4), NumberStyles.HexNumber,
                                                 CultureInfo.InvariantCulture, out code))
                                {
                                    sb.Append((char)code);
                                    i += 4;
                                }
                            }
                            break;
                        default: sb.Append(esc); break;
                    }
                }
                else sb.Append(ch);
                i++;
            }
            if (!closed) return json.Substring(Math.Min(start + 1, json.Length));
            return sb.ToString();
        }

        private void Set(string key, object value)
        {
            values[key] = value;
        }

        public bool Has(string key)
        {
            return values.ContainsKey(key);
        }

        public int Int(string key, int fallback)
        {
            object value;
            if (!values.TryGetValue(key, out value) || value == null) return fallback;
            if (value is double) return (int)Math.Round((double)value);
            if (value is bool) return (bool)value ? 1 : 0;
            var nested = value as Args;
            if (nested != null) return fallback;
            int parsed;
            if (int.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), out parsed)) return parsed;
            return fallback;
        }

        public string Str(string key, string fallback)
        {
            object value;
            if (!values.TryGetValue(key, out value) || value == null) return fallback;
            if (value is Args) return fallback;
            return Convert.ToString(value, CultureInfo.InvariantCulture);
        }

        public bool Bool(string key, bool fallback)
        {
            object value;
            if (!values.TryGetValue(key, out value) || value == null) return fallback;
            if (value is bool) return (bool)value;
            if (value is double) return (double)value != 0;
            string text = Convert.ToString(value, CultureInfo.InvariantCulture);
            if (string.Equals(text, "true", StringComparison.OrdinalIgnoreCase)) return true;
            if (string.Equals(text, "false", StringComparison.OrdinalIgnoreCase)) return false;
            return fallback;
        }
    }

    // ---- Input injection -------------------------------------------------

    private static void SendMouse(INPUT[] inputs)
    {
        if (inputs.Length == 0) return;
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != (uint)inputs.Length)
            throw new InvalidOperationException("SendInput(mouse) injected " + sent + "/" + inputs.Length
                + " events (Win32 error " + Marshal.GetLastWin32Error() + ")");
    }

    // [sendkeys-console-v1] SendKeys understands the console input stream, so
    // it carries text the layout cannot express. Braces and friends are
    // escaped because SendKeys reads them as syntax.
    private static void SendText(string text)
    {
        // [console-records-v1] WriteConsoleInputW takes the character as data;
        // no code page, layout or keyboard queue is involved, which is why
        // every other path turned CJK into '?' or dropped it.
        if (string.IsNullOrEmpty(text)) return;

        IntPtr consoleIn = OpenConsoleInputByPid(ConsoleTargetPid);
        if (consoleIn != IntPtr.Zero)
        {
            try
            {
                for (int i = 0; i < text.Length; i++) WriteConsoleChar(consoleIn, text[i]);
                return;
            }
            finally
            {
                CloseHandle(consoleIn);
            }
        }

        // No console handle: fall back to SendKeys, which is exact whenever the
        // console's input code page matches the text.
        var escaped = new StringBuilder();
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if (ch == '{' || ch == '}' || ch == '+' || ch == '^' || ch == '%' || ch == '~' || ch == '(' || ch == ')')
            {
                escaped.Append('{').Append(ch).Append('}');
            }
            else
            {
                escaped.Append(ch);
            }
        }
        System.Windows.Forms.SendKeys.SendWait(escaped.ToString());
    }

    private static void SendKeys(INPUT[] inputs)
    {
        if (inputs.Length == 0) return;
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != (uint)inputs.Length)
            throw new InvalidOperationException("SendInput(keys) injected " + sent + "/" + inputs.Length
                + " events (Win32 error " + Marshal.GetLastWin32Error() + ")");
    }

    private static INPUT MouseInput(int dx, int dy, uint data, uint flags)
    {
        INPUT input = new INPUT();
        input.type = INPUT_MOUSE;
        input.u.mi = new MOUSEINPUT();
        input.u.mi.dx = dx;
        input.u.mi.dy = dy;
        input.u.mi.mouseData = data;
        input.u.mi.dwFlags = flags;
        return input;
    }

    private static INPUT KeyInput(ushort vk, ushort scan, uint flags)
    {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki = new KEYBDINPUT();
        input.u.ki.wVk = vk;
        input.u.ki.wScan = scan;
        input.u.ki.dwFlags = flags;
        return input;
    }

    private static int[] VirtualScreen()
    {
        return new int[]
        {
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        };
    }

    private static void AbsoluteFromPixels(int x, int y, out int ax, out int ay)
    {
        int[] vs = VirtualScreen();
        int w = Math.Max(1, vs[2] - 1);
        int h = Math.Max(1, vs[3] - 1);
        ax = (int)Math.Round((x - vs[0]) * 65535.0 / w);
        ay = (int)Math.Round((y - vs[1]) * 65535.0 / h);
        ax = Math.Max(0, Math.Min(65535, ax));
        ay = Math.Max(0, Math.Min(65535, ay));
    }

    private static void MoveTo(int x, int y)
    {
        int ax, ay;
        AbsoluteFromPixels(x, y, out ax, out ay);
        SendMouse(new INPUT[]
        {
            MouseInput(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK),
        });
    }

    private static void MoveBy(int dx, int dy)
    {
        SendMouse(new INPUT[] { MouseInput(dx, dy, 0, MOUSEEVENTF_MOVE) });
    }

    private static void ButtonDown(string button)
    {
        switch ((button ?? "left").ToLowerInvariant())
        {
            case "left": SendMouse(new INPUT[] { MouseInput(0, 0, 0, MOUSEEVENTF_LEFTDOWN) }); break;
            case "right": SendMouse(new INPUT[] { MouseInput(0, 0, 0, MOUSEEVENTF_RIGHTDOWN) }); break;
            case "middle": SendMouse(new INPUT[] { MouseInput(0, 0, 0, MOUSEEVENTF_MIDDLEDOWN) }); break;
            default: throw new ArgumentException("unknown mouse button: " + button);
        }
    }

    private static void ButtonUp(string button)
    {
        switch ((button ?? "left").ToLowerInvariant())
        {
            case "left": SendMouse(new INPUT[] { MouseInput(0, 0, 0, MOUSEEVENTF_LEFTUP) }); break;
            case "right": SendMouse(new INPUT[] { MouseInput(0, 0, 0, MOUSEEVENTF_RIGHTUP) }); break;
            case "middle": SendMouse(new INPUT[] { MouseInput(0, 0, 0, MOUSEEVENTF_MIDDLEUP) }); break;
            default: throw new ArgumentException("unknown mouse button: " + button);
        }
    }

    // ---- Key naming ------------------------------------------------------
    // Accepts "ctrl+shift+esc", "enter", "f5", "a", ";" as well as the
    // spellings real keyboards use (return, escape, del, ins, win, meta, ...).

    private static readonly Dictionary<string, ushort> VirtualKeys =
        new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
    {
        { "backspace", 0x08 }, { "tab", 0x09 }, { "enter", 0x0D }, { "return", 0x0D },
        { "shift", 0x10 }, { "ctrl", 0x11 }, { "control", 0x11 }, { "alt", 0x12 }, { "menu", 0x12 },
        { "pause", 0x13 }, { "capslock", 0x14 }, { "esc", 0x1B }, { "escape", 0x1B },
        { "space", 0x20 }, { "pageup", 0x21 }, { "pagedown", 0x22 }, { "end", 0x23 }, { "home", 0x24 },
        { "left", 0x25 }, { "up", 0x26 }, { "right", 0x27 }, { "down", 0x28 },
        { "printscreen", 0x2C }, { "insert", 0x2D }, { "ins", 0x2D }, { "delete", 0x2E }, { "del", 0x2E },
        { "lwin", 0x5B }, { "win", 0x5B }, { "meta", 0x5B }, { "rwin", 0x5C },
        { "numlock", 0x90 }, { "scrolllock", 0x91 },
        { "lshift", 0xA0 }, { "rshift", 0xA1 }, { "lctrl", 0xA2 }, { "rctrl", 0xA3 },
        { "lalt", 0xA4 }, { "ralt", 0xA5 },
        { ";", 0xBA }, { "=", 0xBB }, { ",", 0xBC }, { "-", 0xBD }, { ".", 0xBE }, { "/", 0xBF },
        { "`", 0xC0 }, { "[", 0xDB }, { "\\", 0xDC }, { "]", 0xDD }, { "'", 0xDE },
    };

    private static readonly HashSet<ushort> ExtendedKeys = new HashSet<ushort>
    {
        0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E,
        0x5B, 0x5C, 0x90, 0xA3, 0xA5, 0x2C,
    };

    private static readonly string[] ModifierNames =
    {
        "ctrl", "control", "shift", "alt", "menu", "win", "meta", "lwin", "rwin",
        "lctrl", "rctrl", "lshift", "rshift", "lalt", "ralt",
    };

    private static bool TryKeyName(string name, out ushort vk)
    {
        vk = 0;
        if (name == null) return false;
        string raw = name.Trim();
        if (raw.Length == 0) return false;
        if (VirtualKeys.TryGetValue(raw, out vk)) return true;

        if (raw.Length >= 2 && (raw[0] == 'f' || raw[0] == 'F'))
        {
            int n;
            if (int.TryParse(raw.Substring(1), NumberStyles.Integer, CultureInfo.InvariantCulture, out n)
                && n >= 1 && n <= 24)
            {
                vk = (ushort)(0x70 + (n - 1));
                return true;
            }
        }

        if (raw.Length == 1)
        {
            char ch = raw[0];
            if (ch >= 'a' && ch <= 'z') { vk = (ushort)(ch - 32); return true; }
            if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) { vk = ch; return true; }
            // Not a named key: caller sends it as text instead of dropping it.
        }
        return false;
    }

    private static INPUT[] KeyInputs(string name, bool down)
    {
        ushort vk;
        if (!TryKeyName(name, out vk))
            throw new ArgumentException("unknown key name: " + name);

        uint mapped = MapVirtualKey(vk, MAPVK_VK_TO_VSC_EX);
        ushort scan = (ushort)(mapped & 0xFFFF);
        uint flags = KEYEVENTF_SCANCODE;
        if (!down) flags |= KEYEVENTF_KEYUP;
        if (ExtendedKeys.Contains(vk) || (mapped & 0xFF0000) != 0) flags |= KEYEVENTF_EXTENDEDKEY;

        INPUT input = scan != 0
            ? KeyInput(0, scan, flags)
            : KeyInput(vk, 0, flags & ~KEYEVENTF_SCANCODE);
        return new INPUT[] { input };
    }

    private static char ShiftMap(char ch)
    {
        const string from = "~!@#$%^&*()_+{}|:\"<>?";
        const string to = "`1234567890-=[]\\;',./";
        int at = from.IndexOf(ch);
        return at >= 0 ? to[at] : ch;
    }

    private static INPUT[] CharInputs(char ch)
    {
        // [ascii-vkscan-v1] Whether a character can be delivered as a key
        // depends on the layout, so ask it instead of keeping a list. A
        // console commits real keystrokes reliably; the Unicode record is
        // only for characters the layout cannot produce at all.
        var list = new List<INPUT>();

        // [quotes-v1] A dead key does not commit, and on this layout the
        // quotes are dead keys: pressing them waits for the next character
        // and, with nothing following, produces nothing at all. They go
        // through the text stream instead (see CmdType).
        if (ch == '"' || ch == '\'')
        {
            list.Add(KeyInput(0, ch, KEYEVENTF_UNICODE));
            list.Add(KeyInput(0, ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            return list.ToArray();
        }

        short scan = VkKeyScanW(ch);
        if (scan != -1 && scan != 0)
        {
            byte vk = (byte)(scan & 0xFF);
            int state = (scan >> 8) & 0xFF;
            var modifiers = new List<ushort>();
            if ((state & 1) != 0) modifiers.Add(0x10);
            if ((state & 2) != 0) modifiers.Add(0x11);
            if ((state & 4) != 0) modifiers.Add(0x12);

            for (int m = 0; m < modifiers.Count; m++) list.AddRange(KeyInputs(VkName(modifiers[m]), true));
            list.Add(KeyInput(vk, 0, 0));
            list.Add(KeyInput(vk, 0, KEYEVENTF_KEYUP));
            for (int m = modifiers.Count - 1; m >= 0; m--) list.AddRange(KeyInputs(VkName(modifiers[m]), false));
            return list.ToArray();
        }

        list.Add(KeyInput(0, ch, KEYEVENTF_UNICODE));
        list.Add(KeyInput(0, ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
        return list.ToArray();
    }

    private static string VkName(ushort vk)
    {
        if (vk == 0x10) return "shift";
        if (vk == 0x11) return "ctrl";
        if (vk == 0x12) return "alt";
        throw new ArgumentException("unsupported modifier: " + vk);
    }

    // ---- Window helpers --------------------------------------------------


    // The ANSI/Unicode split matters here: a DllImport without CharSet is
    // marshalled as ANSI, so GetWindowText on a Chinese window title returns
    // replacement characters and no title can ever be matched. These two
    // declarations ask for the wide entry point explicitly.
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetClassNameW(IntPtr hWnd, StringBuilder name, int maxCount);

    private static string TitleOf(IntPtr hWnd)
    {
        int len = GetWindowTextLength(hWnd);
        var buffer = new StringBuilder(len + 2);
        GetWindowTextW(hWnd, buffer, buffer.Capacity);
        return buffer.ToString();
    }

    private static string ClassOf(IntPtr hWnd)
    {
        var buffer = new StringBuilder(512);
        GetClassNameW(hWnd, buffer, buffer.Capacity);
        return buffer.ToString();
    }

    private static string ProcessOf(IntPtr hWnd)
    {
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid == 0) return "";
        try
        {
            using (Process p = Process.GetProcessById((int)pid)) return p.ProcessName;
        }
        catch
        {
            return "";
        }
    }

    private static bool Contains(string haystack, string needle)
    {
        return haystack != null && needle != null
            && haystack.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static bool IsRealWindow(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
        return GetAncestor(hWnd, GA_ROOT) == hWnd && IsWindowVisible(hWnd);
    }

    private static bool Matches(IntPtr hWnd, string titlePattern, string processPattern, string classPattern)
    {
        if (!IsRealWindow(hWnd)) return false;
        if (titlePattern != null && !Contains(TitleOf(hWnd), titlePattern)) return false;
        if (processPattern != null && !Contains(ProcessOf(hWnd), processPattern)) return false;
        if (classPattern != null && !Contains(ClassOf(hWnd), classPattern)) return false;
        return true;
    }

    private static IntPtr FindTarget(string titlePattern, string processPattern, string classPattern)
    {
        IntPtr[] best = new IntPtr[] { IntPtr.Zero };
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            if (best[0] != IntPtr.Zero) return false;
            if (Matches(hWnd, titlePattern, processPattern, classPattern) && HasArea(hWnd)) best[0] = hWnd;
            return best[0] == IntPtr.Zero;
        }, IntPtr.Zero);
        return best[0];
    }

    private static string WindowJson(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero) return "null";
        RECT rect;
        GetWindowRect(hWnd, out rect);
        var sb = new StringBuilder();
        sb.Append('{');
        sb.Append(Quote("hwnd")).Append(':').Append(hWnd.ToInt64()).Append(',');
        sb.Append(Kv("title", TitleOf(hWnd))).Append(',');
        sb.Append(Kv("className", ClassOf(hWnd))).Append(',');
        sb.Append(Kv("process", ProcessOf(hWnd))).Append(',');
        sb.Append(Quote("visible")).Append(':').Append(IsWindowVisible(hWnd) ? "true" : "false").Append(',');
        sb.Append(Quote("minimized")).Append(':').Append(IsIconic(hWnd) ? "true" : "false").Append(',');
        sb.Append(Quote("left")).Append(':').Append(rect.Left).Append(',');
        sb.Append(Quote("top")).Append(':').Append(rect.Top).Append(',');
        sb.Append(Quote("width")).Append(':').Append(Math.Max(0, rect.Right - rect.Left)).Append(',');
        sb.Append(Quote("height")).Append(':').Append(Math.Max(0, rect.Bottom - rect.Top));
        sb.Append('}');
        return sb.ToString();
    }

    private static string CursorJson()
    {
        POINT p;
        bool ok = GetCursorPos(out p);
        return "{\"ok\":" + (ok ? "true" : "false") + ",\"x\":" + p.X + ",\"y\":" + p.Y + "}";
    }

    // ---- Commands --------------------------------------------------------

    public static int Main(string[] argv)
    {
        try { Console.OutputEncoding = Encoding.UTF8; }
        catch { /* console-less host */ }

        if (argv.Length == 0)
        {
            Fail("usage", "usage: dshell <info|cursor|move|click|scroll|drag|key|type|focus|windows|run> name=value ...", 2);
            return 2;
        }

        string command = argv[0].ToLowerInvariant();
        string[] rest = new string[Math.Max(0, argv.Length - 1)];
        if (argv.Length > 1) Array.Copy(argv, 1, rest, 0, argv.Length - 1);
        Args args = Args.Parse(rest);

        try
        {
            switch (command)
            {
                case "info": return CmdInfo();
                case "cursor": Emit(CursorJson(), 0); return 0;
                case "move": return CmdMove(args);
                case "click": return CmdClick(args);
                case "scroll": return CmdScroll(args);
                case "drag": return CmdDrag(args);
                case "capture": return CmdCapture(args);
                case "start": return CmdStart(args);
                case "key": return CmdKey(args);
                case "type": return CmdType(args);
                case "focus": return CmdFocus(args);
                case "windows": return CmdWindows(args);
                case "screen": return CmdScreen(args);
                case "close": return CmdClose(args);
                case "sleep": return CmdSleep(args);
                case "run": return CmdRun(args);
                // [wmchar-v2] Message-level typing: the same message conhost
                // posts itself for a typed character, so it needs neither
                // focus nor attach.
                case "char": return CmdChar(args);
                default:
                    Fail("usage", "unknown command: " + command, 2);
                    return 2;
            }
        }
        catch (Exception ex)
        {
            Fail("failed", command + ": " + ex.Message, 1);
            return 1;
        }
    }

    // ---- Screenshot capture ----------------------------------------------
    //
    // PrintWindow with PW_RENDERFULLCONTENT (2) makes even GPU-composited
    // windows (Windows Terminal, browsers) render into our DC, so a capture
    // does not need the window to be visible or unoccluded. The PNG encoder is
    // GDI+, which ships with the framework -- no extra packages.

    private static int CmdCapture(Args args)
    {
        IntPtr hWnd = ResolveWindow(args);
        if (hWnd == IntPtr.Zero) throw new ArgumentException("no matching window found");

        string path = args.Str("path", null);
        if (string.IsNullOrEmpty(path))
        {
            string dir = Path.Combine(Path.GetTempPath(), "dsh-shell-console", "shots");
            Directory.CreateDirectory(dir);
            path = Path.Combine(dir, "shot-" + DateTime.Now.ToString("yyyyMMdd-HHmmss-fff") + ".png");
        }
        else
        {
            string parent = Path.GetDirectoryName(Path.GetFullPath(path));
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        }

        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) throw new InvalidOperationException("GetWindowRect failed");
        int width = rect.Right - rect.Left;
        int height = rect.Bottom - rect.Top;
        // [capture-restore-v1] A minimized window has a degenerate rectangle;
        // restoring it is what the caller actually wants, and a 1x1 helper
        // window is a mistake worth reporting instead of saving a blank PNG.
        if (IsIconic(hWnd))
        {
            ShowWindow(hWnd, SW_RESTORE);
            System.Threading.Thread.Sleep(120);
            GetWindowRect(hWnd, out rect);
            width = rect.Right - rect.Left;
            height = rect.Bottom - rect.Top;
        }
        if (width <= 1 || height <= 1)
            throw new InvalidOperationException("window has no drawable area (" + width + "x" + height + ", hwnd " + hWnd.ToInt64() + "); pass hwnd or title of the window you mean");

        bool printWorked;
        using (Bitmap bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                IntPtr hdc = g.GetHdc();
                try
                {
                    printWorked = PrintWindow(hWnd, hdc, 2);
                }
                finally
                {
                    g.ReleaseHdc(hdc);
                }
            }

            if (!printWorked)
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    try
                    {
                        g.CopyFromScreen(rect.Left, rect.Top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                    }
                    catch
                    {
                        /* leave the frame as-is; the caller sees method "screen" */
                    }
                }
            }

            bmp.Save(path, ImageFormat.Png);
        }

        Emit("{\"ok\":" + (printWorked ? "true" : "false")
             + ",\"path\":" + Quote(path)
             + ",\"width\":" + width + ",\"height\":" + height
             + ",\"hwnd\":" + hWnd.ToInt64()
             + ",\"method\":" + Quote(printWorked ? "printwindow" : "screen") + "}", 0);
        return 0;
    }

    // ---- Launching a visible console -------------------------------------
    //
    // A console launched directly by this helper inherits the helper's own
    // hidden console, so no window ever appears. `cmd /c start` hands the work
    // to the shell (explorer), which allocates a brand new visible console.
    // start's first quoted argument is the window title.

    private static int CmdStart(Args args)
    {
        string shell = (args.Str("shell", "cmd") ?? "cmd").ToLowerInvariant();
        string title = args.Str("title", null);
        string commandLine = args.Str("command", "");
        string workdir = args.Str("workdir", null);
        bool stayOpen = args.Bool("stayOpen", true);

        if (string.IsNullOrEmpty(title)) title = "DSH-Shell-" + DateTime.Now.ToString("HHmmss");

        // cmd.exe and PowerShell do not share a way to set the window title:
        // `title` is a cmd builtin and means nothing to PowerShell, so each
        // branch gets a script in its own dialect.
        var inner = new StringBuilder();
        bool isPowerShell = shell == "powershell" || shell == "pwsh";
        if (isPowerShell)
        {
            // Set the title through the host, then restore a prompt that
            // rewrites it, because PowerShell's default prompt resets the
            // window title on every command. Assigning the prompt function
            // once is enough.
            inner.Append("$Host.UI.RawUI.WindowTitle = '").Append(title.Replace("'", "''")).Append("'; ");
            inner.Append("function prompt { 'PS ' + (Get-Location).Path + '> ' }")
                .Append(isPowerShell && shell == "pwsh" ? "" : "; ");
            if (!string.IsNullOrEmpty(workdir))
            {
                inner.Append("Set-Location -LiteralPath '").Append(workdir.Replace("'", "''")).Append("'; ");
            }
            if (!string.IsNullOrEmpty(commandLine)) inner.Append(commandLine).Append("; ");
            inner.Append("Write-Host ('DSH session: " + title.Replace("'", "''") + "')");
        }
        else
        {
            if (!string.IsNullOrEmpty(workdir))
                inner.Append("cd /d ").Append("\"").Append(workdir).Append("\"").Append(" & ");
            inner.Append("title ").Append(title);
            if (!string.IsNullOrEmpty(commandLine))
                inner.Append(" & ").Append(commandLine);
        }

        // Two strings, not one command line: the executable and its exact
        // arguments. Routing through `cmd /c start` re-parsed the line and
        // stripped one layer of quotes, which broke the PowerShell branch
        // (its -Command payload arrived unquoted and the requested title was
        // never set). CreateProcess below takes both verbatim.
        string innerText = inner.ToString();
        string fileName;
        string tail;
        if (shell == "powershell" || shell == "pwsh")
        {
            fileName = shell == "pwsh" ? "pwsh.exe" : "powershell.exe";
            // A script file, not -EncodedCommand: on Windows PowerShell 5.1,
            // -EncodedCommand combined with -NoExit starts a process that
            // never initialises - no output, no title, no session. -File plus
            // -NoExit is the supported interactive form, and a file sidesteps
            // every layer of quoting that has cost bugs here already.
            string scriptDir = Path.Combine(Path.GetTempPath(), "dsh-shell-console", "scripts");
            Directory.CreateDirectory(scriptDir);
            string scriptPath = Path.Combine(scriptDir, "session-" + DateTime.Now.ToString("yyyyMMdd-HHmmss-fff") + ".ps1");
            File.WriteAllText(scriptPath, innerText, new UTF8Encoding(false));
            tail = "-NoLogo -NoExit -ExecutionPolicy Bypass -File \"" + scriptPath + "\"";
        }
        else if (shell == "wsl")
        {
            fileName = "wsl.exe";
            tail = "-- " + commandLine;
        }
        else
        {
            fileName = "cmd.exe";
            // [cmd-args-v1] The outer quote pair is cmd's rule for a /k or /c
            // command: everything between them is one argument and its
            // interior quotes need no escaping. Escaping them made the
            // trailing backslash-quote swallow the closing quote, so cmd
            // saw an unterminated command ("文件名、目录名或卷标语法不正确").
            // [cmd-args-v1] The outer quote pair is cmd's rule for a /k or /c
            // command: everything between them is one argument and its
            // interior quotes need no escaping. Escaping them made the
            // trailing backslash-quote swallow the closing quote, so cmd
            // saw an unterminated command ("文件名、目录名或卷标语法不正确").
            // [utf8-launch-v3] The console's input code page decides how a
            // key event becomes a character, and it cannot be changed from
            // outside (AttachConsole is refused across elevation), so it is
            // set as the first thing cmd runs. UTF-8 is what makes CJK keys
            // arrive as CJK instead of '?'.
            string codePage = "chcp 65001>nul & ";
            tail = (stayOpen ? "/k " : "/c ") + "\"" + codePage + innerText + "\"";
        }

        string arguments = tail;

        // FIRE AND FORGET, and detached on purpose.
        //
        // `start` outlives this call, so waiting on it would stall every launch
        // by the full timeout - that is why there is no WaitForExit. But not
        // waiting is only half of it: powershell.exe keeps an inherited stdout
        // handle open for its whole life, so the node side reading our pipe
        // never sees EOF and the call hangs anyway (cmd.exe detaches by
        // itself, which is why only the PowerShell path showed this). Handing
        // the child an explicit stdin and giving it a brand-new console is
        // what actually severs the link: our pipes close, its window is
        // console-free of us, and it can be typed into.
        // CreateProcess does not do a PATH search for a bare name; resolve the
        // shell first so the launch cannot fail on something as mundane as a
        // working directory that is not on the search path.
        fileName = ResolveExecutable(fileName);
        int childPid;
        bool launched = LaunchInNewConsole(fileName, arguments, workdir, out childPid);
        if (launched) UseUtf8Console(childPid);
        // [utf8-launch-v3] -UseUtf8Console above only works for a console this
        // process can attach to; the shell script sets its own code page.

        IntPtr found = IntPtr.Zero;
        for (int i = 0; i < 40 && found == IntPtr.Zero; i++)
        {
            Thread.Sleep(100);
            found = FindWindowByTitle(title);
        }

        var sb = new StringBuilder();
        sb.Append("{\"ok\":").Append(found != IntPtr.Zero ? "true" : "false");
        sb.Append(",\"launched\":").Append(launched ? "true" : "false");
        sb.Append(",\"pid\":").Append(childPid);
        sb.Append(",\"title\":").Append(Quote(title));
        sb.Append(",\"hwnd\":").Append(found.ToInt64());
        sb.Append(",\"window\":").Append(WindowJson(found));
        sb.Append(",\"shell\":").Append(Quote(shell));
        if (!launched)
            sb.Append(",\"errorCode\":").Append(Marshal.GetLastWin32Error());
        sb.Append('}');
        Emit(sb.ToString(), found != IntPtr.Zero ? 0 : 1);
        return found != IntPtr.Zero ? 0 : 1;
    }

    // Start a process in a console window of its own.
    //
    // Process.Start cannot express CREATE_NEW_CONSOLE, and without it a shell
    // launched from this no-window helper attaches to a console nobody can
    // see and exits at once. CreateProcess gets the flag directly; the
    // resulting window is found by title by the caller.
    private const uint CREATE_NEW_CONSOLE = 0x00000010;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars,
                   dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(
        string lpApplicationName, string lpCommandLine,
        IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
        bool bInheritHandles, uint dwCreationFlags,
        IntPtr lpEnvironment, string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static string ResolveExecutable(string exe)
    {
        if (string.IsNullOrEmpty(exe) || exe.IndexOf('\\') >= 0 || exe.IndexOf('/') >= 0) return exe;
        string system32 = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "System32");
        string candidate = Path.Combine(system32, exe);
        if (File.Exists(candidate)) return candidate;
        string syswow = Path.Combine(system32, "WindowsPowerShell", "v1.0", exe);
        if (File.Exists(syswow)) return syswow;
        return exe;
    }

    private const uint GENERIC_READ = 0x80000000;
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const int STD_INPUT_HANDLE_ID = -10;
    private static readonly IntPtr STD_INPUT_HANDLE = new IntPtr(STD_INPUT_HANDLE_ID);
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string fileName, uint desiredAccess, uint shareMode,
        IntPtr securityAttributes, uint creationDisposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentProcessId();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetConsoleOutputCP(uint codePage);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetConsoleCP(uint codePage);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AttachConsole(uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeConsole();

    /// <summary>
    /// Switch a freshly created console to UTF-8. The default 936 code page
    /// mangles non-ASCII in both directions: typed Chinese arrives as garbage
    /// and the shell's own Chinese output reads back as garbage.
    /// </summary>
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool WriteConsoleInputW(
        IntPtr hConsoleInput, INPUT_RECORD[] buffer, uint length, out uint written);

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUT_RECORD
    {
        [FieldOffset(0)] public short EventType;
        [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct KEY_EVENT_RECORD
    {
        [MarshalAs(UnmanagedType.Bool)] public bool bKeyDown;
        public ushort wRepeatCount;
        public ushort wVirtualKeyCode;
        public ushort wVirtualScanCode;
        public char UnicodeChar;
        public uint dwControlKeyState;
    }

    /// <summary>
    /// Put one character into a console's input buffer.
    ///
    /// SendInput's Unicode path goes through the console keyboard translation,
    /// which on this machine drops punctuation and turns non-ASCII into '?',
    /// so commands reached the shell mangled. Writing the input record directly
    /// skips the keyboard entirely: the character is what we sent, whatever the
    /// active layout says.
    /// </summary>
    private static bool WriteConsoleChar(IntPtr hConsoleInput, char ch)
    {
        var records = new INPUT_RECORD[2];
        records[0].EventType = 0x0001; // KEY_EVENT
        records[0].KeyEvent.bKeyDown = true;
        records[0].KeyEvent.wRepeatCount = 1;
        records[0].KeyEvent.wVirtualKeyCode = 0;
        // Shift flag tells conhost this is an unshifted character, so CR arrives
        // as Enter instead of being left in the buffer as a literal control code.
        records[0].KeyEvent.dwControlKeyState = 0;
        records[0].KeyEvent.wVirtualScanCode = 0;
        records[0].KeyEvent.UnicodeChar = ch;
        records[1] = records[0];
        records[1].KeyEvent.bKeyDown = false;
        uint written;
        return WriteConsoleInputW(hConsoleInput, records, 2, out written);
    }

    private static void UseUtf8Console(int pid)
    {
        if (pid <= 0) return;
        try
        {
            if (!AttachConsole((uint)pid)) return;
            SetConsoleCP(65001);
            SetConsoleOutputCP(65001);
            FreeConsole();
        }
        catch { }
    }

    private static bool LaunchInNewConsole(string fileName, string arguments, string workdir, out int pid)
    {
        pid = 0;
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        // [desktop-explicit-v1] CreateProcess without a desktop name inherits
        // our window station and desktop, which is not necessarily the one the
        // user sees: a helper started from a service-ish context lands on a
        // desktop whose consoles are shown but take no input. Naming the
        // interactive desktop makes the console behave like one a user opened.
        si.lpDesktop = "winsta0\\default";
        PROCESS_INFORMATION pi;
        // CreateProcess wants a mutable command line; the exe name is quoted so
        // a path containing spaces still resolves to the right program.
        string cmdline = "\"" + fileName + "\" " + arguments;
        bool ok = CreateProcessW(fileName, cmdline, IntPtr.Zero, IntPtr.Zero, false,
            CREATE_NEW_CONSOLE, IntPtr.Zero,
            string.IsNullOrEmpty(workdir) ? null : workdir, ref si, out pi);
        if (!ok) return false;
        pid = pi.dwProcessId;
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return true;
    }

    private static IntPtr FindWindowByTitle(string title)
    {
        IntPtr result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            if (!IsRealWindow(hWnd)) return true;
            string t = TitleOf(hWnd);
            // An elevated console reports itself as e.g. "Administrator: X"
            // or "管理员:  X"; the prefix and padding are not part of the
            // title we asked for, so compare against the trailing part too.
            if (t != null && !t.StartsWith(title, StringComparison.Ordinal))
            {
                int colon = t.IndexOf(':');
                if (colon < 0) colon = t.LastIndexOf('：');
                if (colon >= 0) t = t.Substring(colon + 1).Trim();
            }
            if (t.Length > 0 && t.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                result = hWnd;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return result;
    }

    private static int CmdInfo()
    {
        int[] vs = VirtualScreen();
        var sb = new StringBuilder();
        sb.Append("{\"ok\":true,");
        sb.Append(Quote("helper")).Append(":\"dshell\",");
        sb.Append(Quote("version")).Append(":\"1.0.0\",");
        sb.Append(Kv("os", Environment.OSVersion.VersionString)).Append(',');
        sb.Append(Kv("runtime", RuntimeInformation.FrameworkDescription)).Append(',');
        sb.Append(Quote("session")).Append(':').Append(Process.GetCurrentProcess().SessionId).Append(',');
        sb.Append(Quote("interactive")).Append(':').Append(Environment.UserInteractive ? "true" : "false").Append(',');
        sb.Append(Quote("virtualScreen")).Append(":{\"x\":").Append(vs[0])
          .Append(",\"y\":").Append(vs[1])
          .Append(",\"width\":").Append(vs[2])
          .Append(",\"height\":").Append(vs[3]).Append("},");
        sb.Append(Quote("foreground")).Append(':').Append(WindowJson(GetAncestor(GetForegroundWindow(), GA_ROOT)));
        sb.Append('}');
        Emit(sb.ToString(), 0);
        return 0;
    }

    private static int CmdMove(Args args)
    {
        int x = args.Int("x", int.MinValue);
        int y = args.Int("y", int.MinValue);
        if (x != int.MinValue && y != int.MinValue) MoveTo(x, y);
        else MoveBy(args.Int("dx", 0), args.Int("dy", 0));
        Emit(CursorJson(), 0);
        return 0;
    }

    private static int CmdClick(Args args)
    {
        int x = args.Int("x", int.MinValue);
        int y = args.Int("y", int.MinValue);
        string button = args.Str("button", "left");
        int count = Math.Max(1, Math.Min(5, args.Int("count", 1)));
        int delay = Math.Max(0, Math.Min(2000, args.Int("delayMs", 40)));

        if (x != int.MinValue && y != int.MinValue)
        {
            MoveTo(x, y);
            System.Threading.Thread.Sleep(Math.Max(10, delay));
        }

        for (int i = 0; i < count; i++)
        {
            ButtonDown(button);
            System.Threading.Thread.Sleep(delay);
            ButtonUp(button);
            if (i + 1 < count) System.Threading.Thread.Sleep(delay);
        }

        POINT p;
        GetCursorPos(out p);
        Emit("{\"ok\":true," + Kv("button", button) + ",\"count\":" + count
             + ",\"x\":" + p.X + ",\"y\":" + p.Y + "}", 0);
        return 0;
    }

    private static int CmdScroll(Args args)
    {
        int amount = args.Int("amount", -3);
        bool horizontal = args.Bool("horizontal", false);
        int x = args.Int("x", int.MinValue);
        int y = args.Int("y", int.MinValue);

        if (x != int.MinValue && y != int.MinValue)
        {
            MoveTo(x, y);
            System.Threading.Thread.Sleep(20);
        }

        uint flag = horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL;
        uint data = unchecked((uint)(amount * 120));
        SendMouse(new INPUT[] { MouseInput(0, 0, data, flag) });
        Emit("{\"ok\":true,\"amount\":" + amount + ",\"horizontal\":"
             + (horizontal ? "true" : "false") + "}", 0);
        return 0;
    }

    private static int CmdDrag(Args args)
    {
        int x1 = args.Int("x1", 0);
        int y1 = args.Int("y1", 0);
        int x2 = args.Int("x2", 0);
        int y2 = args.Int("y2", 0);
        string button = args.Str("button", "left");
        int steps = Math.Max(2, Math.Min(200, args.Int("steps", 16)));
        int delay = Math.Max(0, Math.Min(500, args.Int("delayMs", 12)));

        MoveTo(x1, y1);
        System.Threading.Thread.Sleep(30);
        ButtonDown(button);
        for (int i = 1; i <= steps; i++)
        {
            MoveTo(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
            System.Threading.Thread.Sleep(delay);
        }
        ButtonUp(button);

        Emit("{\"ok\":true,\"from\":{\"x\":" + x1 + ",\"y\":" + y1 + "},\"to\":{\"x\":"
             + x2 + ",\"y\":" + y2 + "}}", 0);
        return 0;
    }

    private static bool IsModifier(string name)
    {
        foreach (string m in ModifierNames)
            if (string.Equals(m, name, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    private static bool ConsoleKeyCode(string combo, out string code)
    {
        // The characters conhost itself translates back into keystrokes.
        code = "";
        if (string.IsNullOrEmpty(combo)) return false;
        string c = combo.Trim().ToLowerInvariant();
        if (c == "enter" || c == "return") { code = "\r"; return true; }
        if (c == "tab") { code = "\t"; return true; }
        if (c == "backspace") { code = "\b"; return true; }
        if (c == "esc" || c == "escape") { code = "\u001b"; return true; }
        if (c == "up") { code = "\u001b[A"; return true; }
        if (c == "down") { code = "\u001b[B"; return true; }
        if (c == "right") { code = "\u001b[C"; return true; }
        if (c == "left") { code = "\u001b[D"; return true; }
        return false;
    }

    private static int CmdKey(Args args)
    {
        // [key-into-console-v2] A console does not read keys, it reads
        // characters: conhost turns a few control codes back into the
        // keystroke (CR, LF, Tab, Backspace, ESC and the CSI-style arrows),
        // and everything else is text. That is the only reliable path when
        // another window holds the foreground, because injection has to own
        // the focus and this does not. Plain letters are left to injection,
        // where they already arrive intact.
        string keyComboRaw = args.Str("combo", "");
        IntPtr keyWindow = ResolveWindow(args);
        if (keyWindow != IntPtr.Zero && keyComboRaw.IndexOf('+') < 0 && ClassOf(keyWindow) == "ConsoleWindowClass")
        {
            string keyCode;
            if (ConsoleKeyCode(keyComboRaw, out keyCode))
            {
                string keyReason;
                IntPtr keyConsole = OpenConsoleInput(keyWindow, out keyReason);
                if (keyConsole != IntPtr.Zero)
                {
                    int keyRepeat = Math.Max(1, Math.Min(50, args.Int("repeat", 1)));
                    int keySent = 0;
                    for (int r = 0; r < keyRepeat; r++)
                    {
                        for (int c = 0; c < keyCode.Length; c++)
                        {
                            if (WriteConsoleChar(keyConsole, keyCode[c])) keySent++;
                        }
                    }
                    CloseHandle(keyConsole);
                    Emit("{" + Quote("ok") + ":true," + Quote("characters") + ":" + keySent
                         + "," + Quote("via") + ":" + Quote("console-buffer")
                         + "," + Quote("consolePath") + ":" + Quote(keyReason)
                         + "," + Quote("combo") + ":" + Quote(keyComboRaw) + "}", 0);
                    return 0;
                }
            }
        }
        string combo = args.Str("combo", "");
        int repeat = Math.Max(1, Math.Min(50, args.Int("repeat", 1)));
        int delay = Math.Max(0, Math.Min(2000, args.Int("delayMs", 30)));
        if (combo.Length == 0) throw new ArgumentException("combo is empty");

        string[] parts = combo.Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0) throw new ArgumentException("combo is empty");

        for (int r = 0; r < repeat; r++)
        {
            var held = new List<string>();
            for (int i = 0; i < parts.Length; i++)
            {
                // "ctrl+" (trailing plus) arrives as an empty part -> key '+'.
                string part = parts[i].Trim();
                if (part.Length == 0) part = "+";
                bool isLast = i == parts.Length - 1;
                if (!isLast || IsModifier(part))
                {
                    SendKeys(KeyInputs(part, true));
                    held.Add(part);
                    System.Threading.Thread.Sleep(10);
                }
                else
                {
                    SendKeys(KeyInputs(part, true));
                    System.Threading.Thread.Sleep(delay);
                    SendKeys(KeyInputs(part, false));
                }
            }
            for (int i = held.Count - 1; i >= 0; i--)
            {
                SendKeys(KeyInputs(held[i], false));
                System.Threading.Thread.Sleep(10);
            }
            if (r + 1 < repeat) System.Threading.Thread.Sleep(delay);
        }

        Emit("{\"ok\":true," + Kv("combo", combo) + ",\"repeat\":" + repeat + "}", 0);
        return 0;
    }

    private static int CmdType(Args args)
    {
        string text = args.Str("text", "");
        int delay = Math.Max(0, Math.Min(1000, args.Int("delayMs", 8)));
        bool enter = args.Bool("enter", false);
        IntPtr target = ResolveWindow(args);

        // [console-input-v2] A console reads its input buffer, not the
        // keyboard: writing there keeps text exactly as sent, while injection
        // loses punctuation and non-ASCII on this machine's layout. Other
        // windows keep the injection path.
        if (target != IntPtr.Zero)
        {
            uint targetPid;
            GetWindowThreadProcessId(target, out targetPid);
            ConsoleTargetPid = targetPid;
            EnsureUtf8Console(targetPid);
        }

        // [wmchar-primary-v1] A console takes text through its message queue:
        // WM_CHAR is the very message conhost posts when a key is typed, so
        // posting it needs no focus, no attach and no layout - and it carries
        // the character itself, which is why CJK arrives intact. Input records
        // written to CONIN$ are accepted and then ignored here, so this is the
        // route that actually reaches the shell.
        if (target != IntPtr.Zero && ClassOf(target) == "ConsoleWindowClass")
        {
            int posted = 0;
            for (int i = 0; i < text.Length; i++)
            {
                char pc = text[i];
                if (pc == '\n' || pc == '\r')
                {
                    if (i + 1 < text.Length && (text[i + 1] == '\n' || text[i + 1] == '\r')) continue;
                    pc = '\r';
                }
                if (PostMessageW(target, WM_CHAR, new IntPtr(pc), IntPtr.Zero)) posted++;
                if (delay > 0) System.Threading.Thread.Sleep(delay);
            }
            if (enter) { PostEnter(target); posted++; }
            Emit("{" + Quote("ok") + ":true," + Quote("characters") + ":" + posted
                 + "," + Quote("via") + ":" + Quote("wm-char") + "}", 0);
            return 0;
        }

        // [conin-attached-only-v1] Only a handle into the target console works:
        // a CONIN$ opened against our own console accepts every write and
        // delivers none, which looks exactly like silent typing.
        string consoleReason;
        IntPtr consoleIn = OpenConsoleInput(target, out consoleReason);
        // [type-via-v1] The transport is reported honestly: a handle opened
        // against our own console is not a route into the target window.
        if (consoleReason != "attached-conin")
        {
            if (consoleIn != IntPtr.Zero) { CloseHandle(consoleIn); consoleIn = IntPtr.Zero; }
            if (target != IntPtr.Zero) SetForegroundWindow(target);
        }
        int sent = 0;
        try
        {
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (consoleIn != IntPtr.Zero)
                {
                    WriteConsoleChar(consoleIn, ch == '\n' ? '\r' : ch);
                }
                else if (ch == '\n')
                {
                    SendKeys(KeyInputs("enter", true));
                    SendKeys(KeyInputs("enter", false));
                }
                else if (ch == '\t')
                {
                    SendKeys(KeyInputs("tab", true));
                    SendKeys(KeyInputs("tab", false));
                }
                else
                {
                    if (ch >= 0x7F)
                    {
                        // [type-fix-v1] A console receives one key at a time, so each
                        // character is sent on its own, then given time to land.
                        // Batched runs lost their first character at the
                        // console boundary, which is how a command could
                        // arrive with the initial letter missing.
                        SendText(ch.ToString());
                        System.Threading.Thread.Sleep(Math.Max(delay, 12));
                    }
                    else
                    {
                        if (ch == '"' || ch == '\'')
                    {
        // [quotes-v1] A dead key does not commit; text does.
                        SendText(ch.ToString());
                        System.Threading.Thread.Sleep(Math.Max(delay, 12));
                    }
                    else
                    {
                        SendKeys(CharInputs(ch));
                    }
                    }
                }
                sent++;
                if (delay > 0) System.Threading.Thread.Sleep(delay);
            }
            if (enter)
            {
                if (consoleIn != IntPtr.Zero)
                {
                    WriteConsoleChar(consoleIn, '\r');
                }
                else
                {
                    SendKeys(KeyInputs("enter", true));
                    SendKeys(KeyInputs("enter", false));
                }
            }
        }
        finally
        {
            if (consoleIn != IntPtr.Zero) CloseHandle(consoleIn);
        }

        string via = consoleIn != IntPtr.Zero ? "console-buffer" : "inject";
        Emit("{" + Quote("ok") + ":true," + Quote("characters") + ":" + sent
             + "," + Quote("via") + ":" + Quote(via)
             + "," + Quote("consolePath") + ":" + Quote(consoleReason) + "}", 0);
        return 0;
    }

    // [input-cp-v1] A console decodes inbound characters with its input
    // code page. On this machine that is GBK, so anything outside it arrived
    // as '?'. Switching the target console to UTF-8 fixes it; the change is
    // per-console, so it is applied right before typing rather than once.
    private static uint ConsoleTargetPid;

    private static IntPtr FindWindowForProcess(uint pid)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint owner;
            GetWindowThreadProcessId(hWnd, out owner);
            if (owner != pid) return true;
            if (!IsRealWindow(hWnd)) return true;
            found = hWnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    private static IntPtr OpenConsoleInputByPid(uint pid)
    {
        IntPtr window = FindWindowForProcess(pid);
        string reason;
        return OpenConsoleInput(window, out reason);
    }

    private static void EnsureUtf8Console(uint pid)
    {
        if (pid == 0 || GetCurrentProcessId() == pid) return;
        // [utf8-console-v2] AttachConsole is refused for shells started by
        // another elevated process, and this helper is exactly that case, so
        // the code page has to come from the launch itself (see CmdStart).
        // Kept for the sessions we do own.
        if (!AttachConsole(pid)) return;
        try
        {
            SetConsoleCP(65001);
            SetConsoleOutputCP(65001);
        }
        finally
        {
            FreeConsole();
        }
    }

    private static IntPtr OpenConsoleInput(IntPtr hWnd, out string reason)
    {
        // [conin-routes-v1] Reaching another console has no single reliable
        // route: AttachConsole is refused for shells owned by a different
        // elevated process, while a bare CONIN$ works only for a console this
        // process is already attached to. Try what is available and report
        // which one answered.
        reason = "no-window";
        if (hWnd == IntPtr.Zero) return IntPtr.Zero;

        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid == 0)
        {
            reason = "no-process";
            return IntPtr.Zero;
        }

        if (GetCurrentProcessId() == pid)
        {
            reason = "std-handle";
            return GetStdHandle(STD_INPUT_HANDLE_ID);
        }

        if (AttachConsole(pid))
        {
            IntPtr attached = CreateFileW("CONIN$", GENERIC_WRITE | GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            int attachedError = Marshal.GetLastWin32Error();
            FreeConsole();
            if (attached != IntPtr.Zero && attached != INVALID_HANDLE_VALUE)
            {
                reason = "attached-conin";
                return attached;
            }
            reason = "attach-open-failed:" + attachedError;
        }
        else
        {
            int attachError = Marshal.GetLastWin32Error();
            reason = "attach-denied:" + attachError;

            IntPtr own = CreateFileW("CONIN$", GENERIC_WRITE | GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            if (own != IntPtr.Zero && own != INVALID_HANDLE_VALUE)
            {
                reason = "own-conin";
                return own;
            }
            reason = "attach-denied:" + attachError + ",conin:" + Marshal.GetLastWin32Error();
        }

        return IntPtr.Zero;
    }

    private static int CmdChar(Args args)
    {
        // [wmchar-v2] WM_CHAR in, one character at a time, straight to the
        // console window's message queue. Text arrives exactly as written.
        string text = args.Str("text", "");
        int delay = Math.Max(0, Math.Min(1000, args.Int("delayMs", 10)));
        bool enter = args.Bool("enter", false);
        IntPtr window = ResolveWindow(args);
        if (window == IntPtr.Zero) throw new ArgumentException("target window not found");
        int posted = 0;
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if (ch == '\n') ch = '\r';
            if (PostMessageW(window, WM_CHAR, new IntPtr(ch), IntPtr.Zero)) posted++;
            if (delay > 0) System.Threading.Thread.Sleep(delay);
        }
        if (enter) { PostEnter(window); posted++; }
        Emit("{" + Quote("ok") + ":true," + Quote("posted") + ":" + posted
             + "," + Quote("via") + ":" + Quote("wm-char") + "}", 0);
        return 0;
    }

    private static void PostEnter(IntPtr window)
    {
        // [enter-as-key-v1] A CR character is not the same thing as pressing
        // Enter: conhost turns WM_CHAR 0x0D into a literal character, so the
        // line sat unsent and PowerShell showed a stray letter instead of
        // running the command. A key down/up pair carrying the Return scan
        // code is what the console expands into a real submit.
        PostMessageW(window, WM_KEYDOWN, new IntPtr(0x0D), new IntPtr(0x001C0001));
        System.Threading.Thread.Sleep(20);
        PostMessageW(window, WM_KEYUP, new IntPtr(0x0D), new IntPtr(unchecked((long)0xC01C0001)));
    }
    private static IntPtr ResolveWindow(Args args)
    {
        // [foreground-default-v1] "The window" with no selector means the one
        // the user is looking at. Enumeration order starts with 1x1 helper
        // windows owned by explorer, and acting on those is never the intent.
        if (args.Has("hwnd")) return new IntPtr((long)args.Int("hwnd", 0));
        bool hasPattern = args.Has("title") || args.Has("process") || args.Has("className");
        if (!hasPattern)
        {
            IntPtr foreground = GetAncestor(GetForegroundWindow(), GA_ROOT);
            return IsRealWindow(foreground) ? foreground : IntPtr.Zero;
        }
        return FindTarget(args.Str("title", null), args.Str("process", null), args.Str("className", null));
    }

    // [skip-tiny-windows-v1] Window enumeration yields 1x1 invisible helpers
    // before the real windows; a match on one of them is a false positive.
    private static bool HasArea(IntPtr hWnd)
    {
        RECT area;
        if (!GetWindowRect(hWnd, out area)) return false;
        return (area.Right - area.Left) >= 16 && (area.Bottom - area.Top) >= 16;
    }

    private static int CmdFocus(Args args)
    {
        IntPtr hWnd = ResolveWindow(args);
        bool focused = false;
        if (hWnd != IntPtr.Zero)
        {
            if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
            focused = SetForegroundWindow(hWnd);
            System.Threading.Thread.Sleep(80);
        }

        IntPtr foreground = GetAncestor(GetForegroundWindow(), GA_ROOT);
        bool ok = hWnd != IntPtr.Zero && (focused || foreground == hWnd);
        Emit("{\"ok\":" + (ok ? "true" : "false") + ",\"focused\":" + (focused ? "true" : "false")
             + ",\"foreground\":" + WindowJson(foreground)
             + ",\"target\":" + WindowJson(hWnd) + "}", ok ? 0 : 1);
        return ok ? 0 : 1;
    }

    private static int CmdWindows(Args args)
    {
        string title = args.Str("title", null);
        string process = args.Str("process", null);
        int limit = Math.Max(1, Math.Min(500, args.Int("limit", 80)));

        var rows = new List<string>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            if (rows.Count >= limit) return false;
            if (!Matches(hWnd, title, process, null)) return true;
            rows.Add(WindowJson(hWnd));
            return true;
        }, IntPtr.Zero);

        var sb = new StringBuilder();
        sb.Append("{\"ok\":true,\"count\":").Append(rows.Count).Append(",\"windows\":[");
        for (int i = 0; i < rows.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(rows[i]);
        }
        sb.Append("]}");
        Emit(sb.ToString(), 0);
        return 0;
    }

    // ---- Console observation ---------------------------------------------
    //
    // A console window's text lives in the ConPTY/ConDrv buffer. UI Automation
    // exposes it exactly, with no OCR: the console element implements
    // ITextProvider, and the whole buffer is DocumentRange.GetText(). When it
    // does not (some third-party terminals), we report uia-unavailable and the
    // caller stops waiting for a sentinel instead of hanging until timeout.

    private static int CmdScreen(Args args)
    {
        IntPtr hWnd = ResolveWindow(args);
        if (hWnd == IntPtr.Zero) throw new ArgumentException("no matching window found");

        object element;
        object pattern;
        string why;
        if (!TryGetTextPattern(hWnd, out element, out pattern, out why))
        {
            Emit("{\"ok\":false,\"error\":{\"code\":\"uia-unavailable\",\"message\":" + Quote(why) + "}}", 0);
            return 0;
        }

        string text = ReadDocumentText(pattern);
        Emit("{\"ok\":true,\"backend\":\"uia\",\"hwnd\":" + hWnd.ToInt64() + ",\"text\":" + Quote(text) + "}", 0);
        return 0;
    }

    private static bool TryGetTextPattern(IntPtr hWnd, out object element, out object pattern, out string why)
    {
        element = null;
        pattern = null;
        why = "";
        try
        {
            // Late-bound COM: the UIAutomationClient typelib is not present on
            // every SKU, and a compile-time reference would make the helper
            // refuse to build there. Everything below is reflected.
            Type automationType = Type.GetTypeFromProgID("UIAutomationClient.CUIAutomation");
            if (automationType == null)
            {
                why = "UI Automation client is not registered on this machine";
                return false;
            }

            object automation = Activator.CreateInstance(automationType);
            object root = automationType.InvokeMember(
                "ElementFromHandle", BindingFlags.InvokeMethod, null, automation, new object[] { hWnd });
            if (root == null)
            {
                why = "UI Automation could not find an element for hwnd " + hWnd.ToInt64();
                return false;
            }

            // Breadth-first over the raw view. A console window hosts a
            // Document child that owns the text buffer; the top-level element
            // never has the text pattern itself.
            var queue = new Queue<object>();
            var seen = new HashSet<string>();
            queue.Enqueue(root);
            int visited = 0;
            object candidate = null;

            while (queue.Count > 0 && visited < 400 && candidate == null)
            {
                visited++;
                object node = queue.Dequeue();
                string key = "";
                try
                {
                    object runtimeId = node.GetType().InvokeMember(
                        "GetRuntimeId", BindingFlags.InvokeMethod, null, node, null);
                    if (runtimeId != null)
                    {
                        Array ids = runtimeId as Array;
                        if (ids != null)
                        {
                            var sb = new StringBuilder();
                            foreach (object part in ids) sb.Append(Convert.ToString(part)).Append('|');
                            key = sb.ToString();
                        }
                    }
                }
                catch
                {
                    /* nodes without runtime ids cannot be deduped; inspect them anyway */
                }
                if (key.Length > 0 && !seen.Add(key)) continue;

                if (HasTextPattern(node)) candidate = node;
                else EnqueueChildren(node, queue);
            }

            if (candidate == null)
            {
                why = "this console does not expose a text pattern (screen readback unavailable)";
                return false;
            }

            try
            {
                pattern = candidate.GetType().InvokeMember(
                    "GetCurrentPattern", BindingFlags.InvokeMethod, null, candidate, new object[] { 10014 });
            }
            catch
            {
                pattern = null;
            }
            if (pattern == null)
            {
                why = "the console's text element refused its text pattern";
                return false;
            }
            element = candidate;
            return true;
        }
        catch (Exception ex)
        {
            Exception inner = ex is TargetInvocationException && ex.InnerException != null ? ex.InnerException : ex;
            why = "UI Automation failed: " + inner.Message;
            return false;
        }
    }
    private static bool HasTextPattern(object node)
    {
        try
        {
            object supported = node.GetType().InvokeMember(
                "GetSupportedPatterns", BindingFlags.InvokeMethod, null, node, null);
            Array patterns = supported as Array;
            if (patterns == null) return false;
            foreach (object entry in patterns)
            {
                if (entry == null) continue;
                object value = entry.GetType().InvokeMember(
                    "ProgrammaticName", BindingFlags.GetProperty, null, entry, null);
                string name = Convert.ToString(value);
                if (name == "TextPatternIdentifiers.Pattern") return true;
            }
        }
        catch
        {
            /* an uninspectable node simply fails the check */
        }
        return false;
    }

    private static void EnqueueChildren(object node, Queue<object> queue)
    {
        try
        {
            // Walker from a fresh automation object: TreeWalker.RawViewWalker,
            // used only to step through siblings in tree order.
            object walkerType = Type.GetTypeFromProgID("UIAutomationClient.CUIAutomation");
            if (walkerType == null) return;
        }
        catch
        {
            /* fall through to the cache request path */
        }

        try
        {
            Type rawWalker = null;
            foreach (Assembly assembly in AppDomain.CurrentDomain.GetAssemblies())
            {
                Type found = assembly.GetType("System.Windows.Automation.TreeWalker", false);
                if (found != null) { rawWalker = found; break; }
            }
            if (rawWalker == null) rawWalker = Type.GetType("System.Windows.Automation.TreeWalker, UIAutomationClient", false);
            if (rawWalker == null) return;

            object walker = null;
            foreach (string field in new string[] { "RawViewWalker", "ControlViewWalker" })
            {
                try
                {
                    object value = rawWalker.InvokeMember(field, BindingFlags.GetProperty | BindingFlags.Static, null, null, null);
                    if (value != null) { walker = value; break; }
                }
                catch
                {
                    /* try the next walker */
                }
            }
            if (walker == null) return;

            object child = walker.GetType().InvokeMember(
                "GetFirstChild", BindingFlags.InvokeMethod, null, walker, new object[] { node });
            int guard = 0;
            while (child != null && guard++ < 100)
            {
                queue.Enqueue(child);
                child = walker.GetType().InvokeMember(
                    "GetNextSibling", BindingFlags.InvokeMethod, null, walker, new object[] { child });
            }
        }
        catch
        {
            /* no children reachable: the walk just stops here */
        }
    }
    private static string ReadDocumentText(object pattern)
    {
        try
        {
            object document = pattern.GetType().InvokeMember(
                "DocumentRange", BindingFlags.GetProperty, null, pattern, null);
            if (document == null) return "";
            object text = document.GetType().InvokeMember(
                "GetText", BindingFlags.InvokeMethod, null, document, new object[] { -1 });
            return Convert.ToString(text);
        }
        catch (Exception ex)
        {
            Exception inner = ex is TargetInvocationException && ex.InnerException != null ? ex.InnerException : ex;
            return "[readback failed: " + inner.Message + "]";
        }
    }

    private static int CmdClose(Args args)
    {
        long hwndValue = args.Int("hwnd", 0);
        int pid = args.Int("pid", 0);
        bool closed = false;

        if (hwndValue != 0)
        {
            IntPtr hWnd = new IntPtr(hwndValue);
            if (IsWindow(hWnd))
            {
                // Post WM_CLOSE so the shell can run its own exit handling;
                // fall back to terminating the pid if it ignores that.
                PostMessage(hWnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                for (int i = 0; i < 30 && IsWindow(hWnd); i++) System.Threading.Thread.Sleep(50);
                closed = !IsWindow(hWnd);
            }
        }

        if (!closed && pid > 0)
        {
            try
            {
                using (Process proc = Process.GetProcessById(pid))
                {
                    proc.Kill();
                    closed = true;
                }
            }
            catch (Exception ex)
            {
                Emit("{\"ok\":false,\"error\":{\"code\":\"close-failed\",\"message\":" + Quote(ex.Message) + "}}", 1);
                return 1;
            }
        }

        Emit("{\"ok\":true,\"closed\":" + (closed ? "true" : "false") + "}", 0);
        return 0;
    }

    private static int CmdSleep(Args args)
    {
        int ms = Math.Max(0, Math.Min(60000, args.Int("ms", 100)));
        System.Threading.Thread.Sleep(ms);
        Emit("{\"ok\":true,\"ms\":" + ms + "}", 0);
        return 0;
    }

    private static int CmdRun(Args args)
    {
        string shell = (args.Str("shell", "cmd") ?? "cmd").ToLowerInvariant();
        string commandLine = args.Str("command", args.Str("commandLine", ""));
        string workdir = args.Str("workdir", null);
        bool hidden = args.Bool("hidden", true);
        bool elevated = args.Bool("elevated", false);
        if (string.IsNullOrEmpty(commandLine)) throw new ArgumentException("command is empty");

        string exe;
        string psi;
        switch (shell)
        {
            case "cmd":
                exe = "cmd.exe";
                psi = "/d /s /c " + commandLine;
                break;
            case "powershell":
                exe = "powershell.exe";
                psi = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command " + commandLine;
                break;
            case "pwsh":
                exe = "pwsh.exe";
                psi = "-NoLogo -NoProfile -NonInteractive -Command " + commandLine;
                break;
            case "wsl":
                exe = "wsl.exe";
                psi = commandLine;
                break;
            default:
                exe = shell;
                psi = commandLine;
                break;
        }

        ProcessStartInfo info = new ProcessStartInfo();
        info.FileName = exe;
        info.Arguments = psi;
        info.UseShellExecute = true;
        info.CreateNoWindow = hidden;
        info.WindowStyle = hidden ? ProcessWindowStyle.Hidden : ProcessWindowStyle.Normal;
        if (elevated) info.Verb = "runas";
        if (!string.IsNullOrEmpty(workdir)) info.WorkingDirectory = workdir;

        Process proc = Process.Start(info);
        Emit("{\"ok\":true," + Kv("shell", shell) + ",\"pid\":" + (proc == null ? 0 : proc.Id)
             + ",\"hidden\":" + (hidden ? "true" : "false")
             + ",\"elevated\":" + (elevated ? "true" : "false") + "}", 0);
        return 0;
    }
}
