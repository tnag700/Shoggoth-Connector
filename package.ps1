param([string]$Thumbprint)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$certificate=$null
if ($Thumbprint) {
    $certificate=Get-Item -LiteralPath "Cert:\CurrentUser\My\$Thumbprint"
    $rsa=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($certificate)
    if ($rsa.ExportSubjectPublicKeyInfoPem().Trim().Replace("`r","") -cne (Get-Content signer.pem -Raw).Trim().Replace("`r","")) {
        throw 'Certificate does not match pinned update key'
    }
}
$stage = Join-Path $env:TEMP ('Shoggoth-Connector-' + [guid]::NewGuid().ToString('N'))
$runtime = Join-Path $stage 'runtime'
New-Item -ItemType Directory -Path $runtime | Out-Null
$publish = Join-Path $PSScriptRoot 'Desktop/bin/publish'
dotnet publish Desktop/Connector.csproj -c Release -r win-x64 --self-contained true -o $publish --nologo
if ($LASTEXITCODE) {throw 'Desktop publish failed'}
$exe=Join-Path $stage 'ShoggothConnector.exe'
Copy-Item -LiteralPath (Join-Path $publish 'ShoggothConnector.exe') -Destination $exe
$version=([xml](Get-Content Desktop/Connector.csproj -Raw)).Project.PropertyGroup.Version
$info=[Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
if ($info.FileVersion -ne "$version.0" -or $info.FileDescription -ne "Shoggoth Connector v$version") {
    throw "Launcher version mismatch: project $version, binary $($info.FileVersion), title $($info.FileDescription)"
}
if($certificate) {
    $signed=Set-AuthenticodeSignature -FilePath $exe -Certificate $certificate -HashAlgorithm SHA256
    if ((Get-AuthenticodeSignature -FilePath $exe).SignerCertificate.Thumbprint -ne $Thumbprint) {throw 'Executable signing failed'}
}
$node = (Get-Command node.exe).Source
$files = @('Start.cmd','Stop.cmd','Plan.cmd','Control.cmd','Toggle.cmd','QUICKSTART.txt','connector.mjs','profiles.mjs','providers.mjs','metadata.mjs','chat.mjs')
foreach ($file in $files) {
    Copy-Item -LiteralPath $file -Destination $stage
}
Copy-Item -LiteralPath $node -Destination $runtime
Copy-Item -LiteralPath (Join-Path (Split-Path $node) 'LICENSE') -Destination $runtime
# Old updaters open ShoggothConnector.exe by name. Keep both stable entry points.
$launcher=$info.FileDescription+'.cmd'
Copy-Item -LiteralPath (Join-Path $stage 'Start.cmd') -Destination (Join-Path $stage $launcher)
$files += @('ShoggothConnector.exe',$launcher)
$zip = Join-Path (Split-Path $PSScriptRoot) 'Shoggoth-Connector-Windows-x64.zip'
Compress-Archive -Path "$stage\*" -DestinationPath $zip -Force
Get-FileHash $zip | Format-List
if ($certificate) {
    $size=(Get-Item $zip).Length
    $hash=(Get-FileHash $zip).Hash.ToLowerInvariant()
    $bytes=[Text.Encoding]::UTF8.GetBytes("Shoggoth-Connector-Windows-x64`n$version`n$size`n$hash")
    $sig=$rsa.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $rsa.Dispose()
    $manifest=@{version=$version;size=$size;sha256=$hash;signature=[Convert]::ToBase64String($sig)}
    $manifest | ConvertTo-Json -Compress | Set-Content -Encoding utf8NoBOM -LiteralPath "$zip.json"
}
$check = Join-Path $stage 'check'
Expand-Archive -LiteralPath $zip -DestinationPath $check
$actual = Get-ChildItem -LiteralPath $check -File -Recurse
if ($actual.Count -ne ($files.Count + 2)) { throw 'Unexpected ZIP contents' }
foreach ($path in ($files + @('runtime\node.exe','runtime\LICENSE'))) {
    if ((Get-FileHash (Join-Path $stage $path)).Hash -ne (Get-FileHash (Join-Path $check $path)).Hash) {
        throw 'Corrupt ZIP'
    }
}
Push-Location $check
try {
    & .\runtime\node.exe connector.mjs plan
    if ($LASTEXITCODE) { throw 'Plan failed' }
} finally { Pop-Location }
if ((Split-Path (Resolve-Path $stage).Path) -eq (Resolve-Path $env:TEMP).Path -and (Split-Path $stage -Leaf) -match '^Shoggoth-Connector-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $stage -Force -Recurse
}
