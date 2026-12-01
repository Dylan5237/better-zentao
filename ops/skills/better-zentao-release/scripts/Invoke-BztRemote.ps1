# Thin transport shim for better-zentao-release. Child of linux-server-ops invoke-with-local-credentials.ps1.
# Reads a JSON params file {action, host, user, hostKeyMd5, plinkPath, pscpPath, sshKeyPath, requiredKey, file, remotePath};
# runs plink (action=run, LF-normalized) or pscp (action=upload). Zero hardcoded hosts or secrets.
# Auth precedence:
#   1. Dedicated PuTTY private key (-i sshKeyPath) if configured and present (recommended, avoids password args).
#   2. -pwfile <ephemeral-file> if installed PuTTY >= 0.77 supports it (avoids password in process cmdline).
param([Parameter(Mandatory)][string]$ParamsJson)
$ErrorActionPreference = 'Stop'

$p = Get-Content -LiteralPath $ParamsJson -Raw -Encoding UTF8 | ConvertFrom-Json
$plink = if ($p.plinkPath) { [string]$p.plinkPath } else { 'C:\Program Files (x86)\PuTTY\plink.exe' }
$pscp = if ($p.pscpPath) { [string]$p.pscpPath } else { 'C:\Program Files (x86)\PuTTY\pscp.exe' }
$hostKeyMd5 = [string]$p.hostKeyMd5
$targetHost = [string]$p.host
$sshUser = if ($p.user) { [string]$p.user } else { 'root' }
$sshKeyPath = if ($p.sshKeyPath) { [string]$p.sshKeyPath } else { '' }
$requiredKey = if ($p.requiredKey) { [string]$p.requiredKey } else { 'FUXI_SSH_PASSWORD' }

if ([string]::IsNullOrWhiteSpace($targetHost)) { throw 'TARGET_HOST_MISSING' }
if ([string]::IsNullOrWhiteSpace($hostKeyMd5)) { throw 'HOST_KEY_MD5_MISSING' }

$target = "${sshUser}@${targetHost}"
$pwFile = $null
$authArgs = @()

function Test-PuttySupportsPwfile([string]$exe) {
  $ErrorActionPreference = 'Continue'
  try {
    # PuTTY does not support -help consistently. Probe the option parser without a host or password.
    $probe = (& $exe -pwfile 2>&1 | Out-String)
    return ($probe -match 'option "-pwfile" requires an argument')
  } catch { return $false }
}

function Write-PrivatePasswordFile([string]$Path, [string]$Password) {
  $security = [Security.AccessControl.FileSecurity]::new()
  $security.SetAccessRuleProtection($true, $false)
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
  $stream = [IO.FileStream]::new($Path, 'CreateNew', 'Write', 'None', 4096, 'None', $security)
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Password)
    $stream.Write($bytes, 0, $bytes.Length)
  } finally {
    $stream.Dispose()
  }
}

try {
  if (-not [string]::IsNullOrWhiteSpace($sshKeyPath) -and (Test-Path -LiteralPath $sshKeyPath -PathType Leaf)) {
    $authArgs = @('-i', $sshKeyPath)
    $authMethod = 'key'
  } else {
    $exeForCheck = if ($p.action -eq 'upload') { $pscp } else { $plink }
    if (-not (Test-PuttySupportsPwfile $exeForCheck)) {
      throw 'SSH_NO_SAFE_AUTH: use PuTTY 0.77 or newer for -pwfile, or set sshKeyPath in local target.json'
    }
    $pw = [Environment]::GetEnvironmentVariable($requiredKey, 'Process')
    if ([string]::IsNullOrWhiteSpace($pw)) {
      throw "SSH_NO_SAFE_AUTH: supply $requiredKey through invoke-with-local-credentials.ps1 to use -pwfile, or set sshKeyPath"
    }
    $pwFile = Join-Path ([IO.Path]::GetTempPath()) ("bzt-pw-" + [Guid]::NewGuid().ToString('N') + '.tmp')
    try { Write-PrivatePasswordFile $pwFile $pw }
    catch { throw 'SSH_NO_SAFE_AUTH: cannot create the private PuTTY password file, or set sshKeyPath' }
    $authArgs = @('-pwfile', $pwFile)
    $authMethod = 'pwfile'
  }

  if ($p.action -eq 'run') {
    if (-not (Test-Path -LiteralPath $plink)) { throw "PLINK_NOT_FOUND: $plink" }
    if (-not (Test-Path -LiteralPath $p.file)) { throw "FILE_NOT_FOUND: $($p.file)" }
    $text = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $p.file))
    $text = $text -replace "`r`n", "`n"
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("bzt-remote-" + [Guid]::NewGuid().ToString('N') + '.sh')
    [IO.File]::WriteAllText($tmp, $text, (New-Object Text.UTF8Encoding($false)))
    try {
      [Console]::Error.WriteLine("BZT_REMOTE_AUTH=$authMethod")
      & $plink -batch -ssh @authArgs -hostkey $hostKeyMd5 $target -m $tmp
      exit $LASTEXITCODE
    } finally {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
  } elseif ($p.action -eq 'upload') {
    if (-not (Test-Path -LiteralPath $pscp)) { throw "PSCP_NOT_FOUND: $pscp" }
    if (-not (Test-Path -LiteralPath $p.file)) { throw "FILE_NOT_FOUND: $($p.file)" }
    $destination = [string]$p.remotePath
    if ($destination -cnotmatch '^/[A-Za-z0-9._/-]+/\.bzt-upload\.[A-Za-z0-9]+/payload$' -or
        ($destination -split '/') -contains '..') { throw 'INVALID_UPLOAD_STAGING_PATH' }
    [Console]::Error.WriteLine("BZT_REMOTE_AUTH=$authMethod")
    & $pscp -batch -sftp @authArgs -hostkey $hostKeyMd5 $p.file "${target}:$destination"
    exit $LASTEXITCODE
  } else {
    throw "UNKNOWN_ACTION: $($p.action)"
  }
} finally {
  if ($pwFile -and (Test-Path -LiteralPath $pwFile)) {
    Remove-Item -LiteralPath $pwFile -Force -ErrorAction SilentlyContinue
  }
}
