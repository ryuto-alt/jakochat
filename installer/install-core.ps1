# JaKoChat インストーラー本体 (install.ps1 から呼ばれる)
# GitHub Releases のアセットは Content-Type が charset 無しの octet-stream で、
# Windows PowerShell 5.1 の irm | iex だと UTF-8 の日本語が文字化けする。
# そのため irm | iex で実行される install.ps1 は ASCII のみの薄いブートストラップにして、
# 日本語を含むこのファイルはバイト列のままファイルへ保存してから実行する。
# 管理者権限は不要。Windows PowerShell 5.1 で動く構文のみを使う。
param(
    [string]$InstallRoot = (Join-Path $env:APPDATA 'JaKoChat'),
    [string]$SettingsPath = (Join-Path $env:APPDATA 'Vencord\settings\settings.json'),
    [string]$ReleaseApiUrl = 'https://api.github.com/repos/ryuto-alt/jakochat/releases/latest',
    [string]$AssetBaseUrl = 'https://github.com/ryuto-alt/jakochat/releases/latest/download',
    [string]$InstallerCliUrl = 'https://github.com/Vencord/Installer/releases/latest/download/VencordInstallerCli.exe',
    [string]$TaskName = 'JaKoChat Updater',
    [string]$StartupDir = [Environment]::GetFolderPath('Startup'),
    [string]$DiscordRoot = (Join-Path $env:LOCALAPPDATA 'Discord'),
    [string]$ApiKey,        # テスト用: 指定するとダイアログを出さない
    [switch]$SkipKeyCheck,  # テスト用: API の疎通確認をしない
    [switch]$SkipInject,    # テスト用: Discord へのインジェクションをしない
    [switch]$SkipTask,      # テスト用: タスク/ショートカットを登録しない
    [switch]$SkipDiscord,   # テスト用: Discord の終了/起動をしない
    [switch]$NoUI           # テスト用: MessageBox を出さない
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:LogPath = Join-Path $InstallRoot 'install.log'
$script:Scripts = @('Update-JaKoChat.ps1', 'Uninstall-JaKoChat.ps1', 'Uninstall-JaKoChat.cmd')

# ---------------- 共通 ----------------
function Write-Log([string]$Message) {
    # API キーは絶対に渡さないこと
    try {
        $dir = Split-Path $script:LogPath -Parent
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $line = '{0} {1}{2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message, [Environment]::NewLine
        [System.IO.File]::AppendAllText($script:LogPath, $line, $script:Utf8NoBom)
    } catch {}
}

function Show-Msg([string]$Text, [string]$Icon = 'Information') {
    Write-Host $Text
    if ($NoUI) { return }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [void][System.Windows.Forms.MessageBox]::Show($Text, 'JaKoChat', 'OK', $Icon)
    } catch {}
}

function Get-Text([string]$Url) {
    $r = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 30 -Headers @{ 'User-Agent' = 'JaKoChat-Installer' }
    if ($r.Content -is [byte[]]) { return [System.Text.Encoding]::UTF8.GetString($r.Content) }
    return [string]$r.Content
}

function Get-File([string]$Url, [string]$OutFile) {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $OutFile -TimeoutSec 300 -Headers @{ 'User-Agent' = 'JaKoChat-Installer' }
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

function Start-Discord {
    Clear-VencordEnv
    $u = Join-Path $env:LOCALAPPDATA 'Discord\Update.exe'
    if (Test-Path -LiteralPath $u) { Start-Process -FilePath $u -ArgumentList '--processStart', 'Discord.exe' }
}

# ---------------- dist ----------------
function Expand-ZipTo([string]$Zip, [string]$Dest) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (Test-Path -LiteralPath $Dest) { Remove-Item -LiteralPath $Dest -Recurse -Force }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Dest)
    if (-not (Test-Path -LiteralPath (Join-Path $Dest 'patcher.js'))) {
        throw 'zip の中に patcher.js がありません。'
    }
}

function Switch-Dist {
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
        } catch {}
        throw ('dist の入れ替えに失敗: ' + $err)
    }
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
}

