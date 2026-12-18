# Read-only version parity check for Pennant Social.
# Author: Alan Woodyard
# Windows PowerShell 5.1 compatible. Prints PASS or FAIL per file.
# Exits non-zero on a mismatch, a missing file, or any stale 0.2.x reference.

[CmdletBinding()]
param(
    [string]$Version = ''
)

$ErrorActionPreference = 'Stop'

function Read-RepoText {
    param([string]$Path)
    return [System.IO.File]::ReadAllText($Path)
}

function Get-RepoPath {
    param(
        [string]$Root,
        [string]$Relative
    )
    $full = $Root
    foreach ($part in ($Relative -split '/')) {
        $full = Join-Path $full $part
    }
    return $full
}

function Get-CargoPackageVersion {
    param([string]$Text)
    $inPackage = $false
    foreach ($line in ($Text -split '\r?\n')) {
        if ($line -match '^\s*\[([^\]]+)\]\s*$') {
            $inPackage = ($Matches[1] -eq 'package')
            continue
        }
        if ($inPackage -and $line -match '^\s*version\s*=\s*"([^"]+)"\s*$') {
            return $Matches[1]
        }
    }
    return ''
}

function Get-TokenReport {
    param([string]$Text)
    $tokens = New-Object System.Collections.Specialized.OrderedDictionary
    $stale = New-Object System.Collections.Specialized.OrderedDictionary
    foreach ($match in [regex]::Matches($Text, '(?<![\w.])v?(\d+\.\d+\.\d+)(?![\w.])')) {
        $tokens[$match.Groups[1].Value] = $true
    }
    foreach ($match in [regex]::Matches($Text, '(?<![\w.])v?(0\.2\.\d+)(?![\w.])')) {
        $stale[$match.Groups[1].Value] = $true
    }
    $tokenList = New-Object System.Collections.Generic.List[string]
    $staleList = New-Object System.Collections.Generic.List[string]
    foreach ($key in $tokens.Keys) {
        [void]$tokenList.Add([string]$key)
    }
    foreach ($key in $stale.Keys) {
        [void]$staleList.Add([string]$key)
    }
    $report = New-Object psobject
    $report | Add-Member -NotePropertyName Tokens -NotePropertyValue $tokenList.ToArray()
    $report | Add-Member -NotePropertyName Stale -NotePropertyValue $staleList.ToArray()
    return $report
}

function Join-List {
    param($Items)
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($item in @($Items)) {
        if ($null -ne $item -and "$item" -ne '') {
            [void]$parts.Add([string]$item)
        }
    }
    if ($parts.Count -eq 0) {
        return ''
    }
    return ($parts.ToArray() -join ', ')
}

$Root = Split-Path -Parent $PSScriptRoot
if (-not $Version) {
    $rootManifest = Join-Path $Root 'package.json'
    if (-not (Test-Path -LiteralPath $rootManifest)) {
        Write-Output 'FAIL  package.json  file missing'
        exit 1
    }
    $rootJson = Read-RepoText -Path $rootManifest | ConvertFrom-Json
    $Version = [string]$rootJson.version
}

if (-not $Version) {
    Write-Output 'FAIL  package.json  missing version'
    exit 1
}

$script:Failed = $false

function Write-Check {
    param(
        [string]$Relative,
        [bool]$Ok,
        [string]$Detail
    )
    if ($Ok) {
        Write-Output ("PASS  {0}  {1}" -f $Relative, $Detail)
    }
    else {
        $script:Failed = $true
        Write-Output ("FAIL  {0}  {1}" -f $Relative, $Detail)
    }
}

function Add-StaleProblem {
    param(
        $Problems,
        $Report
    )
    $staleText = Join-List $Report.Stale
    if ($staleText) {
        [void]$Problems.Add(("stale 0.2.x: {0}" -f $staleText))
    }
}

