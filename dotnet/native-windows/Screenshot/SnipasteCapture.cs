using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Media.Imaging;
using Microsoft.Win32;

namespace CyreneNative.Screenshot;

/// <summary>
/// Snipaste 命令行截图（cyrene-native --snipaste-capture）。
///
/// 一次性进程：探测 Snipaste → 确保常驻进程在跑 → 调
/// `Snipaste.exe snip --block -o clipboard` → 用剪贴板差值判定成功/取消 →
/// 落盘 PNG → stdout 输出单行 JSON。
///
/// 参数：
///   --output-dir &lt;dir&gt;          截图目录（clipboard-and-file 模式必填）
///   --mode clipboard-only|clipboard-and-file   默认 clipboard-and-file
///   --snipaste-path &lt;exe&gt;       显式路径（设置里手填；填了不回退自动探测）
///   --timeout-ms &lt;n&gt;            单次截图交互硬上限，默认 10 分钟
///   --resident-timeout-ms &lt;n&gt;   拉起常驻进程后的就绪等待上限，默认 8 秒
///
/// 输出（stdout 单行 JSON；诊断走 stderr）：
///   {"ok":true,"filePath":"...","width":800,"height":600}
///   {"ok":false,"error":"SNIPASTE_NOT_FOUND|SNIPASTE_START_FAILED|SNIPASTE_CLI_UNSUPPORTED|SNIPASTE_TIMEOUT|SCREENSHOT_CANCELLED|INVALID_SNIPASTE_IMAGE|SNIPASTE_FAILED","message":"..."}
///
/// STA：Main 带 [STAThread]，剪贴板访问必须在调用线程完成（本类全程同步）。
/// </summary>
internal static class SnipasteCapture
{
    private const string ExeName = "Snipaste.exe";

    private sealed record CaptureOptions(
        string OutputDir,
        string Mode,
        string? SnipastePath,
        int TimeoutMs,
        int ResidentTimeoutMs);

    private sealed record CaptureResult(string? FilePath, int Width, int Height);

    private sealed class SnipasteCaptureException(string code, string message) : Exception(message)
    {
        public string Code { get; } = code;
    }

    public static int Run(string[] args)
    {
        CaptureOptions options;
        try
        {
            options = ParseArgs(args);
        }
        catch (Exception ex)
        {
            WriteResult(false, "SNIPASTE_ARGS_INVALID", ex.Message, null, 0, 0);
            return 0;
        }

        try
        {
            var result = Capture(options);
            WriteResult(true, null, null, result.FilePath, result.Width, result.Height);
        }
        catch (SnipasteCaptureException ex)
        {
            WriteResult(false, ex.Code, ex.Message, null, 0, 0);
        }
        catch (Exception ex)
        {
            WriteResult(false, "SNIPASTE_FAILED", ex.Message, null, 0, 0);
        }
        return 0;
    }

    private static CaptureOptions ParseArgs(string[] args)
    {
        string? outputDir = null;
        var mode = "clipboard-and-file";
        string? snipastePath = null;
        var timeoutMs = 10 * 60_000;
        var residentTimeoutMs = 8_000;

        for (var i = 1; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--output-dir":
                    outputDir = RequireValue(args, ref i);
                    break;
                case "--mode":
                    mode = RequireValue(args, ref i);
                    break;
                case "--snipaste-path":
                    snipastePath = RequireValue(args, ref i);
                    break;
                case "--timeout-ms":
                    if (!int.TryParse(RequireValue(args, ref i), out timeoutMs) || timeoutMs < 1000)
                        throw new ArgumentException("--timeout-ms 必须是 ≥1000 的整数");
                    break;
                case "--resident-timeout-ms":
                    if (!int.TryParse(RequireValue(args, ref i), out residentTimeoutMs) || residentTimeoutMs < 500)
                        throw new ArgumentException("--resident-timeout-ms 必须是 ≥500 的整数");
                    break;
                default:
                    throw new ArgumentException($"未知参数: {args[i]}");
            }
        }

