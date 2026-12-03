<#
.SYNOPSIS
    一键启动 AegistonDoc 全部 6 个本地开发服务，统一聚合终端日志与日志文件，并在 CTRL+C 时彻底清理全部子进程树。

.DESCRIPTION
    默认启动以下 6 个服务：
      1. collab-web    (Vite,   默认端口 5173)
      2. kb-web        (Vite,   默认端口 5174)
      3. docx-sidecar  (Hono,   默认端口 3000)
      4. collab-server (Uvicorn,默认端口 8000)
      5. kb-server     (Uvicorn,默认端口 8001)
      6. kb-workers    (Celery Worker, solo 池)

    日志策略：
      - 终端实时彩色聚合显示所有服务的 stdout/stderr
      - 全盘日志落盘至 <LOG_DIR>\<service>-<YYYY-MM-DD>.log 及 <LOG_DIR>\all-services-<YYYY-MM-DD>.log
      - 数据库日志维持项目现有的 ERROR 级别入库机制（collab-server -> collab_dev.system_error_logs，kb-server -> kb_dev.system_error_logs）

    停止机制：
      - 使用 Windows Job Object (KILL_ON_JOB_CLOSE) + CTRL+C 拦截 + taskkill /T /F 双重兜底，
        确保 CTRL+C 或关闭终端窗口时不会残留 Uvicorn reloader / Vite / tsx / Node / Celery 孤儿进程。

.EXAMPLE
    .\scripts\start-dev.ps1

.EXAMPLE
    .\scripts\start-dev.ps1 -Services collab-server,kb-server,collab-web

.EXAMPLE
    .\scripts\start-dev.ps1 -NoReload -FailFast
#>
[CmdletBinding()]
param(
    [string[]]$Services = @('collab-web', 'kb-web', 'docx-sidecar', 'collab-server', 'kb-server', 'kb-workers'),

    [string]$LogDir,

    [switch]$NoReload,

    [switch]$FailFast,

    [switch]$SkipPortCheck
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# 支持数组传参及 -File 模式下的逗号分隔字符串（例如 -Services "collab-server,kb-server"）
$AllowedServices = @('collab-web', 'kb-web', 'docx-sidecar', 'collab-server', 'kb-server', 'kb-workers')
$Services = @(
    $Services |
        ForEach-Object { $_ -split ',' } |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_ -ne '' } |
        Select-Object -Unique
)
if ($Services.Count -eq 0) {
    throw "参数 -Services 不能为空，可选值：$($AllowedServices -join ', ')"
}
foreach ($s in $Services) {
    if ($AllowedServices -notcontains $s) {
        throw "未知服务名 '$s'，可选值：$($AllowedServices -join ', ')"
    }
}

