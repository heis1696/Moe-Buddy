# 从已交付的测试版 builds\test 晋升便携发布包：不重新编译，沿用测试版二进制与源码身份。
# 每次运行都核对 builds\test 的完整性与全部程序文件冻结哈希（含 README/LICENSE 与便携标记，
# 不得用任何开关绕过）；晋升只按白名单复制
# 程序文件，绝不打包 data 与缓存；保留 W3 的许可清单、ZIP 成员/二进制完整性检查。
# 本脚本不联网、不调用 npm/cargo/node；即使开发源码随后变动，发布身份也不会冒充新代码。
param(
    # -SkipBuild 已移除：打包从不再重新构建，保留此开关仅为显式拒绝。
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
if ($SkipBuild) {
    throw '-SkipBuild 已移除：每次打包都核对并晋升 builds\test 测试产物，不存在可跳过的构建 (SkipBuild removed; builds\test is verified on every run).'
}
if ($env:OS -ne 'Windows_NT') { throw 'This package script requires Windows.' }
if ($env:CARGO_BUILD_TARGET -or $env:CARGO_TARGET_DIR -or $env:TAURI_CONFIG) { throw 'Clear build target/config overrides before packaging.' }

$root = Split-Path $PSScriptRoot -Parent
$testDirectory = Join-Path $root 'builds/test'
$programFiles = @('Moe Buddy.exe', 'moe-buddy.portable', 'README.txt', 'LICENSE.infinite-canvas.txt',
    'THIRD-PARTY-LICENSES.txt', 'BUILD-INFO.json')

# 待晋升测试产物核对：文件齐全、渠道正确、身份字段完整、二进制与许可哈希一致。
if (!(Test-Path -LiteralPath $testDirectory -PathType Container)) {
    throw '未找到 builds\test；请先运行 powershell -NoProfile -File scripts\moe.ps1 test 生成交付物。'
}
foreach ($name in $programFiles) {
    if (!(Test-Path -LiteralPath (Join-Path $testDirectory $name) -PathType Leaf)) {
        throw "待晋升测试产物缺少文件: $name"
    }
}
$testInfoPath = Join-Path $testDirectory 'BUILD-INFO.json'
$testInfo = Get-Content -LiteralPath $testInfoPath -Raw | ConvertFrom-Json
if ($testInfo.channel -ne 'test') {
    throw ('builds\test 不是测试渠道产物（channel=' + $testInfo.channel + '）；拒绝晋升，只有 test 渠道交付物可打包。')
}
foreach ($field in @('version', 'sourceCommit', 'sourceFingerprint', 'binarySha256')) {
    if (!$testInfo.$field) { throw "待晋升测试产物 BUILD-INFO 缺少字段: $field" }
}
if ($testInfo.version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw 'Invalid package version.' }
if (!$testInfo.thirdParty -or !$testInfo.thirdParty.noticeSha256) {
    throw '待晋升测试产物 BUILD-INFO 缺少第三方许可摘要。'
}
$testExe = Join-Path $testDirectory 'Moe Buddy.exe'
$testNotice = Join-Path $testDirectory 'THIRD-PARTY-LICENSES.txt'
$exeSha = (Get-FileHash -LiteralPath $testExe -Algorithm SHA256).Hash.ToLowerInvariant()
if ($exeSha -ne $testInfo.binarySha256) {
    throw '测试产物二进制与 BUILD-INFO 记录的 SHA256 不一致；拒绝晋升。'
}
$noticeSha = (Get-FileHash -LiteralPath $testNotice -Algorithm SHA256).Hash.ToLowerInvariant()
if ($noticeSha -ne $testInfo.thirdParty.noticeSha256) {
    throw '测试产物许可清单与 BUILD-INFO 记录的 SHA256 不一致；拒绝晋升。'
}
# 便携标记内容核对：晋升候选必须仍声明便携模式（数据与缓存落在同目录 data）。
$markerText = [IO.File]::ReadAllText((Join-Path $testDirectory 'moe-buddy.portable'))
if ($markerText.Trim() -ne '1') {
    throw '便携标记 moe-buddy.portable 内容无效；拒绝晋升。'
}
# 许可来源必须可追溯：不忽略 LICENSE/README 的来历，只看哈希不够。
if (!$testInfo.thirdParty.licenseSources -or !$testInfo.thirdParty.licenseSources.readme -or
    !$testInfo.thirdParty.licenseSources.workbenchLicense) {
    throw '待晋升测试产物 BUILD-INFO 缺少许可来源记录 (thirdParty.licenseSources)；拒绝晋升。'
}
# 全部程序文件（BUILD-INFO.json 自身除外）与交付时冻结哈希逐一核对，防止被篡改的
# 测试产物（如被换掉的 README/LICENSE）混进发布包。
foreach ($name in ($programFiles | Where-Object { $_ -ne 'BUILD-INFO.json' })) {
    $frozen = $testInfo.files.$name
    if (!$frozen -or !$frozen.sha256) {
        throw "待晋升测试产物 BUILD-INFO 缺少 $name 的冻结哈希 (files)；拒绝晋升，请重新执行 test 交付。"
    }
    $actual = (Get-FileHash -LiteralPath (Join-Path $testDirectory $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $frozen.sha256) {
        throw "测试产物 $name 与交付时冻结哈希不一致；拒绝晋升。"
    }
}

# PE 头核对（沿用 W3 检查）：必须是 x64 可执行文件。
$binaryBytes = [IO.File]::ReadAllBytes($testExe)
$peOffset = [BitConverter]::ToInt32($binaryBytes, 0x3c)
if ([BitConverter]::ToUInt16($binaryBytes, $peOffset + 4) -ne 0x8664) { throw 'Expected an x64 executable.' }

# 发布身份直接沿用测试版 BUILD-INFO 的字段（不读取当前 git 状态、不重算指纹）：
# 即使开发源码随后变动，发布包也不能冒充新代码。
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$name = "Moe-Buddy-$($testInfo.version)-windows-x64-$stamp"
$out = Join-Path $root "releases/$name"
$releaseRoot = [IO.Path]::GetFullPath((Join-Path $root 'releases'))
$out = [IO.Path]::GetFullPath($out)
if ([IO.Path]::GetDirectoryName($out) -ne $releaseRoot) { throw 'Package output escaped releases.' }
if ((Test-Path -LiteralPath $releaseRoot) -and
    ((Get-Item -LiteralPath $releaseRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Refusing linked release directory.'
}
if (Test-Path -LiteralPath $out) { throw 'Package output already exists; refusing overwrite.' }
$zip = $null
New-Item -ItemType Directory -Path $out | Out-Null
try {
    foreach ($copyName in ($programFiles | Where-Object { $_ -ne 'BUILD-INFO.json' })) {
        Copy-Item -LiteralPath (Join-Path $testDirectory $copyName) -Destination (Join-Path $out $copyName)
    }
    # 复核复制后的全部程序文件逐字节等于冻结哈希（与 builds\test 完全相同的程序与许可）。
    foreach ($copyName in ($programFiles | Where-Object { $_ -ne 'BUILD-INFO.json' })) {
        $copiedSha = (Get-FileHash -LiteralPath (Join-Path $out $copyName) -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($copiedSha -ne $testInfo.files.$copyName.sha256) {
            throw "晋升复制后校验失败: $copyName"
        }
    }
    $info = [ordered]@{
        product = $testInfo.product
        version = $testInfo.version
        platform = $testInfo.platform
        channel = 'release'
        packagedAt = (Get-Date).ToUniversalTime().ToString('o')
        promotedFrom = 'builds/test'
        sourceCommit = $testInfo.sourceCommit
        sourceDirty = $testInfo.sourceDirty
        sourceFingerprint = $testInfo.sourceFingerprint
        sourceFingerprintFiles = $testInfo.sourceFingerprintFiles
        sourceFingerprintScope = $testInfo.sourceFingerprintScope
        binarySha256 = $testInfo.binarySha256
        binaryBytes = $testInfo.binaryBytes
        files = $testInfo.files
        requirements = $testInfo.requirements
        data = 'data/ (created on first launch; no existing user data included)'
        thirdParty = $testInfo.thirdParty
    }
    [IO.File]::WriteAllText((Join-Path $out 'BUILD-INFO.json'), ($info | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))

    $zip = "$out.zip"
    Compress-Archive -LiteralPath $out -DestinationPath $zip -CompressionLevel Optimal
    $zipHash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$zip.sha256", "$zipHash  $name.zip`n", [Text.UTF8Encoding]::new($false))

    # W3 的 ZIP 完整性检查：通知条目唯一且大小一致、不带 DLL、不带 data 目录。
    $noticeBytes = (Get-Item -LiteralPath (Join-Path $out 'THIRD-PARTY-LICENSES.txt')).Length
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        $noticeEntries = @($archive.Entries | Where-Object { $_.FullName -match '(^|[\\/])THIRD-PARTY-LICENSES\.txt$' })
        if ($noticeEntries.Count -ne 1) { throw 'ZIP third-party notice entry missing or duplicated.' }
        if ($noticeEntries[0].Length -ne $noticeBytes) { throw 'ZIP third-party notice size mismatch.' }
        $dllEntries = @($archive.Entries | Where-Object { $_.FullName -match '(?i)\.dll$' })
        if ($dllEntries.Count -gt 0) { throw 'ZIP contains redistributed DLLs.' }
        $dataEntries = @($archive.Entries | Where-Object { $_.FullName -match '(?i)(^|[\\/])data[\\/]' })
        if ($dataEntries.Count -gt 0) { throw 'ZIP contains a data directory.' }
    } finally {
        $archive.Dispose()
    }
    # ZIP 成员与目录逐文件哈希一致性（沿用 W3 的 verify-package-zip）。
    & (Join-Path $PSScriptRoot 'verify-package-zip.ps1') -Package $out -Zip $zip

    Write-Output "Package: $zip"
    Write-Output "SHA256:  $zipHash"
    Write-Output ("Promoted from builds\test (not rebuilt): commit " + $testInfo.sourceCommit +
        ", fingerprint " + $testInfo.sourceFingerprint)
} catch {
    Remove-Item -LiteralPath $out -Recurse -Force -ErrorAction SilentlyContinue
    if ($zip) {
        Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath "$zip.sha256" -Force -ErrorAction SilentlyContinue
    }
    throw
}
# Native tools can write warnings to stderr; explicit success avoids a spurious
# non-zero process exit after all exit codes have already been checked.
exit 0