        if (mode is not ("clipboard-only" or "clipboard-and-file"))
            throw new ArgumentException($"--mode 只能是 clipboard-only 或 clipboard-and-file，收到: {mode}");
        if (mode == "clipboard-and-file" && string.IsNullOrWhiteSpace(outputDir))
            throw new ArgumentException("clipboard-and-file 模式必须提供 --output-dir");

        return new CaptureOptions((outputDir ?? "").Trim(), mode, snipastePath, timeoutMs, residentTimeoutMs);
    }

    private static string RequireValue(string[] args, ref int index)
    {
        if (index + 1 >= args.Length) throw new ArgumentException($"{args[index]} 缺少参数值");
        index++;
        return args[index];
    }

    private static CaptureResult Capture(CaptureOptions options)
    {
        var exe = ResolveSnipasteExe(options.SnipastePath)
            ?? throw new SnipasteCaptureException(
                "SNIPASTE_NOT_FOUND",
                "未检测到 Snipaste，请在设置中填写 Snipaste.exe 路径");

        // 版本预检（#178 / !180 复审）：`--block` 自 Snipaste 2.11 起提供（稳定版
        // 同样支持，不能再按 Beta 标记判定）。低于 2.11（含旧 Beta）收到参数会让
        // Snipaste 弹"命令行参数错误"；预检命中低版本时给可读错误，不再触发弹窗。
        var cliSupport = DetectCliSupport(exe);
        if (cliSupport == CliSupport.Unsupported)
        {
            throw new SnipasteCaptureException(
                "SNIPASTE_CLI_UNSUPPORTED",
                "当前 Snipaste 版本低于 2.11，不支持命令行截图（需 Snipaste 2.11 及以上版本）。请升级 Snipaste，或改用系统截图后粘贴。");
        }

        EnsureResidentRunning(exe, options.ResidentTimeoutMs);

        var before = TryReadClipboardPng();

        var sw = Stopwatch.StartNew();
        using var process = StartSnipCommand(exe);
        if (!process.WaitForExit(options.TimeoutMs))
        {
            TryKill(process);
            throw new SnipasteCaptureException("SNIPASTE_TIMEOUT", "Snipaste 截图等待超时");
        }

        var exitCode = process.ExitCode;
        var after = TryReadClipboardPng();
        if (after is null || (before is not null && before.AsSpan().SequenceEqual(after)))
        {
            // 行为探测兜底（#178）：版本读不出（Unknown）时，"CLI 进程秒退 +
            // 剪贴板无变化"大概率是低于 2.11 的版本拒绝 `--block`（弹窗后退出），
            // 报可读的 CLI 不支持而非误导性的"已取消"。
            // !180 P1-1 收窄（与 TS 侧对齐）：「转发给常驻进程后立即退出」也是
            // 秒退（exit 0），用户选区超过等待窗时剪贴板尚无变化；加退出码判别——
            // 转发成功/主动取消 exit 0 保持取消语义，非零退出才报不支持。
            if (cliSupport == CliSupport.Unknown && sw.ElapsedMilliseconds < QuickExitMs && exitCode != 0)
            {
                throw new SnipasteCaptureException(
                    "SNIPASTE_CLI_UNSUPPORTED",
                    "Snipaste 未接受命令行截图参数（CLI 进程秒退且剪贴板无变化，可能版本低于 2.11）。请升级 Snipaste，或改用系统截图后粘贴。");
            }
            throw new SnipasteCaptureException("SCREENSHOT_CANCELLED", "已取消截图");
        }

        var size = ReadPngSize(after)
            ?? throw new SnipasteCaptureException("INVALID_SNIPASTE_IMAGE", "剪贴板截图不是有效 PNG");

        string? filePath = null;
        if (options.Mode == "clipboard-and-file")
        {
            Directory.CreateDirectory(options.OutputDir);
            filePath = Path.Combine(options.OutputDir, $"{Guid.NewGuid():D}.png");
            File.WriteAllBytes(filePath, after);
        }

        return new CaptureResult(filePath, size.Width, size.Height);
    }

    private enum CliSupport
    {
        Supported,
        Unsupported,
        Unknown,
    }

    // 秒退阈值：正常截图选区交互远超该时长；CLI 参数被拒时 Snipaste 弹窗后
    // 1.5s 内退出（SnipasteCaptureException 走可读指引，与 TS 侧阈值一致）。
    private const long QuickExitMs = 1500;

    // 官方更新日志 v2.11（2025-12-08）新增命令行选项 `--block [SECONDS]`；
    // 稳定版与 Beta 同源，按版本号阈值 2.11 判定，不再看 Beta 标记。
    private const int BlockMinMajor = 2;
    private const int BlockMinMinor = 11;
    private static readonly Regex VersionPattern = new(@"(\d+)\.(\d+)(?:\.(\d+))?", RegexOptions.Compiled);

    /// <summary>读 exe 版本信息判 CLI 支持度：版本号 >= 2.11 支持 `--block`；
    /// 更低版本（含旧 Beta）不支持；读取失败/无法解析=unknown（走行为探测兜底）。</summary>
    private static CliSupport DetectCliSupport(string exe)
    {
        try
        {
            var info = FileVersionInfo.GetVersionInfo(exe);
            var text = $"{info.ProductVersion} {info.FileVersion}".Trim();
            if (text.Length == 0) return CliSupport.Unknown;
            var match = VersionPattern.Match(text);
            if (!match.Success) return CliSupport.Unknown;
            if (!int.TryParse(match.Groups[1].Value, out var major) ||
                !int.TryParse(match.Groups[2].Value, out var minor))
            {
                return CliSupport.Unknown;
            }
            var supported = major > BlockMinMajor || (major == BlockMinMajor && minor >= BlockMinMinor);
            return supported ? CliSupport.Supported : CliSupport.Unsupported;
        }
        catch
        {
            return CliSupport.Unknown;
        }
    }

    private static Process StartSnipCommand(string exe)
    {
        var startInfo = new ProcessStartInfo(exe, "snip --block -o clipboard")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        return Process.Start(startInfo)
            ?? throw new SnipasteCaptureException("SNIPASTE_START_FAILED", "无法启动 Snipaste");
    }

    private static void TryKill(Process process)
    {
        try { process.Kill(entireProcessTree: true); }
        catch { /* 已退出 */ }
    }

    // ── 常驻进程 ─────────────────────────────────────────────

    private static void EnsureResidentRunning(string exe, int timeoutMs)
    {
        if (IsResidentRunning()) return;
        try
        {
            Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true });
        }
        catch
        {
            // 拉起失败由下方轮询统一报错
        }

        var deadline = Environment.TickCount64 + timeoutMs;
        while (Environment.TickCount64 < deadline)
        {
            Thread.Sleep(250);
            if (IsResidentRunning()) return;
        }
        throw new SnipasteCaptureException("SNIPASTE_START_FAILED", "Snipaste 常驻进程未就绪");
    }

    private static bool IsResidentRunning()
    {
        try
        {
            return Process.GetProcessesByName("Snipaste").Length > 0;
        }
        catch
        {
            return false;
        }
    }

    // ── 探测 ────────────────────────────────────────────────

    private static string? ResolveSnipasteExe(string? explicitPath)
    {
        var explicitClean = Clean(explicitPath);
        if (!string.IsNullOrEmpty(explicitClean)) return File.Exists(explicitClean) ? explicitClean : null;

        var envPath = Clean(Environment.GetEnvironmentVariable("CYRENE_SNIPASTE_PATH"));
        if (!string.IsNullOrEmpty(envPath)) return File.Exists(envPath) ? envPath : null;

        var fromPath = FindInPath();
        if (fromPath is not null) return fromPath;

        foreach (var candidate in CommonCandidates())
        {
            if (File.Exists(candidate)) return candidate;
        }

        return FindInRegistry();
    }

    private static string? Clean(string? value)
    {
        var trimmed = value?.Trim().Trim('"');
        return string.IsNullOrEmpty(trimmed) ? null : trimmed;
    }

    private static string? FindInPath()
    {
        var pathValue = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var entry in pathValue.Split(';'))
        {
            var dir = Clean(entry);
            if (string.IsNullOrEmpty(dir)) continue;
            var candidate = Path.Combine(dir, ExeName);
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private static IEnumerable<string> CommonCandidates()
    {
        var programFiles = Clean(Environment.GetEnvironmentVariable("ProgramFiles"));
        var programFilesX86 = Clean(Environment.GetEnvironmentVariable("ProgramFiles(x86)"));
        var localAppData = Clean(Environment.GetEnvironmentVariable("LOCALAPPDATA"));
        var appData = Clean(Environment.GetEnvironmentVariable("APPDATA"));

        if (programFiles is not null) yield return Path.Combine(programFiles, "Snipaste", ExeName);
        if (programFilesX86 is not null) yield return Path.Combine(programFilesX86, "Snipaste", ExeName);
        if (localAppData is not null)
        {
            yield return Path.Combine(localAppData, "Programs", "Snipaste", ExeName);
            yield return Path.Combine(localAppData, "Microsoft", "WindowsApps", ExeName);
        }
        if (appData is not null) yield return Path.Combine(appData, "Snipaste", ExeName);
    }

    private static string? FindInRegistry()
    {
        var view = Environment.Is64BitOperatingSystem ? RegistryView.Registry64 : RegistryView.Registry32;
        foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        {
            using var baseKey = RegistryKey.OpenBaseKey(hive, view);
            var path = @"Software\Microsoft\Windows\CurrentVersion\Uninstall";
            using var uninstall = baseKey.OpenSubKey(path);
            if (uninstall is null) continue;
            foreach (var subKeyName in uninstall.GetSubKeyNames())
            {
                using var sub = uninstall.OpenSubKey(subKeyName);
                if (sub is null) continue;
                var displayName = sub.GetValue("DisplayName") as string;
                if (displayName is null || !displayName.Contains("Snipaste", StringComparison.OrdinalIgnoreCase)) continue;
                var resolved = ResolveFromUninstallEntry(sub);
                if (resolved is not null) return resolved;
            }
        }
        return null;
    }

    private static string? ResolveFromUninstallEntry(RegistryKey sub)
    {
        var displayIcon = Clean(sub.GetValue("DisplayIcon") as string);
        if (!string.IsNullOrEmpty(displayIcon))
        {
            var withoutIndex = displayIcon.EndsWith(",0", StringComparison.Ordinal)
                ? displayIcon[..^2]
                : displayIcon;
            withoutIndex = Clean(withoutIndex);
            if (!string.IsNullOrEmpty(withoutIndex)
                && File.Exists(withoutIndex)
                && withoutIndex.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                return withoutIndex;
            }
        }

        var installLocation = Clean(sub.GetValue("InstallLocation") as string);
        if (!string.IsNullOrEmpty(installLocation))
        {
            var candidate = installLocation.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                ? installLocation
                : Path.Combine(installLocation, ExeName);
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    // ── 剪贴板 / PNG ─────────────────────────────────────────

    private static byte[]? TryReadClipboardPng()
    {
        for (var attempt = 0; attempt < 3; attempt++)
        {
            try
            {
                var image = Clipboard.GetImage();
                if (image is null) return null;
                var encoder = new PngBitmapEncoder();
                encoder.Frames.Add(BitmapFrame.Create(image));
                using var stream = new MemoryStream();
                encoder.Save(stream);
                return stream.ToArray();
            }
            catch
            {
                Thread.Sleep(100);
            }
        }
        return null;
    }

    private static (int Width, int Height)? ReadPngSize(byte[] buffer)
    {
        if (buffer.Length < 24) return null;
        ReadOnlySpan<byte> signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        for (var i = 0; i < signature.Length; i++)
        {
            if (buffer[i] != signature[i]) return null;
        }
        var width = (buffer[16] << 24) | (buffer[17] << 16) | (buffer[18] << 8) | buffer[19];
        var height = (buffer[20] << 24) | (buffer[21] << 16) | (buffer[22] << 8) | buffer[23];
        if (width <= 0 || height <= 0) return null;
        return (width, height);
    }

    // ── 输出 ────────────────────────────────────────────────

    private static void WriteResult(bool ok, string? error, string? message, string? filePath, int width, int height)
    {
        var payload = JsonSerializer.Serialize(new
        {
            ok,
            error,
            message,
            filePath,
            width,
            height,
        });
        Console.Out.WriteLine(payload);
        Console.Out.Flush();
    }
}
