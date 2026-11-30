# Installs Saldo from the built installer for the current user, silently; runs the installed app's self-test;
# uninstalls it silently; and checks what each step must leave behind. For a disposable Windows machine (CI): it
# writes markers into the real data folders and a start-at-login value, and refuses to run where Saldo is installed.
#
#   pwsh -NoProfile -ExecutionPolicy Bypass -File packages/desktop/scripts/installer-check.ps1 [-Installer <Saldo-Setup-*.exe>]
#
# Without -Installer it takes the one scripts/dist.mjs left in packages/desktop/out.
#
# The paths and names below follow electron-builder.yml (one click, per user, appId app.saldo.desktop, shortcut
# "Saldo", uninstall display name "Saldo"), scripts/stage.mjs (the staged manifest's name "Saldo", which names the
# program folder %LOCALAPPDATA%\Programs\Saldo) and main.ts (userData %APPDATA%\Saldo, ledger %USERPROFILE%\.saldo).
param([string] $Installer = '')

$ErrorActionPreference = 'Stop'
$TimeoutSeconds = 300
$AppId = 'app.saldo.desktop'
$UninstallKeys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$Programs = Join-Path $env:LOCALAPPDATA 'Programs'
$ProgramFolder = 'Saldo'
$Shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Saldo.lnk'
$DataFolders = @((Join-Path $env:APPDATA 'Saldo'), (Join-Path $env:USERPROFILE '.saldo'))

# Write-Host, not Write-Output: a message from inside a function whose result is assigned must still be printed.
function Fail([string] $Message) {
  Write-Host "::error title=Installer check::$Message"
  exit 1
}

function Step([string] $Message) { Write-Host "installer check: $Message" }

# Runs a program with no window and waits for it alone (Start-Process -Wait would also wait for what it starts).
function Invoke-Quietly([string] $File, [string[]] $Arguments) {
  $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -WindowStyle Hidden
  $null = $process.Handle # without a handle taken now, ExitCode is empty once the process has ended
  if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
    $process.Kill()
    Fail "$File $($Arguments -join ' ') did not finish within $TimeoutSeconds s"
  }
  return $process.ExitCode
}

function Wait-Until([scriptblock] $Condition) {
  $end = (Get-Date).AddSeconds($TimeoutSeconds)
  while (-not (& $Condition)) {
    if ((Get-Date) -gt $end) { return $false }
    Start-Sleep -Milliseconds 500
  }
  return $true
}

# A function returns its array unrolled, so callers wrap the call in @() again.
function Get-UninstallEntries {
  @(Get-ChildItem -Path $UninstallKeys -ErrorAction SilentlyContinue | Get-ItemProperty -ErrorAction SilentlyContinue | Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -eq 'Saldo' })
}

# Every file and folder under the data folders, with its size and time, so any change shows.
function Get-DataSnapshot {
  foreach ($folder in $DataFolders) {
    Get-ChildItem -LiteralPath $folder -Recurse -Force | ForEach-Object { "$($_.FullName) $($_.Length) $($_.LastWriteTimeUtc.Ticks)" }
  }
}

