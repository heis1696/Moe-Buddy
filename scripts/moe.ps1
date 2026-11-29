# Moe Buddy 统一 Windows 入口：dev / test / package 三渠道。
# 详尽帮助见 Get-Help（comment-based help）或 -Help 输出。
param(
    [Parameter(Position = 0)][string]$Command = '',
    [switch]$BuildOnly,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'

<#
.SYNOPSIS
    Moe Buddy 统一 Windows 入口脚本（dev / test / package 三渠道）。
.DESCRIPTION
    dev:   从本仓库唯一完整源码构建 React（workbench）+ Vue 前端与 Cargo Debug 宿主并启动；
           数据 target\dev\data，WebView 缓存 target\dev\webview。
    test:  同源构建 Cargo Release，先在隔离暂存目录准备候选交付物并核对二进制与许可，
           再只替换固定测试版 builds\test 的程序文件（含便携标记、BUILD-INFO.json、
           LICENSE、THIRD-PARTY-LICENSES、README），随后启动；用户可直接双击运行，
           无需 Rust/Node。替换期间 builds\test\data（含其中 webview 缓存）原地不动、
           跨更新保留；绝不清空、复制、移动或覆盖用户数据，不迁移 target\manual-test。
    package: 委托 scripts\package-windows.ps1，把已交付的 builds\test 测试产物晋升为
           releases 下时间戳便携目录 + ZIP + SHA256；不重新编译，二进制与源码身份
           沿用测试版；绝不打包 data 与缓存。本入口不生成正式发布包、不上传。
    dev 支持 -BuildOnly：只构建。test 支持 -BuildOnly：只构建并更新交付物，不启动、不创建数据。
    不自动安装依赖、不联网；Cargo 使用 --locked --offline，工具链遵循 rust-toolchain.toml。
.EXAMPLE
    powershell -NoProfile -File scripts\moe.ps1 dev
.EXAMPLE
    powershell -NoProfile -File scripts\moe.ps1 test -BuildOnly
.EXAMPLE
    powershell -NoProfile -File scripts\moe.ps1 package
#>

$identityScript = Join-Path $PSScriptRoot 'build-identity.ps1'
if (!(Test-Path -LiteralPath $identityScript -PathType Leaf)) {
    throw "未找到 $identityScript；请保持 scripts 目录完整。"
}
. $identityScript

function Write-MoeError {
    param([string]$Message)
    [Console]::Error.WriteLine("moe.ps1: $Message")
}

function Write-MoeUsage {
    Write-Host '用法: powershell -NoProfile -File scripts\moe.ps1 <dev|test|package> [-BuildOnly] [-Help]'
    Write-Host ''
    Write-Host '命令:'
    Write-Host '  dev      构建 React workbench + Vue 前端与 Cargo Debug 宿主并启动。'
    Write-Host '           运行数据 target\dev\data；WebView2 缓存 target\dev\webview。'
    Write-Host '  test     同源构建 Cargo Release，更新固定测试版 builds\test\Moe Buddy.exe 后启动。'
    Write-Host '           交付物含便携标记、BUILD-INFO.json、LICENSE、THIRD-PARTY-LICENSES 与 README，'
    Write-Host '           可直接双击（无需 Rust/Node）；更新只替换程序文件，builds\test\data 跨更新保留。'
    Write-Host '  package  把已交付的 builds\test 晋升为 releases 下时间戳便携包（目录 + ZIP + SHA256），'
    Write-Host '           不重新编译、沿用测试版二进制与源码身份，绝不打包 data。'
    Write-Host '  -BuildOnly  dev: 只构建。test: 只构建并更新交付物，不启动、不创建数据。'
    Write-Host '  -Help       显示本帮助。'
    Write-Host ''
    Write-Host '行为约定:'
    Write-Host '  - 构建顺序固定为前端在前；任一步失败立即停止、返回非零、不启动。'
    Write-Host '  - Cargo 使用 --locked --offline，工具链由 rust-toolchain.toml（1.99.0）决定。'
    Write-Host '  - 不自动安装依赖或联网。缺前端依赖时请先分别准备（需要网络）:'
    Write-Host '      npm ci --prefix apps/moe-buddy-tauri --no-audit --no-fund'
    Write-Host '      npm ci --prefix apps/moe-buddy-workbench --no-audit --no-fund'
    Write-Host '  - cargo 不在 PATH 时按需补 %USERPROFILE%\.cargo\bin，仅当前进程，结束时还原。'
    Write-Host '  - 拒绝 CARGO_TARGET_DIR、CARGO_BUILD_TARGET 与 TAURI_CONFIG 环境覆盖。'
    Write-Host '  - test 更新前先在隔离暂存目录准备并核对候选，再只替换 builds\test 的程序文件；'
    Write-Host '    data 与缓存原地保留，替换失败自动回滚到旧程序文件，绝不删除用户数据；'
    Write-Host '    测试版正在运行时要求先正常退出，不杀进程、不把失败写成更新成功。'
    Write-Host '  - BUILD-INFO.json 记录渠道、构建时间、源码 HEAD/dirty、源码内容指纹与全部'
    Write-Host '    程序文件 SHA256；构建前后复验指纹，源码在构建期间变化则拒绝交付。'
    Write-Host '  - package 只晋升 builds\test 现有产物，每次都核对完整性与全部冻结哈希，绝不重新构建。'
    Write-Host '  - dev/test 始终用隔离存档，不触碰日常存档与 target\manual-test。'
    Write-Host '  - 退出码: 0 成功；非 0 失败；dev/test 启动的应用退出码原样返回。'
}

function Resolve-MoeCommand {
    # 目录存在即按需前置加入 PATH（仅当前进程），交给 Get-Command 决定能否解析。
    # Get-Command 可能返回多条同名命令（PATH 上多处同名），按 PATH 优先级取第一条。
    param([string]$Name, [string]$FallbackDirectory)
    $found = @(Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue)
    if (!$found -and $FallbackDirectory -and (Test-Path -LiteralPath $FallbackDirectory -PathType Container)) {
        $env:Path = "$FallbackDirectory;$env:Path"
        $found = @(Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue)
    }
    if ($found.Count -gt 0) { return $found[0] }
    return $null
}

function Assert-MoeNoCargoOverrides {
    foreach ($name in @('CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET', 'TAURI_CONFIG')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value) {
            throw "检测到 $name 配置覆盖；请清除该变量，使用仓库默认构建配置后重试。"
        }
    }
}

