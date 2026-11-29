# 构建身份辅助：工作区版本、git 源码身份与源码内容指纹。
# 仅供 scripts 下的构建脚本导入复用（点源加载）；本文件导入时不执行任何动作。
# 指纹范围：已跟踪 + 未跟踪（未忽略）的有效构建输入 = 根目录 Cargo.toml / Cargo.lock /
# rust-toolchain.toml 与 crates\、apps\ 下源码；排除生成物（dist、gen、target、node_modules）、
# 个人数据（由 .gitignore 排除）与平台工作树。指纹按文件内容逐字节计算，与 HEAD 无关，
# 因此能识别未提交、未跟踪与已删除（尚未提交删除）的改动，不能只用旧 HEAD 充当版本。

function Assert-MoeGitAvailable {
    $git = @(Get-Command -Name 'git' -CommandType Application -ErrorAction SilentlyContinue)
    if ($git.Count -eq 0) { throw '未找到 git；构建身份（源码 HEAD 与内容指纹）依赖 git。' }
}

function Get-MoeWorkspaceVersion {
    # 逐行读取并在匹配行当场返回；不依赖管道结束后残留的 $Matches。
    param([Parameter(Mandatory = $true)][string]$Root)
    $cargoToml = Join-Path $Root 'Cargo.toml'
    if (!(Test-Path -LiteralPath $cargoToml -PathType Leaf)) { throw "未找到 $cargoToml" }
    foreach ($line in @(Get-Content -LiteralPath $cargoToml)) {
        if ($line -match '^version = "([0-9.]+)"$') { return $Matches[1] }
    }
    throw 'Cargo.toml 缺少 workspace version 字段。'
}

function Get-MoeGitNullDelimitedList {
    # 以 NUL 分隔读取 git ls-files：文件名按原始 UTF-8 字节解码，git 在 -z 模式下永不加引号，
    # 因此中文、空格或控制字符文件名都能原样取得，不会再触发“quoted filename 被整体拒绝”。
    param([Parameter(Mandatory = $true)][string]$Root)
    Assert-MoeGitAvailable
    $gitExe = @((Get-Command -Name 'git' -CommandType Application -ErrorAction SilentlyContinue))[0].Source
    $rootPath = ('' + $Root).Trim().TrimEnd('\')
    if (!$rootPath) { throw '源码根目录为空。' }
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $gitExe
    $psi.Arguments = '-c core.quotepath=off --no-optional-locks -C "' + $rootPath + '" ls-files --cached --others --exclude-standard -z'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $psi.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
    $process = [Diagnostics.Process]::Start($psi)
    if ($null -eq $process) { throw '无法启动 git ls-files。' }
    $output = $null
    $errorText = $null
    $exitCode = 1
    try {
        # 先读完 stdout（主要数据），stderr 只有极短的错误文本，不会塞满管道。
        $output = $process.StandardOutput.ReadToEnd()
        $errorText = $process.StandardError.ReadToEnd()
        $process.WaitForExit()
        $exitCode = $process.ExitCode
    } finally {
        $process.Dispose()
    }
    if ($exitCode -ne 0) {
        $detail = ('' + $errorText).Trim()
        if (!$detail) { $detail = "git 退出码 $exitCode" }
        throw "无法枚举源码输入（git ls-files 失败）: $detail"
    }
    return @($output -split "`0" | Where-Object { $_ -ne '' })
}

function Get-MoeGitIdentity {
    param([Parameter(Mandatory = $true)][string]$Root)
    Assert-MoeGitAvailable
    $commit = & git --no-optional-locks -C $Root rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw '无法读取源码 HEAD（git rev-parse 失败）。' }
    $status = @(& git --no-optional-locks -C $Root status --porcelain --untracked-files=normal)
    if ($LASTEXITCODE -ne 0) { throw '无法读取源码状态（git status 失败）。' }
    [pscustomobject]@{
        Commit = ([string]($commit -join '')).Trim()
        Dirty = @($status | Where-Object { $_ -and $_.Trim() }).Count -gt 0
    }
}

function Get-MoeSourceFingerprint {
    param([Parameter(Mandatory = $true)][string]$Root)
    Assert-MoeGitAvailable
    $listing = Get-MoeGitNullDelimitedList -Root $Root

    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    $inputs = [System.Collections.Generic.List[string]]::new()
    foreach ($entry in $listing) {
        $path = '' + $entry
        if (!$path.Trim()) { continue }
        # -z 输出永不加引号；若仍出现引号开头条目则拒绝取样，而不是把转义字节算进指纹。
        if ($path.StartsWith('"')) { throw "源码包含无法按字节取样的特殊文件名: $path" }
        $normalized = $path -replace '\\', '/'
        $isBuildScript = $normalized.StartsWith('scripts/') -and !$normalized.StartsWith('scripts/tests/') -and
            ([IO.Path]::GetExtension($normalized) -in @('.ps1', '.mjs'))
        $isInput = ($normalized -eq 'Cargo.toml') -or ($normalized -eq 'Cargo.lock') -or ($normalized -eq 'rust-toolchain.toml') -or
            $normalized.StartsWith('crates/') -or $normalized.StartsWith('apps/') -or $normalized.StartsWith('.cargo/') -or $isBuildScript
        if (!$isInput) { continue }
        $segments = $normalized -split '/'
        if ($segments -contains 'node_modules' -or $segments -contains 'target') { continue }
        if ($normalized -like 'apps/*/dist/*' -or $normalized -like 'apps/*/src-tauri/gen/*') { continue }
        # 同一路径只取样一次；已删除（尚未提交删除）或子模块 gitlink 等不是实际存在的文件，跳过。
        if (!$seen.Add($normalized)) { continue }
        $diskPath = Join-Path $Root ($normalized -replace '/', '\')
        if (!(Test-Path -LiteralPath $diskPath -PathType Leaf)) { continue }
        $inputs.Add($normalized)
    }
    if ($inputs.Count -eq 0) { throw '源码指纹输入为空；请确认在 Moe Buddy 仓库内运行。' }
    $inputs.Sort([System.StringComparer]::Ordinal)

    $combined = [System.Security.Cryptography.SHA256]::Create()
    $perFile = [System.Security.Cryptography.SHA256]::Create()
    $hashHex = $null
    try {
        foreach ($relative in $inputs) {
            $pathBytes = [Text.Encoding]::UTF8.GetBytes($relative)
            [void]$combined.TransformBlock($pathBytes, 0, $pathBytes.Length, $null, 0)
            [void]$combined.TransformBlock([byte[]]@(0), 0, 1, $null, 0)
            $digest = $perFile.ComputeHash([IO.File]::ReadAllBytes((Join-Path $Root ($relative -replace '/', '\'))))
            [void]$combined.TransformBlock($digest, 0, $digest.Length, $null, 0)
            [void]$combined.TransformBlock([byte[]]@(10), 0, 1, $null, 0)
        }
        $combined.TransformFinalBlock([byte[]]@(), 0, 0) | Out-Null
        # 最终哈希必须在 Dispose 前取出；Dispose 之后 Hash 属性不可靠。
        $hashHex = ([BitConverter]::ToString($combined.Hash)).Replace('-', '').ToLowerInvariant()
    } finally {
        $combined.Dispose()
        $perFile.Dispose()
    }
    [pscustomobject]@{
        Sha256 = $hashHex
        FileCount = $inputs.Count
    }
}
