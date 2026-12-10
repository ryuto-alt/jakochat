# JaKoChat 自動更新スクリプト (タスク スケジューラから非表示で実行される)
# - 最新リリースと version.txt を比べ、新しければ dist を入れ替える
# - 自分自身と Uninstall スクリプトも Releases の版へ更新する
# - Discord が起動中でも入れ替えのみ行う (再起動しない)
# - インジェクションが外れていて Discord が止まっているときだけ再インジェクションする
# Windows PowerShell 5.1 で動く構文のみを使う。
param(
    [string]$InstallRoot = (Join-Path $env:APPDATA 'JaKoChat'),
    [string]$ReleaseApiUrl = 'https://api.github.com/repos/ryuto-alt/jakochat/releases/latest',
    [string]$AssetBaseUrl = 'https://github.com/ryuto-alt/jakochat/releases/latest/download',
    [string]$InstallerCliUrl = 'https://github.com/Vencord/Installer/releases/latest/download/VencordInstallerCli.exe',
    [string]$DiscordRoot = (Join-Path $env:LOCALAPPDATA 'Discord'),
    [string]$MutexName = 'Local\JaKoChatUpdater',
    [switch]$SkipInject,
    [switch]$SkipDiscord   # Discord の終了/起動をしない (テスト用)
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$script:LogPath = Join-Path $InstallRoot 'update.log'
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Log([string]$Message) {
    try {
        $dir = Split-Path $script:LogPath -Parent
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $line = '{0} {1}{2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message, [Environment]::NewLine
        [System.IO.File]::AppendAllText($script:LogPath, $line, $script:Utf8NoBom)
    } catch {}
}

function Limit-Log {
    # 1MB を超えたら後ろ半分 (約 256KB) だけ残す
    try {
        if (Test-Path -LiteralPath $script:LogPath) {
            $fi = Get-Item -LiteralPath $script:LogPath
            if ($fi.Length -gt 1MB) {
                $text = [System.IO.File]::ReadAllText($script:LogPath, $script:Utf8NoBom)
                $keep = $text.Substring([Math]::Max(0, $text.Length - 262144))
                $nl = $keep.IndexOf("`n")
                if ($nl -ge 0) { $keep = $keep.Substring($nl + 1) }
                [System.IO.File]::WriteAllText($script:LogPath, $keep, $script:Utf8NoBom)
            }
        }
    } catch {}
}

function Get-Text([string]$Url) {
    $r = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 30 -Headers @{ 'User-Agent' = 'JaKoChat-Updater' }
    if ($r.Content -is [byte[]]) { return [System.Text.Encoding]::UTF8.GetString($r.Content) }
    return [string]$r.Content
}

function Get-File([string]$Url, [string]$OutFile) {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $OutFile -TimeoutSec 300 -Headers @{ 'User-Agent' = 'JaKoChat-Updater' }
}

function Get-InstalledVersion {
    $p = Join-Path $InstallRoot 'version.txt'
    if (Test-Path -LiteralPath $p) { return ([System.IO.File]::ReadAllText($p, $script:Utf8NoBom)).Trim() }
    return ''
}

function Test-NeedUpdate([string]$Local, [string]$Remote) {
    if ($Local -eq $Remote) { return $false }
    $lv = $null; $rv = $null
    if ([version]::TryParse($Local, [ref]$lv) -and [version]::TryParse($Remote, [ref]$rv)) {
        return ($rv -gt $lv)
    }
    return $true
}

function Expand-ZipTo([string]$Zip, [string]$Dest) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (Test-Path -LiteralPath $Dest) { Remove-Item -LiteralPath $Dest -Recurse -Force }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Dest)
    if (-not (Test-Path -LiteralPath (Join-Path $Dest 'patcher.js'))) {
        throw 'zip の中に patcher.js がありません。'
    }
}

function Switch-Dist {
    # dist.new -> dist に入れ替える。失敗したら元に戻す。
    $dist = Join-Path $InstallRoot 'dist'
    $new = Join-Path $InstallRoot 'dist.new'
    $old = Join-Path $InstallRoot 'dist.old'
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
    $hadOld = Test-Path -LiteralPath $dist
    try {
        # Move-Item は失敗時にコピー+部分削除へ落ちることがあるので、原子的な Directory.Move を使う
        if ($hadOld) { [System.IO.Directory]::Move($dist, $old) }
        [System.IO.Directory]::Move($new, $dist)
    } catch {
        $err = $_.Exception.Message
        try {
            if ((-not (Test-Path -LiteralPath $dist)) -and (Test-Path -LiteralPath $old)) {
                [System.IO.Directory]::Move($old, $dist)
            }
        } catch { Write-Log ('rollback failed: ' + $_.Exception.Message) }
        throw ('dist の入れ替えに失敗: ' + $err)
    }
    if (Test-Path -LiteralPath $old) {
        try { Remove-Item -LiteralPath $old -Recurse -Force } catch { Write-Log 'dist.old を消せませんでした (次回消します)' }
    }
}

