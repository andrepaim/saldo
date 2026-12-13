# Used by packaging, published-release verification and the installed app.
# Arguments are data, never interpolated into the PowerShell command.
$ErrorActionPreference = 'Stop'
$path = $env:SALDO_VERIFY_FILE
$expected = $env:SALDO_SIGNING_CERT_SHA256
if ($expected -notmatch '^[0-9a-fA-F]{64}$') { throw 'Missing certificate fingerprint' }
$signature = Get-AuthenticodeSignature -LiteralPath $path
if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or $signature.SignatureType -ne 'Authenticode') {
  throw 'A valid timestamped Authenticode signature is required'
}
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $actual = [BitConverter]::ToString($sha.ComputeHash($signature.SignerCertificate.RawData)).Replace('-', '')
} finally { $sha.Dispose() }
if ($actual -ne $expected) { throw 'Unexpected signing certificate' }
$info = (Get-Item -LiteralPath $path).VersionInfo
# The application uses the four-part Windows resource version. The NSIS
# installer carries the exact semantic version, including a prerelease suffix.
$expectedVersion = $env:SALDO_VERIFY_VERSION
if ([IO.Path]::GetFileName($path) -ceq 'Saldo.exe') {
  $validVersion = $info.ProductVersion -cmatch ('^' + [regex]::Escape(($expectedVersion -split '-')[0]) + '\.\d+$')
} else {
  $validVersion = $info.ProductVersion -ceq $expectedVersion
}
if ($info.ProductName -cne 'Saldo' -or !$validVersion) {
  throw 'Unexpected product or version'
}
