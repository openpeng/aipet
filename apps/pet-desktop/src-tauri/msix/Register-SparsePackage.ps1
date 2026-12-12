# Register Sparse Package for local WinRT UserNotificationListener testing
$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$releaseDir = Resolve-Path (Join-Path $scriptDir "..\target\release")
$msixOut = Join-Path $scriptDir "XiaojinPet-Sparse.msix"

Write-Host "Release dir: $releaseDir"
Write-Host "To package & register with Windows SDK (makeappx + signtool):"
Write-Host "  1. Create a self-signed dev cert: New-SelfSignedCertificate -Type Custom -Subject 'CN=LiudengDev' -KeyUsage DigitalSignature -CertStoreLocation 'Cert:\CurrentUser\My' -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3')"
Write-Host "  2. Pack sparse msix: makeappx pack /d `"$scriptDir`" /p `"$msixOut`" /nv"
Write-Host "  3. Sign msix & register: Add-AppxPackage -Path `"$msixOut`" -ExternalLocation `"$releaseDir`""