function Update-SelfScripts {
    foreach ($name in 'Update-JaKoChat.ps1', 'Uninstall-JaKoChat.ps1', 'Uninstall-JaKoChat.cmd') {
        $tmp = Join-Path $InstallRoot ($name + '.new')
        try {
            Get-File ($AssetBaseUrl.TrimEnd('/') + '/' + $name) $tmp
            if ((Get-Item -LiteralPath $tmp).Length -lt 10) { throw '空のファイルです。' }
            Move-Item -LiteralPath $tmp -Destination (Join-Path $InstallRoot $name) -Force
            Write-Log ('updated script: ' + $name)
        } catch {
            Write-Log ('script update failed: ' + $name + ' : ' + $_.Exception.Message)
            if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        }
    }
}

function Get-AppAsarPath {
    if (-not (Test-Path -LiteralPath $DiscordRoot)) { return $null }
    $dirs = @(Get-ChildItem -LiteralPath $DiscordRoot -Directory -Filter 'app-*' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^app-\d+(\.\d+)*$' } |
        Sort-Object { [version]($_.Name -replace '^app-', '') } -Descending)
    if ($dirs.Count -eq 0) { return $null }
    return (Join-Path $dirs[0].FullName 'resources\app.asar')
}

function Test-Injected {
    # 最新 app-* の app.asar (shim) が JaKoChat の dist\patcher.js を指しているか
    $asar = Get-AppAsarPath
    if (-not $asar -or -not (Test-Path -LiteralPath $asar)) { return $false }
    $fi = Get-Item -LiteralPath $asar
    if ($fi.Length -gt 1MB) { return $false }  # shim は小さい。大きければ本物の Discord asar
    $text = [System.Text.Encoding]::GetEncoding('iso-8859-1').GetString([System.IO.File]::ReadAllBytes($asar))
    $patcher = Join-Path $InstallRoot 'dist\patcher.js'
    $candidates = @($patcher, $patcher.Replace('\', '\\'), $patcher.Replace('\', '/'))
    foreach ($c in $candidates) {
        if ($text.IndexOf($c, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    }
    return $false
}

function Stop-Discord {
    $p = @(Get-Process -Name Discord -ErrorAction SilentlyContinue)
    if ($p.Count -gt 0) {
        $p | Stop-Process -Force -ErrorAction SilentlyContinue
        $p | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
    }
}

function Clear-VencordEnv {
    # CLI 用の環境変数が Discord に引き継がれないよう、確実に外す
    foreach ($n in 'VENCORD_USER_DATA_DIR', 'VENCORD_DEV_INSTALL') {
        if (Test-Path -LiteralPath ('Env:' + $n)) { Remove-Item -LiteralPath ('Env:' + $n) -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath ('Env:' + $n)) { throw ($n + ' を外せませんでした。') }
    }
}

function Start-Discord {
    Clear-VencordEnv
    $u = Join-Path $env:LOCALAPPDATA 'Discord\Update.exe'
    if (Test-Path -LiteralPath $u) { Start-Process -FilePath $u -ArgumentList '--processStart', 'Discord.exe' }
}

function Remove-CliUserData {
    # CLI が再起動した Discord が作った settings / themes を消す (dist など他は消さない)
    foreach ($n in 'settings', 'themes') {
        $p = Join-Path $InstallRoot $n
        for ($i = 0; $i -lt 3 -and (Test-Path -LiteralPath $p); $i++) {
            try { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction Stop }
            catch { Start-Sleep -Seconds 1 }
        }
        if (Test-Path -LiteralPath $p) { Write-Log ('could not remove: ' + $p) }
    }
}

function Invoke-VencordCli([string[]]$CliArgs) {
    $work = Join-Path ([System.IO.Path]::GetTempPath()) ('JaKoChat-cli-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $oldA = $env:VENCORD_USER_DATA_DIR; $oldB = $env:VENCORD_DEV_INSTALL
    try {
        $exe = Join-Path $work 'VencordInstallerCli.exe'
        Get-File $InstallerCliUrl $exe
        $env:VENCORD_USER_DATA_DIR = $InstallRoot
        $env:VENCORD_DEV_INSTALL = '1'
        $so = Join-Path $work 'out.txt'; $se = Join-Path $work 'err.txt'
        $p = Start-Process -FilePath $exe -ArgumentList $CliArgs -WorkingDirectory $work -PassThru -WindowStyle Hidden `
            -RedirectStandardOutput $so -RedirectStandardError $se
        $null = $p.Handle  # Windows PowerShell 5.1: Handle を参照しないと ExitCode が空になる
        if (-not $p.WaitForExit(180000)) { try { $p.Kill() } catch {}; throw 'VencordInstallerCli がタイムアウトしました。' }
        $p.WaitForExit()
        foreach ($f in $so, $se) {
            if (Test-Path -LiteralPath $f) { Write-Log ('cli: ' + (([System.IO.File]::ReadAllText($f)).Trim())) }
        }
        return $p.ExitCode
    } finally {
        # CLI が Discord を再起動しているので、閉じてから settings / themes を消す
        if (-not $SkipDiscord) { Stop-Discord }
        Remove-CliUserData
        if ($null -eq $oldA) { Remove-Item Env:VENCORD_USER_DATA_DIR -ErrorAction SilentlyContinue } else { $env:VENCORD_USER_DATA_DIR = $oldA }
        if ($null -eq $oldB) { Remove-Item Env:VENCORD_DEV_INSTALL -ErrorAction SilentlyContinue } else { $env:VENCORD_DEV_INSTALL = $oldB }
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Update-Injection {
    if ($SkipInject) { return }
    if (-not (Test-Path -LiteralPath $DiscordRoot)) { return }
    if (Test-Injected) { return }
    if (-not $SkipDiscord -and (Get-Process -Name Discord -ErrorAction SilentlyContinue)) {
        Write-Log 'インジェクションが外れていますが Discord が起動中のため次回に回します。'
        return
    }
    Write-Log 'インジェクションが外れているため再インジェクションします。'
    try {
        $code = Invoke-VencordCli @('-install', '-branch', 'stable')
        if ((Test-Injected)) { Write-Log '再インジェクション完了。' }
        else { Write-Log ('再インジェクションに失敗 (exit ' + $code + ')。') }
    } finally {
        # CLI 後に Discord を閉じているので (もともと閉じていた)、正しい環境で起動し直す
        if (-not $SkipDiscord) { try { Start-Discord } catch { Write-Log ('Discord 起動に失敗: ' + $_.Exception.Message) } }
    }
}

# ---- main ----
$mutex = $null
$owned = $false
try {
    $mutex = New-Object System.Threading.Mutex($false, $MutexName)
    try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { exit 0 }

    if (-not (Test-Path -LiteralPath $InstallRoot)) { exit 0 }
    Limit-Log

    # 1. 最新リリースの確認 (ネットワークエラーは静かに終わる)
    $tag = $null
    try {
        $rel = (Get-Text $ReleaseApiUrl) | ConvertFrom-Json
        $tag = ([string]$rel.tag_name) -replace '^v', ''
    } catch {
        Write-Log ('release check failed (network?): ' + $_.Exception.Message)
        exit 0
    }
    if (-not $tag) { Write-Log 'release に tag_name がありません。'; exit 0 }

    $local = Get-InstalledVersion
    if (Test-NeedUpdate $local $tag) {
        Write-Log ('update: ' + $local + ' -> ' + $tag)
        $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ('jakochat-dist-' + [guid]::NewGuid().ToString('N') + '.zip')
        try {
            Get-File ($AssetBaseUrl.TrimEnd('/') + '/jakochat-dist.zip') $tmpZip
            $newDir = Join-Path $InstallRoot 'dist.new'
            Expand-ZipTo $tmpZip $newDir
            Switch-Dist
            [System.IO.File]::WriteAllText((Join-Path $InstallRoot 'version.txt'), $tag, $script:Utf8NoBom)
            Write-Log ('dist updated to ' + $tag)
            Update-SelfScripts
        } catch {
            Write-Log ('update failed: ' + $_.Exception.Message)
            $leftover = Join-Path $InstallRoot 'dist.new'
            if (Test-Path -LiteralPath $leftover) { Remove-Item -LiteralPath $leftover -Recurse -Force -ErrorAction SilentlyContinue }
        } finally {
            if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
        }
    } else {
        Write-Log ('up to date: ' + $local)
    }

    # 2. インジェクション確認
    try { Update-Injection } catch { Write-Log ('inject check failed: ' + $_.Exception.Message) }
} catch {
    Write-Log ('unexpected error: ' + $_.Exception.Message)
} finally {
    if ($mutex) {
        if ($owned) { try { $mutex.ReleaseMutex() } catch {} }
        $mutex.Dispose()
    }
}
