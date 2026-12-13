# Installs Saldo from the built installer for the current user, silently; runs the installed app's self-test;
# uninstalls it silently; and checks what each step must leave behind. It works on the real profile: it plants
# stand-ins for the ledger, the vault and the preferences, with the names and in the folders the app uses, and a
# start-at-login value, and the uninstall deletes the program folder. So it refuses to run where Saldo has left
# anything (program folder, Start menu shortcut, uninstall entry, start-at-login value, either data folder) unless -DisposableMachine
# says that machine's Saldo may be overwritten (CI passes it), and always where Saldo is running.
#
#   pwsh -NoProfile -ExecutionPolicy Bypass -File packages/desktop/scripts/installer-check.ps1 [-Installer <Saldo-Setup-*.exe>] [-DisposableMachine]
#
# On a disposable Windows runner, add -PreviousInstaller <verified-release.exe> to install a previous release first.
# The caller must verify the release digest before invoking this script. The upgrade runs in place and the installed
# app archive must match this build's out\win-unpacked\resources\app.asar.
#
# Without -Installer it takes the one scripts/dist.mjs left in packages/desktop/out. A data folder it created is
# removed at the end, pass or fail; with -DisposableMachine, files that were already there are kept, never replaced,
# and checked like the stand-ins.
#
# The paths and names below follow electron-builder.yml (one click, per user, appId app.saldo.desktop, shortcut
# "Saldo", uninstall display name "Saldo"), scripts/stage.mjs (the staged manifest's name "Saldo", which names the
# program folder %LOCALAPPDATA%\Programs\Saldo), build/installer.nsh (the Run and StartupApproved\Run values it
# removes) and main.ts (userData %APPDATA%\Saldo with secrets.bin and preferences.json, ledger
# %USERPROFILE%\.saldo\finance.db).
param([string] $Installer = '', [switch] $DisposableMachine, [string] $PreviousInstaller = '')

$ErrorActionPreference = 'Stop'
$TimeoutSeconds = 300
$AppId = 'app.saldo.desktop'
$UninstallKeys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$ApprovedKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$Programs = Join-Path $env:LOCALAPPDATA 'Programs'
$ProgramFolder = 'Saldo'
$InstallDir = Join-Path $Programs $ProgramFolder
$Shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Saldo.lnk'
$UserData = Join-Path $env:APPDATA 'Saldo'
$Ledger = Join-Path $env:USERPROFILE '.saldo'
$DataFolders = @($UserData, $Ledger)
# The files a user's data is made of, by their real names, and a marker file per folder that no version of Saldo
# knows, named for this run alone.
$Run = [guid]::NewGuid().ToString('N')
$DataFiles = @(
  (Join-Path $Ledger 'finance.db'), (Join-Path $Ledger 'finance.db-wal'), (Join-Path $UserData 'secrets.bin'), (Join-Path $UserData 'preferences.json'),
  (Join-Path $Ledger "installer-check-$Run.txt"), (Join-Path $UserData "installer-check-$Run.txt")
)

# Ends the check: the catch at the bottom reports it, and the finally after it removes what this run created.
function Fail([string] $Message) { throw $Message }

# Write-Host, not Write-Output: a message from inside a function whose result is assigned must still be printed.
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

function Test-LoginValue([string] $Key) { [bool] (Get-ItemProperty -Path $Key -Name $AppId -ErrorAction SilentlyContinue) }

# Every file and folder under the data folders, with its size and time, so any change shows.
function Get-DataSnapshot {
  foreach ($folder in $DataFolders) {
    Get-ChildItem -LiteralPath $folder -Recurse -Force | ForEach-Object { "$($_.FullName) $($_.Length) $($_.LastWriteTimeUtc.Ticks)" }
  }
}

# Each data file with the SHA-256 of its bytes: the stand-ins this run wrote, and on a disposable machine the files
# that were already there.
function Assert-DataKept([object[]] $Expected, [string] $When) {
  foreach ($file in $Expected) {
    if (-not (Test-Path -LiteralPath $file.Path -PathType Leaf)) { Fail "$When removed $($file.Path)" }
    if ((Get-FileHash -LiteralPath $file.Path -Algorithm SHA256).Hash -ne $file.Hash) { Fail "$When changed $($file.Path)" }
  }
}