function Invoke-MoeStep {
    param([string]$Title, [string]$FilePath, [string[]]$Arguments, [string]$FailureMessage)
    Write-Host $Title
    & $FilePath @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw $FailureMessage }
}

function Assert-MoeSourceLayout {
    param([string]$Root)
    $tauri = Join-Path $Root 'apps/moe-buddy-tauri'
    $workbench = Join-Path $Root 'apps/moe-buddy-workbench'
    if (!(Test-Path -LiteralPath (Join-Path $Root 'Cargo.toml') -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $tauri 'package.json') -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $workbench 'package.json') -PathType Leaf)) {
        throw '未找到项目源码（Cargo.toml 或两个前端的 package.json）；请把脚本保留在 Moe Buddy 的 scripts 目录。'
    }
}

function Assert-MoeFrontendReady {
    # 两个前端（React workbench 与 Vue）依赖都要就位；tauri 的 npm build 会先链式构建 workbench。
    param([string]$Root)
    $missing = @()
    foreach ($relative in @('apps/moe-buddy-tauri', 'apps/moe-buddy-workbench')) {
        if (!(Test-Path -LiteralPath (Join-Path $Root "$relative/node_modules") -PathType Container)) {
            $missing += $relative
        }
    }
    if ($missing.Count -gt 0) {
        throw ('前端依赖未安装（缺 node_modules: ' + ($missing -join ', ') + '）。' +
            '请先分别准备两个前端的依赖（需要网络），再重新运行:' + [Environment]::NewLine +
            '    npm ci --prefix apps/moe-buddy-tauri --no-audit --no-fund' + [Environment]::NewLine +
            '    npm ci --prefix apps/moe-buddy-workbench --no-audit --no-fund')
    }
}

