# JaKoChat アンインストーラー
# Discord を閉じる -> VencordInstallerCli -uninstall -> タスク/ショートカット削除 -> フォルダ削除 -> Discord 起動
# Windows PowerShell 5.1 で動く構文のみを使う。
param(
    [string]$InstallRoot = (Join-Path $env:APPDATA 'JaKoChat'),
    [string]$SettingsPath = (Join-Path $env:APPDATA 'Vencord\settings\settings.json'),
    [string]$InstallerCliUrl = 'https://github.com/Vencord/Installer/releases/latest/download/VencordInstallerCli.exe',
    [string]$TaskName = 'JaKoChat Updater',
    [string]$StartupDir = [Environment]::GetFolderPath('Startup'),
    [string]$DiscordRoot = (Join-Path $env:LOCALAPPDATA 'Discord'),
    [ValidateSet('Ask', 'Keep', 'Remove')][string]$SettingsAction = 'Ask',
    [switch]$SkipInject,   # VencordInstallerCli を使わない (テスト用)
    [switch]$SkipDiscord,  # Discord の終了/起動をしない (テスト用)
    [switch]$NoUI          # MessageBox を出さない (テスト用)
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Show-Msg([string]$Text, [string]$Icon = 'Information') {
    Write-Host $Text
    if ($NoUI) { return }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [void][System.Windows.Forms.MessageBox]::Show($Text, 'JaKoChat', 'OK', $Icon)
    } catch {}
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

function Invoke-VencordCli([string[]]$CliArgs) {
    $work = Join-Path ([System.IO.Path]::GetTempPath()) ('JaKoChat-cli-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $oldA = $env:VENCORD_USER_DATA_DIR; $oldB = $env:VENCORD_DEV_INSTALL
    try {
        $exe = Join-Path $work 'VencordInstallerCli.exe'
        Invoke-WebRequest -UseBasicParsing -Uri $InstallerCliUrl -OutFile $exe -TimeoutSec 300 -Headers @{ 'User-Agent' = 'JaKoChat-Uninstaller' }
        $env:VENCORD_USER_DATA_DIR = $InstallRoot
        $env:VENCORD_DEV_INSTALL = '1'
        $so = Join-Path $work 'out.txt'; $se = Join-Path $work 'err.txt'
        $p = Start-Process -FilePath $exe -ArgumentList $CliArgs -WorkingDirectory $work -PassThru -WindowStyle Hidden `
            -RedirectStandardOutput $so -RedirectStandardError $se
        $null = $p.Handle  # Windows PowerShell 5.1: Handle を参照しないと ExitCode が空になる
        if (-not $p.WaitForExit(180000)) { try { $p.Kill() } catch {}; throw 'VencordInstallerCli がタイムアウトしました。' }
        $p.WaitForExit()
        return $p.ExitCode
    } finally {
        # CLI が Discord を再起動している場合があるので、閉じてから環境変数を戻す
        if (-not $SkipDiscord) { Stop-Discord }
        if ($null -eq $oldA) { Remove-Item Env:VENCORD_USER_DATA_DIR -ErrorAction SilentlyContinue } else { $env:VENCORD_USER_DATA_DIR = $oldA }
        if ($null -eq $oldB) { Remove-Item Env:VENCORD_DEV_INSTALL -ErrorAction SilentlyContinue } else { $env:VENCORD_DEV_INSTALL = $oldB }
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-StillInjected {
    # 最新 app-* の app.asar がまだ JaKoChat を指しているか
    if (-not (Test-Path -LiteralPath $DiscordRoot)) { return $false }
    $dirs = @(Get-ChildItem -LiteralPath $DiscordRoot -Directory -Filter 'app-*' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^app-\d+(\.\d+)*$' } |
        Sort-Object { [version]($_.Name -replace '^app-', '') } -Descending)
    if ($dirs.Count -eq 0) { return $false }
    $asar = Join-Path $dirs[0].FullName 'resources\app.asar'
    if (-not (Test-Path -LiteralPath $asar)) { return $false }
    if ((Get-Item -LiteralPath $asar).Length -gt 1MB) { return $false }
    $text = [System.Text.Encoding]::GetEncoding('iso-8859-1').GetString([System.IO.File]::ReadAllBytes($asar))
    $patcher = Join-Path $InstallRoot 'dist\patcher.js'
    foreach ($c in @($patcher, $patcher.Replace('\', '\\'), $patcher.Replace('\', '/'))) {
        if ($text.IndexOf($c, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    }
    return $false
}

function Remove-JaKoChatSettings([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $raw = [System.IO.File]::ReadAllText($Path, $script:Utf8NoBom)
    if (-not $raw.Trim()) { return }
    $s = $raw | ConvertFrom-Json
    $pl = $s.PSObject.Properties['plugins']
    if ($pl -and $pl.Value -is [pscustomobject] -and $pl.Value.PSObject.Properties['JaKoChat']) {
        [void]$pl.Value.PSObject.Properties.Remove('JaKoChat')
        [System.IO.File]::WriteAllText($Path, ($s | ConvertTo-Json -Depth 100), $script:Utf8NoBom)
    }
}

function Main {
    Set-Location -LiteralPath ([System.IO.Path]::GetTempPath())  # 削除対象フォルダにいない

    # 1. Discord を閉じる
    if (-not $SkipDiscord) { Stop-Discord }

    # 2. インジェクション解除
    if (-not $SkipInject) {
        try {
            $code = Invoke-VencordCli @('-uninstall', '-branch', 'stable')
        } catch {
            Show-Msg ("Discord からの取り外しに失敗しました。ネットワークを確認してもう一度実行してください。`n(" + $_.Exception.Message + ')') 'Error'
            return 1
        }
        # 成否は実際の状態で判定する (終了コードは空のことがある)
        if (Test-StillInjected) {
            Show-Msg ("Discord からの取り外しが完了しませんでした (終了コード $code)。`nファイルは削除せずに残しています。Discord を一度終了してからもう一度実行してください。") 'Error'
            if (-not $SkipDiscord) { Start-Discord }
            return 1
        }
    }

    # 3. タスクとショートカット
    try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop } catch {}
    $lnk = Join-Path $StartupDir 'JaKoChat Updater.lnk'
    if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue }

    # 4. 設定 (apiKey を含む) を消すか尋ねる
    $remove = $false
    if ($SettingsAction -eq 'Remove') { $remove = $true }
    elseif ($SettingsAction -eq 'Ask' -and -not $NoUI) {
        Add-Type -AssemblyName System.Windows.Forms
        $ans = [System.Windows.Forms.MessageBox]::Show(
            "JaKoChat の設定 (API キーを含む) も削除しますか?`n`nはい: 削除する`nいいえ: 残す (あとで入れ直すときに便利です)",
            'JaKoChat', 'YesNo', 'Question')
        $remove = ($ans -eq 'Yes')
    }
    if ($remove) {
        try { Remove-JaKoChatSettings $SettingsPath } catch { Write-Host ('設定の削除に失敗しました: ' + $_.Exception.Message) }
    }

    # 5. インストール フォルダ削除
    $leftover = $false
    if (Test-Path -LiteralPath $InstallRoot) {
        try { Remove-Item -LiteralPath $InstallRoot -Recurse -Force }
        catch { $leftover = $true }
    }

    # 6. Discord 起動
    if (-not $SkipDiscord) { Start-Discord }

    if ($leftover) {
        Show-Msg ("JaKoChat を取り外しましたが、一部のファイルを削除できませんでした。`n再起動後に " + $InstallRoot + ' を手動で削除してください。') 'Warning'
    } else {
        Show-Msg 'JaKoChat をアンインストールしました。' 'Information'
    }
    return 0
}

$exitCode = @(Main)[-1]
if ($MyInvocation.ScriptName) { exit $exitCode }