function Test-JsonVersion {
    param([string]$Relative)
    $full = Get-RepoPath -Root $Root -Relative $Relative
    if (-not (Test-Path -LiteralPath $full)) {
        Write-Check -Relative $Relative -Ok $false -Detail 'file missing'
        return
    }
    $text = Read-RepoText -Path $full
    try {
        $parsed = $text | ConvertFrom-Json
    }
    catch {
        Write-Check -Relative $Relative -Ok $false -Detail 'invalid JSON'
        return
    }
    $found = ''
    if ($null -ne $parsed.version) {
        $found = [string]$parsed.version
    }
    $report = Get-TokenReport -Text $text
    $problems = New-Object System.Collections.Generic.List[string]
    if (-not $found) {
        [void]$problems.Add('missing version')
    }
    elseif ($found -ne $Version) {
        [void]$problems.Add(("version {0} != {1}" -f $found, $Version))
    }
    Add-StaleProblem -Problems $problems -Report $report
    if ($problems.Count -eq 0) {
        Write-Check -Relative $Relative -Ok $true -Detail ("version {0}" -f $found)
    }
    else {
        Write-Check -Relative $Relative -Ok $false -Detail (($problems.ToArray()) -join '; ')
    }
}

function Test-CargoPackageVersion {
    param([string]$Relative)
    $full = Get-RepoPath -Root $Root -Relative $Relative
    if (-not (Test-Path -LiteralPath $full)) {
        Write-Check -Relative $Relative -Ok $false -Detail 'file missing'
        return
    }
    $text = Read-RepoText -Path $full
    $found = Get-CargoPackageVersion -Text $text
    $report = Get-TokenReport -Text $text
    $problems = New-Object System.Collections.Generic.List[string]
    if (-not $found) {
        [void]$problems.Add('missing [package] version')
    }
    elseif ($found -ne $Version) {
        [void]$problems.Add(("version {0} != {1}" -f $found, $Version))
    }
    Add-StaleProblem -Problems $problems -Report $report
    if ($problems.Count -eq 0) {
        Write-Check -Relative $Relative -Ok $true -Detail ("version {0}" -f $found)
    }
    else {
        Write-Check -Relative $Relative -Ok $false -Detail (($problems.ToArray()) -join '; ')
    }
}

function Test-TextVersions {
    param([string]$Relative)
    $full = Get-RepoPath -Root $Root -Relative $Relative
    if (-not (Test-Path -LiteralPath $full)) {
        Write-Check -Relative $Relative -Ok $false -Detail 'file missing'
        return
    }
    $text = Read-RepoText -Path $full
    $report = Get-TokenReport -Text $text
    $problems = New-Object System.Collections.Generic.List[string]
    $sawExpected = $false
    $other = New-Object System.Collections.Generic.List[string]
    foreach ($token in @($report.Tokens)) {
        if ($null -eq $token -or "$token" -eq '') {
            continue
        }
        if ([string]$token -eq $Version) {
            $sawExpected = $true
        }
        else {
            [void]$other.Add([string]$token)
        }
    }
    if (-not $sawExpected) {
        [void]$problems.Add(("missing version {0}" -f $Version))
    }
    $otherText = Join-List $other
    if ($otherText) {
        [void]$problems.Add(("other versions: {0}" -f $otherText))
    }
    Add-StaleProblem -Problems $problems -Report $report
    if ($problems.Count -eq 0) {
        Write-Check -Relative $Relative -Ok $true -Detail ("version {0}" -f $Version)
    }
    else {
        Write-Check -Relative $Relative -Ok $false -Detail (($problems.ToArray()) -join '; ')
    }
}

Write-Output ("Checking version {0}" -f $Version)

Test-JsonVersion -Relative 'package.json'
Test-JsonVersion -Relative 'apps/hoist-desktop/src-tauri/tauri.conf.json'
Test-CargoPackageVersion -Relative 'apps/hoist-desktop/src-tauri/Cargo.toml'
Test-JsonVersion -Relative 'apps/hoist-web/package.json'
Test-JsonVersion -Relative 'apps/hoist-cli/package.json'
Test-JsonVersion -Relative 'packages/core/package.json'
Test-JsonVersion -Relative 'workers/pennant-mcp/package.json'
Test-JsonVersion -Relative 'registry/com.laylinedigital.pennant-mcp/server.json'
Test-TextVersions -Relative 'sites/pennant-landing/_redirects'
Test-TextVersions -Relative 'sites/pennant-landing/dist/_redirects'
Test-TextVersions -Relative 'docs/Quickstart.md'
Test-TextVersions -Relative '.github/workflows/desktop-release.yml'
Test-TextVersions -Relative '.github/workflows/verify-binaries.yml'

if ($script:Failed) {
    Write-Output 'Result: FAIL'
    exit 1
}

Write-Output 'Result: PASS'
exit 0