# 统一终端 UTF-8 输出，避免中文日志乱码
try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
} catch {
    # 非交互式宿主下忽略控制台编码设置错误
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

# 加载轻量 C# 辅助类型：Win32 Job Object（进程树强杀保障）+ 线程安全日志队列
$RunnerCode = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace AegistonDevRunner
{
    public sealed class LogItem
    {
        public DateTime Timestamp;
        public string Service;
        public bool IsError;
        public string Line;
    }

    public sealed class ProcessJob : IDisposable
    {
        private IntPtr _handle;
        private bool _disposed;

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        public ProcessJob()
        {
            _handle = CreateJobObject(IntPtr.Zero, null);
            if (_handle == IntPtr.Zero)
            {
                return;
            }

            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                if (!SetInformationJobObject(_handle, JobObjectExtendedLimitInformation, ptr, (uint)length))
                {
                    CloseHandle(_handle);
                    _handle = IntPtr.Zero;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public bool IsValid { get { return !_disposed && _handle != IntPtr.Zero; } }

        public bool Assign(Process process)
        {
            if (!IsValid || process == null)
            {
                return false;
            }
            try
            {
                return AssignProcessToJobObject(_handle, process.Handle);
            }
            catch
            {
                return false;
            }
        }

        public void Dispose()
        {
            if (_disposed)
            {
                return;
            }
            _disposed = true;
            if (_handle != IntPtr.Zero)
            {
                CloseHandle(_handle);
                _handle = IntPtr.Zero;
            }
        }
    }

    public sealed class ManagedService : IDisposable
    {
        public string Name { get; private set; }
        public Process Process { get; private set; }
        public int Pid { get; private set; }
        public bool ExitReported { get; set; }

        public ManagedService(
            string name,
            string fileName,
            string arguments,
            string workingDirectory,
            IDictionary<string, string> extraEnv,
            ConcurrentQueue<LogItem> queue,
            AutoResetEvent signal,
            ProcessJob job)
        {
            Name = name;

            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                WorkingDirectory = workingDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                RedirectStandardInput = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };

            if (extraEnv != null)
            {
                foreach (var kv in extraEnv)
                {
                    psi.EnvironmentVariables[kv.Key] = kv.Value;
                }
            }

            var proc = new Process
            {
                StartInfo = psi,
                EnableRaisingEvents = true
            };

            proc.OutputDataReceived += (sender, e) =>
            {
                if (e.Data != null)
                {
                    queue.Enqueue(new LogItem
                    {
                        Timestamp = DateTime.Now,
                        Service = name,
                        IsError = false,
                        Line = e.Data
                    });
                    try { signal.Set(); } catch { }
                }
            };

            proc.ErrorDataReceived += (sender, e) =>
            {
                if (e.Data != null)
                {
                    queue.Enqueue(new LogItem
                    {
                        Timestamp = DateTime.Now,
                        Service = name,
                        IsError = true,
                        Line = e.Data
                    });
                    try { signal.Set(); } catch { }
                }
            };

            proc.Exited += (sender, e) =>
            {
                try { signal.Set(); } catch { }
            };

            if (!proc.Start())
            {
                throw new InvalidOperationException("Failed to start process for service: " + name);
            }

            Process = proc;
            Pid = proc.Id;

            if (job != null && job.IsValid)
            {
                job.Assign(proc);
            }

            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
        }

        public bool HasExited
        {
            get
            {
                try { return Process == null || Process.HasExited; }
                catch { return true; }
            }
        }

        public int ExitCode
        {
            get
            {
                try { return Process != null && Process.HasExited ? Process.ExitCode : 0; }
                catch { return -1; }
            }
        }

        public void Dispose()
        {
            if (Process != null)
            {
                try { Process.Dispose(); } catch { }
                Process = null;
            }
        }
    }
}
'@

if (-not ('AegistonDevRunner.ManagedService' -as [type])) {
    Add-Type -TypeDefinition $RunnerCode -Language CSharp
}

function Read-DotEnvFile {
    param([string]$Path)
    $map = @{}
    if (-not (Test-Path -LiteralPath $Path)) {
        return $map
    }
    foreach ($rawLine in Get-Content -LiteralPath $Path -Encoding UTF8) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith('#')) {
            continue
        }
        $idx = $line.IndexOf('=')
        if ($idx -lt 1) {
            continue
        }
        $key = $line.Substring(0, $idx).Trim()
        $val = $line.Substring($idx + 1).Trim()
        if (($val.StartsWith('"') -and $val.EndsWith('"') -and $val.Length -ge 2) -or
            ($val.StartsWith("'") -and $val.EndsWith("'") -and $val.Length -ge 2)) {
            $val = $val.Substring(1, $val.Length - 2)
        }
        $map[$key] = $val
    }
    return $map
}

function Get-ConfigValue {
    param(
        [hashtable]$DotEnv,
        [string]$Key,
        [string]$Default
    )
    $envVal = [Environment]::GetEnvironmentVariable($Key)
    if (-not [string]::IsNullOrWhiteSpace($envVal)) {
        return $envVal.Trim()
    }
    if ($DotEnv.ContainsKey($Key) -and -not [string]::IsNullOrWhiteSpace($DotEnv[$Key])) {
        return $DotEnv[$Key].Trim()
    }
    return $Default
}

