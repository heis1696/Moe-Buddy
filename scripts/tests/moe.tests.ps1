# scripts\moe.ps1 / package-windows.ps1 / build-identity.ps1 的针对性合成夹具测试（无 Pester 依赖）。
# 沙箱位于 target\moe-script-test（已被 .gitignore 忽略），绝不触碰真实源码、日常存档或便携包。
# npm/cargo/node 用合成工具替身：node 替身按 BUILD-INFO 真实重算哈希后再判定，不恒真。
# 运行: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tests\moe.tests.ps1
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$realScripts = Join-Path $repoRoot 'scripts'
$workspace = Join-Path $repoRoot 'target\moe-script-test'
$sandbox = Join-Path $workspace 'sandbox'
$binDir = Join-Path $sandbox 'bin'
$toolLog = Join-Path $workspace 'tool-log.txt'
$stubLog = Join-Path $workspace 'stub-log.txt'
$stubExe = Join-Path $workspace 'moe-stub.exe'
$childPowershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

$script:Passed = 0
$script:Failed = 0
$script:Skipped = 0
$script:Failures = [System.Collections.Generic.List[string]]::new()

function Assert-MoeTest {
    param([string]$Name, [bool]$Condition, [string]$Detail)
    if ($Condition) {
        $script:Passed++
        Write-Host "  PASS $Name"
    } else {
        $script:Failed++
        $script:Failures.Add("$Name :: $Detail")
        Write-Host "  FAIL $Name :: $Detail"
    }
}

function Skip-MoeTest {
    param([string]$Name, [string]$Reason)
    $script:Skipped++
    Write-Host "  SKIP $Name :: $Reason"
}

# 批处理替身必须使用 CRLF，否则 cmd 对 goto/label 的解析不可靠。
function ConvertTo-MoeCrLf {
    param([string]$Text)
    return ($Text -replace "`r?`n", "`r`n")
}