if (-not $Installer) { $Installer = (Get-ChildItem -Path (Join-Path $PSScriptRoot '..\out') -Filter 'Saldo-Setup-*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1).FullName }
if (-not $Installer -or -not (Test-Path -LiteralPath $Installer)) { Fail "no installer at '$Installer'" }
if (@(Get-UninstallEntries).Count -gt 0) { Fail 'Saldo is already installed for this user; this check needs a machine without it' }
if (Get-Process -Name 'Saldo' -ErrorAction SilentlyContinue) { Fail 'Saldo is running; this check needs a machine without it' }

Step "installing $(Split-Path -Leaf $Installer) with /S"
$code = Invoke-Quietly $Installer @('/S')
if ($code -ne 0) { Fail "the installer exited with $code" }
$entries = @(Get-UninstallEntries)
if ($entries.Count -ne 1) { Fail "expected one uninstall entry named Saldo under $UninstallKeys, found $($entries.Count)" }
$entry = $entries[0]
Step "uninstall entry: UninstallString=$($entry.UninstallString) QuietUninstallString=$($entry.QuietUninstallString)"
$uninstaller = [regex]::Match([string] $entry.UninstallString, '^"([^"]+)"').Groups[1].Value
if (-not $uninstaller) { Fail "cannot read the uninstaller's path from '$($entry.UninstallString)'" }
$programDir = Split-Path -Parent $uninstaller
$exe = Join-Path $programDir 'Saldo.exe'
Step "installed in $programDir"
if (-not $programDir.Equals((Join-Path $Programs $ProgramFolder), [StringComparison]::OrdinalIgnoreCase)) { Fail "installed in $programDir, not in $(Join-Path $Programs $ProgramFolder)" }
# Paths compare without case on Windows, so the folder's own name, as listed, is what shows whether a user sees "Saldo".
$listed = @(Get-ChildItem -LiteralPath $Programs -Directory | Where-Object { $_.Name -ieq $ProgramFolder } | ForEach-Object { $_.Name })
if ($listed.Count -ne 1 -or $listed[0] -cne $ProgramFolder) { Fail "the program folder is listed as '$($listed -join "', '")', not '$ProgramFolder'" }
foreach ($file in @($exe, $uninstaller, $Shortcut)) { if (-not (Test-Path -LiteralPath $file)) { Fail "the install left no $file" } }
# A silent one-click install does not start the app (it would run on this machine's real profile).
$running = Get-Process -Name 'Saldo' -ErrorAction SilentlyContinue
if ($running) { $running | Stop-Process -Force; Fail 'the silent install started Saldo' }

Step "writing markers into $($DataFolders -join ' and ')"
$markers = foreach ($folder in $DataFolders) {
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  $file = Join-Path $folder 'installer-check-marker.txt'
  Set-Content -LiteralPath $file -Value "written before the uninstall at $((Get-Date).ToString('o'))" -NoNewline
  [pscustomobject]@{ File = $file; Text = (Get-Content -LiteralPath $file -Raw) }
}
$before = (Get-DataSnapshot) -join "`n"

Step "running the installed app's self-test"
node (Join-Path $PSScriptRoot 'smoke.mjs') --app $exe
if ($LASTEXITCODE -ne 0) { Fail "the installed app's self-test failed (exit $LASTEXITCODE)" }
$after = (Get-DataSnapshot) -join "`n"
if ($after -ne $before) { Fail "the self-test changed the real data folders, which it must never touch. Before:`n$before`nAfter:`n$after" }

# What Electron writes when "Start Saldo when I sign in to Windows" is ticked: a value under the Run key named after
# the AppUserModelId. The self-test never registers it, so it is written here for the uninstaller to remove.
if (-not (Test-Path -Path $RunKey)) { New-Item -Path $RunKey -Force | Out-Null }
New-ItemProperty -Path $RunKey -Name $AppId -Value "`"$exe`" --hidden" -PropertyType String -Force | Out-Null

Step "uninstalling with `"$uninstaller`" /currentuser /S"
$code = Invoke-Quietly $uninstaller @('/currentuser', '/S')
if ($code -ne 0) { Fail "the uninstaller exited with $code" }
# The uninstaller hands its work to a copy of itself in %TEMP% and returns at once, so the result is waited for.
$gone = Wait-Until { -not (Test-Path -LiteralPath $programDir) -and @(Get-UninstallEntries).Count -eq 0 }
if (-not $gone) { Fail "$TimeoutSeconds s after the uninstall: program folder present=$(Test-Path -LiteralPath $programDir), uninstall entries=$(@(Get-UninstallEntries).Count)" }
if (Test-Path -LiteralPath $Shortcut) { Fail "the uninstall left the Start menu shortcut $Shortcut" }
if (Get-ItemProperty -Path $RunKey -Name $AppId -ErrorAction SilentlyContinue) { Fail "the uninstall left the start-at-login value $AppId under $RunKey" }
foreach ($marker in $markers) {
  if (-not (Test-Path -LiteralPath $marker.File)) { Fail "the uninstall removed $($marker.File)" }
  if ((Get-Content -LiteralPath $marker.File -Raw) -ne $marker.Text) { Fail "the uninstall changed $($marker.File)" }
}
Step 'passed: installed per user, the installed app passed its self-test, and the uninstall removed the program, the shortcut and the start-at-login value and kept the data folders'