function Assert-MoeTestNotRunning {
    # 用独占打开探测测试版是否正在运行；正在运行时要求用户正常退出，不杀进程。
    param([string]$TestDirectory)
    $exe = Join-Path $TestDirectory 'Moe Buddy.exe'
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { return }
    $stream = $null
    try {
        $stream = [IO.File]::Open($exe, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
    } catch [System.IO.IOException] {
        throw ('测试版正在运行: 请先正常退出 Moe Buddy 测试版，再重新执行更新 (test build is running; exit it normally)。' +
            '本次未改动任何文件，现有测试版与数据保持原样。')
    } finally {
        if ($null -ne $stream) { $stream.Dispose() }
    }
}

function Get-MoeSafeDirectory {
    # 返回目录的真实绝对路径；重解析点（junction/symlink）直接拒绝，供递归删除等危险操作前校验。
    param([string]$Path)
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "拒绝处理重解析点路径: $($item.FullName)"
    }
    return $item.FullName
}

function Remove-MoeGeneratedTree {
    # 递归删除仅限本次脚本在 expectedParent 下生成的 namePrefix* 目录：
    # 先校验真实绝对路径在父目录之下、叶子名匹配本次前缀并拒绝重解析点，校验不过即拒绝。
    param([string]$Path, [string]$ExpectedParent, [string]$NamePrefix)
    $full = Get-MoeSafeDirectory -Path $Path
    $parentFull = Get-MoeSafeDirectory -Path $ExpectedParent
    $separator = [IO.Path]::DirectorySeparatorChar
    if (((Split-Path -Leaf $full) -notlike ($NamePrefix + '*')) -or
        !$full.StartsWith($parentFull + $separator, [StringComparison]::Ordinal)) {
        throw ("拒绝删除不在本次生成范围内的路径: $full（须为 $parentFull 之下且名为 $NamePrefix* 的目录）。")
    }
    Remove-Item -LiteralPath $full -Recurse -Force
}

function Start-MoeDevApp {
    param([string]$Binary, [string]$DataDirectory, [string]$WebviewDirectory)
    foreach ($directory in @($DataDirectory, $WebviewDirectory)) {
        if (!(Test-Path -LiteralPath $directory -PathType Container)) {
            New-Item -ItemType Directory -Path $directory -Force | Out-Null
        }
        if (!(Test-Path -LiteralPath $directory -PathType Container)) {
            throw "无法创建运行目录: $directory"
        }
    }
    $previousWebview = $env:WEBVIEW2_USER_DATA_FOLDER
    $env:WEBVIEW2_USER_DATA_FOLDER = $WebviewDirectory
    try {
        Write-Host "正在启动 Moe Buddy（数据 $DataDirectory）..."
        & $Binary --data-dir $DataDirectory | Out-Host
        return $LASTEXITCODE
    } finally {
        if ($null -ne $previousWebview) {
            $env:WEBVIEW2_USER_DATA_FOLDER = $previousWebview
        } else {
            Remove-Item 'Env:\WEBVIEW2_USER_DATA_FOLDER' -ErrorAction SilentlyContinue
        }
    }
}

function Start-MoeTestApp {
    # 便携模式启动：不带参数，宿主按 exe 同目录的便携标记把数据与缓存落到 builds\test\data，
    # 与用户直接双击的行为完全一致；清除继承的 WEBVIEW2_USER_DATA_FOLDER，避免被外层
    # 环境污染后把缓存写去别处，结束后还原。
    param([string]$Binary)
    $previousWebview = $env:WEBVIEW2_USER_DATA_FOLDER
    $env:WEBVIEW2_USER_DATA_FOLDER = $null
    try {
        Write-Host '正在启动测试版 builds\test\Moe Buddy.exe（便携模式，数据与缓存位于 builds\test\data）...'
        & $Binary | Out-Host
        return $LASTEXITCODE
    } finally {
        if ($null -ne $previousWebview) {
            $env:WEBVIEW2_USER_DATA_FOLDER = $previousWebview
        } else {
            Remove-Item 'Env:\WEBVIEW2_USER_DATA_FOLDER' -ErrorAction SilentlyContinue
        }
    }
}

