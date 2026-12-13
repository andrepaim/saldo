# Validate public metadata before trusting a private signer on a fresh hosted VM.
# Only the packaging step needs a private key. Never expose the PFX to npm.
[CmdletBinding()]
param([switch]$DisposableMachine, [switch]$SigningKey)
$ErrorActionPreference = 'Stop'

function Assert-PinnedCertificate([System.Security.Cryptography.X509Certificates.X509Certificate2]$Cert) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = [BitConverter]::ToString($sha.ComputeHash($Cert.RawData)).Replace('-', '')
  } finally { $sha.Dispose() }
  if ($hash -ne $env:SALDO_SIGNING_CERT_SHA256) { throw 'Unexpected signing certificate' }
}

if ($env:SALDO_SIGNING_CERT_SHA256 -notmatch '^[a-f0-9]{64}$') { throw 'Missing certificate fingerprint' }
if ($env:SALDO_SIGNING_CERT_DER) {
  $bytes = [Convert]::FromBase64String($env:SALDO_SIGNING_CERT_DER)
  $public = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($bytes)
  Assert-PinnedCertificate $public
  $eku = $public.Extensions['2.5.29.37'].EnhancedKeyUsages
  if ($public.HasPrivateKey -or [Convert]::ToBase64String($public.RawData) -cne $env:SALDO_SIGNING_CERT_DER -or
      $public.Subject -ne $public.Issuer -or $public.Extensions['2.5.29.19'].CertificateAuthority -ne $false -or
      $public.Extensions['2.5.29.15'].KeyUsages -ne 'DigitalSignature' -or
      $eku.Count -ne 1 -or $eku[0].Value -ne '1.3.6.1.5.5.7.3.3') {
    throw 'Expected a public self-signed end-entity certificate limited to code signing'
  }
}

if (!$DisposableMachine -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_EVENT_NAME -ne 'push' -or
    $env:GITHUB_REF -notlike 'refs/tags/v*') {
  throw 'Signing setup requires a disposable GitHub-hosted Windows release runner'
}

if ($SigningKey) {
  if (!$env:WIN_CSC_LINK -or !$env:WIN_CSC_KEY_PASSWORD) { throw 'Missing release signing secrets' }
  $pfx = [Convert]::FromBase64String($env:WIN_CSC_LINK)
  $flags = [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::PersistKeySet
  $key = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($pfx, $env:WIN_CSC_KEY_PASSWORD, $flags)
  Assert-PinnedCertificate $key
  if (!$key.HasPrivateKey) { throw 'Missing signing key' }
  $personal = [System.Security.Cryptography.X509Certificates.X509Store]::new('My', 'CurrentUser')
  $personal.Open('ReadWrite')
  try { $personal.Add($key) } finally { $personal.Close() }
  "thumbprint=$($key.Thumbprint)" >> $env:GITHUB_OUTPUT
}
if ($public) {
  $roots = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine')
  $roots.Open('ReadWrite')
  try { $roots.Add($public) } finally { $roots.Close() }
}