function Strip-Ansi {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) {
        return ''
    }
    # 移除 ANSI CSI / OSC 转义序列（兼容 PowerShell 5.1 与 7+），确保落盘日志文件干净易检索
    $clean = [regex]::Replace($Text, '\x1B\[[0-9;?]*[ -/]*[@-~]', '')
    $clean = [regex]::Replace($clean, '\x1B\][^\x07]*(\x07|\x1B\\)', '')
    return $clean
}

function New-SharedLogWriter {
    param([string]$FilePath)
    $parent = Split-Path -Parent $FilePath
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $stream = [System.IO.FileStream]::new(
        $FilePath,
        [System.IO.FileMode]::Append,
        [System.IO.FileAccess]::Write,
        [System.IO.FileShare]::ReadWrite
    )
    $writer = [System.IO.StreamWriter]::new($stream, [System.Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    return $writer
}

function Get-ListeningPortOwner {
    param([int]$Port)
    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if (-not ($listeners | Where-Object { $_.Port -eq $Port })) {
        return $null
    }
    try {
        $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
        if ($conns) {
            $owningPid = ($conns | Select-Object -First 1).OwningProcess
            $procName = ''
            try { $procName = (Get-Process -Id $owningPid -ErrorAction SilentlyContinue).ProcessName } catch {}
            return [PSCustomObject]@{ Pid = $owningPid; Name = $procName }
        }
    } catch {}
    return [PSCustomObject]@{ Pid = 0; Name = 'unknown' }
}

function Stop-ProcessTree {
    param([int]$ProcessId)
    if ($ProcessId -le 0) {
        return
    }
    try {
        $null = Get-Process -Id $ProcessId -ErrorAction Stop
    } catch {
        return
    }
    # 使用 taskkill /T /F 递归终止整个子进程树（覆盖 uvicorn reloader / node / vite / tsx / celery）
    try {
        $tk = Start-Process -FilePath 'taskkill.exe' -ArgumentList @('/PID', "$ProcessId", '/T', '/F') -NoNewWindow -Wait -PassThru -ErrorAction SilentlyContinue
        if ($tk) { $tk.Dispose() }
    } catch {
        try { Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
}

# 读取 .env 配置
$DotEnvPath = Join-Path $RepoRoot '.env'
$DotEnv = Read-DotEnvFile -Path $DotEnvPath
if (-not (Test-Path -LiteralPath $DotEnvPath)) {
    Write-Host "[WARN] 未找到 $DotEnvPath，将使用默认配置与当前环境变量。" -ForegroundColor Yellow
}

$CollabWebPort    = [int](Get-ConfigValue $DotEnv 'COLLAB_WEB_PORT' '5173')
$KbWebPort        = [int](Get-ConfigValue $DotEnv 'KB_WEB_PORT' '5174')
$SidecarHost      = Get-ConfigValue $DotEnv 'DOCX_SIDECAR_HOST' '127.0.0.1'
$SidecarPort      = [int](Get-ConfigValue $DotEnv 'DOCX_SIDECAR_PORT' '3000')
$CollabServerHost = Get-ConfigValue $DotEnv 'COLLAB_SERVER_HOST' '127.0.0.1'
$CollabServerPort = [int](Get-ConfigValue $DotEnv 'COLLAB_SERVER_PORT' '8000')
$KbServerHost     = Get-ConfigValue $DotEnv 'KB_SERVER_HOST' '127.0.0.1'
$KbServerPort     = [int](Get-ConfigValue $DotEnv 'KB_SERVER_PORT' '8001')
$LogLevel         = (Get-ConfigValue $DotEnv 'LOG_LEVEL' 'INFO').ToLowerInvariant()

$RawLogDir = if (-not [string]::IsNullOrWhiteSpace($LogDir)) {
    $LogDir
} else {
    Get-ConfigValue $DotEnv 'LOG_DIR' './logs'
}
$ResolvedLogDir = if ([System.IO.Path]::IsPathRooted($RawLogDir)) {
    $RawLogDir
} else {
    [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $RawLogDir))
}

# 定位运行工具
$VenvPython = Join-Path $RepoRoot '.venv\Scripts\python.exe'
$SidecarDir = Join-Path $RepoRoot 'services\docx-sidecar'
$SidecarTsx = Join-Path $SidecarDir 'node_modules\.bin\tsx.cmd'
$PnpmCmd = Get-Command 'pnpm.cmd' -ErrorAction SilentlyContinue
if (-not $PnpmCmd) {
    $PnpmCmd = Get-Command 'pnpm.exe' -ErrorAction SilentlyContinue
}

$NeedPython = @('collab-server', 'kb-server', 'kb-workers') | Where-Object { $Services -contains $_ }
$NeedPnpm   = @('collab-web', 'kb-web') | Where-Object { $Services -contains $_ }
if (($Services -contains 'docx-sidecar') -and -not (Test-Path -LiteralPath $SidecarTsx)) {
    $NeedPnpm = @($NeedPnpm) + @('docx-sidecar')
}

if ($NeedPython -and -not (Test-Path -LiteralPath $VenvPython)) {
    throw "未找到 Python 虚拟环境：$VenvPython。请先在仓库根目录执行 'uv sync'。"
}
if ($NeedPnpm -and -not $PnpmCmd) {
    throw "未在 PATH 中找到 pnpm.cmd / pnpm.exe，请先确认已安装 pnpm。"
}

# 定义全部 6 个服务规格
$UvicornReloadFlag = if ($NoReload) { '' } else { ' --reload' }
$SidecarUseDirectTsx = Test-Path -LiteralPath $SidecarTsx
$SidecarArgs = if ($SidecarUseDirectTsx) {
    if ($NoReload) { 'src/index.ts' } else { '--watch src/index.ts' }
} else {
    '--filter docx-sidecar run dev'
}

$AllServiceDefs = [ordered]@{
    'collab-server' = @{
        Color   = [ConsoleColor]::Blue
        Port    = $CollabServerPort
        Label   = "http://${CollabServerHost}:${CollabServerPort}"
        File    = $VenvPython
        Args    = "-u -m uvicorn collab_server.main:app --host $CollabServerHost --port $CollabServerPort$UvicornReloadFlag"
        WorkDir = $RepoRoot
        DbNote  = 'ERROR -> collab_dev.system_error_logs'
    }
    'kb-server' = @{
        Color   = [ConsoleColor]::Green
        Port    = $KbServerPort
        Label   = "http://${KbServerHost}:${KbServerPort}"
        File    = $VenvPython
        Args    = "-u -m uvicorn kb_server.main:app --host $KbServerHost --port $KbServerPort$UvicornReloadFlag"
        WorkDir = $RepoRoot
        DbNote  = 'ERROR -> kb_dev.system_error_logs'
    }
    'kb-workers' = @{
        Color   = [ConsoleColor]::Magenta
        Port    = $null
        Label   = 'Celery Worker (solo, queues: celery,kb.crawl,kb.parse)'
        File    = $VenvPython
        Args    = "-u -m celery -A kb_workers.celery_app:celery_app worker --queues=celery,kb.crawl,kb.parse -l $LogLevel"
        WorkDir = $RepoRoot
        DbNote  = '-'
    }
    'docx-sidecar' = @{
        Color   = [ConsoleColor]::DarkYellow
        Port    = $SidecarPort
        Label   = "http://${SidecarHost}:${SidecarPort}"
        File    = if ($SidecarUseDirectTsx) { $SidecarTsx } elseif ($PnpmCmd) { $PnpmCmd.Source } else { '' }
        Args    = $SidecarArgs
        WorkDir = if ($SidecarUseDirectTsx) { $SidecarDir } else { $RepoRoot }
        DbNote  = '-'
    }
    'collab-web' = @{
        Color   = [ConsoleColor]::Cyan
        Port    = $CollabWebPort
        Label   = "http://127.0.0.1:${CollabWebPort}"
        File    = if ($PnpmCmd) { $PnpmCmd.Source } else { '' }
        Args    = '--filter collab-web run dev'
        WorkDir = $RepoRoot
        DbNote  = '-'
    }
    'kb-web' = @{
        Color   = [ConsoleColor]::Yellow
        Port    = $KbWebPort
        Label   = "http://127.0.0.1:${KbWebPort}"
        File    = if ($PnpmCmd) { $PnpmCmd.Source } else { '' }
        Args    = '--filter kb-web run dev'
        WorkDir = $RepoRoot
        DbNote  = '-'
    }
}

# 按用户选择顺序组织待启动服务（默认顺序：后端 -> Worker -> Sidecar -> 前端）
$DefaultOrder = @('collab-server', 'kb-server', 'kb-workers', 'docx-sidecar', 'collab-web', 'kb-web')
$SelectedServices = @($DefaultOrder | Where-Object { $Services -contains $_ })

# 启动前端口冲突预检
if (-not $SkipPortCheck) {
    $conflicts = @()
    foreach ($svcName in $SelectedServices) {
        $port = $AllServiceDefs[$svcName].Port
        if ($port) {
            $owner = Get-ListeningPortOwner -Port $port
            if ($owner) {
                $conflicts += "  - $svcName 需要端口 $port，已被 PID=$($owner.Pid) ($($owner.Name)) 占用"
            }
        }
    }
    if ($conflicts.Count -gt 0) {
        Write-Host '[ERROR] 检测到端口已被占用，已取消启动：' -ForegroundColor Red
        $conflicts | ForEach-Object { Write-Host $_ -ForegroundColor Red }
        Write-Host '请先关闭占用端口的进程，或传入 -SkipPortCheck 跳过预检。' -ForegroundColor Yellow
        exit 1
    }
}

# 初始化日志目录与日志文件句柄
if (-not (Test-Path -LiteralPath $ResolvedLogDir)) {
    New-Item -ItemType Directory -Path $ResolvedLogDir -Force | Out-Null
}

$DateStamp     = (Get-Date).ToString('yyyy-MM-dd')
$SessionStart  = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
$AllLogPath    = Join-Path $ResolvedLogDir "all-services-$DateStamp.log"
$AllLogWriter  = $null
$ServiceWriters = @{}

$LogQueue    = [System.Collections.Concurrent.ConcurrentQueue[AegistonDevRunner.LogItem]]::new()
$LogSignal   = [System.Threading.AutoResetEvent]::new($false)
$ProcessJob  = [AegistonDevRunner.ProcessJob]::new()
$RunningList = [System.Collections.Generic.List[AegistonDevRunner.ManagedService]]::new()

$MaxNameLen = ($SelectedServices | ForEach-Object { $_.Length } | Measure-Object -Maximum).Maximum

function Write-LogLine {
    param([AegistonDevRunner.LogItem]$Item)

    $tsFile    = $Item.Timestamp.ToString('yyyy-MM-dd HH:mm:ss.fff')
    $tsConsole = $Item.Timestamp.ToString('HH:mm:ss')
    $streamTag = if ($Item.IsError) { 'ERR' } else { 'OUT' }
    $cleanLine = Strip-Ansi $Item.Line
    $paddedSvc = $Item.Service.PadRight($MaxNameLen)

    # 1. 落盘至单服务完整日志文件 + 汇总日志文件
    if ($ServiceWriters.ContainsKey($Item.Service)) {
        $ServiceWriters[$Item.Service].WriteLine("[$tsFile] [$streamTag] $cleanLine")
    }
    if ($null -ne $AllLogWriter) {
        $AllLogWriter.WriteLine("[$tsFile] [$paddedSvc] [$streamTag] $cleanLine")
    }

    # 2. 终端彩色实时显示
    $svcColor = $AllServiceDefs[$Item.Service].Color
    $msgColor = $null
    if ($cleanLine -match '(?i)\b(ERROR|CRITICAL|FATAL|Traceback \(most recent call last\)|Exception)\b') {
        $msgColor = [ConsoleColor]::Red
    } elseif ($cleanLine -match '(?i)\b(WARN|WARNING)\b') {
        $msgColor = [ConsoleColor]::Yellow
    }

    Write-Host -NoNewline "[$tsConsole] " -ForegroundColor DarkGray
    Write-Host -NoNewline "[$paddedSvc] " -ForegroundColor $svcColor
    if ($null -ne $msgColor) {
        Write-Host $cleanLine -ForegroundColor $msgColor
    } else {
        Write-Host $cleanLine
    }
}

function Drain-LogQueue {
    $item = $null
    while ($LogQueue.TryDequeue([ref]$item)) {
        Write-LogLine -Item $item
    }
}

function Stop-AllManagedServices {
    param([string]$Reason = '收到停止信号')

    if ($script:ShutdownStarted) {
        return
    }
    $script:ShutdownStarted = $true

    Drain-LogQueue
    Write-Host ''
    Write-Host "========== $Reason，正在终止全部 $($RunningList.Count) 个服务及其子进程树 ==========" -ForegroundColor Yellow

    $endStamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    if ($null -ne $AllLogWriter) {
        $AllLogWriter.WriteLine("========== Session stopping ($Reason) at $endStamp ==========")
    }

    # 1. 逆序逐个强制杀死进程树
    for ($i = $RunningList.Count - 1; $i -ge 0; $i--) {
        $svc = $RunningList[$i]
        if (-not $svc.HasExited) {
            Write-Host ("  -> 停止 {0} (PID={1}) ..." -f $svc.Name, $svc.Pid) -ForegroundColor DarkYellow
            Stop-ProcessTree -ProcessId $svc.Pid
        }
        if ($ServiceWriters.ContainsKey($svc.Name)) {
            $ServiceWriters[$svc.Name].WriteLine("========== Session stopped at $endStamp ==========")
        }
    }

    # 2. 关闭 Win32 Job Object，由内核兜底清理任何残留派生进程
    if ($null -ne $ProcessJob) {
        $ProcessJob.Dispose()
    }

    Start-Sleep -Milliseconds 200
    Drain-LogQueue

    foreach ($svc in $RunningList) {
        $svc.Dispose()
    }

    # 3. 刷新并关闭所有日志文件流
    foreach ($key in @($ServiceWriters.Keys)) {
        try {
            $ServiceWriters[$key].Flush()
            $ServiceWriters[$key].Dispose()
        } catch {}
    }
    $ServiceWriters.Clear()

    if ($null -ne $AllLogWriter) {
        try {
            $AllLogWriter.Flush()
            $AllLogWriter.Dispose()
        } catch {}
        $AllLogWriter = $null
    }

    if ($null -ne $LogSignal) {
        try { $LogSignal.Dispose() } catch {}
    }

    Write-Host '========== 所有服务已全部停止，日志文件已刷新关闭 ==========' -ForegroundColor Green
}

$script:ShutdownStarted = $false
$InteractiveCtrlC = $false

# 配置公共子进程环境变量（无缓冲 + UTF-8，保持 .env 里的 APP_ENV 与数据库错误入库配置）
$CommonEnv = [System.Collections.Generic.Dictionary[string, string]]::new()
$CommonEnv['PYTHONUNBUFFERED'] = '1'
$CommonEnv['PYTHONIOENCODING'] = 'utf-8'
$CommonEnv['PYTHONUTF8']       = '1'
$CommonEnv['NO_COLOR']         = '1'

try {
    $AllLogWriter = New-SharedLogWriter -FilePath $AllLogPath
    $AllLogWriter.WriteLine("========== Session started at $SessionStart (services: $($SelectedServices -join ', ')) ==========")

    Write-Host ''
    Write-Host '==================== AegistonDoc 本地开发一键启动 ====================' -ForegroundColor White
    Write-Host "仓库目录  : $RepoRoot" -ForegroundColor Gray
    Write-Host "日志目录  : $ResolvedLogDir" -ForegroundColor Gray
    Write-Host "汇总日志  : $AllLogPath" -ForegroundColor Gray
    Write-Host '数据库日志: 维持现有 ERROR 级别自动入库 (collab_dev / kb_dev -> system_error_logs)' -ForegroundColor Gray
    Write-Host ("进程树保护: {0}" -f $(if ($ProcessJob.IsValid) { 'Win32 Job Object (KILL_ON_JOB_CLOSE) + taskkill /T /F' } else { 'taskkill /T /F' })) -ForegroundColor Gray
    Write-Host '----------------------------------------------------------------------' -ForegroundColor DarkGray

    foreach ($svcName in $SelectedServices) {
        $def = $AllServiceDefs[$svcName]
        $svcLogPath = Join-Path $ResolvedLogDir "$svcName-$DateStamp.log"
        $writer = New-SharedLogWriter -FilePath $svcLogPath
        $writer.WriteLine("========== Session started at $SessionStart ==========")
        $ServiceWriters[$svcName] = $writer

        $managed = [AegistonDevRunner.ManagedService]::new(
            $svcName,
            $def.File,
            $def.Args,
            $def.WorkDir,
            $CommonEnv,
            $LogQueue,
            $LogSignal,
            $ProcessJob
        )
        $RunningList.Add($managed)

        Write-Host -NoNewline ("  [已启动] {0,-14}" -f $svcName) -ForegroundColor $def.Color
        Write-Host (" PID={0,-6} | {1} | 日志: {2}" -f $managed.Pid, $def.Label, (Split-Path -Leaf $svcLogPath)) -ForegroundColor Gray
    }

    Write-Host '----------------------------------------------------------------------' -ForegroundColor DarkGray
    Write-Host '提示：按 CTRL+C 可一键杀死全部服务及子进程。' -ForegroundColor Green
    Write-Host ''

    # 交互式终端下将 CTRL+C 转为按键输入，避免清理过程被二次信号打断
    try {
        if (-not [Console]::IsInputRedirected) {
            [Console]::TreatControlCAsInput = $true
            $InteractiveCtrlC = $true
        }
    } catch {
        $InteractiveCtrlC = $false
    }

    $StopRequested = $false
    $StopReason = '收到 CTRL+C'

    while (-not $StopRequested) {
        $null = $LogSignal.WaitOne(100)
        Drain-LogQueue

        # 检测交互式 CTRL+C
        if ($InteractiveCtrlC) {
            try {
                while ([Console]::KeyAvailable) {
                    $key = [Console]::ReadKey($true)
                    if (($key.Modifiers -band [ConsoleModifiers]::Control) -and ($key.Key -eq [ConsoleKey]::C)) {
                        $StopRequested = $true
                        $StopReason = '收到 CTRL+C'
                        break
                    }
                }
            } catch {
                $InteractiveCtrlC = $false
            }
        }

        if ($StopRequested) {
            break
        }

        # 检查是否有服务异常退出
        $aliveCount = 0
        foreach ($svc in $RunningList) {
            if ($svc.HasExited) {
                if (-not $svc.ExitReported) {
                    $svc.ExitReported = $true
                    $code = $svc.ExitCode
                    $msg = "服务 $($svc.Name) (PID=$($svc.Pid)) 已退出，退出码=$code"
                    Write-Host "[WARN] $msg" -ForegroundColor Red
                    if ($ServiceWriters.ContainsKey($svc.Name)) {
                        $ServiceWriters[$svc.Name].WriteLine("[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff'))] [SYS] $msg")
                    }
                    if ($null -ne $AllLogWriter) {
                        $AllLogWriter.WriteLine("[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff'))] [$($svc.Name.PadRight($MaxNameLen))] [SYS] $msg")
                    }
                    if ($FailFast) {
                        $StopRequested = $true
                        $StopReason = "FailFast: $msg"
                        break
                    }
                }
            } else {
                $aliveCount++
            }
        }

        if (-not $StopRequested -and $aliveCount -eq 0) {
            $StopRequested = $true
            $StopReason = '所有服务均已退出'
        }
    }

    Stop-AllManagedServices -Reason $StopReason
} finally {
    if ($InteractiveCtrlC) {
        try { [Console]::TreatControlCAsInput = $false } catch {}
    }
    Stop-AllManagedServices -Reason '脚本退出清理'
}