# ---------------- インジェクション ----------------
function Test-Injected {
    if (-not (Test-Path -LiteralPath $DiscordRoot)) { return $false }
    $dirs = @(Get-ChildItem -LiteralPath $DiscordRoot -Directory -Filter 'app-*' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^app-\d+(\.\d+)*$' } |
        Sort-Object { [version]($_.Name -replace '^app-', '') } -Descending)
    if ($dirs.Count -eq 0) { return $false }
    $asar = Join-Path $dirs[0].FullName 'resources\app.asar'
    if (-not (Test-Path -LiteralPath $asar)) { return $false }
    if ((Get-Item -LiteralPath $asar).Length -gt 1MB) { return $false }  # shim は小さい
    $text = [System.Text.Encoding]::GetEncoding('iso-8859-1').GetString([System.IO.File]::ReadAllBytes($asar))
    $patcher = Join-Path $InstallRoot 'dist\patcher.js'
    foreach ($c in @($patcher, $patcher.Replace('\', '\\'), $patcher.Replace('\', '/'))) {
        if ($text.IndexOf($c, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    }
    return $false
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

# ---------------- API キー ----------------
function Test-AnthropicKey([string]$Key) {
    try {
        Invoke-WebRequest -UseBasicParsing -Method Get -Uri 'https://api.anthropic.com/v1/models?limit=1' `
            -Headers @{ 'x-api-key' = $Key; 'anthropic-version' = '2023-06-01' } -TimeoutSec 20 | Out-Null
        return $true
    } catch {
        $code = $null
        if ($_.Exception.Response) { try { $code = [int]$_.Exception.Response.StatusCode } catch {} }
        if ($code -eq 401 -or $code -eq 403) { throw 'キーが無効です。' }
        if ($code -eq 429 -or ($code -ge 500 -and $code -le 599)) { return $true }  # キー自体は受理されている
        if ($code) { throw ('API がエラーを返しました (HTTP ' + $code + ')。') }
        throw '接続できません。ネットワークを確認してください。'
    }
}

function Read-ApiKeyDialog([scriptblock]$Validate) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $pattern = '^sk-ant-[A-Za-z0-9_\-]{20,}$'

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'JaKoChat: Anthropic API キー登録'
    $form.TopMost = $true
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.ClientSize = New-Object System.Drawing.Size(460, 225)
    $form.Font = New-Object System.Drawing.Font('Yu Gothic UI', 9)

    $lbl = New-Object System.Windows.Forms.Label
    $lbl.Text = 'Anthropic Console で作成した API キー (sk-ant-...) を貼り付けてください。'
    $lbl.SetBounds(15, 12, 430, 40)

    $link = New-Object System.Windows.Forms.LinkLabel
    $link.Text = 'キーの取り方 (platform.claude.com を開く)'
    $link.SetBounds(15, 52, 430, 20)
    $link.Add_LinkClicked({ Start-Process 'https://platform.claude.com/settings/keys' })

    $txt = New-Object System.Windows.Forms.TextBox
    $txt.UseSystemPasswordChar = $true
    $txt.SetBounds(15, 85, 430, 24)

    $chk = New-Object System.Windows.Forms.CheckBox
    $chk.Text = '表示'
    $chk.SetBounds(15, 115, 80, 22)
    $chk.Add_CheckedChanged({ $txt.UseSystemPasswordChar = -not $chk.Checked }.GetNewClosure())

    $err = New-Object System.Windows.Forms.Label
    $err.ForeColor = [System.Drawing.Color]::Red
    $err.SetBounds(15, 143, 430, 36)

    $ok = New-Object System.Windows.Forms.Button
    $ok.Text = 'OK'
    $ok.SetBounds(280, 188, 80, 28)
    $cancel = New-Object System.Windows.Forms.Button
    $cancel.Text = 'キャンセル'
    $cancel.SetBounds(365, 188, 80, 28)
    $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel

    $form.AcceptButton = $ok
    $form.CancelButton = $cancel
    $form.Controls.AddRange(@($lbl, $link, $txt, $chk, $err, $ok, $cancel))

    $state = @{ Result = $null }
    $ok.Add_Click({
        $err.ForeColor = [System.Drawing.Color]::Red
        $err.Text = ''
        $val = $txt.Text.Trim()
        if (-not $val) { $err.Text = 'キーを入力してください。'; return }
        if ($val -notmatch $pattern) { $err.Text = 'キーの形式が正しくありません (sk-ant- で始まる文字列です)。'; return }
        if ($Validate) {
            $err.ForeColor = [System.Drawing.SystemColors]::ControlText
            $err.Text = '確認中...'
            $ok.Enabled = $false; $cancel.Enabled = $false; $txt.Enabled = $false
            $form.Refresh()
            $good = $false; $msg = '確認に失敗しました。'
            try {
                $r = & $Validate $val
                if ($r -is [array]) { $r = $r[-1] }
                if ($r -is [bool] -and -not $r) { $msg = '確認に失敗しました。' } else { $good = $true }
            } catch {
                $msg = $_.Exception.Message
            }
            $ok.Enabled = $true; $cancel.Enabled = $true; $txt.Enabled = $true
            if (-not $good) {
                $err.ForeColor = [System.Drawing.Color]::Red
                $err.Text = $msg + ' もう一度入力してください。'
                $txt.Focus() | Out-Null
                return
            }
        }
        $state.Result = $val
        $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
        $form.Close()
    }.GetNewClosure())

    $form.Add_Shown({ $form.Activate(); $txt.Focus() | Out-Null }.GetNewClosure())
    $null = $form.ShowDialog()
    $form.Dispose()
    return $state.Result
}

function Read-SettingsObject([string]$Path) {
    # 無い/空なら $null。壊れていれば例外 (上書きしない)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $raw = [System.IO.File]::ReadAllText($Path, $script:Utf8NoBom)
    if (-not $raw.Trim()) { return $null }
    try { return ($raw | ConvertFrom-Json) }
    catch { throw ('settings.json が壊れているため書き換えられません: ' + $Path) }
}

function Get-ExistingApiKey([string]$Path) {
    try {
        $s = Read-SettingsObject $Path
        if ($null -eq $s) { return $null }
        $pl = $s.PSObject.Properties['plugins']
        if (-not $pl -or $pl.Value -isnot [pscustomobject]) { return $null }
        $jk = $pl.Value.PSObject.Properties['JaKoChat']
        if (-not $jk -or $jk.Value -isnot [pscustomobject]) { return $null }
        $k = $jk.Value.PSObject.Properties['apiKey']
        if ($k -and $k.Value -is [string] -and $k.Value -match '^sk-ant-[A-Za-z0-9_\-]{20,}$') { return [string]$k.Value }
    } catch {}
    return $null
}

function Get-ChildObject($Parent, [string]$Name) {
    $p = $Parent.PSObject.Properties[$Name]
    if ($p -and $p.Value -is [pscustomobject]) { return $p.Value }
    $o = New-Object PSObject
    Add-Member -InputObject $Parent -NotePropertyName $Name -NotePropertyValue $o -Force
    return $o
}

function Set-JaKoChatSettings([string]$Path, [string]$Key) {
    $dir = Split-Path $Path -Parent
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $s = Read-SettingsObject $Path
    if ((Test-Path -LiteralPath $Path) -and -not (Test-Path -LiteralPath ($Path + '.jakochat.bak'))) {
        Copy-Item -LiteralPath $Path -Destination ($Path + '.jakochat.bak')
    }
    if ($null -eq $s -or $s -isnot [pscustomobject]) { $s = New-Object PSObject }
    $plugins = Get-ChildObject $s 'plugins'
    $jk = Get-ChildObject $plugins 'JaKoChat'
    Add-Member -InputObject $jk -NotePropertyName 'enabled' -NotePropertyValue $true -Force
    Add-Member -InputObject $jk -NotePropertyName 'backend' -NotePropertyValue 'api' -Force
    if ($Key) { Add-Member -InputObject $jk -NotePropertyName 'apiKey' -NotePropertyValue $Key -Force }
    $json = $s | ConvertTo-Json -Depth 100
    $tmp = $Path + '.jakochat.tmp'
    [System.IO.File]::WriteAllText($tmp, $json, $script:Utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $Path -Force
}

# ---------------- 自動更新の登録 ----------------
function Register-Updater {
    $script = Join-Path $InstallRoot 'Update-JaKoChat.ps1'
    $arg = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $script + '"'
    try {
        $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
        $userId = $env:USERDOMAIN + '\' + $env:USERNAME
        $t1 = New-ScheduledTaskTrigger -AtLogOn -User $userId
        $t2 = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Hours 6) -RepetitionDuration (New-TimeSpan -Days 3650)
        $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($t1, $t2) -Principal $principal `
            -Settings $settings -Description 'JaKoChat auto updater' -Force -ErrorAction Stop | Out-Null
        Write-Log ('task registered: ' + $TaskName)
        return 'task'
    } catch {
        Write-Log ('task registration failed: ' + $_.Exception.Message + ' -> startup shortcut')
    }
    if (-not (Test-Path -LiteralPath $StartupDir)) { New-Item -ItemType Directory -Force -Path $StartupDir | Out-Null }
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut((Join-Path $StartupDir 'JaKoChat Updater.lnk'))
    $sc.TargetPath = 'powershell.exe'
    $sc.Arguments = $arg
    $sc.WindowStyle = 7
    $sc.Save()
    Write-Log 'startup shortcut created'
    return 'shortcut'
}

# ---------------- main ----------------
function Step([string]$Text) { Write-Host ('[JaKoChat] ' + $Text); Write-Log $Text }

function Main {
    Write-Log '--- install start ---'

    # 1. インストール先
    Step 'インストール先を作成'
    try { New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null }
    catch { Show-Msg ('インストール先を作れませんでした: ' + $InstallRoot) 'Error'; return 1 }

    if (-not $SkipInject -and -not (Test-Path -LiteralPath $DiscordRoot)) {
        Show-Msg 'Discord (通常版) が見つかりません。先に Discord をインストールしてください。' 'Error'
        return 1
    }

    # 2. 最新版の取得と展開
    Step '最新版を確認'
    $tag = $null
    try {
        $rel = (Get-Text $ReleaseApiUrl) | ConvertFrom-Json
        $tag = ([string]$rel.tag_name) -replace '^v', ''
        if (-not $tag) { throw 'tag_name がありません。' }
    } catch {
        Write-Log ('release fetch failed: ' + $_.Exception.Message)
        Show-Msg ("最新版の情報を取得できませんでした。インターネット接続を確認してもう一度お試しください。`n(" + $_.Exception.Message + ')') 'Error'
        return 1
    }
    Write-Log ('version: ' + $tag)

    Step ('JaKoChat ' + $tag + ' をダウンロード')
    $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ('jakochat-dist-' + [guid]::NewGuid().ToString('N') + '.zip')
    try {
        try { Get-File ($AssetBaseUrl.TrimEnd('/') + '/jakochat-dist.zip') $tmpZip }
        catch {
            Write-Log ('zip download failed: ' + $_.Exception.Message)
            Show-Msg ("jakochat-dist.zip をダウンロードできませんでした。`nインターネット接続を確認してもう一度お試しください。") 'Error'
            return 1
        }
        try {
            Expand-ZipTo $tmpZip (Join-Path $InstallRoot 'dist.new')
            Switch-Dist
            [System.IO.File]::WriteAllText((Join-Path $InstallRoot 'version.txt'), $tag, $script:Utf8NoBom)
        } catch {
            Write-Log ('extract/switch failed: ' + $_.Exception.Message)
            $left = Join-Path $InstallRoot 'dist.new'
            if (Test-Path -LiteralPath $left) { Remove-Item -LiteralPath $left -Recurse -Force -ErrorAction SilentlyContinue }
            Show-Msg ("ダウンロードしたファイルの展開に失敗しました。`n(" + $_.Exception.Message + ')') 'Error'
            return 1
        }
    } finally {
        if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
    }

    # 3. 更新/アンインストール スクリプト
    Step '更新用スクリプトを配置'
    try {
        foreach ($name in $script:Scripts) {
            $dest = Join-Path $InstallRoot $name
            Get-File ($AssetBaseUrl.TrimEnd('/') + '/' + $name) ($dest + '.new')
            Move-Item -LiteralPath ($dest + '.new') -Destination $dest -Force
        }
    } catch {
        Write-Log ('script download failed: ' + $_.Exception.Message)
        Show-Msg ("更新用スクリプトをダウンロードできませんでした。`n(" + $_.Exception.Message + ')') 'Error'
        return 1
    }

    # 4. Discord を閉じる
    if (-not $SkipDiscord) { Step 'Discord を終了'; Stop-Discord }

    # 5. インジェクション
    if (-not $SkipInject) {
        Step 'Discord に組み込み (VencordInstallerCli)'
        $code = $null
        try { $code = Invoke-VencordCli @('-install', '-branch', 'stable') }
        catch {
            Write-Log ('inject failed: ' + $_.Exception.Message)
            Show-Msg ("Discord への組み込みに失敗しました。`n(" + $_.Exception.Message + ')') 'Error'
            if (-not $SkipDiscord) { Start-Discord }
            return 1
        }
        if (-not (Test-Injected)) {
            Write-Log ('inject verification failed (exit ' + $code + ')')
            Show-Msg ("Discord への組み込みを確認できませんでした (終了コード $code)。`n詳しくは " + $script:LogPath + ' を見てください。') 'Error'
            if (-not $SkipDiscord) { Start-Discord }
            return 1
        }
        Write-Log 'inject verified'
    }

    # 6. API キー
    Step 'API キーを設定'
    $key = $null
    $keyDone = $false
    try {
        if ($ApiKey) {
            if ($ApiKey -notmatch '^sk-ant-[A-Za-z0-9_\-]{20,}$') { throw 'キーの形式が正しくありません。' }
            if (-not $SkipKeyCheck) { [void](Test-AnthropicKey $ApiKey) }
            $key = $ApiKey
        } else {
            $existing = Get-ExistingApiKey $SettingsPath
            $reuse = $false
            if ($existing -and -not $NoUI) {
                Add-Type -AssemblyName System.Windows.Forms
                $ans = [System.Windows.Forms.MessageBox]::Show(
                    "すでに API キーが設定されています。`n`nはい: 今のキーを使う`nいいえ: 入れ直す",
                    'JaKoChat', 'YesNo', 'Question')
                $reuse = ($ans -eq 'Yes')
            } elseif ($existing) { $reuse = $true }
            if ($reuse) { $key = $existing }
            elseif (-not $NoUI) {
                $key = Read-ApiKeyDialog { param($k) Test-AnthropicKey $k }
            }
        }
        if ($key -or $keyDone) {
            Set-JaKoChatSettings $SettingsPath $key
            $keyDone = $true
        } else {
            # キー未入力でもプラグインは有効化しておく
            Set-JaKoChatSettings $SettingsPath $null
        }
    } catch {
        Write-Log ('api key step failed: ' + $_.Exception.GetType().Name)
        Show-Msg ("API キーの登録に失敗しました。`n(" + $_.Exception.Message + ')') 'Error'
        if (-not $SkipDiscord) { Start-Discord }
        return 1
    } finally {
        $key = $null
    }
    Write-Log ('api key registered: ' + $keyDone)

    # 7. 自動更新
    $how = 'skip'
    if (-not $SkipTask) {
        Step '自動更新を登録'
        try { $how = Register-Updater }
        catch {
            Write-Log ('updater registration failed: ' + $_.Exception.Message)
            Show-Msg ("自動更新の登録に失敗しました。JaKoChat 自体は使えます。`n(" + $_.Exception.Message + ')') 'Warning'
            $how = 'failed'
        }
    }

    # 8. Discord 起動 + 完了通知
    if (-not $SkipDiscord) { Step 'Discord を起動'; Start-Discord }
    $msg = 'JaKoChat のインストールが完了しました。' + "`n" + 'バージョン: ' + $tag
    if (-not $keyDone) { $msg += "`n`n注意: API キーは登録していません。もう一度 JaKoChat-Setup を実行して登録してください。" }
    Show-Msg $msg 'Information'
    Write-Log '--- install done ---'
    return 0
}

$exitCode = @(Main)[-1]
if ($MyInvocation.ScriptName) { exit $exitCode }
