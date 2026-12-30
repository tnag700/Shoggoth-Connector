param([string]$Thumbprint)
$ErrorActionPreference='Stop'
Set-Location $PSScriptRoot
$certificate=$null
if ($Thumbprint) {
    $certificate=Get-Item -LiteralPath "Cert:\CurrentUser\My\$Thumbprint"
    $rsa=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($certificate)
    if ($rsa.ExportSubjectPublicKeyInfoPem().Trim().Replace("`r","") -cne (Get-Content packaging/signer.pem -Raw).Trim().Replace("`r","")) {
        throw 'Certificate does not match pinned update key'
    }
}

# Hash each complete ZIP entry, including its local header, after compression.
# A fixed timestamp keeps identical files reusable across machines and builds.
function Write-ReleaseZip($folder,$destination) {
    $stream=[IO.File]::Open($destination,'Create','ReadWrite','None')
    try {
        $archive=[IO.Compression.ZipArchive]::new($stream,'Create',$true)
        try {
            $buffer=[byte[]]::new(1MB)
            $parts=foreach ($file in (Get-ChildItem -LiteralPath $folder -Recurse -File | Sort-Object FullName)) {
                $name=[IO.Path]::GetRelativePath($folder,$file.FullName).Replace('\','/')
                $start=$stream.Position
                $entry=$archive.CreateEntry($name,'Optimal')
                $entry.LastWriteTime=[DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
                $output=$entry.Open()
                try {
                    $input=$file.OpenRead()
                    try { $input.CopyTo($output) } finally { $input.Dispose() }
                } finally { $output.Dispose() }
                $end=$stream.Position
                $stream.Position=$start
                $hash=[Security.Cryptography.IncrementalHash]::CreateHash('SHA256')
                try {
                    while ($stream.Position -lt $end) {
                        $n=$stream.Read($buffer,0,[int][Math]::Min([long]$buffer.Length,$end-$stream.Position))
                        if (!$n) { throw 'Unexpected end of ZIP entry' }
                        $hash.AppendData($buffer,0,$n)
                    }
                    [ordered]@{size=$end-$start;hash=[Convert]::ToBase64String($hash.GetHashAndReset())}
                } finally { $hash.Dispose() }
            }
            $index='SG1'+(ConvertTo-Json -InputObject @($parts) -Compress)
            if ($index.Length -gt 65535) {throw 'Update map too large for ZIP comment'}
            $archive.Comment=$index
        } finally { $archive.Dispose() }
    } finally { $stream.Dispose() }
}

$stage=Join-Path $env:TEMP ('Shoggoth-Connector-'+[guid]::NewGuid().ToString('N'))
$root=Join-Path $stage 'distribution'
$desktop=Join-Path $root 'app'
$worker=Join-Path $root 'worker'
$runtime=Join-Path $worker 'runtime'
New-Item -ItemType Directory -Path $runtime | Out-Null
dotnet publish src/Desktop/Connector.csproj -c Release -r win-x64 --self-contained true -o $desktop --nologo -p:DebugType=None -p:DebugSymbols=false
if ($LASTEXITCODE) {throw 'Desktop publish failed'}
$version=([xml](Get-Content src/Desktop/Connector.csproj -Raw)).Project.PropertyGroup.Version
$info=[Diagnostics.FileVersionInfo]::GetVersionInfo("$desktop\ShoggothConnector.exe")
if ($info.FileVersion -ne "$version.0" -or $info.FileDescription -ne "Shoggoth Connector v$version") {throw 'Wrong desktop version'}

# Older updaters require this exact filename at the archive root.
$launcher=Join-Path $root 'ShoggothConnector.exe'
$attributes=Join-Path $stage 'Version.cs'
@"
[assembly:System.Reflection.AssemblyFileVersion("$version.0")]
[assembly:System.Reflection.AssemblyVersion("$version.0")]
[assembly:System.Reflection.AssemblyTitle("Shoggoth Connector v$version")]
"@ | Set-Content -LiteralPath $attributes -Encoding utf8BOM
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ "/out:$launcher" packaging\Launcher.cs $attributes
if ($LASTEXITCODE) {throw 'Launcher build failed'}
if ($certificate) {
    foreach ($exe in @($launcher,"$desktop\ShoggothConnector.exe")) {
        $signed=Set-AuthenticodeSignature -FilePath $exe -Certificate $certificate -HashAlgorithm SHA256
        if ((Get-AuthenticodeSignature -FilePath $exe).SignerCertificate.Thumbprint -ne $Thumbprint) {throw 'Executable signing failed'}
    }
}
Copy-Item -LiteralPath 'packaging/windows/Start.cmd','docs/QUICKSTART.txt' -Destination $root
Copy-Item -LiteralPath 'packaging/windows/Start.cmd' -Destination (Join-Path $root ($info.FileDescription+'.cmd'))
foreach ($name in 'Stop.cmd','Plan.cmd','Control.cmd','Toggle.cmd') {
    Copy-Item -LiteralPath "packaging/windows/$name" -Destination $worker
}
foreach ($name in 'connector.mjs','profiles.mjs','engine-slots.mjs','providers.mjs','gauges.mjs','engine-stats.mjs','model-loading.mjs') {
    Copy-Item -LiteralPath "src/worker/$name" -Destination $worker
}
Set-Content -LiteralPath (Join-Path $worker 'version.txt') -Value $version -Encoding ascii -NoNewline
$shared=New-Item -ItemType Directory -Path (Join-Path $root 'shared')
Copy-Item -LiteralPath 'src/shared/chat.mjs','src/shared/metadata.mjs' -Destination $shared.FullName
$node=(Get-Command node.exe).Source
Copy-Item -LiteralPath $node -Destination $runtime
Copy-Item -LiteralPath (Join-Path (Split-Path $node) 'LICENSE') -Destination $runtime
$zip=Join-Path (Split-Path $PSScriptRoot) 'Shoggoth-Connector-Windows-x64.zip'
Write-ReleaseZip $root $zip
$hash=(Get-FileHash $zip).Hash.ToLowerInvariant()
$size=(Get-Item $zip).Length
Write-Output "ZIP $size bytes $hash"
if ($certificate) {
    $bytes=[Text.Encoding]::UTF8.GetBytes("Shoggoth-Connector-Windows-x64`n$version`n$size`n$hash")
    $sig=$rsa.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $rsa.Dispose()
    $manifest=@{version=$version;size=$size;sha256=$hash;signature=[Convert]::ToBase64String($sig)}
    $manifest | ConvertTo-Json -Compress | Set-Content -Encoding utf8NoBOM -LiteralPath "$zip.json"
}
$check=Join-Path $stage 'check'
[IO.Compression.ZipFile]::ExtractToDirectory($zip,$check)
$files=@(Get-ChildItem $root -File -Recurse)
if (@(Get-ChildItem $check -File -Recurse).Count -ne $files.Count) {throw 'Unexpected ZIP contents'}
foreach ($file in $files) {
    $target=Join-Path $check ([IO.Path]::GetRelativePath($root,$file.FullName))
    if ((Get-FileHash $file.FullName).Hash -ne (Get-FileHash $target).Hash) {throw "Corrupt file $target"}
}
Push-Location "$check\worker"
try {
    & .\runtime\node.exe connector.mjs plan
    if ($LASTEXITCODE) {throw 'Plan failed'}
} finally {Pop-Location}
if ((Split-Path (Resolve-Path $stage).Path) -eq (Resolve-Path $env:TEMP).Path -and (Split-Path $stage -Leaf) -match '^Shoggoth-Connector-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $stage -Force -Recurse
}