function Update-MoeTestDirectory {
    # 用已核对的候选就地替换 builds\test 的程序文件；data 与缓存目录从头到尾原地不动。
    # 先把旧程序文件（绝不含 data）复制到 builds\.previous-test-* 备份，再逐文件覆盖替换
    # 并复核哈希；任一步失败都把已替换文件恢复为备份版本并删除备份；回滚再失败时绝不删除
    # 任何目录（builds\test 与备份都保留），明确报告不完整状态，绝不伪称回滚成功。
    [CmdletBinding()]
    param([string]$Staging, [string]$TestDirectory)
    $programFiles = @('Moe Buddy.exe', 'moe-buddy.portable', 'README.txt', 'LICENSE.infinite-canvas.txt',
        'THIRD-PARTY-LICENSES.txt', 'BUILD-INFO.json')
    $parent = Split-Path -Parent $TestDirectory
    $stagingFull = Get-MoeSafeDirectory -Path $Staging
    foreach ($name in $programFiles) {
        if (!(Test-Path -LiteralPath (Join-Path $stagingFull $name) -PathType Leaf)) {
            throw ("候选目录缺少程序文件 $name；已取消更新，未改动任何文件。")
        }
    }
    foreach ($entry in @(Get-ChildItem -LiteralPath $stagingFull -Force)) {
        if ($entry.Name -notin $programFiles) {
            throw ("候选目录含意外条目 '" + $entry.Name + "'；已取消更新，未改动任何文件。")
        }
    }
    $hadOld = Test-Path -LiteralPath $TestDirectory
    $backup = $null
    $replaced = [System.Collections.Generic.List[string]]::new()
    if ($hadOld) {
        $testFull = Get-MoeSafeDirectory -Path $TestDirectory
        if (!(Test-Path -LiteralPath $testFull -PathType Container)) {
            throw 'builds\test 不是目录；请人工处理后再试，本次未改动任何文件。'
        }
        $dataPath = Join-Path $testFull 'data'
        if ((Test-Path -LiteralPath $dataPath) -and !(Test-Path -LiteralPath $dataPath -PathType Container)) {
            throw 'builds\test\data 不是目录；为避免误删用户数据，已取消更新，未改动任何文件。'
        }
    }
    try {
        if ($hadOld) {
            $backup = Join-Path $parent ('.previous-test-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + $PID)
            if (Test-Path -LiteralPath $backup) {
                throw "备份目录名已存在: $backup；请重试，本次未改动任何文件。"
            }
            New-Item -ItemType Directory -Path $backup | Out-Null
            foreach ($name in $programFiles) {
                $oldFile = Join-Path $TestDirectory $name
                if (Test-Path -LiteralPath $oldFile -PathType Leaf) {
                    Copy-Item -LiteralPath $oldFile -Destination (Join-Path $backup $name) -Force
                }
            }
        } else {
            New-Item -ItemType Directory -Path $TestDirectory -Force | Out-Null
        }
        foreach ($name in $programFiles) {
            $destination = Join-Path $TestDirectory $name
            $stagedSha = (Get-FileHash -LiteralPath (Join-Path $stagingFull $name) -Algorithm SHA256).Hash
            # Copy-Item 也可能在写出部分内容后失败，必须在尝试写入前登记回滚。
            $replaced.Add($name)
            Copy-Item -LiteralPath (Join-Path $stagingFull $name) -Destination $destination -Force
            if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $stagedSha) {
                throw "复制后校验失败: $name"
            }
        }
    } catch {
        $replaceError = $_.Exception.Message
        $rollbackError = $null
        $rolledBack = $false
        if ($backup) {
            try {
                foreach ($name in $replaced) {
                    $destination = Join-Path $TestDirectory $name
                    $backupFile = Join-Path $backup $name
                    if (Test-Path -LiteralPath $backupFile -PathType Leaf) {
                        $oldSha = (Get-FileHash -LiteralPath $backupFile -Algorithm SHA256).Hash
                        Copy-Item -LiteralPath $backupFile -Destination $destination -Force
                        if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $oldSha) {
                            throw "回滚后校验失败: $name"
                        }
                    } else {
                        # 备份中没有该文件：旧交付本来就没有它，删除新文件以恢复原状。
                        if ((Split-Path -Leaf $destination) -notin $programFiles -or
                            (Split-Path -Parent $destination) -ne $testFull) {
                            throw "拒绝回滚删除范围外路径: $destination"
                        }
                        Remove-Item -LiteralPath $destination -Force
                    }
                }
                Remove-MoeGeneratedTree -Path $backup -ExpectedParent $parent -NamePrefix '.previous-test-'
                $backup = $null
                $rolledBack = $true
            } catch {
                $rollbackError = $_.Exception.Message
            }
        }
        if ($rollbackError) {
            throw ('更新测试版失败且回滚未完成 (update failed; rollback incomplete): ' + $replaceError +
                '；旧程序文件备份保留在 ' + $backup + '，builds\test 当前为不完整状态，data 与缓存未动。' +
                '请人工核对备份后处理，不要删除 data。回滚失败原因: ' + $rollbackError)
        }
        if ($rolledBack) {
            $stateText = '未改动任何文件'
            if ($replaced.Count -gt 0) { $stateText = '已回滚到旧程序文件' }
            throw ('更新测试版失败，' + $stateText + '，data 未动 (update failed; no data touched): ' + $replaceError)
        }
        throw ('更新测试版失败：builds\test 为首次交付的不完整状态，请人工删除 builds\test 后重试；' +
            '本次未删除任何文件 (update failed on first delivery; nothing deleted): ' + $replaceError)
    }
    # 替换已逐文件核对成功；备份清理失败只警告并保留备份，不把已核对成功的更新伪称失败。
    if ($backup) {
        try {
            Remove-MoeGeneratedTree -Path $backup -ExpectedParent $parent -NamePrefix '.previous-test-'
        } catch {
            Write-Warning ('旧程序文件备份清理失败（不影响本次已核对成功的更新，数据未动）: ' + $backup +
                '；原因: ' + $_.Exception.Message + '。请人工确认后删除。')
        }
    }
}