$created = @()
$failed = $false
$installed = $false
$wroteLogin = $false
$uninstaller = ''
try {
  if (-not $Installer) { $Installer = (Get-ChildItem -Path (Join-Path $PSScriptRoot '..\out') -Filter 'Saldo-Setup-*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1).FullName }
  if (-not $Installer -or -not (Test-Path -LiteralPath $Installer -PathType Leaf)) { Fail "no installer at '$Installer'" }
  $setups = @($Installer)
  if ($PreviousInstaller) {
    if (-not $DisposableMachine) { Fail '-PreviousInstaller requires -DisposableMachine' }
    if (-not (Test-Path -LiteralPath $PreviousInstaller -PathType Leaf)) { Fail "no previous installer at '$PreviousInstaller'" }
    if ((Get-FileHash -LiteralPath $PreviousInstaller -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash) {
      Fail 'the previous installer must be a different build'
    }
    $archive = Join-Path $PSScriptRoot '..\out\win-unpacked\resources\app.asar'
    $candidateHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
    $setups = @($PreviousInstaller, $Installer)
  }
  if (Get-Process -Name 'Saldo' -ErrorAction SilentlyContinue) { Fail 'Saldo is running; quit it first' }
  $found = @()
  if (Test-Path -LiteralPath $InstallDir) { $found += "the program folder $InstallDir" }
  if (Test-Path -LiteralPath $Shortcut) { $found += "the Start menu shortcut $Shortcut" }
  if (@(Get-UninstallEntries).Count -gt 0) { $found += "an uninstall entry named Saldo under $UninstallKeys" }
  foreach ($key in @($RunKey, $ApprovedKey)) { if (Test-LoginValue $key) { $found += "the start-at-login value $AppId under $key" } }
  foreach ($folder in $DataFolders) { if (Test-Path -LiteralPath $folder) { $found += "the data folder $folder" } }
  if ($found.Count -gt 0) {
    if (-not $DisposableMachine) { Fail "this machine has Saldo's $($found -join ', '). The check would overwrite or delete them, so it runs only where Saldo has never been, or with -DisposableMachine on a machine whose Saldo may be lost" }
    Step "-DisposableMachine: going on despite $($found -join ', ')"
  }

  Step "writing stand-ins for the ledger, the vault and the preferences into $($DataFolders -join ' and ')"
  foreach ($folder in $DataFolders) {
    if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Path $folder | Out-Null; $created += $folder }
  }
  $expected = foreach ($path in $DataFiles) {
    if (-not (Test-Path -LiteralPath $path)) {
      # Known contents, different on every run: what the real file starts with, then random bytes.
      $head = switch (Split-Path -Leaf $path) { 'finance.db' { 'SQLite format 3' + [char] 0 } 'preferences.json' { '{"syncSchedule":' } default { '' } }
      $bytes = [byte[]]::new(4096)
      [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
      $prefix = [Text.Encoding]::ASCII.GetBytes($head)
      [Array]::Copy($prefix, $bytes, $prefix.Length)
      # CreateNew: never replaces a file, even one that appeared since the check above.
      $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew)
      try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    }
    [pscustomobject]@{ Path = $path; Hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
  }
  $before = (Get-DataSnapshot) -join "`n"

  foreach ($setup in $setups) {
    $isUpgrade = $PreviousInstaller -and $setup -eq $Installer
    $phase = if ($isUpgrade) { 'upgrade' } else { 'install' }
    Step "$phase $(Split-Path -Leaf $setup) with /S"
    $code = Invoke-Quietly $setup @('/S')
    $installed = $true
    if ($code -ne 0) { Fail "the installer exited with $code" }
    $entries = @(Get-UninstallEntries)
    if ($entries.Count -ne 1) { Fail "expected one uninstall entry named Saldo under $UninstallKeys, found $($entries.Count)" }
    $entry = $entries[0]
    Step "uninstall entry: UninstallString=$($entry.UninstallString) QuietUninstallString=$($entry.QuietUninstallString)"
    $entryUninstaller = [regex]::Match([string] $entry.UninstallString, '^"([^"]+)"').Groups[1].Value
    if (-not $entryUninstaller) { Fail "cannot read the uninstaller's path from '$($entry.UninstallString)'" }
    $programDir = Split-Path -Parent $entryUninstaller
    $exe = Join-Path $programDir 'Saldo.exe'
    Step "installed in $programDir"
    if (-not $programDir.Equals($InstallDir, [StringComparison]::OrdinalIgnoreCase)) { Fail "installed in $programDir, not in $InstallDir" }
    $uninstaller = $entryUninstaller
    # Paths compare without case on Windows, so the folder's own name, as listed, is what shows whether a user sees "Saldo".
    $listed = @(Get-ChildItem -LiteralPath $Programs -Directory | Where-Object { $_.Name -ieq $ProgramFolder } | ForEach-Object { $_.Name })
    if ($listed.Count -ne 1 -or $listed[0] -cne $ProgramFolder) { Fail "the program folder is listed as '$($listed -join "', '")', not '$ProgramFolder'" }
    foreach ($file in @($exe, $uninstaller, $Shortcut)) { if (-not (Test-Path -LiteralPath $file)) { Fail "the install left no $file" } }
    # A silent one-click install does not start the app (it would run on this machine's real profile).
    $running = Get-Process -Name 'Saldo' -ErrorAction SilentlyContinue
    if ($running) { $running | Stop-Process -Force; Fail 'the silent install started Saldo' }
    $afterInstall = (Get-DataSnapshot) -join "`n"
    if ($afterInstall -ne $before) { Fail "the $phase changed the data folders. Before:`n$before`nAfter:`n$afterInstall" }
    Assert-DataKept $expected "the $phase"

    if ($PreviousInstaller) {
      $installedArchive = Join-Path $programDir 'resources\app.asar'
      $actualHash = (Get-FileHash -LiteralPath $installedArchive -Algorithm SHA256).Hash
      if ($isUpgrade -and $actualHash -ne $candidateHash) { Fail 'the upgrade did not install this build of Saldo' }
      if (-not $isUpgrade -and $actualHash -eq $candidateHash) { Fail 'the previous release already contains this build of Saldo' }
    }

    if ($isUpgrade) {
      if ((Get-ItemPropertyValue -Path $RunKey -Name $AppId) -cne $loginValue) { Fail 'the upgrade changed the start-at-login value' }
      Step 'upgrade preserved start-at-login and all data files and installed the new app archive'
    } else {
      # Simulate ticking start-at-login before any upgrade. An update must keep this value, a real uninstall must remove it.
      if (-not (Test-Path -Path $RunKey)) { New-Item -Path $RunKey | Out-Null }
      if (-not (Test-LoginValue $RunKey)) {
        New-ItemProperty -Path $RunKey -Name $AppId -Value "`"$exe`" --hidden" -PropertyType String | Out-Null
        $wroteLogin = $true
      }
      $loginValue = Get-ItemPropertyValue -Path $RunKey -Name $AppId
    }
  }

  Step "running the installed app's self-test"
  node (Join-Path $PSScriptRoot 'smoke.mjs') --app $exe
  if ($LASTEXITCODE -ne 0) { Fail "the installed app's self-test failed (exit $LASTEXITCODE)" }
  $after = (Get-DataSnapshot) -join "`n"
  if ($after -ne $before) { Fail "the self-test changed the real data folders, which it must never touch. Before:`n$before`nAfter:`n$after" }
  Assert-DataKept $expected 'the self-test'

  Step "uninstalling with `"$uninstaller`" /currentuser /S"
  $code = Invoke-Quietly $uninstaller @('/currentuser', '/S')
  if ($code -ne 0) { Fail "the uninstaller exited with $code" }
  # The uninstaller hands its work to a copy of itself in %TEMP% and returns at once, so the result is waited for.
  $gone = Wait-Until { -not (Test-Path -LiteralPath $programDir) -and @(Get-UninstallEntries).Count -eq 0 }
  if (-not $gone) { Fail "$TimeoutSeconds s after the uninstall: program folder present=$(Test-Path -LiteralPath $programDir), uninstall entries=$(@(Get-UninstallEntries).Count)" }
  $installed = $false
  if (Test-Path -LiteralPath $Shortcut) { Fail "the uninstall left the Start menu shortcut $Shortcut" }
  if (Test-LoginValue $RunKey) { Fail "the uninstall left the start-at-login value $AppId under $RunKey" }
  Assert-DataKept $expected 'the uninstall'
  $afterUninstall = (Get-DataSnapshot) -join "`n"
  if ($afterUninstall -ne $before) { Fail "the uninstall changed the data folders. Before:`n$before`nAfter:`n$afterUninstall" }
  Step "passed: installed per user, the installed app passed its self-test, and the uninstall removed the program, the shortcut and the start-at-login value and kept $($expected.Count) data files byte for byte"
} catch {
  $failed = $true
  Write-Host "::error title=Installer check::$($_.Exception.Message)"
} finally {
  # Only what this run created goes, so a failed run leaves the machine as it found it: the program it installed, the
  # login value it wrote, and the data folders it created (a folder that existed before keeps everything in it).
  if ($installed -and $uninstaller -and (Test-Path -LiteralPath $uninstaller)) {
    Write-Host "installer check: uninstalling what this run installed"
    try { $null = Invoke-Quietly $uninstaller @('/currentuser', '/S') } catch { Write-Host "installer check: could not uninstall: $($_.Exception.Message)" }
  }
  if ($wroteLogin -and (Test-LoginValue $RunKey)) { Remove-ItemProperty -Path $RunKey -Name $AppId -ErrorAction SilentlyContinue }
  foreach ($folder in $created) {
    try { Remove-Item -LiteralPath $folder -Recurse -Force } catch { Write-Host "installer check: could not remove $folder, which this run created: $($_.Exception.Message)" }
  }
}
if ($failed) { exit 1 }
exit 0
