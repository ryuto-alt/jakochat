# JaKoChat installer bootstrap.  Keep this file ASCII-only.
#   irm https://github.com/ryuto-alt/jakochat/releases/latest/download/install.ps1 | iex
#
# GitHub release assets are served as application/octet-stream without a charset, so
# Windows PowerShell 5.1 decodes "irm | iex" text as ISO-8859-1 and breaks UTF-8 Japanese.
# This bootstrap therefore contains no non-ASCII character. It saves install-core.ps1
# (UTF-8 with BOM, Japanese messages) as raw bytes to a temp folder and runs it.
# No administrator rights are needed. Windows PowerShell 5.1 compatible.
param(
    [string]$InstallRoot,
    [string]$SettingsPath,
    [string]$ReleaseApiUrl,
    [string]$AssetBaseUrl,
    [string]$InstallerCliUrl,
    [string]$TaskName,
    [string]$StartupDir,
    [string]$DiscordRoot,
    [string]$ApiKey,
    [switch]$SkipKeyCheck,
    [switch]$SkipInject,
    [switch]$SkipTask,
    [switch]$SkipDiscord,
    [switch]$NoUI
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

function Invoke-JaKoChatBootstrap {
    $base = 'https://github.com/ryuto-alt/jakochat/releases/latest/download'
    if ($script:AssetBaseUrl) { $base = $script:AssetBaseUrl.TrimEnd('/') }

    $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ('JaKoChat-setup-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
    try {
        $core = $null
        if ($script:SelfPath) {
            $local = Join-Path (Split-Path -Parent $script:SelfPath) 'install-core.ps1'
            if (Test-Path -LiteralPath $local) { $core = $local }
        }
        if (-not $core) {
            $core = Join-Path $tmpDir 'install-core.ps1'
            try {
                Invoke-WebRequest -UseBasicParsing -Uri ($base + '/install-core.ps1') -OutFile $core -TimeoutSec 60 -Headers @{ 'User-Agent' = 'JaKoChat-Installer' }
            } catch {
                $msg = 'Could not download the JaKoChat installer. Check your internet connection and try again.'
                Write-Host $msg
                try { Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show($msg, 'JaKoChat', 'OK', 'Error') } catch {}
                return 1
            }
        }

        $argList = New-Object System.Collections.ArrayList
        foreach ($k in $script:BoundParams.Keys) {
            $v = $script:BoundParams[$k]
            [void]$argList.Add('-' + $k)
            if ($v -isnot [System.Management.Automation.SwitchParameter]) { [void]$argList.Add([string]$v) }
        }
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $core @argList | Out-Host
        return $LASTEXITCODE
    } finally {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$script:BoundParams = $PSBoundParameters
$script:AssetBaseUrl = $AssetBaseUrl
$script:SelfPath = $MyInvocation.MyCommand.Path   # empty when run through iex
$jkExit = @(Invoke-JaKoChatBootstrap)[-1]
if ($script:SelfPath) { exit $jkExit }
