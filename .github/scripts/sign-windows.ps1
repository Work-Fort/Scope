# SPDX-License-Identifier: Apache-2.0
# Signs one file with WINDOWS_SIGN_COMMAND (%1 is the file), else with the certificate
# WINDOWS_THUMBPRINT of the user's store (docs/desktop-macos-windows.md).
param([Parameter(Mandatory)][string]$File)
$ErrorActionPreference = "Stop"
$path = (Resolve-Path $File).Path
if ($env:WINDOWS_SIGN_COMMAND) {
  $command = $env:WINDOWS_SIGN_COMMAND.Replace("%1", "`"$path`"")
  cmd /d /s /c "`"$command`""
  if ($LASTEXITCODE -ne 0) { throw "the sign command ended with $LASTEXITCODE" }
} else {
  $cert = Get-Item "Cert:\CurrentUser\My\$env:WINDOWS_THUMBPRINT"
  $timestamp = if ($env:WINDOWS_TIMESTAMP_URL) { $env:WINDOWS_TIMESTAMP_URL } else { "http://timestamp.digicert.com" }
  Set-AuthenticodeSignature -FilePath $path -Certificate $cert -HashAlgorithm SHA256 -TimestampServer $timestamp | Out-Null
}
$sig = Get-AuthenticodeSignature $path
Write-Host "${File}: $($sig.Status) $($sig.SignerCertificate.Subject)"
if ($sig.Status -ne "Valid") { throw "$File is not validly signed" }
