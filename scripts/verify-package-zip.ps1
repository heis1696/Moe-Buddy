param(
    [Parameter(Mandatory = $true)][string]$Package,
    [Parameter(Mandatory = $true)][string]$Zip
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$packagePath = (Resolve-Path -LiteralPath $Package).Path
$zipPath = (Resolve-Path -LiteralPath $Zip).Path
$expected = @{}
Get-ChildItem -LiteralPath $packagePath -File | ForEach-Object {
    $expected[$_.Name] = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
}
$seen = @{}
$archive = [IO.Compression.ZipFile]::OpenRead($zipPath)
$hasher = [Security.Cryptography.SHA256]::Create()
try {
    $prefix = [IO.Path]::GetFileName($packagePath) + '\'
    foreach ($entry in $archive.Entries) {
        $name = $entry.FullName.Replace('/', '\')
        if (!$name.StartsWith($prefix, [StringComparison]::Ordinal) -or $name.EndsWith('\')) {
            throw "Unexpected ZIP entry: $name"
        }
        $leaf = $name.Substring($prefix.Length)
        if ($leaf.Contains('\') -or !$expected.ContainsKey($leaf) -or $seen.ContainsKey($leaf)) {
            throw "Unexpected or duplicate ZIP file: $name"
        }
        $seen[$leaf] = $true
        $stream = $entry.Open()
        try {
            $hash = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '')
        } finally {
            $stream.Dispose()
        }
        if ($hash -ne $expected[$leaf]) { throw "ZIP content differs from package: $leaf" }
    }
    if ($seen.Count -ne $expected.Count) { throw 'ZIP is missing package files.' }
} finally {
    $hasher.Dispose()
    $archive.Dispose()
}
