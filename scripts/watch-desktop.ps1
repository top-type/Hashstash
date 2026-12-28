# Run with -Install, -Check, -Uninstall or -SelfTest. The public check needs no credentials.
[CmdletBinding()]
param(
    [Parameter(ParameterSetName='Install')][switch]$Install,
    [Parameter(ParameterSetName='Uninstall')][switch]$Uninstall,
    [Parameter(ParameterSetName='Check')][switch]$Check,
    [Parameter(ParameterSetName='Check')][string]$NodePath = 'node.exe',
    [Parameter(ParameterSetName='SelfTest')][switch]$SelfTest
)
$ErrorActionPreference = 'Stop'
$taskName = 'Hashstash public alerts'
$watchDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Hashstash\PublicWatch'
$statusFile = Join-Path $watchDir 'desktop.json'

function Show-HashstashAlert($title, $message) {
    try {
        $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
        $notifier = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]::CreateToastNotifier($app)
        if ($notifier.Setting -ne 'Enabled') { throw 'Toasts unavailable' }
        $xml = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]::new()
        $body = [Security.SecurityElement]::Escape($message)
        $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$title</text><text>$body</text></binding></visual></toast>")
        $notifier.Show([Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($xml))
    } catch {
        Add-Type -AssemblyName System.Windows.Forms
        $icon = [System.Windows.Forms.NotifyIcon]::new()
        try {
            $icon.Icon = [System.Drawing.SystemIcons]::Information
            $icon.Visible = $true
            $icon.ShowBalloonTip(6000, $title, $message, [System.Windows.Forms.ToolTipIcon]::Info)
            Start-Sleep -Seconds 7
        } finally { $icon.Dispose() }
    }
}

function Get-HashstashStatus($previous, [bool]$healthy, [string]$message, [scriptblock]$notify) {
    $message = ($message -replace '[\s\p{Cc}]+', ' ').Trim()
    $message = $message.Substring(0, [Math]::Min(240, $message.Length))
    $failed = if ($healthy) { 0 } else { [Math]::Min(3, 1 + [int]$previous.failures) }
    $alerted = [bool]$previous.alerted
    $retry = $false
    if (($failed -eq 3 -and !$alerted) -or ($healthy -and $alerted)) {
        $title = if ($healthy) { 'Hashstash recovered' } else { 'Hashstash failed three checks' }
        try {
            & $notify $title $message | Out-Null
            $alerted = !$healthy
        } catch { $retry = $true }
    }
    [pscustomobject]@{
        checkedUtc = [DateTime]::UtcNow.ToString('o')
        healthy = $healthy
        failures = $failed
        message = $message
        alerted = $alerted
        notificationFailed = $retry
    }
}

if ($SelfTest) {
    # Simulate successive invocations, including a failed notification on each transition.
    $sent = [Collections.Generic.List[string]]::new()
    $record = { param($heading, $body) $sent.Add($heading) }
    $fail = { throw 'Simulated notification failure' }
    $state = $null
    foreach ($step in 'bad','bad','ok','bad','bad','miss','bad','bad','recover','ok','ok') {
        $good = $step -in 'ok','recover'
        $send = if ($step -in 'miss','recover') { $fail } else { $record }
        $state = Get-HashstashStatus $state $good ('test ' * 100) $send
        $state = $state | ConvertTo-Json | ConvertFrom-Json
        if ($state.message.Length -gt 240 -or $state.notificationFailed -ne ($step -in 'miss','recover')) {
            throw "Unexpected state at $step"
        }
    }
    if ($state.alerted -or $state.failures -or ($sent -join ',') -ne 'Hashstash failed three checks,Hashstash recovered') {
        throw 'Unexpected desktop alert sequence'
    }
    Write-Output 'Desktop alert self-test passed. No connections or notifications.'
    exit 0
}

if ($Install -or $Uninstall) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $description = 'Check the two public Hashstash nodes once per minute for the signed-in user.'
    $existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
    if ($existing -and ($existing.Description -ne $description -or
        $existing.Principal.UserId -notin $identity.Name,$identity.User.Value,$env:USERNAME)) {
        throw 'The scheduled task name is already in use.'
    }
    if ($Uninstall) {
        if ($existing) { Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false }
        Write-Output "Desktop checks removed. Status retained in $watchDir"
        exit 0
    }
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{0}" -Check -NodePath "{1}"' -f $PSCommandPath, $node
    $action = New-ScheduledTaskAction -Execute $shell -Argument $arguments -WorkingDirectory $PSScriptRoot
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
    $principal = New-ScheduledTaskPrincipal -UserId $identity.User.Value -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 55)
    Register-ScheduledTask -TaskName $taskName -Description $description -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force | Out-Null
    Write-Output "Registered '$taskName'. First check in one minute. Status at $statusFile"
    exit 0
}

if (!$Check) { throw 'Choose -Install, -Check, -Uninstall or -SelfTest.' }
[IO.Directory]::CreateDirectory($watchDir) | Out-Null
$previous = $null
if (Test-Path -LiteralPath $statusFile) {
    # A corrupt notification counter must not disable future checks.
    try {
        $saved = [IO.File]::ReadAllText($statusFile) | ConvertFrom-Json
        if ($saved.failures -in 0,1,2,3 -and $saved.alerted -is [bool]) { $previous = $saved }
    } catch { Write-Warning 'Resetting unreadable desktop alert status.' }
}
$process = [Diagnostics.Process]::new()
$start = $process.StartInfo
$start.FileName = $NodePath
$start.WorkingDirectory = $PSScriptRoot
$start.Arguments = 'watch-site.mjs'
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.EnvironmentVariables.Clear()
foreach ($key in 'SystemRoot','USERPROFILE','TEMP','TMP','PATH') {
    $start.EnvironmentVariables[$key] = [Environment]::GetEnvironmentVariable($key)
}
$start.EnvironmentVariables['HASHSTASH_PEER_URL'] = 'https://45.76.33.157/'
$start.EnvironmentVariables['HASHSTASH_REQUIRE_BLOCKS'] = '0'
$start.EnvironmentVariables['HASHSTASH_CHECK_STRATUM'] = if (Test-Path -LiteralPath (Join-Path $watchDir 'stratum.paused')) { 'paused' } else { '1' }
$start.EnvironmentVariables['HASHSTASH_WATCH_DIR'] = $watchDir
try {
    $process.Start() | Out-Null
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    if (!$process.WaitForExit(40000)) {
        $process.Kill()
        throw 'Public check timed out'
    }
    $healthy = $process.ExitCode -eq 0
    $message = if ($healthy) { $stdout.Result } else { $stderr.Result + $stdout.Result }
} catch {
    $healthy = $false
    $message = $_.Exception.Message
} finally { $process.Dispose() }
$state = Get-HashstashStatus $previous $healthy $message ${function:Show-HashstashAlert}
[IO.File]::WriteAllText("$statusFile.tmp", ($state | ConvertTo-Json))
Move-Item -LiteralPath "$statusFile.tmp" -Destination $statusFile -Force
Write-Output $state.message
if (!$healthy -or $state.notificationFailed) { exit 1 }