function Invoke-MoeTestDelivery {
    # 在隔离暂存目录准备完整候选（二进制、便携标记、许可、BUILD-INFO 含全部程序文件冻结
    # 哈希），核对通过且构建前后源码指纹一致后，才就地替换 builds\test 的程序文件；
    # data 与缓存原地保留。暂存目录绝不接收用户数据，失败可整体清理。
    param(
        [string]$Root,
        [string]$Binary,
        [string]$NodePath,
        [object]$Fingerprint
    )
    $builds = Join-Path $Root 'builds'
    $testDirectory = Join-Path $builds 'test'
    Assert-MoeTestNotRunning -TestDirectory $testDirectory
    New-Item -ItemType Directory -Path $builds -Force | Out-Null
    # 遗留的 .staging-test-* / .previous-test-* 可能属于另一次运行或含旧数据，只提示不自动清理。
    foreach ($pattern in @('.staging-test-*', '.previous-test-*')) {
        foreach ($stale in @(Get-ChildItem -LiteralPath $builds -Filter $pattern -Directory -ErrorAction SilentlyContinue)) {
            Write-Host ("提示: 发现遗留目录 " + $stale.Name + "，可能属于另一次运行或包含旧测试数据；" +
                "本次不自动清理，请人工确认后自行删除。")
        }
    }

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $staging = Join-Path $builds (".staging-test-$stamp-$PID")
    New-Item -ItemType Directory -Path $staging -Force | Out-Null
    try {
        Copy-Item -LiteralPath $Binary -Destination (Join-Path $staging 'Moe Buddy.exe')
        [IO.File]::WriteAllText((Join-Path $staging 'moe-buddy.portable'), "1`n", [Text.UTF8Encoding]::new($false))
        Copy-Item -LiteralPath (Join-Path $Root 'apps/moe-buddy-tauri/portable/README.txt') -Destination (Join-Path $staging 'README.txt')
        Copy-Item -LiteralPath (Join-Path $Root 'apps/moe-buddy-workbench/LICENSE') -Destination (Join-Path $staging 'LICENSE.infinite-canvas.txt')

        $audit = Join-Path $Root 'target/w3-license-audit'
        New-Item -ItemType Directory -Path $audit -Force | Out-Null
        $inventoryFile = Join-Path $audit "test-$stamp-$PID.inventory.json"
        $evidenceFile = Join-Path $audit "test-$stamp-$PID.verify-evidence.json"
        $noticeScript = Join-Path $Root 'scripts/third-party-notices.mjs'
        if (!(Test-Path -LiteralPath $noticeScript -PathType Leaf)) {
            throw "未找到 $noticeScript；请保持 scripts 目录完整。"
        }
        Invoke-MoeStep -Title '[3/4] 生成第三方许可清单 (third-party-notices)...' -FilePath $NodePath `
            -Arguments @($noticeScript, 'generate', '--out', (Join-Path $staging 'THIRD-PARTY-LICENSES.txt'), '--inventory', $inventoryFile) `
            -FailureMessage '第三方许可清单生成失败；已停止，不更新测试版。'

        $version = Get-MoeWorkspaceVersion -Root $Root
        $identity = Get-MoeGitIdentity -Root $Root
        $inventory = Get-Content -LiteralPath $inventoryFile -Raw | ConvertFrom-Json
        $exePath = Join-Path $staging 'Moe Buddy.exe'
        $noticePath = Join-Path $staging 'THIRD-PARTY-LICENSES.txt'
        $binarySha = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash.ToLowerInvariant()
        $noticeSha = (Get-FileHash -LiteralPath $noticePath -Algorithm SHA256).Hash.ToLowerInvariant()
        # 冻结证据：全部程序文件（BUILD-INFO.json 自身除外）的 SHA256 与字节数，
        # 供 package 晋升时逐项核对，防止测试产物被篡改后仍被发布。
        $frozenFiles = [ordered]@{}
        foreach ($name in @('Moe Buddy.exe', 'moe-buddy.portable', 'README.txt', 'LICENSE.infinite-canvas.txt', 'THIRD-PARTY-LICENSES.txt')) {
            $frozenPath = Join-Path $staging $name
            $frozenFiles[$name] = [ordered]@{
                sha256 = (Get-FileHash -LiteralPath $frozenPath -Algorithm SHA256).Hash.ToLowerInvariant()
                bytes = (Get-Item -LiteralPath $frozenPath).Length
            }
        }
        $info = [ordered]@{
            product = 'Moe Buddy'
            version = $version
            platform = 'windows-x64'
            channel = 'test'
            builtAt = (Get-Date).ToUniversalTime().ToString('o')
            sourceCommit = $identity.Commit
            sourceDirty = $identity.Dirty
            sourceFingerprint = $Fingerprint.Sha256
            sourceFingerprintFiles = [int]$Fingerprint.FileCount
            sourceFingerprintScope = 'tracked+untracked build inputs: Cargo.toml/Cargo.lock/rust-toolchain.toml, crates/**, apps/**, .cargo/**, scripts/*.ps1/*.mjs (excluding tests/dist/gen/target/node_modules)'
            binarySha256 = $binarySha
            binaryBytes = (Get-Item -LiteralPath $exePath).Length
            requirements = 'Windows x64; Microsoft Edge WebView2 Evergreen Runtime'
            data = 'data/ (created on first launch; builds\test data and cache are preserved across updates)'
            deliverRoot = 'builds/test'
            files = $frozenFiles
            thirdParty = [ordered]@{
                notice = 'THIRD-PARTY-LICENSES.txt'
                noticeSha256 = $noticeSha
                noticeBytes = (Get-Item -LiteralPath $noticePath).Length
                noticeDeflatedBytes = [int]$inventory.notice.deflatedBytes
                components = [int]$inventory.totals.thirdPartyComponents
                rustComponents = [int]$inventory.rust.runtimeThirdParty
                rustBuildOnlyExcluded = [int]$inventory.rust.buildOnlyExcluded
                npmComponents = [int]$inventory.npmTotal
                licenseIds = @($inventory.licenses)
                licenseSources = [ordered]@{
                    notice = 'generated by scripts/third-party-notices.mjs from locked dependencies'
                    readme = 'apps/moe-buddy-tauri/portable/README.txt'
                    workbenchLicense = 'apps/moe-buddy-workbench/LICENSE'
                }
                policy = 'allowed'
                mplSourceOffer = @($inventory.mplComponents | ForEach-Object { "$($_.name)@$($_.version): $($_.sourceForm)" })
                webview2 = 'not bundled; Microsoft Edge WebView2 Evergreen Runtime required'
            }
        }
        [IO.File]::WriteAllText((Join-Path $staging 'BUILD-INFO.json'), ($info | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))

        Invoke-MoeStep -Title '[4/4] 核对候选交付物（许可清单、哈希、PE 头）...' -FilePath $NodePath `
            -Arguments @($noticeScript, 'verify', '--package', $staging, '--evidence', $evidenceFile) `
            -FailureMessage '候选交付物核对失败；已停止，不更新测试版。'

        # 构建前后复验源码指纹：构建期间源码变化则拒绝交付，保留现有测试版。
        $after = Get-MoeSourceFingerprint -Root $Root
        if ($after.Sha256 -ne $Fingerprint.Sha256) {
            throw ('构建期间源码输入发生变化 (source inputs changed during build)；' +
                '已放弃交付，保留现有测试版与原数据，未改动任何文件。')
        }
        Assert-MoeTestNotRunning -TestDirectory $testDirectory
        Update-MoeTestDirectory -Staging $staging -TestDirectory $testDirectory
        Write-Host ("测试版已更新: builds\test（源码指纹 " + $Fingerprint.Sha256.Substring(0, 12) +
            "…，二进制 SHA256 $binarySha，data 与缓存原地保留）")
    } finally {
        # 暂存目录绝不接收用户数据；清理失败只警告，不改变交付结果。
        if (Test-Path -LiteralPath $staging) {
            try {
                Remove-MoeGeneratedTree -Path $staging -ExpectedParent $builds -NamePrefix '.staging-test-'
            } catch {
                Write-Warning ('暂存目录清理失败（不影响交付结果）: ' + $staging +
                    '；原因: ' + $_.Exception.Message + '。请人工确认后删除。')
            }
        }
    }
}