function Write-MoeTextFile {
    param([string]$Path, [string]$Text)
    # 调用方传入的多为绝对路径；已是根路径时不再拼接，避免产生非法路径。
    $full = $Path
    if (![IO.Path]::IsPathRooted($full)) { $full = Join-Path (Get-Location).Path $full }
    $parent = Split-Path -Parent $full
    if (!(Test-Path -LiteralPath $parent -PathType Container)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    [IO.File]::WriteAllText($full, (ConvertTo-MoeCrLf $Text), [Text.Encoding]::ASCII)
}

function New-MoeSandbox {
    # 只重置 sandbox；工具日志、桩 EXE 等夹具放在 workspace 根，避免被重置删掉。
    $expectedSandbox = [IO.Path]::GetFullPath((Join-Path $repoRoot 'target\moe-script-test\sandbox'))
    if ([IO.Path]::GetFullPath($sandbox) -ne $expectedSandbox) { throw 'Unexpected test sandbox path.' }
    foreach ($directory in @((Join-Path $repoRoot 'target'), $workspace, $sandbox)) {
        if ((Test-Path -LiteralPath $directory) -and
            ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing linked test directory: $directory"
        }
    }
    Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
    foreach ($directory in @(
        $sandbox, $binDir,
        (Join-Path $sandbox 'apps\moe-buddy-tauri\node_modules'),
        (Join-Path $sandbox 'apps\moe-buddy-workbench\node_modules'),
        (Join-Path $sandbox 'apps\moe-buddy-tauri\portable'),
        (Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\src'),
        (Join-Path $sandbox 'apps\moe-buddy-workbench\src'),
        (Join-Path $sandbox 'crates\demo\src'),
        (Join-Path $sandbox 'docs'),
        (Join-Path $sandbox 'fakehome\.cargo\bin'),
        (Join-Path $sandbox 'scripts'),
        (Join-Path $sandbox 'target')
    )) {
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
    }
    Write-MoeTextFile -Path (Join-Path $sandbox 'Cargo.toml') -Text "[workspace]`nversion = `"0.2.0`"`n"
    Write-MoeTextFile -Path (Join-Path $sandbox 'Cargo.lock') -Text "[[package]]`nname = `"fixture`"`n"
    Write-MoeTextFile -Path (Join-Path $sandbox 'rust-toolchain.toml') -Text "[toolchain]`nchannel = `"1.99.0`"`n"
    Write-MoeTextFile -Path (Join-Path $sandbox '.gitignore') -Text (
        "target/`nbuilds/`nnode_modules/`ndist/`nbin/`nfakehome/`nscripts/*`n!scripts/build-probe.ps1`ndata/`n")
    Write-MoeTextFile -Path (Join-Path $sandbox 'apps\moe-buddy-tauri\package.json') -Text '{}'
    Write-MoeTextFile -Path (Join-Path $sandbox 'apps\moe-buddy-workbench\package.json') -Text '{}'
    Write-MoeTextFile -Path (Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\src\main.rs') -Text "fn main() {}`n"
    Write-MoeTextFile -Path (Join-Path $sandbox 'crates\demo\src\lib.rs') -Text "pub fn demo() {}`n"
    Write-MoeTextFile -Path (Join-Path $sandbox 'docs\note.md') -Text "docs are not build inputs`n"
    Write-MoeTextFile -Path (Join-Path $sandbox 'apps\moe-buddy-tauri\portable\README.txt') -Text (
        "Moe Buddy fixture README. See THIRD-PARTY-LICENSES.txt. Requires WebView2.`n")
    Write-MoeTextFile -Path (Join-Path $sandbox 'apps\moe-buddy-workbench\LICENSE') -Text "MIT License (fixture)`n"
    foreach ($script in @('moe.ps1', 'build-identity.ps1', 'package-windows.ps1', 'verify-package-zip.ps1', 'third-party-notices.mjs')) {
        Copy-Item -LiteralPath (Join-Path $realScripts $script) -Destination (Join-Path $sandbox "scripts\$script") -Force
    }

    # 沙箱自身是独立 git 仓库：指纹/HEAD/被测脚本都作用于沙箱，不会读到外层真实仓库。
    & git -C $sandbox init -q
    if ($LASTEXITCODE -ne 0) { throw 'sandbox git init failed.' }
    & git -C $sandbox config user.email 'moe-fixture@example.com'
    & git -C $sandbox config user.name 'moe-fixture'
    & git -C $sandbox add -A
    if ($LASTEXITCODE -ne 0) { throw 'sandbox git add failed.' }
    & git -C $sandbox commit -q -m 'fixture baseline'
    if ($LASTEXITCODE -ne 0) { throw 'sandbox git commit failed.' }

    # 合成工具：npm/cargo 记录调用行到 MOE_TOOL_LOG；cargo 依 MOE_STUB_* 放置桩 EXE，
    # 依 MOE_CARGO_TOUCH 在构建末尾改动被跟踪源码（模拟构建中源码变化）。
    $npmShim = @'
@echo off
>>"%MOE_TOOL_LOG%" echo npm %*
echo synthetic npm build output
if not "%MOE_FAKE_NPM_EXIT%"=="" exit /b %MOE_FAKE_NPM_EXIT%
exit /b 0
'@
    $cargoShim = @'
@echo off
>>"%MOE_TOOL_LOG%" echo cargo %*
echo synthetic cargo build output
if not "%MOE_FAKE_CARGO_EXIT%"=="" exit /b %MOE_FAKE_CARGO_EXIT%
if not "%MOE_CARGO_TOUCH%"=="" >>"%MOE_CARGO_TOUCH%" echo dirty-during-build
echo %* | findstr /C:"--release" >nul
if errorlevel 1 (
    if not "%MOE_STUB_DEBUG%"=="" call :place "%MOE_STUB_DEBUG%"
) else (
    if not "%MOE_STUB_RELEASE%"=="" call :place "%MOE_STUB_RELEASE%"
)
exit /b 0

:place
for %%F in (%1) do if not exist "%%~dpF" md "%%~dpF"
copy /y "%MOE_STUB_EXE%" %1 >nul
goto :eof
'@
    Write-MoeTextFile -Path (Join-Path $binDir 'npm.cmd') -Text $npmShim
    Write-MoeTextFile -Path (Join-Path $binDir 'cargo.cmd') -Text $cargoShim
    Write-MoeTextFile -Path (Join-Path (Join-Path $sandbox 'fakehome\.cargo\bin') 'cargo.cmd') -Text $cargoShim
    Write-MoeTextFile -Path (Join-Path $binDir 'node.cmd') -Text (
        "@echo off`npowershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0moe-fake-node.ps1`" %*`nexit /b %ERRORLEVEL%`n")
    Copy-Item -LiteralPath (Join-Path $workspace 'moe-fake-node.ps1') -Destination (Join-Path $binDir 'moe-fake-node.ps1') -Force
}

function Reset-MoeLog { Set-Content -LiteralPath $toolLog -Value '' -Encoding Ascii; Set-Content -LiteralPath $stubLog -Value '' -Encoding Ascii }
function Read-MoeToolLog { @(Get-Content -LiteralPath $toolLog -ErrorAction SilentlyContinue) | Where-Object { $_ } }
function Read-MoeStubLog { @(Get-Content -LiteralPath $stubLog -ErrorAction SilentlyContinue) | Where-Object { $_ } }

function Invoke-MoeScriptChild {
    param([string]$ScriptName, [string[]]$ScriptArguments = @())
    $out = Join-Path $workspace 'child-stdout.txt'
    $err = Join-Path $workspace 'child-stderr.txt'
    Remove-Item -LiteralPath $out, $err -Force -ErrorAction SilentlyContinue
    $invocation = @((Join-Path $sandbox "scripts\$ScriptName")) + $ScriptArguments
    $literals = @($invocation | ForEach-Object {
        if ($_ -in @('-BuildOnly', '-Help', '-SkipBuild')) { $_ }
        else { "'" + $_.Replace("'", "''") + "'" }
    })
    $childCommand = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); & ' + ($literals -join ' ') + '; exit $LASTEXITCODE'
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($childCommand))
    $process = Start-Process -FilePath $childPowershell -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded) -Wait -PassThru -NoNewWindow `
        -RedirectStandardOutput $out -RedirectStandardError $err
    $encoding = [Text.UTF8Encoding]::new($false)
    [pscustomobject]@{
        ExitCode = $process.ExitCode
        Stdout = ([IO.File]::ReadAllText($out, $encoding))
        Stderr = ([IO.File]::ReadAllText($err, $encoding))
    }
}

function Invoke-MoeChild {
    param([string[]]$MoeArguments)
    Invoke-MoeScriptChild -ScriptName 'moe.ps1' -ScriptArguments $MoeArguments
}

function Set-MoeCaseEnv {
    param([string]$NpmExit, [string]$CargoExit, [bool]$WithStubs, [bool]$SandboxHome, [hashtable]$Extra)
    $env:MOE_TOOL_LOG = $toolLog
    $env:MOE_STUB_LOG = $stubLog
    $env:MOE_FAKE_NPM_EXIT = $NpmExit
    $env:MOE_FAKE_CARGO_EXIT = $CargoExit
    $env:MOE_FAKE_APP_EXIT = '0'
    $env:MOE_CARGO_TOUCH = ''
    if ($WithStubs) {
        $env:MOE_STUB_EXE = $stubExe
        $env:MOE_STUB_DEBUG = Join-Path $sandbox 'target\debug\moe-buddy-tauri.exe'
        $env:MOE_STUB_RELEASE = Join-Path $sandbox 'target\release\moe-buddy-tauri.exe'
    }
    if ($SandboxHome) { $env:USERPROFILE = Join-Path $sandbox 'fakehome' }
    if ($Extra) { foreach ($key in $Extra.Keys) { Set-Item -Path ("Env:\$key") -Value ([string]$Extra[$key]) } }
    $env:Path = "$binDir;$env:Path"
}

# 环境快照与还原（含未定义变量的恢复）。
$script:EnvKeys = @(
    'MOE_TOOL_LOG', 'MOE_STUB_LOG', 'MOE_STUB_EXE', 'MOE_STUB_DEBUG', 'MOE_STUB_RELEASE',
    'MOE_FAKE_NPM_EXIT', 'MOE_FAKE_CARGO_EXIT', 'MOE_FAKE_APP_EXIT', 'MOE_CARGO_TOUCH',
    'CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET', 'TAURI_CONFIG', 'WEBVIEW2_USER_DATA_FOLDER',
    'USERPROFILE', 'Path'
)
function Get-MoeEnvSnapshot {
    $snapshot = @{}
    foreach ($key in $script:EnvKeys) { $snapshot[$key] = [Environment]::GetEnvironmentVariable($key) }
    return $snapshot
}
function Restore-MoeEnv {
    param([hashtable]$Snapshot)
    foreach ($key in $script:EnvKeys) {
        $value = $Snapshot[$key]
        if ($null -eq $value) { Remove-Item -LiteralPath "Env:\$key" -ErrorAction SilentlyContinue }
        else { Set-Item -LiteralPath "Env:\$key" -Value $value }
    }
}

function Get-MoeSha256Hex {
    param([byte[]]$Bytes)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

# 夹具测试版交付物：字段与 moe.ps1 真实交付格式一致，哈希按夹具内容真实计算。
function New-MoeFakeTestDeliverable {
    param([string]$Root, [string]$Channel = 'test')
    $dir = Join-Path $Root 'builds\test'
    New-Item -ItemType Directory -Path (Join-Path $dir 'data\webview') -Force | Out-Null
    Copy-Item -LiteralPath $stubExe -Destination (Join-Path $dir 'Moe Buddy.exe')
    [IO.File]::WriteAllText((Join-Path $dir 'moe-buddy.portable'), "1`n", [Text.UTF8Encoding]::new($false))
    $noticeText = "synthetic test notice (fixture)`n"
    $noticeBytes = [Text.Encoding]::UTF8.GetBytes($noticeText)
    [IO.File]::WriteAllText((Join-Path $dir 'THIRD-PARTY-LICENSES.txt'), $noticeText, [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $dir 'README.txt'), "fixture readme THIRD-PARTY-LICENSES.txt WebView2`n", [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $dir 'LICENSE.infinite-canvas.txt'), "MIT License (fixture)`n", [Text.UTF8Encoding]::new($false))
    # 冻结哈希与真实交付格式一致：除 BUILD-INFO.json 自身外的全部程序文件。
    $frozenFiles = [ordered]@{}
    foreach ($name in @('Moe Buddy.exe', 'moe-buddy.portable', 'README.txt', 'LICENSE.infinite-canvas.txt', 'THIRD-PARTY-LICENSES.txt')) {
        $frozenPath = Join-Path $dir $name
        $frozenFiles[$name] = [ordered]@{
            sha256 = (Get-MoeSha256Hex -Bytes ([IO.File]::ReadAllBytes($frozenPath)))
            bytes = (Get-Item -LiteralPath $frozenPath).Length
        }
    }
    $commit = (& git -C $Root rev-parse HEAD) -join ''
    $info = [ordered]@{
        product = 'Moe Buddy'; version = '0.2.0'; platform = 'windows-x64'; channel = $Channel;
        builtAt = '2026-01-01T00:00:00.0000000Z'; sourceCommit = $commit.Trim(); sourceDirty = $false;
        sourceFingerprint = 'fixture-old-fingerprint'; sourceFingerprintFiles = 1;
        binarySha256 = (Get-MoeSha256Hex -Bytes ([IO.File]::ReadAllBytes((Join-Path $dir 'Moe Buddy.exe'))));
        binaryBytes = (Get-Item -LiteralPath (Join-Path $dir 'Moe Buddy.exe')).Length;
        files = $frozenFiles;
        thirdParty = [ordered]@{
            notice = 'THIRD-PARTY-LICENSES.txt'; noticeSha256 = (Get-MoeSha256Hex -Bytes $noticeBytes);
            noticeBytes = $noticeBytes.Length; components = 1; rustComponents = 1; npmComponents = 1;
            licenseIds = @('MIT'); policy = 'allowed';
            licenseSources = [ordered]@{
                notice = 'generated by fixture'; readme = 'apps/moe-buddy-tauri/portable/README.txt';
                workbenchLicense = 'apps/moe-buddy-workbench/LICENSE'
            }
        }
    }
    [IO.File]::WriteAllText((Join-Path $dir 'BUILD-INFO.json'), ($info | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
    Set-Content -LiteralPath (Join-Path $dir 'data\user-save.json') -Value 'keep-me' -Encoding Ascii
    Set-Content -LiteralPath (Join-Path $dir 'data\webview\cache.bin') -Value 'cache' -Encoding Ascii
    return $info
}

# 桩 EXE（x64）：记录启动参数、WEBVIEW2 环境变量与自身完整路径后立即退出。
$script:HaveStub = $false
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
New-Item -ItemType Directory -Path $workspace -Force | Out-Null
if (Test-Path -LiteralPath $csc -PathType Leaf) {
    $stubSource = Join-Path $workspace 'moe-stub.cs'
    Set-Content -LiteralPath $stubSource -Value @'
using System;
using System.IO;

internal static class MoeStub
{
    private static int Main(string[] args)
    {
        var log = Environment.GetEnvironmentVariable("MOE_STUB_LOG");
        if (log != null)
        {
            File.AppendAllText(log,
                "stub-args=" + string.Join(" ", args) +
                "|webview=" + Environment.GetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER") +
                "|exe=" + System.Reflection.Assembly.GetExecutingAssembly().Location +
                Environment.NewLine);
        }
        Console.WriteLine("synthetic application output");
        return int.Parse(Environment.GetEnvironmentVariable("MOE_FAKE_APP_EXIT") ?? "0");
    }
}
'@ -Encoding Ascii
    & $csc /nologo /target:exe /platform:x64 /out:"$stubExe" "$stubSource" | Out-Null
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $stubExe)) { $script:HaveStub = $true }
}
if (!$script:HaveStub) { Write-Host '警告: 缺少 csc.exe，无法编译启动桩；启动与交付类用例将跳过。' }

# node 替身：generate 写合成许可清单与 inventory；verify 用 BUILD-INFO 真实重算哈希并校验文件齐全。
$fakeNodePath = Join-Path $workspace 'moe-fake-node.ps1'
Set-Content -LiteralPath $fakeNodePath -Value @'
# 用 $args 收集全部参数：--out 等开关不能进入参数绑定，否则与 -OutVariable 前缀二义。
$Arguments = @($args)
$ErrorActionPreference = 'Stop'
$mode = $null; $out = $null; $inventory = $null; $package = $null; $evidence = $null
for ($i = 0; $i -lt $Arguments.Count; $i++) {
    switch ($Arguments[$i]) {
        'generate' { $mode = 'generate' }
        'verify' { $mode = 'verify' }
        '--out' { $i++; $out = $Arguments[$i] }
        '--inventory' { $i++; $inventory = $Arguments[$i] }
        '--package' { $i++; $package = $Arguments[$i] }
        '--evidence' { $i++; $evidence = $Arguments[$i] }
        default { }
    }
}
$utf8 = [Text.UTF8Encoding]::new($false)
if ($mode -eq 'generate') {
    $notice = "synthetic third-party notice (fixture)`n"
    [IO.File]::WriteAllText($out, $notice, $utf8)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hex = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($notice)))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    $summary = [ordered]@{
        notice = [ordered]@{ bytes = $notice.Length; deflatedBytes = 1; sha256 = $hex };
        totals = [ordered]@{ thirdPartyComponents = 2 };
        rust = [ordered]@{ runtimeThirdParty = 1; workspaceFirstParty = 3; buildOnlyExcluded = 0 };
        npmTotal = 1; licenses = @('MIT', 'Apache-2.0'); mplComponents = @(); missingLicenseFiles = @()
    }
    [IO.File]::WriteAllText($inventory, ($summary | ConvertTo-Json -Depth 6), $utf8)
    Write-Output 'notice (fixture)'
    exit 0
}
if ($mode -eq 'verify') {
    $failures = @()
    foreach ($name in @('Moe Buddy.exe', 'moe-buddy.portable', 'README.txt', 'LICENSE.infinite-canvas.txt', 'THIRD-PARTY-LICENSES.txt', 'BUILD-INFO.json')) {
        if (!(Test-Path -LiteralPath (Join-Path $package $name) -PathType Leaf)) { $failures += "missing file: $name" }
    }
    if ($failures.Count -eq 0) {
        $info = Get-Content -LiteralPath (Join-Path $package 'BUILD-INFO.json') -Raw | ConvertFrom-Json
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            $exeHex = ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes((Join-Path $package 'Moe Buddy.exe'))))).Replace('-', '').ToLowerInvariant()
            $noticeHex = ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes((Join-Path $package 'THIRD-PARTY-LICENSES.txt'))))).Replace('-', '').ToLowerInvariant()
        } finally { $sha.Dispose() }
        if ($info.binarySha256 -ne $exeHex) { $failures += 'binarySha256 mismatch' }
        if ($info.thirdParty.noticeSha256 -ne $noticeHex) { $failures += 'noticeSha256 mismatch' }
        if (!$info.channel) { $failures += 'channel missing' }
        if (!$info.sourceFingerprint) { $failures += 'sourceFingerprint missing' }
        if (!$info.sourceCommit) { $failures += 'sourceCommit missing' }
        if (!$info.thirdParty -or !$info.thirdParty.policy) { $failures += 'thirdParty summary missing' }
    }
    if ($failures.Count -gt 0) {
        [Console]::Error.WriteLine(('fake-node verify failed: ' + ($failures -join '; ')))
        exit 1
    }
    if ($evidence) { [IO.File]::WriteAllText($evidence, "{`"verified`": true}`n", $utf8) }
    Write-Output 'verified (fixture)'
    exit 0
}
[Console]::Error.WriteLine('fake-node: unsupported invocation')
exit 2
'@ -Encoding Ascii

Write-Host '== 帮助与参数校验 =='
New-MoeSandbox; Reset-MoeLog
$snapshot = Get-MoeEnvSnapshot
try {
    Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
    $help = Invoke-MoeChild -MoeArguments @('-Help')
    Assert-MoeTest '帮助退出码 0' ($help.ExitCode -eq 0) "exit=$($help.ExitCode)"
    Assert-MoeTest '帮助包含三条命令' (($help.Stdout -match 'dev') -and ($help.Stdout -match 'test') -and ($help.Stdout -match 'package')) 'stdout 缺命令'
    Assert-MoeTest '帮助含 BuildOnly、builds\test 与两前端 npm ci 准备命令' (
        ($help.Stdout -match 'BuildOnly') -and ($help.Stdout -match 'builds\\test') -and
        ($help.Stdout -match 'npm ci --prefix apps/moe-buddy-tauri --no-audit --no-fund') -and
        ($help.Stdout -match 'npm ci --prefix apps/moe-buddy-workbench --no-audit --no-fund')) 'stdout 缺关键说明'
    Assert-MoeTest '帮助未调用任何工具' (@(Read-MoeToolLog).Count -eq 0) 'tool log 非空'

    $helpWord = Invoke-MoeChild -MoeArguments @('help')
    Assert-MoeTest 'help 子命令退出码 0' ($helpWord.ExitCode -eq 0) "exit=$($helpWord.ExitCode)"

    $none = Invoke-MoeChild -MoeArguments @()
    Assert-MoeTest '缺少命令返回非零' ($none.ExitCode -ne 0) "exit=$($none.ExitCode)"
    Assert-MoeTest '缺少命令给出提示' ($none.Stderr -ne '') 'stderr 为空'

    $bogus = Invoke-MoeChild -MoeArguments @('bogus')
    Assert-MoeTest '非法命令返回非零' ($bogus.ExitCode -ne 0) "exit=$($bogus.ExitCode)"
    Assert-MoeTest '非法命令输出用法' (($bogus.Stdout -match 'dev') -and ($bogus.Stdout -match 'BuildOnly')) 'stdout 缺用法'
    Assert-MoeTest '非法命令未调用工具' (@(Read-MoeToolLog).Count -eq 0) 'tool log 非空'
} finally { Restore-MoeEnv $snapshot }

if ($script:HaveStub) {
    Write-Host '== 源码指纹与工作区版本（build-identity.ps1，沙箱真实 git 仓库）=='
    New-MoeSandbox; Reset-MoeLog
    . (Join-Path $sandbox 'scripts\build-identity.ps1')
    try {
        $version = Get-MoeWorkspaceVersion -Root $sandbox
        Assert-MoeTest '工作区版本读取 0.2.0' ($version -eq '0.2.0') "version=$version"

        $fp1 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '指纹为 64 位十六进制' (($fp1.Sha256 -match '^[0-9a-f]{64}$') -and ($fp1.FileCount -gt 0)) "$($fp1.Sha256)/$($fp1.FileCount)"
        $commit1 = ((& git -C $sandbox rev-parse HEAD) -join '').Trim()

        # 未跟踪源码计入指纹，且与 HEAD 无关。
        Set-Content -LiteralPath (Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\src\extra.rs') -Value 'pub fn extra() {}' -Encoding Ascii
        $fp2 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '未跟踪源码改变指纹' ($fp2.Sha256 -ne $fp1.Sha256) $fp2.Sha256
        $commit2 = ((& git -C $sandbox rev-parse HEAD) -join '').Trim()
        Assert-MoeTest '未跟踪改动不改变 HEAD（指纹不是旧 HEAD）' ($commit2 -eq $commit1) "$commit1 vs $commit2"

        # 已跟踪但未提交的内容改动计入指纹。
        Add-Content -LiteralPath (Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\src\main.rs') -Value 'fn extra_main() {}' -Encoding Ascii
        $fp3 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '未提交改动改变指纹' ($fp3.Sha256 -ne $fp2.Sha256) $fp3.Sha256

        # 提交后 HEAD 变化而内容未变 → 指纹不变。
        & git -C $sandbox add -A
        & git -C $sandbox commit -q -m 'fixture second'
        $commit3 = ((& git -C $sandbox rev-parse HEAD) -join '').Trim()
        $fp4 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest 'HEAD 变化而内容不变时指纹不变' ($fp4.Sha256 -eq $fp3.Sha256) "$($fp3.Sha256) vs $($fp4.Sha256)"
        Assert-MoeTest '提交确实改变了 HEAD' ($commit3 -ne $commit2) 'HEAD 未变'

        # 生成物、数据与忽略目录不参与指纹。
        New-Item -ItemType Directory -Path (Join-Path $sandbox 'builds\test'), (Join-Path $sandbox 'data'),
            (Join-Path $sandbox 'apps\moe-buddy-tauri\dist'), (Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\gen'),
            (Join-Path $sandbox 'apps\moe-buddy-workbench\node_modules\pkg') -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $sandbox 'target\junk.txt') -Value 'junk' -Encoding Ascii
        Set-Content -LiteralPath (Join-Path $sandbox 'builds\test\junk.bin') -Value 'junk' -Encoding Ascii
        Set-Content -LiteralPath (Join-Path $sandbox 'apps\moe-buddy-tauri\dist\app.js') -Value 'generated' -Encoding Ascii
        Set-Content -LiteralPath (Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\gen\gen.rs') -Value 'generated' -Encoding Ascii
        Set-Content -LiteralPath (Join-Path $sandbox 'apps\moe-buddy-workbench\node_modules\pkg\index.js') -Value 'dependency' -Encoding Ascii
        Set-Content -LiteralPath (Join-Path $sandbox 'data\user-save.json') -Value '{"personal": true}' -Encoding Ascii
        $fp5 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '生成物与数据目录被排除' ($fp5.Sha256 -eq $fp4.Sha256) "$($fp4.Sha256) vs $($fp5.Sha256)"

        # 文档与非构建备注不在指纹范围。
        Set-Content -LiteralPath (Join-Path $sandbox 'docs\note.md') -Value 'changed docs' -Encoding Ascii
        Set-Content -LiteralPath (Join-Path $sandbox 'scripts\extra-note.txt') -Value 'note' -Encoding Ascii
        $fp6 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest 'docs 与脚本目录备注不在指纹范围' ($fp6.Sha256 -eq $fp5.Sha256) "$($fp5.Sha256) vs $($fp6.Sha256)"
        $scriptInput = Join-Path $sandbox 'scripts\build-probe.ps1'
        Set-Content -LiteralPath $scriptInput -Value 'Write-Output build-input' -Encoding Ascii
        $scriptFingerprint = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '未跟踪构建脚本计入指纹' ($scriptFingerprint.Sha256 -ne $fp6.Sha256) $scriptFingerprint.Sha256
        Remove-Item -LiteralPath $scriptInput

        # 锁文件、工具链与 crates 计入指纹。
        Write-MoeTextFile -Path (Join-Path $sandbox 'Cargo.lock') -Text "[[package]]`nname = `"fixture2`"`n"
        $fp7 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest 'Cargo.lock 计入指纹' ($fp7.Sha256 -ne $fp6.Sha256) $fp7.Sha256
        Add-Content -LiteralPath (Join-Path $sandbox 'crates\demo\src\lib.rs') -Value 'pub fn more() {}' -Encoding Ascii
        $fp8 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest 'crates 源码计入指纹' ($fp8.Sha256 -ne $fp7.Sha256) $fp8.Sha256

        # 中文文件名构建输入按 UTF-8 原样计入指纹（git -z 输出，无引号转义）。
        [IO.File]::WriteAllText((Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\src\中文模块.rs'),
            'pub fn 中文() {}', [Text.UTF8Encoding]::new($false))
        $fp9 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '中文文件名输入计入指纹' ($fp9.Sha256 -ne $fp8.Sha256) $fp9.Sha256

        # 范围外（根目录）中文文件名不得触发 quoted-name 拒绝，也不参与指纹（真实 BAT 事故回归）。
        [IO.File]::WriteAllText((Join-Path $sandbox '中文启动.bat'), '@echo off', [Text.UTF8Encoding]::new($false))
        $fp10 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '范围外中文文件名被忽略且不报错' ($fp10.Sha256 -eq $fp9.Sha256) "$($fp9.Sha256) vs $($fp10.Sha256)"

        # 已删除但尚未提交删除的 tracked 输入：跳过取样且不抛错，指纹随之变化。
        Set-Content -LiteralPath (Join-Path $sandbox 'crates\demo\src\removed.rs') -Value 'pub fn removed() {}' -Encoding Ascii
        & git -C $sandbox add 'crates/demo/src/removed.rs'
        if ($LASTEXITCODE -ne 0) { throw 'sandbox git add removed.rs failed.' }
        $fp11 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '新增 tracked 输入计入指纹' ($fp11.Sha256 -ne $fp10.Sha256) $fp11.Sha256
        Remove-Item -LiteralPath (Join-Path $sandbox 'crates\demo\src\removed.rs') -Force
        $fp12 = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest '已删除 tracked 输入被跳过且指纹回到删除前' ($fp12.Sha256 -eq $fp10.Sha256) "$($fp12.Sha256) vs $($fp10.Sha256)"

        # 清理临时输入并复位暂存区，使 dirty 断言基于明确状态（docs/Cargo.lock/lib.rs 仍有未提交改动）。
        Remove-Item -LiteralPath (Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\src\中文模块.rs') -Force
        Remove-Item -LiteralPath (Join-Path $sandbox '中文启动.bat') -Force
        & git -C $sandbox reset -q
        if ($LASTEXITCODE -ne 0) { throw 'sandbox git reset failed.' }
        $identity = Get-MoeGitIdentity -Root $sandbox
        Assert-MoeTest 'HEAD 身份匹配且未提交改动使 dirty 为真' (($identity.Commit -eq $commit3) -and ($identity.Dirty -eq $true)) "$($identity.Commit) dirty=$($identity.Dirty)"
        & git -C $sandbox add -A
        & git -C $sandbox commit -q -m 'fixture third'
        $identityClean = Get-MoeGitIdentity -Root $sandbox
        Assert-MoeTest '提交后 dirty 为假' (($identityClean.Commit -ne $commit3) -and ($identityClean.Dirty -eq $false)) "dirty=$($identityClean.Dirty)"
        Set-Content -LiteralPath (Join-Path $sandbox 'crates\demo\src\lib.rs') -Value 'dirty now' -Encoding Ascii
        $identityDirty = Get-MoeGitIdentity -Root $sandbox
        Assert-MoeTest '未提交改动使 dirty 为真' ($identityDirty.Dirty -eq $true) "dirty=$($identityDirty.Dirty)"
    } finally { Remove-Module -Name build-identity -ErrorAction SilentlyContinue }
}

Write-Host '== dev/test -BuildOnly：构建顺序、参数与交付 =='
foreach ($mode in @('dev', 'test')) {
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
        $run = Invoke-MoeChild -MoeArguments @($mode, '-BuildOnly')
        Assert-MoeTest "$mode -BuildOnly 退出码 0" ($run.ExitCode -eq 0) "exit=$($run.ExitCode) stderr=$($run.Stderr)"
        $log = @(Read-MoeToolLog)
        Assert-MoeTest "$mode 先前端后宿主" (($log.Count -ge 2) -and ($log[0] -match '^npm .* run build$') -and ($log[1] -match '^cargo build -p moe-buddy-tauri')) ($log -join ' | ')
        $cargoLine = [string]@($log | Where-Object { $_ -match '^cargo' })[0]
        $pattern = if ($mode -eq 'test') { '^cargo build -p moe-buddy-tauri --release --locked --offline$' } else { '^cargo build -p moe-buddy-tauri --locked --offline$' }
        Assert-MoeTest "$mode Cargo 参数与 profile 正确" (($cargoLine -ne '') -and ($cargoLine -match $pattern)) $cargoLine
        Assert-MoeTest "$mode -BuildOnly 不启动" (@(Read-MoeStubLog).Count -eq 0) 'stub 被启动'
        if ($mode -eq 'dev') {
            Assert-MoeTest 'dev -BuildOnly 不建运行存档' (!(Test-Path (Join-Path $sandbox 'target\dev\data'))) 'data 目录已创建'
        } else {
            Assert-MoeTest 'test -BuildOnly 更新固定交付物' (Test-Path (Join-Path $sandbox 'builds\test\Moe Buddy.exe')) 'builds\test\Moe Buddy.exe 缺失'
            $entries = @(Get-ChildItem -LiteralPath (Join-Path $sandbox 'builds\test') -Force | ForEach-Object { $_.Name })
            $expected = @('Moe Buddy.exe', 'moe-buddy.portable', 'README.txt', 'LICENSE.infinite-canvas.txt', 'THIRD-PARTY-LICENSES.txt', 'BUILD-INFO.json')
            $unexpected = @($entries | Where-Object { $_ -notin $expected })
            Assert-MoeTest '交付目录自包含（仅 6 个程序文件，无 data）' (($entries.Count -eq 6) -and ($unexpected.Count -eq 0)) ($entries -join ',')
            Assert-MoeTest 'test -BuildOnly 不创建数据' (!(Test-Path (Join-Path $sandbox 'builds\test\data'))) 'data 目录已创建'
            Assert-MoeTest 'test -BuildOnly 不再写 target\test' (!(Test-Path (Join-Path $sandbox 'target\test'))) 'target\test 被创建'
            $info = Get-Content -LiteralPath (Join-Path $sandbox 'builds\test\BUILD-INFO.json') -Raw | ConvertFrom-Json
            Assert-MoeTest '交付 BUILD-INFO 渠道为 test' ($info.channel -eq 'test') "channel=$($info.channel)"
            $stubSha = (Get-FileHash -LiteralPath $stubExe -Algorithm SHA256).Hash.ToLowerInvariant()
            Assert-MoeTest '交付 BUILD-INFO 二进制哈希一致' ($info.binarySha256 -eq $stubSha) "$($info.binarySha256) vs $stubSha"
            $leftovers = @(Get-ChildItem -LiteralPath (Join-Path $sandbox 'builds') -Force | Where-Object { $_.Name -like '.staging-*' -or $_.Name -like '.previous-*' })
            Assert-MoeTest '交付后无 staging/previous 残留' ($leftovers.Count -eq 0) ($leftovers.Name -join ',')
        }
    } finally { Restore-MoeEnv $snapshot }
}

Write-Host '== 前端/宿主失败立即停止，保留旧测试产物与数据 =='
foreach ($scenario in @(@('npm', '3', ''), @('cargo', '', '2'))) {
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
        $old = New-MoeFakeTestDeliverable -Root $sandbox
        $oldInfoBytes = [IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\BUILD-INFO.json'))
        $oldExeBytes = [IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\Moe Buddy.exe'))
        Set-MoeCaseEnv -NpmExit $scenario[1] -CargoExit $scenario[2] -WithStubs:$true -SandboxHome:$false
        $run = Invoke-MoeChild -MoeArguments @('test')
        Assert-MoeTest "$($scenario[0]) 失败返回非零" ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
        $log = @(Read-MoeToolLog)
        if ($scenario[0] -eq 'npm') {
            Assert-MoeTest '前端失败后不再构建宿主' (($log.Count -eq 1) -and ($log[0] -match '^npm')) ($log -join ' | ')
        } else {
            Assert-MoeTest '宿主失败前已完成前端' (($log.Count -eq 2) -and ($log[1] -match '^cargo')) ($log -join ' | ')
        }
        Assert-MoeTest "$($scenario[0]) 失败不启动" (@(Read-MoeStubLog).Count -eq 0) 'stub 被启动'
        Assert-MoeTest '旧测试产物 BUILD-INFO 保留' ((Get-MoeSha256Hex -Bytes ([IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\BUILD-INFO.json')))) -eq (Get-MoeSha256Hex -Bytes $oldInfoBytes)) 'BUILD-INFO 被改动'
        Assert-MoeTest '旧测试产物二进制保留' ((Get-MoeSha256Hex -Bytes ([IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\Moe Buddy.exe')))) -eq (Get-MoeSha256Hex -Bytes $oldExeBytes)) 'exe 被改动'
        Assert-MoeTest '旧数据保留' ((Get-Content -LiteralPath (Join-Path $sandbox 'builds\test\data\user-save.json')) -eq 'keep-me') '数据丢失'
        Assert-MoeTest '失败后无 staging 残留' (@(Get-ChildItem -LiteralPath (Join-Path $sandbox 'builds') -Force | Where-Object { $_.Name -like '.staging-*' }).Count -eq 0) 'staging 残留'
    } finally { Restore-MoeEnv $snapshot }
}

Write-Host '== 缺前端依赖：两前端安装指令、不联网 =='
foreach ($missing in @('apps\moe-buddy-tauri', 'apps\moe-buddy-workbench')) {
    New-MoeSandbox; Reset-MoeLog
    # 只删该前端的 node_modules，保留 package.json，命中“缺依赖”而非“缺源码布局”。
    Remove-Item -LiteralPath (Join-Path $sandbox "$missing\node_modules") -Recurse -Force
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
        $run = Invoke-MoeChild -MoeArguments @('dev', '-BuildOnly')
        Assert-MoeTest "缺 $missing 返回非零" ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
        Assert-MoeTest "缺 $missing 提示 tauri 安装命令" ($run.Stderr -match 'npm ci --prefix apps/moe-buddy-tauri --no-audit --no-fund') $run.Stderr
        Assert-MoeTest "缺 $missing 提示 workbench 安装命令" ($run.Stderr -match 'npm ci --prefix apps/moe-buddy-workbench --no-audit --no-fund') $run.Stderr
        Assert-MoeTest "缺 $missing 不调用任何工具" (@(Read-MoeToolLog).Count -eq 0) 'tool log 非空'
    } finally { Restore-MoeEnv $snapshot }
}

Write-Host '== 拒绝 Cargo target/config 覆盖 =='
foreach ($override in @('CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET', 'TAURI_CONFIG')) {
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false -Extra @{ $override = 'X:\synthetic-target' }
        $run = Invoke-MoeChild -MoeArguments @('dev', '-BuildOnly')
        Assert-MoeTest "$override 覆盖被拒绝（非零）" ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
        Assert-MoeTest "$override 覆盖给出原因" ($run.Stderr -match $override) $run.Stderr
        Assert-MoeTest "$override 覆盖未触发构建" (@(Read-MoeToolLog).Count -eq 0) 'tool log 非空'
    } finally { Restore-MoeEnv $snapshot }
}

Write-Host '== package：moe.ps1 真实委托 =='
foreach ($scenario in @(@('success', "Write-Output 'Package: synthetic.zip'; Write-Output 'SHA256: synthetic'"), @('failure', "throw 'synthetic package failure'"))) {
    New-MoeSandbox; Reset-MoeLog
    Set-Content -LiteralPath (Join-Path $sandbox 'scripts\package-windows.ps1') -Value ("param()`nAdd-Content -LiteralPath `$env:MOE_TOOL_LOG -Value 'package-script invoked'`n" + $scenario[1]) -Encoding Ascii
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
        $run = Invoke-MoeChild -MoeArguments @('package')
        if ($scenario[0] -eq 'success') {
            Assert-MoeTest 'package 成功退出码 0' ($run.ExitCode -eq 0) "exit=$($run.ExitCode) stderr=$($run.Stderr)"
            $log = @(Read-MoeToolLog)
            Assert-MoeTest 'package 仅委托打包脚本' (($log.Count -eq 1) -and ($log[0] -match 'package-script invoked')) ($log -join ' | ')
            Assert-MoeTest 'package 输出仍对用户可见' ($run.Stdout -match 'Package: synthetic.zip') $run.Stdout
        } else {
            Assert-MoeTest 'package 失败传播非零' ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
            Assert-MoeTest 'package 失败原因透传' ($run.Stderr -match 'synthetic package failure') $run.Stderr
        }
    } finally { Restore-MoeEnv $snapshot }
}
New-MoeSandbox; Reset-MoeLog
Set-Content -LiteralPath (Join-Path $sandbox 'scripts\package-windows.ps1') -Value 'param(); Write-Host should-not-run' -Encoding Ascii
$snapshot = Get-MoeEnvSnapshot
try {
    Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
    $run = Invoke-MoeChild -MoeArguments @('package', '-BuildOnly')
    Assert-MoeTest 'package 拒绝 -BuildOnly（非零）' ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
    Assert-MoeTest 'package 拒绝后不执行打包脚本' (@(Read-MoeToolLog).Count -eq 0) 'tool log 非空'
} finally { Restore-MoeEnv $snapshot }

if ($script:HaveStub) {
    Write-Host '== test 正常更新：数据与缓存保留、不迁移 manual-test、便携启动 =='
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
        $null = New-MoeFakeTestDeliverable -Root $sandbox
        New-Item -ItemType Directory -Path (Join-Path $sandbox 'target\manual-test\data') -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $sandbox 'target\manual-test\data\manual.txt') -Value 'manual marker' -Encoding Ascii
        # 模拟继承被污染的 WEBVIEW2_USER_DATA_FOLDER：test 启动必须与用户直接双击一致（便携标记），不受污染。
        $env:WEBVIEW2_USER_DATA_FOLDER = 'moe-sentinel-original'
        $run = Invoke-MoeChild -MoeArguments @('test')
        Assert-MoeTest 'test 更新并启动退出码 0' ($run.ExitCode -eq 0) "exit=$($run.ExitCode) stderr=$($run.Stderr)"
        $testDir = Join-Path $sandbox 'builds\test'
        $stubLines = @(Read-MoeStubLog)
        Assert-MoeTest '以便携模式启动一次且未继承 WEBVIEW2 变量' (($stubLines.Count -eq 1) -and ($stubLines[0] -match '^stub-args=\|webview=\|exe=')) ($stubLines -join ' | ')
        Assert-MoeTest '启动的是 builds\test 交付物' ($stubLines[0] -match ('exe=' + [regex]::Escape((Join-Path $testDir 'Moe Buddy.exe')))) $stubLines[0]
        Assert-MoeTest '启动后 WEBVIEW2 继承变量还原' ($env:WEBVIEW2_USER_DATA_FOLDER -eq 'moe-sentinel-original') "实际=$($env:WEBVIEW2_USER_DATA_FOLDER)"
        Assert-MoeTest '用户数据跨更新保留' ((Get-Content -LiteralPath (Join-Path $testDir 'data\user-save.json')) -eq 'keep-me') '数据丢失'
        Assert-MoeTest 'webview 缓存保留' ((Get-Content -LiteralPath (Join-Path $testDir 'data\webview\cache.bin')) -eq 'cache') '缓存丢失'
        Assert-MoeTest '不触碰 target\manual-test' ((Get-Content -LiteralPath (Join-Path $sandbox 'target\manual-test\data\manual.txt')) -eq 'manual marker') 'manual-test 被改动'
        Assert-MoeTest '不迁移 manual-test 数据' (!(Test-Path (Join-Path $testDir 'data\manual.txt'))) 'manual 数据被迁入'
        Assert-MoeTest '不写 target\test' (!(Test-Path (Join-Path $sandbox 'target\test'))) 'target\test 被创建'
        $leftovers = @(Get-ChildItem -LiteralPath (Join-Path $sandbox 'builds') -Force | Where-Object { $_.Name -like '.staging-*' -or $_.Name -like '.previous-*' })
        Assert-MoeTest '更新后无 staging/previous 残留' ($leftovers.Count -eq 0) ($leftovers.Name -join ',')
        $info = Get-Content -LiteralPath (Join-Path $testDir 'BUILD-INFO.json') -Raw | ConvertFrom-Json
        . (Join-Path $sandbox 'scripts\build-identity.ps1')
        $expectedFp = Get-MoeSourceFingerprint -Root $sandbox
        Assert-MoeTest 'BUILD-INFO 指纹等于当前沙箱真实指纹' ($info.sourceFingerprint -eq $expectedFp.Sha256) "$($info.sourceFingerprint) vs $($expectedFp.Sha256)"
        Assert-MoeTest 'BUILD-INFO 二进制哈希等于桩哈希' ($info.binarySha256 -eq (Get-FileHash -LiteralPath $stubExe -Algorithm SHA256).Hash.ToLowerInvariant()) $info.binarySha256
        Assert-MoeTest 'BUILD-INFO 有构建时间与 HEAD' (($info.builtAt) -and ($info.sourceCommit)) 'builtAt/sourceCommit 缺失'
    } finally {
        Restore-MoeEnv $snapshot
        Remove-Module -Name build-identity -ErrorAction SilentlyContinue
    }

    Write-Host '== test 应用退出码原样返回，但更新已成功 =='
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
        $null = New-MoeFakeTestDeliverable -Root $sandbox
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false -Extra @{ MOE_FAKE_APP_EXIT = '9' }
        $run = Invoke-MoeChild -MoeArguments @('test')
        Assert-MoeTest '应用退出码 9 原样返回' ($run.ExitCode -eq 9) "exit=$($run.ExitCode)"
        $info = Get-Content -LiteralPath (Join-Path $sandbox 'builds\test\BUILD-INFO.json') -Raw | ConvertFrom-Json
        Assert-MoeTest '应用失败前交付已更新' ($info.binarySha256 -eq (Get-FileHash -LiteralPath $stubExe -Algorithm SHA256).Hash.ToLowerInvariant()) $info.binarySha256
        Assert-MoeTest '应用失败不丢数据' ((Get-Content -LiteralPath (Join-Path $sandbox 'builds\test\data\user-save.json')) -eq 'keep-me') '数据丢失'
    } finally { Restore-MoeEnv $snapshot }

    Write-Host '== test 占用拒绝：要求正常退出，不杀进程，保留原样 =='
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
        $null = New-MoeFakeTestDeliverable -Root $sandbox
        $testExe = Join-Path $sandbox 'builds\test\Moe Buddy.exe'
        $oldInfoHash = Get-MoeSha256Hex -Bytes ([IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\BUILD-INFO.json')))
        $lock = [IO.File]::Open($testExe, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
        try {
            $run = Invoke-MoeChild -MoeArguments @('test')
            Assert-MoeTest '占用时返回非零' ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
            Assert-MoeTest '占用时要求正常退出' ($run.Stderr -match 'is running') $run.Stderr
            Assert-MoeTest '占用时不把失败写成更新成功' ($run.Stdout -notmatch '测试版已更新') $run.Stdout
            Assert-MoeTest '占用时构建前即停止' (@(Read-MoeToolLog).Count -eq 0) 'tool log 非空'
            Assert-MoeTest '占用时旧交付物原样' ((Get-MoeSha256Hex -Bytes ([IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\BUILD-INFO.json')))) -eq $oldInfoHash) 'BUILD-INFO 被改动'
            Assert-MoeTest '占用时数据原样' ((Get-Content -LiteralPath (Join-Path $sandbox 'builds\test\data\user-save.json')) -eq 'keep-me') '数据丢失'
        } finally { $lock.Dispose() }
    } finally { Restore-MoeEnv $snapshot }

    Write-Host '== 构建中源码变化：拒绝交付，保留旧测试产物 =='
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
        $old = New-MoeFakeTestDeliverable -Root $sandbox
        $trackedSource = Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\src\main.rs'
        $oldExeHash = Get-MoeSha256Hex -Bytes ([IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\Moe Buddy.exe')))
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false -Extra @{ MOE_CARGO_TOUCH = $trackedSource }
        $run = Invoke-MoeChild -MoeArguments @('test', '-BuildOnly')
        Assert-MoeTest '构建中源码变化返回非零' ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
        Assert-MoeTest '给出源码变化原因' ($run.Stderr -match 'changed during build') $run.Stderr
        Assert-MoeTest '未把失败写成更新成功' ($run.Stdout -notmatch '测试版已更新') $run.Stdout
        Assert-MoeTest '两个构建步骤都已执行' (@(Read-MoeToolLog).Count -eq 2) (@(Read-MoeToolLog) -join ' | ')
        Assert-MoeTest '旧交付物二进制保留' ((Get-MoeSha256Hex -Bytes ([IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\Moe Buddy.exe')))) -eq $oldExeHash) 'exe 被改动'
        Assert-MoeTest '旧交付物 BUILD-INFO 保留' ((Get-Content -LiteralPath (Join-Path $sandbox 'builds\test\BUILD-INFO.json') -Raw | ConvertFrom-Json).sourceFingerprint -eq $old.sourceFingerprint) 'BUILD-INFO 被改动'
        Assert-MoeTest '拒绝交付后无 staging 残留' (@(Get-ChildItem -LiteralPath (Join-Path $sandbox 'builds') -Force | Where-Object { $_.Name -like '.staging-*' }).Count -eq 0) 'staging 残留'
    } finally { Restore-MoeEnv $snapshot }

    Write-Host '== package 晋升：与测试产物完全一致、不夹带数据、源码变动不冒充 =='
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
        $build = Invoke-MoeChild -MoeArguments @('test', '-BuildOnly')
        Assert-MoeTest '晋升前 test -BuildOnly 成功' ($build.ExitCode -eq 0) "exit=$($build.ExitCode) stderr=$($build.Stderr)"
        $testInfo = Get-Content -LiteralPath (Join-Path $sandbox 'builds\test\BUILD-INFO.json') -Raw | ConvertFrom-Json
        $testExeSha = (Get-FileHash -LiteralPath (Join-Path $sandbox 'builds\test\Moe Buddy.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
        $logBefore = @(Read-MoeToolLog).Count

        $package = Invoke-MoeChild -MoeArguments @('package')
        Assert-MoeTest 'package 晋升退出码 0' ($package.ExitCode -eq 0) "exit=$($package.ExitCode) stderr=$($package.Stderr)"
        Assert-MoeTest 'package 输出包路径与哈希' (($package.Stdout -match 'Package: ') -and ($package.Stdout -match 'SHA256: ')) $package.Stdout
        $releases = @(Get-ChildItem -LiteralPath (Join-Path $sandbox 'releases') -Directory)
        Assert-MoeTest 'releases 恰好一个时间戳目录' ($releases.Count -eq 1) ($releases.Name -join ',')
        $releaseDir = $releases[0].FullName
        $entries = @(Get-ChildItem -LiteralPath $releaseDir -Force | ForEach-Object { $_.Name })
        Assert-MoeTest '发布目录只有 6 个程序文件、无 data' (($entries.Count -eq 6) -and ($entries -notcontains 'data')) ($entries -join ',')
        $releaseExeSha = (Get-FileHash -LiteralPath (Join-Path $releaseDir 'Moe Buddy.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
        Assert-MoeTest '发布二进制与测试版完全相同' ($releaseExeSha -eq $testExeSha) "$($releaseExeSha) vs $($testExeSha)"
        $releaseInfo = Get-Content -LiteralPath (Join-Path $releaseDir 'BUILD-INFO.json') -Raw | ConvertFrom-Json
        Assert-MoeTest '发布渠道为 release 且来自 builds\test' (($releaseInfo.channel -eq 'release') -and ($releaseInfo.promotedFrom -eq 'builds/test')) "channel=$($releaseInfo.channel)"
        Assert-MoeTest '发布沿用测试版源码身份' (($releaseInfo.sourceFingerprint -eq $testInfo.sourceFingerprint) -and
            ($releaseInfo.sourceCommit -eq $testInfo.sourceCommit) -and ($releaseInfo.binarySha256 -eq $testInfo.binarySha256)) '身份字段漂移'
        Assert-MoeTest '发布沿用第三方许可摘要' ($releaseInfo.thirdParty.noticeSha256 -eq $testInfo.thirdParty.noticeSha256) 'notice 摘要漂移'
        Assert-MoeTest '发布沿用全部程序文件冻结哈希' (($releaseInfo.files.'Moe Buddy.exe'.sha256 -eq $testInfo.files.'Moe Buddy.exe'.sha256) -and
            ($releaseInfo.files.'README.txt'.sha256 -eq $testInfo.files.'README.txt'.sha256)) '冻结哈希漂移'
        $zipPath = "$releaseDir.zip"
        Assert-MoeTest 'ZIP 与 SHA256 文件存在' ((Test-Path $zipPath) -and (Test-Path "$zipPath.sha256")) 'zip 缺失'
        $zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $shaFile = (Get-Content -LiteralPath "$zipPath.sha256" -Raw).Trim()
        Assert-MoeTest 'SHA256 文件内容正确' ($shaFile -eq "$zipHash  $($releases[0].Name).zip") $shaFile
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
        $zipCheck = Invoke-MoeScriptChild -ScriptName 'verify-package-zip.ps1' -ScriptArguments @('-Package', $releaseDir, '-Zip', $zipPath)
        Assert-MoeTest 'ZIP 成员完整性核对通过' ($zipCheck.ExitCode -eq 0) "exit=$($zipCheck.ExitCode) stderr=$($zipCheck.Stderr)"
        $logAfter = @(Read-MoeToolLog).Count
        Assert-MoeTest 'package 不重新构建（工具调用数不变）' ($logAfter -eq $logBefore) "$logBefore vs $logAfter"

        # 开发源码随后变动（未跟踪新文件）：晋升仍成功，发布身份保持测试版原值，不冒充新代码。
        Set-Content -LiteralPath (Join-Path $sandbox 'apps\moe-buddy-tauri\src-tauri\src\later.rs') -Value 'added after test build' -Encoding Ascii
        . (Join-Path $sandbox 'scripts\build-identity.ps1')
        $currentFp = Get-MoeSourceFingerprint -Root $sandbox
        Start-Sleep -Milliseconds 1100
        $package2 = Invoke-MoeChild -MoeArguments @('package')
        Assert-MoeTest '源码变动后晋升仍成功' ($package2.ExitCode -eq 0) "exit=$($package2.ExitCode) stderr=$($package2.Stderr)"
        $releases2 = @(Get-ChildItem -LiteralPath (Join-Path $sandbox 'releases') -Directory | Sort-Object Name)
        Assert-MoeTest '第二次晋升生成新目录' ($releases2.Count -eq 2) ($releases2.Name -join ',')
        $info2 = Get-Content -LiteralPath (Join-Path $releases2[1].FullName 'BUILD-INFO.json') -Raw | ConvertFrom-Json
        Assert-MoeTest '新发布仍携带测试版源码指纹' ($info2.sourceFingerprint -eq $testInfo.sourceFingerprint) $info2.sourceFingerprint
        Assert-MoeTest '新发布不冒充当前源码' ($info2.sourceFingerprint -ne $currentFp.Sha256) "$($info2.sourceFingerprint) == 当前 $($currentFp.Sha256)"
        Assert-MoeTest '新发布二进制仍等于测试版' ((Get-FileHash -LiteralPath (Join-Path $releases2[1].FullName 'Moe Buddy.exe') -Algorithm SHA256).Hash.ToLowerInvariant() -eq $testExeSha) '二进制不同'
    } finally {
        Restore-MoeEnv $snapshot
        Remove-Module -Name build-identity -ErrorAction SilentlyContinue
    }

    Write-Host '== package 拒绝：产物缺失/篡改/渠道错误/-SkipBuild =='
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
        $missing = Invoke-MoeChild -MoeArguments @('package')
        Assert-MoeTest '缺 builds\test 返回非零' ($missing.ExitCode -ne 0) "exit=$($missing.ExitCode)"
        Assert-MoeTest '缺 builds\test 给出指引' ($missing.Stderr -match 'builds\\test') $missing.Stderr
    } finally { Restore-MoeEnv $snapshot }

    foreach ($tamper in @('binary', 'build-info-hash', 'frozen-files', 'channel')) {
        New-MoeSandbox; Reset-MoeLog
        $snapshot = Get-MoeEnvSnapshot
        try {
            Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
            $null = New-MoeFakeTestDeliverable -Root $sandbox
            $testExe = Join-Path $sandbox 'builds\test\Moe Buddy.exe'
            $infoPath = Join-Path $sandbox 'builds\test\BUILD-INFO.json'
            if ($tamper -eq 'binary') {
                $bytes = [IO.File]::ReadAllBytes($testExe)
                $bytes[$bytes.Length - 1] = $bytes[$bytes.Length - 1] -bxor 0xff
                [IO.File]::WriteAllBytes($testExe, $bytes)
            } elseif ($tamper -eq 'build-info-hash') {
                $info = Get-Content -LiteralPath $infoPath -Raw | ConvertFrom-Json
                $info.binarySha256 = ('0' * 64)
                [IO.File]::WriteAllText($infoPath, ($info | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
            } elseif ($tamper -eq 'frozen-files') {
                # 篡改 README 后连冻结哈希一起改掉：晋升仍须拒绝（不能让篡改者同步改账本蒙混）。
                $bytes = [IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\README.txt'))
                $bytes[$bytes.Length - 1] = $bytes[$bytes.Length - 1] -bxor 0xff
                [IO.File]::WriteAllBytes((Join-Path $sandbox 'builds\test\README.txt'), $bytes)
                $info = Get-Content -LiteralPath $infoPath -Raw | ConvertFrom-Json
                $info.files.'README.txt'.sha256 = ('f' * 64)
                [IO.File]::WriteAllText($infoPath, ($info | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
            } else {
                $info = Get-Content -LiteralPath $infoPath -Raw | ConvertFrom-Json
                $info.channel = 'release'
                [IO.File]::WriteAllText($infoPath, ($info | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
            }
            $run = Invoke-MoeChild -MoeArguments @('package')
            Assert-MoeTest "篡改（$tamper）被拒绝" ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
            Assert-MoeTest '拒绝后无 releases 产物' (!(Test-Path (Join-Path $sandbox 'releases'))) 'releases 被创建'
        } finally { Restore-MoeEnv $snapshot }
    }
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
        $null = New-MoeFakeTestDeliverable -Root $sandbox
        $bytes = [IO.File]::ReadAllBytes((Join-Path $sandbox 'builds\test\Moe Buddy.exe'))
        $bytes[$bytes.Length - 1] = $bytes[$bytes.Length - 1] -bxor 0xff
        [IO.File]::WriteAllBytes((Join-Path $sandbox 'builds\test\Moe Buddy.exe'), $bytes)
        $run = Invoke-MoeChild -MoeArguments @('package')
        Assert-MoeTest '二进制篡改的错误提到 SHA256' ($run.Stderr -match 'SHA256') $run.Stderr
        $channelRun = Invoke-MoeScriptChild -ScriptName 'package-windows.ps1' -ScriptArguments @()
        Assert-MoeTest '篡改产物的直接调用同样拒绝' ($channelRun.ExitCode -ne 0) "exit=$($channelRun.ExitCode) stderr=$($channelRun.Stderr)"
    } finally { Restore-MoeEnv $snapshot }

    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
        $info = New-MoeFakeTestDeliverable -Root $sandbox
        $infoPath = Join-Path $sandbox 'builds\test\BUILD-INFO.json'
        $parsed = Get-Content -LiteralPath $infoPath -Raw | ConvertFrom-Json
        $parsed.channel = 'release'
        [IO.File]::WriteAllText($infoPath, ($parsed | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
        $run = Invoke-MoeChild -MoeArguments @('package')
        Assert-MoeTest '非 test 渠道产物拒绝晋升' ($run.ExitCode -ne 0) "exit=$($run.ExitCode)"
        Assert-MoeTest '渠道错误提示包含 channel' ($run.Stderr -match 'channel') $run.Stderr
    } finally { Restore-MoeEnv $snapshot }

    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$false -SandboxHome:$false
        $null = New-MoeFakeTestDeliverable -Root $sandbox
        $skip = Invoke-MoeScriptChild -ScriptName 'package-windows.ps1' -ScriptArguments @('-SkipBuild')
        Assert-MoeTest '-SkipBuild 被显式拒绝' ($skip.ExitCode -ne 0) "exit=$($skip.ExitCode)"
        Assert-MoeTest '-SkipBuild 拒绝说明核对不可绕过' ($skip.Stderr -match 'SkipBuild removed') $skip.Stderr
        Assert-MoeTest '-SkipBuild 未生成发布包' (!(Test-Path (Join-Path $sandbox 'releases'))) 'releases 被创建'
    } finally { Restore-MoeEnv $snapshot }

    Write-Host '== dev/test 启动、环境与目录恢复 =='
    foreach ($mode in @('dev', 'test')) {
        New-MoeSandbox; Reset-MoeLog
        $snapshot = Get-MoeEnvSnapshot
        try {
            Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
            $run = Invoke-MoeChild -MoeArguments @($mode)
            Assert-MoeTest "$mode 启动退出码 0" ($run.ExitCode -eq 0) "exit=$($run.ExitCode) stderr=$($run.Stderr)"
            $stubLines = @(Read-MoeStubLog)
            if ($mode -eq 'dev') {
                $dataPath = Join-Path $sandbox 'target\dev\data'
                $webviewPath = Join-Path $sandbox 'target\dev\webview'
                Assert-MoeTest 'dev 创建隔离 data 与 webview' ((Test-Path $dataPath) -and (Test-Path $webviewPath)) '运行目录缺失'
                Assert-MoeTest 'dev 不创建 test 渠道目录' (!(Test-Path (Join-Path $sandbox 'builds\test'))) 'builds\test 被创建'
                Assert-MoeTest 'dev 不触碰 manual-test' (!(Test-Path (Join-Path $sandbox 'target\manual-test'))) 'target\manual-test 被创建'
                Assert-MoeTest 'dev 以 --data-dir 启动桩' (($stubLines.Count -eq 1) -and ($stubLines[0] -match ('stub-args=--data-dir ' + [regex]::Escape($dataPath)))) ($stubLines -join ' | ')
                Assert-MoeTest 'dev WEBVIEW2 缓存指向隔离目录' ($stubLines[0] -match ('webview=' + [regex]::Escape($webviewPath))) $stubLines[0]
            } else {
                $testExe = Join-Path $sandbox 'builds\test\Moe Buddy.exe'
                Assert-MoeTest 'test 启动交付后的固定产物' (Test-Path $testExe) 'builds\test\Moe Buddy.exe 缺失'
                Assert-MoeTest 'test 以便携模式启动（无参数、未设 WEBVIEW2）' (($stubLines.Count -eq 1) -and ($stubLines[0] -match '^stub-args=\|webview=\|exe=')) ($stubLines -join ' | ')
                Assert-MoeTest 'test 启动的是 builds\test 二进制' ($stubLines[0] -match ('exe=' + [regex]::Escape($testExe))) $stubLines[0]
            }
        } finally { Restore-MoeEnv $snapshot }
    }

    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    try {
        # 夹具真正设置应用非零退出码，验证日志输出不会污染退出码传播。
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false -Extra @{ MOE_FAKE_APP_EXIT = '9' }
        $run = Invoke-MoeChild -MoeArguments @('dev')
        Assert-MoeTest 'dev 应用非零退出码原样返回' ($run.ExitCode -eq 9) "exit=$($run.ExitCode)"
        Assert-MoeTest '构建输出对用户可见' ($run.Stdout -match 'synthetic npm build output') $run.Stdout
        Assert-MoeTest '应用输出对用户可见' ($run.Stdout -match 'synthetic application output') $run.Stdout
    } finally { Restore-MoeEnv $snapshot }

    Write-Host '== 按需补 .cargo/bin 与 PATH 还原、启动结束还原环境 =='
    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    $savedEap = $ErrorActionPreference
    $savedLocation = (Get-Location).Path
    try {
        # PATH 中只有沙箱 npm（无 cargo）；cargo 只在重定向的 USERPROFILE\.cargo\bin 里 → 验证按需补 PATH。
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$true
        Remove-Item -LiteralPath (Join-Path $sandbox 'bin\cargo.cmd') -Force
        $env:Path = "$binDir;$env:SystemRoot;$env:SystemRoot\System32"
        $env:WEBVIEW2_USER_DATA_FOLDER = 'moe-sentinel-original'
        $pathBeforeDotSource = $env:Path

        $dotResult = . (Join-Path $sandbox 'scripts\moe.ps1') dev

        Assert-MoeTest '构建与应用输出不污染退出码' (($dotResult -is [int]) -and ($dotResult -eq 0)) "exit=$dotResult"
        $log = @(Read-MoeToolLog)
        Assert-MoeTest 'fakehome cargo 被调用' (($log | Where-Object { $_ -match '^cargo' }).Count -gt 0) ($log -join ' | ')
        Assert-MoeTest 'PATH 在运行结束后还原' ($env:Path -ceq $pathBeforeDotSource) 'PATH 未还原'
    } finally {
        Restore-MoeEnv $snapshot
        $ErrorActionPreference = $savedEap
    }

    New-MoeSandbox; Reset-MoeLog
    $snapshot = Get-MoeEnvSnapshot
    $savedEap = $ErrorActionPreference
    $savedLocation = (Get-Location).Path
    try {
        Set-MoeCaseEnv -NpmExit '' -CargoExit '' -WithStubs:$true -SandboxHome:$false
        $env:WEBVIEW2_USER_DATA_FOLDER = 'moe-sentinel-original'

        $dotResult = . (Join-Path $sandbox 'scripts\moe.ps1') dev

        Assert-MoeTest 'dev 启动成功（点源执行）' (($dotResult -is [int]) -and ($dotResult -eq 0)) "exit=$dotResult"
        Assert-MoeTest '启动后 WEBVIEW2 变量还原为原值' ($env:WEBVIEW2_USER_DATA_FOLDER -eq 'moe-sentinel-original') "实际=$($env:WEBVIEW2_USER_DATA_FOLDER)"
        Assert-MoeTest '启动后工作目录还原' ((Get-Location).Path -eq $savedLocation) "实际=$((Get-Location).Path)"
        $webviewPath = Join-Path $sandbox 'target\dev\webview'
        $stubLines = @(Read-MoeStubLog)
        Assert-MoeTest '启动期间 WEBVIEW2 指向隔离缓存' (($stubLines.Count -ge 1) -and ($stubLines[0] -match ('webview=' + [regex]::Escape($webviewPath)))) ($stubLines -join ' | ')
    } finally {
        Restore-MoeEnv $snapshot
        $ErrorActionPreference = $savedEap
        Set-Location -LiteralPath $savedLocation
    }
} else {
    Skip-MoeTest 'test 渠道交付/晋升/占用/指纹类用例' '无 csc'
}

Write-Host '== Update-MoeTestDirectory 失败路径：备份/回滚/清理（点源注入合成失败）=='
$savedEapSeam = $ErrorActionPreference
$savedLocationSeam = (Get-Location).Path
try {
    New-MoeSandbox; Reset-MoeLog
    # 点源载入真实 moe.ps1 的函数（-Help 只定义函数后返回），再对 Copy-Item/Remove-Item 打
    # 合成失败点，直接驱动真实 Update-MoeTestDirectory 走备份/回滚/清理路径；其余用例
    # 仍以子进程真实运行完整脚本。data 目录在所有用例中都必须原样保留。
    . (Join-Path $sandbox 'scripts\moe.ps1') -Help *> $null
    $ErrorActionPreference = 'Stop'

    $script:SeamState = @{ FailCopy = $null; FailRemoveBackup = $false; Latch = $false }
    function Copy-Item {
        $source = $null; $destination = $null
        for ($i = 0; $i -lt $args.Count; $i++) {
            $token = '' + $args[$i]
            if (($token -ceq '-LiteralPath' -or $token -ceq '-Path') -and ($i + 1 -lt $args.Count)) { $source = $args[$i + 1] }
            if (($token -ceq '-Destination') -and ($i + 1 -lt $args.Count)) { $destination = $args[$i + 1] }
        }
        $fail = $false
        if ($script:SeamState.FailCopy) { $fail = [bool](& $script:SeamState.FailCopy $source $destination) }
        if ($script:SeamState.Latch) { $fail = $true }
        if ($fail) { throw ('synthetic Copy-Item failure (seam): ' + $source + ' -> ' + $destination) }
        Microsoft.PowerShell.Management\Copy-Item @args
    }
    function Remove-Item {
        $target = $null
        for ($i = 0; $i -lt $args.Count; $i++) {
            $token = '' + $args[$i]
            if (($token -ceq '-LiteralPath' -or $token -ceq '-Path') -and ($i + 1 -lt $args.Count)) { $target = $args[$i + 1] }
        }
        if ($script:SeamState.FailRemoveBackup -and $target -and (('' + $target).Contains('.previous-test-'))) {
            throw 'synthetic Remove-Item failure (seam, backup cleanup)'
        }
        Microsoft.PowerShell.Management\Remove-Item @args
    }
    function Reset-MoeSeamState {
        $script:SeamState.FailCopy = $null
        $script:SeamState.FailRemoveBackup = $false
        $script:SeamState.Latch = $false
    }

    $seamTestDir = Join-Path $sandbox 'builds\test'
    $seamStaging = Join-Path $sandbox 'builds\.staging-test-seam'
    $utf8NoBom = [Text.UTF8Encoding]::new($false)
    function New-MoeSeamFixture {
        Microsoft.PowerShell.Management\Remove-Item -LiteralPath (Join-Path $sandbox 'builds') -Recurse -Force -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Path (Join-Path $seamTestDir 'data\webview'), $seamStaging -Force | Out-Null
        foreach ($pair in @(
            @('Moe Buddy.exe', 'old-exe-v1'), @('README.txt', 'old-readme-v1'), @('BUILD-INFO.json', 'old-info-v1'),
            @('data\user-save.json', 'keep-me'), @('data\webview\cache.bin', 'cache')
        )) {
            $target = Join-Path $seamTestDir $pair[0]
            $parent = Split-Path -Parent $target
            if (!(Test-Path -LiteralPath $parent -PathType Container)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
            [IO.File]::WriteAllText($target, $pair[1], $utf8NoBom)
        }
        foreach ($pair in @(
            @('Moe Buddy.exe', 'new-exe-v2'), @('moe-buddy.portable', "1`n"), @('README.txt', 'new-readme-v2'),
            @('LICENSE.infinite-canvas.txt', 'MIT License (fixture v2)'), @('THIRD-PARTY-LICENSES.txt', 'new notice v2'),
            @('BUILD-INFO.json', 'new-info-v2')
        )) {
            [IO.File]::WriteAllText((Join-Path $seamStaging $pair[0]), $pair[1], $utf8NoBom)
        }
    }
    function Get-MoeSeamHash {
        param([string]$Path)
        (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    }
    function Save-MoeSeamOldHashes {
        $script:SeamOldExeHash = Get-MoeSeamHash (Join-Path $seamTestDir 'Moe Buddy.exe')
        $script:SeamOldReadmeHash = Get-MoeSeamHash (Join-Path $seamTestDir 'README.txt')
    }
    function Get-MoeSeamBackupCount {
        @(Get-ChildItem -LiteralPath (Join-Path $sandbox 'builds') -Force -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like '.previous-test-*' }).Count
    }

    # (1) 备份创建失败：整体放弃、未改动任何文件、无备份残留、data 完整。
    New-MoeSeamFixture; Save-MoeSeamOldHashes; Reset-MoeSeamState
    $script:SeamState.FailCopy = { param($source, $destination) (('' + $destination).Contains('.previous-test-')) }
    $backupFailError = $null
    try { $null = Update-MoeTestDirectory -Staging $seamStaging -TestDirectory $seamTestDir } catch { $backupFailError = $_.Exception.Message }
    Assert-MoeTest '备份创建失败返回非零并说明未改动' (($null -ne $backupFailError) -and ($backupFailError -match '未改动任何文件')) "$backupFailError"
    Assert-MoeTest '备份创建失败后旧文件原样' ((Get-MoeSeamHash (Join-Path $seamTestDir 'Moe Buddy.exe')) -eq $script:SeamOldExeHash) 'exe 被改动'
    Assert-MoeTest '备份创建失败后无备份残留' ((Get-MoeSeamBackupCount) -eq 0) '备份残留'
    Assert-MoeTest '备份创建失败后数据完整' ((Get-Content -LiteralPath (Join-Path $seamTestDir 'data\user-save.json')) -eq 'keep-me') '数据丢失'

    # (2) 替换中途失败且回滚成功：旧程序文件恢复、备份清理干净、data 完整。
    New-MoeSeamFixture; Save-MoeSeamOldHashes; Reset-MoeSeamState
    $script:SeamState.FailCopy = { param($source, $destination)
        $d = '' + $destination
        if ((!$d.Contains('.previous-test-')) -and ($d.EndsWith('\README.txt')) -and
            (('' + $source).Contains('.staging-test-'))) {
            [IO.File]::WriteAllText($d, 'partially overwritten')
            return $true
        }
        return $false
    }
    $rollbackError = $null
    try { $null = Update-MoeTestDirectory -Staging $seamStaging -TestDirectory $seamTestDir } catch { $rollbackError = $_.Exception.Message }
    Assert-MoeTest '替换失败已回滚' (($null -ne $rollbackError) -and ($rollbackError -match '已回滚')) "$rollbackError"
    Assert-MoeTest '回滚后 exe 与 README 均为旧内容' (((Get-MoeSeamHash (Join-Path $seamTestDir 'Moe Buddy.exe')) -eq $script:SeamOldExeHash) -and
        ((Get-MoeSeamHash (Join-Path $seamTestDir 'README.txt')) -eq $script:SeamOldReadmeHash)) '旧文件未恢复'
    Assert-MoeTest '回滚后无备份残留' ((Get-MoeSeamBackupCount) -eq 0) '备份残留'
    Assert-MoeTest '回滚后数据完整' ((Get-Content -LiteralPath (Join-Path $seamTestDir 'data\user-save.json')) -eq 'keep-me') '数据丢失'

    # (3) 回滚也失败：绝不删除目录、不伪称回滚成功，明确报告备份位置；data 完整。
    New-MoeSeamFixture; Save-MoeSeamOldHashes; Reset-MoeSeamState
    $script:SeamState.FailCopy = { param($source, $destination)
        $d = '' + $destination
        if ((!$d.Contains('.previous-test-')) -and ($d.EndsWith('\README.txt'))) { $script:SeamState.Latch = $true; return $true }
        return $false
    }
    $incompleteError = $null
    try { $null = Update-MoeTestDirectory -Staging $seamStaging -TestDirectory $seamTestDir } catch { $incompleteError = $_.Exception.Message }
    Assert-MoeTest '回滚失败明确报告未完成' (($null -ne $incompleteError) -and ($incompleteError -match '回滚未完成')) "$incompleteError"
    Assert-MoeTest '回滚失败不伪称已回滚' ($incompleteError -notmatch '已回滚到旧程序文件') "$incompleteError"
    Assert-MoeTest '回滚失败指明备份位置' ($incompleteError -match '\.previous-test-') "$incompleteError"
    Assert-MoeTest '回滚失败后备份保留' ((Get-MoeSeamBackupCount) -eq 1) "备份目录数=$(Get-MoeSeamBackupCount)"
    Assert-MoeTest '回滚失败后数据仍完整' ((Get-Content -LiteralPath (Join-Path $seamTestDir 'data\user-save.json')) -eq 'keep-me') '数据丢失'

    # (4) 备份清理失败：更新已逐文件核对成功，仅警告并保留备份，不伪称失败；data 完整。
    New-MoeSeamFixture; Save-MoeSeamOldHashes; Reset-MoeSeamState
    $script:SeamState.FailRemoveBackup = $true
    $cleanupWarnings = @()
    $cleanupThrew = $null
    try {
        $null = Update-MoeTestDirectory -Staging $seamStaging -TestDirectory $seamTestDir -WarningVariable cleanupWarnings -WarningAction SilentlyContinue
    } catch { $cleanupThrew = $_.Exception.Message }
    Assert-MoeTest '备份清理失败不影响已核对更新' ($null -eq $cleanupThrew) "$cleanupThrew"
    Assert-MoeTest '清理失败给出警告' (@($cleanupWarnings | Where-Object { ('' + $_) -match 'previous|备份' }).Count -ge 1) (@($cleanupWarnings) -join ' | ')
    Assert-MoeTest '清理失败后新程序文件在位' ((Get-MoeSeamHash (Join-Path $seamTestDir 'Moe Buddy.exe')) -ne $script:SeamOldExeHash) 'exe 未更新'
    Assert-MoeTest '清理失败后备份保留' ((Get-MoeSeamBackupCount) -eq 1) "备份目录数=$(Get-MoeSeamBackupCount)"
    Assert-MoeTest '清理失败后数据完整' ((Get-Content -LiteralPath (Join-Path $seamTestDir 'data\user-save.json')) -eq 'keep-me') '数据丢失'

    Reset-MoeSeamState
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath 'function:Copy-Item' -Force
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath 'function:Remove-Item' -Force
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath (Join-Path $sandbox 'builds') -Recurse -Force -ErrorAction SilentlyContinue
} finally {
    $ErrorActionPreference = $savedEapSeam
    Set-Location -LiteralPath $savedLocationSeam
}

Write-Host '== 真实仓库 .gitignore 忽略 /builds/ =='
$realIgnore = Get-Content -LiteralPath (Join-Path $repoRoot '.gitignore') -Raw
Assert-MoeTest '.gitignore 含 /builds/' ($realIgnore -match '(?m)^/builds/\s*$') $realIgnore

Write-Host ''
Write-Host ("结果: {0} 通过 / {1} 失败 / {2} 跳过" -f $script:Passed, $script:Failed, $script:Skipped)
if ($script:Failed -gt 0) {
    $script:Failures | ForEach-Object { Write-Host "  失败项: $_" }
    exit 1
}
exit 0
