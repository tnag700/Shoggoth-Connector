$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$stage = Join-Path $env:TEMP ('Shoggoth-Connector-' + [guid]::NewGuid().ToString('N'))
$runtime = Join-Path $stage 'runtime'
New-Item -ItemType Directory -Path $runtime | Out-Null
$publish = Join-Path $PSScriptRoot 'Desktop/bin/publish'
dotnet publish Desktop/Connector.csproj -c Release -r win-x64 --self-contained true -o $publish --nologo
if ($LASTEXITCODE) {throw 'Desktop publish failed'}
Copy-Item -LiteralPath (Join-Path $publish 'ShoggothConnector.exe') -Destination $stage
$node = (Get-Command node.exe).Source
$files = @('Start.cmd','Stop.cmd','Plan.cmd','Control.cmd','Toggle.cmd','QUICKSTART.txt','connector.mjs','profiles.mjs','chat.mjs','install.mjs')
foreach ($file in $files) {
    Copy-Item -LiteralPath $file -Destination $stage
}
Copy-Item -LiteralPath $node -Destination $runtime
Copy-Item -LiteralPath (Join-Path (Split-Path $node) 'LICENSE') -Destination $runtime
$files += 'ShoggothConnector.exe'
$zip = Join-Path (Split-Path $PSScriptRoot) 'Shoggoth-Connector-Windows-x64.zip'
Compress-Archive -Path "$stage\*" -DestinationPath $zip -Force
Get-FileHash $zip | Format-List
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