function Main {
    if ($Help -or $Command -in @('help', '-h', '--help')) {
        Write-MoeUsage
        return 0
    }
    if ($Command -notin @('dev', 'test', 'package')) {
        Write-MoeUsage
        Write-MoeError "未知命令 '$Command'（或缺少命令）。可用命令: dev / test / package。"
        return 1
    }

    Assert-MoeNoCargoOverrides
    $root = Split-Path $PSScriptRoot -Parent

    if ($Command -eq 'package') {
        if ($BuildOnly) { throw 'package 不支持 -BuildOnly；打包只晋升 builds\test 现有测试产物，不再重新构建。' }
        $packageScript = Join-Path $PSScriptRoot 'package-windows.ps1'
        if (!(Test-Path -LiteralPath $packageScript -PathType Leaf)) {
            throw "未找到打包脚本 $packageScript；请保持 scripts 目录完整。"
        }
        Write-Host '委托 scripts\package-windows.ps1 晋升 builds\test 测试产物（目录 + ZIP + SHA256）...'
        # 打包脚本的失败以异常传播（ErrorActionPreference=Stop）；.ps1 正常返回不代表 $LASTEXITCODE。
        & $packageScript | Out-Host
        return 0
    }

    $savedPath = $env:Path
    $pushed = $false
    try {
        Assert-MoeSourceLayout -Root $root
        Assert-MoeFrontendReady -Root $root
        $npm = Resolve-MoeCommand -Name 'npm.cmd'
        if (!$npm) { throw '未找到 npm.cmd；请安装 Node.js 并加入 PATH 后重试。' }
        $cargo = Resolve-MoeCommand -Name 'cargo' -FallbackDirectory (Join-Path $env:USERPROFILE '.cargo/bin')
        if (!$cargo) { throw '未找到 cargo；请安装 Rust 工具链（rust-toolchain.toml 指定 1.99.0）后重试。' }

        $release = ($Command -eq 'test')
        $node = $null
        $fingerprint = $null
        if ($release) {
            $node = Resolve-MoeCommand -Name 'node'
            if (!$node) { throw '未找到 node；test 渠道生成与核对第三方许可清单需要 Node.js。' }
            # 构建前就探测占用，避免白跑一次完整构建；交付前还会再查一次。
            Assert-MoeTestNotRunning -TestDirectory (Join-Path $root 'builds/test')
            $fingerprint = Get-MoeSourceFingerprint -Root $root
        }

        Push-Location $root
        $pushed = $true
        Invoke-MoeStep -Title '[1/2] 构建前端 (npm run build: React workbench + Vue)...' -FilePath $npm.Source `
            -Arguments @('--prefix', (Join-Path $root 'apps/moe-buddy-tauri'), 'run', 'build') `
            -FailureMessage '前端构建失败；已停止，不继续构建宿主。'
        $releaseArguments = @()
        if ($release) { $releaseArguments = @('--release') }
        $profileText = 'Debug'
        if ($release) { $profileText = 'Release' }
        $cargoArguments = @('build', '-p', 'moe-buddy-tauri') + $releaseArguments + @('--locked', '--offline')
        Invoke-MoeStep -Title "[2/2] 构建桌面宿主 (Cargo $profileText)..." -FilePath $cargo.Source `
            -Arguments $cargoArguments `
            -FailureMessage "Cargo $profileText 构建失败；已停止，不启动。"
        $profileName = 'debug'
        if ($release) { $profileName = 'release' }
        $binary = Join-Path $root "target/$profileName/moe-buddy-tauri.exe"
        if (!(Test-Path -LiteralPath $binary -PathType Leaf)) {
            throw "构建结束但未找到二进制 $binary；拒绝继续。"
        }

        if (!$release) {
            if ($BuildOnly) {
                Write-Host '-BuildOnly: 构建完成，未创建运行存档，未启动。'
                return 0
            }
            return Start-MoeDevApp -Binary $binary `
                -DataDirectory (Join-Path $root 'target/dev/data') `
                -WebviewDirectory (Join-Path $root 'target/dev/webview')
        }

        Invoke-MoeTestDelivery -Root $root -Binary $binary -NodePath $node.Source -Fingerprint $fingerprint
        $testExe = Join-Path $root 'builds/test/Moe Buddy.exe'
        if ($BuildOnly) {
            Write-Host '-BuildOnly: 已构建并更新 builds\test 交付物；未启动、未创建数据。'
            return 0
        }
        return Start-MoeTestApp -Binary $testExe
    } finally {
        if ($pushed) { Pop-Location }
        $env:Path = $savedPath
    }
}

try {
    $moeExitCode = Main
} catch {
    Write-MoeError ($_.Exception.Message -replace "`r?`n", ' ')
    $moeExitCode = 1
}
if ($MyInvocation.InvocationName -eq '.') { return $moeExitCode }
exit $moeExitCode
