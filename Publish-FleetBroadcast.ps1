<#
.SYNOPSIS
    Post one fleet message to Mastodon, Bluesky, Nostr, and Matrix.
.DESCRIPTION
    Reads credentials from .env.broadcaster and posts -Message to the selected targets.
    -DryRun prints the prepared payload and does not send.
    Author: Alan Woodyard.
.PARAMETER Account
    Credential prefix in .env.broadcaster. Default: pennant.
.PARAMETER Message
    Post text. Required.
.PARAMETER Url
    Optional link. Appended when the message does not already contain it.
.PARAMETER ImagePath
    Optional local image attached to the Mastodon post.
.PARAMETER ScheduledAt
    Optional Mastodon scheduled_at value.
.PARAMETER Targets
    One or more of mastodon, bluesky, nostr, and matrix.
    Default: mastodon, bluesky, nostr.
.PARAMETER DryRun
    Print the payload and skip every network post.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$false)][string]$Account = "pennant",
    [Parameter(Mandatory=$true)][string]$Message,
    [Parameter(Mandatory=$false)][string]$Url = "",
    [Parameter(Mandatory=$false)][string]$ImagePath = "",
    [string]$ScheduledAt = "",
    [Parameter(Mandatory=$false)][object]$Targets = @("mastodon", "bluesky", "nostr"),
    [switch]$DryRun
)

function Get-PennantAttributionLine {
    param([string]$Protocol)
    switch ($Protocol) {
        "bluesky" { return "via @pennant.laylinedigital.com by Alan Woodyard" }
        "mastodon" { return "via @pennant@pennant-social.laylinedigital.com by Alan Woodyard" }
        "nostr" { return "via nostr:npub1trdkj868kv87hhdkdf6wpku7lm7tacafvdmcy6y2zhj7k2vdee5qy4s70m by Alan Woodyard" }
        "matrix" { return "via @pennant:laylinedigital.com by Alan Woodyard" }
        default { return "via @Pennant by Alan Woodyard" }
    }
}

function Test-IsPennantAccount {
    param([string]$AccountName)
    if (-not $AccountName) { return $false }
    return ($AccountName.Trim().ToLower() -eq "pennant")
}

function Add-PennantAttribution {
    param(
        [string]$Body,
        [string]$Protocol,
        [string]$AccountName = $Account
    )
    if (-not (Test-IsPennantAccount -AccountName $AccountName)) { return $Body }
    $line = Get-PennantAttributionLine -Protocol $Protocol
    if (-not $Body) { return $line }
    if ($Body.EndsWith($line)) { return $Body }
    return "$Body`n`n$line"
}

function ConvertTo-MatrixAttributionHtml {
    param([string]$Text)
    if ($null -eq $Text) { $Text = "" }
    $escaped = $Text.Replace('&', '&amp;').Replace('<', '&lt;').Replace('>', '&gt;').Replace('"', '&quot;').Replace("'", '&#39;')
    $pattern = '(^|[\s>(])(@[A-Za-z0-9._=\-]+:[A-Za-z0-9.\-]+)(?=$|[\s<])'
    $regex = New-Object System.Text.RegularExpressions.Regex($pattern)
    $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{
        param($match)
        $lead = $match.Groups[1].Value
        $userId = $match.Groups[2].Value
        return $lead + '<a href="https://matrix.to/#/' + $userId + '">' + $userId + '</a>'
    }
    $linked = $regex.Replace($escaped, $evaluator).Replace("`n", '<br/>')
    return '<p>' + $linked + '</p>'
}

function Add-BroadcasterCandidate {
    param(
        [System.Collections.Generic.List[string]]$Paths,
        [string]$Path
    )
    if (-not $Path) { return }
    try {
        $full = [System.IO.Path]::GetFullPath($Path)
    } catch {
        return
    }
    if (-not $Paths.Contains($full)) {
        [void]$Paths.Add($full)
    }
}

function Import-BroadcasterEnvFile {
    param(
        [string]$Path,
        [hashtable]$Data
    )
    $text = [System.IO.File]::ReadAllText($Path)
    if ($text.Length -gt 0 -and [int][char]$text[0] -eq 0xFEFF) {
        $text = $text.Substring(1)
    }
    foreach ($raw in [Regex]::Split($text, '(?:\r\n|\n|\r)')) {
        $line = $raw.Trim()
        if (-not $line -or $line.StartsWith("#")) { continue }
        if ($line.StartsWith("export ")) { $line = $line.Substring(7).Trim() }
        $idx = $line.IndexOf("=")
        if ($idx -lt 1) { continue }
        $name = $line.Substring(0, $idx).Trim()
        $value = $line.Substring($idx + 1).Trim()
        if ($value.Length -ge 2) {
            $quoted = ($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))
            if ($quoted) { $value = $value.Substring(1, $value.Length - 2) }
        }
        if ($name -and -not $Data.ContainsKey($name)) {
            $Data[$name] = $value
        }
    }
}

function Get-BroadcasterValue {
    param(
        [hashtable]$Data,
        [string]$Name
    )
    if ($Name -and $Data.ContainsKey($Name) -and $Data[$Name]) {
        return [string]$Data[$Name]
    }
    if ($Name) {
        $fromProcess = [Environment]::GetEnvironmentVariable($Name)
        if ($fromProcess) { return $fromProcess }
    }
    return $null
}

# 1. Normalize Target Networks into String Array
$targetList = [System.Collections.Generic.List[string]]::new()
if ($Targets -is [string]) {
    foreach ($item in $Targets.Split(",")) {
        $clean = $item.Trim().ToLower()
        if ($clean) { [void]$targetList.Add($clean) }
    }
} elseif ($Targets -is [System.Collections.IEnumerable]) {
    foreach ($item in $Targets) {
        if ($item -is [string]) {
            foreach ($sub in $item.Split(",")) {
                $clean = $sub.Trim().ToLower()
                if ($clean) { [void]$targetList.Add($clean) }
            }
        }
    }
} else {
    [void]$targetList.Add("mastodon")
    [void]$targetList.Add("bluesky")
}

if ($targetList.Contains("pennant")) {
    if (-not $Account) { $Account = "pennant" }
    [void]$targetList.Remove("pennant")
    if ($targetList.Count -eq 0) {
        [void]$targetList.Add("mastodon")
        [void]$targetList.Add("bluesky")
    }
}

if ($targetList.Count -eq 0) {
    [void]$targetList.Add("mastodon")
    [void]$targetList.Add("bluesky")
}

# 2. Locate and Load .env.broadcaster
# Walk parent directories so a checkout under C:\dev\repos finds C:\dev\.env.broadcaster.
$envCandidates = [System.Collections.Generic.List[string]]::new()
$dir = $PSScriptRoot
while ($dir) {
    Add-BroadcasterCandidate -Paths $envCandidates -Path (Join-Path $dir ".env.broadcaster")
    $parent = Split-Path -Path $dir -Parent
    if (-not $parent -or $parent -eq $dir) { break }
    $dir = $parent
}
Add-BroadcasterCandidate -Paths $envCandidates -Path "C:\dev\.env.broadcaster"
Add-BroadcasterCandidate -Paths $envCandidates -Path "C:\dev\repos\harbormaster\.env.broadcaster"
Add-BroadcasterCandidate -Paths $envCandidates -Path (Join-Path (Get-Location) ".env.broadcaster")

$envData = @{}
$loadedEnvFiles = [System.Collections.Generic.List[string]]::new()
foreach ($candidate in $envCandidates) {
    if (Test-Path -LiteralPath $candidate) {
        Import-BroadcasterEnvFile -Path $candidate -Data $envData
        [void]$loadedEnvFiles.Add($candidate)
    }
}

$uAcct = $Account.ToUpper()
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host " PENNANT BROADCAST DISPATCHER :: [$Account]" -ForegroundColor Cyan
Write-Host " Targets: $($targetList -join ', ')" -ForegroundColor Gray
if ($loadedEnvFiles.Count -gt 0) {
    Write-Host " Env files: $($loadedEnvFiles -join '; ')" -ForegroundColor Gray
} else {
    Write-Host " Env files: none" -ForegroundColor Gray
}
Write-Host "==========================================================" -ForegroundColor Cyan

# 3. ACTIVITYPUB / MASTODON / GOTOSOCIAL DISPATCH
if ($targetList.Contains("mastodon")) {
    Write-Host "`n--> [ACTIVITYPUB] Preparing dispatch..." -ForegroundColor Yellow
    $token = Get-BroadcasterValue -Data $envData -Name "MASTO_TOKEN_$uAcct"
    $instance = Get-BroadcasterValue -Data $envData -Name "MASTO_INSTANCE_$uAcct"
    if (-not $instance) { $instance = Get-BroadcasterValue -Data $envData -Name "MASTODON_INSTANCE" }
    if (-not $instance) {$instance = "https://social.pennant.laylinedigital.com" }
    if (-not $token) {
        Write-Warning "[-] No Mastodon/GoToSocial Bearer Token found for MASTO_TOKEN_$uAcct."
    } else {
        $fullStatus =$Message
        if ($Url -and (-not $fullStatus.Contains($Url))) {
            $fullStatus = "$fullStatus`n`n$Url"
        }
        if ($Account.Trim().ToLower() -eq "pennant") {
            $fullStatus = Add-PennantAttribution -Body $fullStatus -Protocol "mastodon" -AccountName $Account
        }
        if ($DryRun) {
            Write-Host "    [DRY-RUN] Target: $instance/api/v1/statuses" -ForegroundColor Gray
            Write-Host "    [DRY-RUN] Status: $fullStatus" -ForegroundColor Gray
        } else {
            $mediaIds = @()
            if ($ImagePath -and (Test-Path$ImagePath)) {
                Write-Host "    --> Uploading media attachment: $ImagePath" -ForegroundColor Gray
                $uploadUrl = "$instance/api/v2/media"
                $curlOut = & curl.exe -s -X POST$uploadUrl -H "Authorization: Bearer $token" -F "file=@$ImagePath"
                try {
                    $mediaObj =$curlOut | ConvertFrom-Json
                    if ($mediaObj.id) {
                        $mediaIds +=$mediaObj.id
                        Write-Host "    [+] Media uploaded. ID: $($mediaObj.id)" -ForegroundColor Green
                    }
                } catch {
                    Write-Warning "[-] Media upload parse error: $curlOut"
                }
            }
            $payloadObj = @{ status =$fullStatus }
            if ($mediaIds.Count -gt 0) {
                $payloadObj["media_ids"] = $mediaIds
            }
            if ($ScheduledAt) { $payloadObj["scheduled_at"] = $ScheduledAt }
            $jsonBody =$payloadObj | ConvertTo-Json -Compress
            try {
                $mastoResp = Invoke-RestMethod -Uri "$instance/api/v1/statuses" -Method Post -Headers @{ "Authorization" = "Bearer $token"; "Content-Type" = "application/json" } -Body $jsonBody
                Write-Host "    [SUCCESS 200] ActivityPub Post Live: $($mastoResp.url)" -ForegroundColor Green
            } catch {
                Write-Error "[-] Mastodon broadcast failed: $_"
            }
        }
    }
}

# 4. ATPROTO / BLUESKY DISPATCH
if ($targetList.Contains("bluesky")) {
    Write-Host "`n--> [ATPROTO] Preparing Bluesky dispatch..." -ForegroundColor Yellow
    $bskyHandle = Get-BroadcasterValue -Data $envData -Name "BSKY_HANDLE_$uAcct"
    $bskyPass = Get-BroadcasterValue -Data $envData -Name "BSKY_PASS_$uAcct"
    if (-not $bskyHandle) { $bskyHandle = "pennant.laylinedigital.com" }
    if (-not $bskyPass) {
        Write-Warning "[-] Missing BSKY_PASS_$uAcct in .env.broadcaster. Skipping Bluesky."
    } else {
        $pdsUrl = "https://bsky.social"
        $bskyText = $Message
        if ($Account.Trim().ToLower() -eq "pennant") {
            $bskyText = Add-PennantAttribution -Body $Message -Protocol "bluesky" -AccountName $Account
        }
        if ($DryRun) {
            Write-Host "    [DRY-RUN] Handle: $bskyHandle" -ForegroundColor Gray
            Write-Host "    [DRY-RUN] Record Text: $bskyText" -ForegroundColor Gray
        } else {
            try {
                $sessionBody = @{ identifier = $bskyHandle; password = $bskyPass } | ConvertTo-Json
                $session = Invoke-RestMethod -Uri "$pdsUrl/xrpc/com.atproto.server.createSession" -Method Post -ContentType "application/json" -Body $sessionBody
                $jwt = $session.accessJwt
                $did = $session.did
                Write-Host "    [+] Authenticated DID: $did" -ForegroundColor Gray
                $postObj = @{
                    "`$type"    = "app.bsky.feed.post"
                    "text"      = $bskyText
                    "createdAt" = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
                }
                if ($Url) {
                    $postObj["embed"] = @{
                        "`$type"   = "app.bsky.embed.external"
                        "external" = @{
                            "uri"         = $Url
                            "title"       = "Pennant Broadcast"
                            "description" = $Message
                        }
                    }
                }
                $recordPayload = @{
                    repo       = $did
                    collection = "app.bsky.feed.post"
                    record     = $postObj
                } | ConvertTo-Json -Depth 5
                $createResp = Invoke-RestMethod -Uri "$pdsUrl/xrpc/com.atproto.repo.createRecord" -Method Post -Headers @{ "Authorization" = "Bearer $jwt"; "Content-Type" = "application/json" } -Body $recordPayload
                Write-Host "    [SUCCESS 200] Bluesky Post Created: $($createResp.uri)" -ForegroundColor Green
            } catch {
                Write-Error "[-] ATProto broadcast failed: $_"
            }
        }
    }
}

# 5. NOSTR (NIP-01) DISPATCH
if ($targetList.Contains("nostr")) {
    Write-Host "`n--> [NOSTR] Preparing NIP-01 event broadcast..." -ForegroundColor Yellow
    $nsec = Get-BroadcasterValue -Data $envData -Name "NOSTR_NSEC_$uAcct"
    if (-not $nsec) {
        Write-Warning "[-] Missing NOSTR_NSEC_$uAcct in .env.broadcaster. Skipping Nostr."
    } else {
        $helper = Join-Path $PSScriptRoot "scripts\nostr-broadcast.mjs"
        if (-not (Test-Path -LiteralPath $helper)) {
            Write-Error "[-] Nostr helper is missing at $helper"
        } else {
            $nodeArgs = @($helper, "--message", $Message)
            if ($Url) {
                $nodeArgs += @("--url", $Url)
            }
            if ($Account.Trim().ToLower() -ne "pennant") {
                $nodeArgs += "--no-attribution"
            }
            if ($DryRun) {
                $nodeArgs += "--dry-run"
                Write-Host "    [DRY-RUN] Local NIP-01 signature only." -ForegroundColor Gray
            } else {
                Write-Host "    [+] Publishing the signed note to wss://relay.damus.io, wss://nos.lol, and wss://relay.primal.net" -ForegroundColor Green
            }
            $previousNsec = [Environment]::GetEnvironmentVariable("NOSTR_NSEC", "Process")
            try {
                [Environment]::SetEnvironmentVariable("NOSTR_NSEC", $nsec, "Process")
                & node @nodeArgs
                if ($LASTEXITCODE -ne 0) {
                    Write-Error "[-] Nostr broadcast helper failed with exit code $LASTEXITCODE"
                }
            } finally {
                if ([string]::IsNullOrEmpty($previousNsec)) {
                    [Environment]::SetEnvironmentVariable("NOSTR_NSEC", $null, "Process")
                } else {
                    [Environment]::SetEnvironmentVariable("NOSTR_NSEC", $previousNsec, "Process")
                }
            }
        }
    }
}


# 6. MATRIX CLIENT-SERVER REST DISPATCH
if ($targetList.Contains("matrix")) {
    Write-Host "`n--> [MATRIX] Preparing room event dispatch..." -ForegroundColor Yellow
    $hs = Get-BroadcasterValue -Data $envData -Name "MATRIX_HOMESERVER_$uAcct"
    if (-not $hs) { $hs = Get-BroadcasterValue -Data $envData -Name "MATRIX_HOMESERVER" }
    $room = Get-BroadcasterValue -Data $envData -Name "MATRIX_ROOM_ID_$uAcct"
    if (-not $room) { $room = Get-BroadcasterValue -Data $envData -Name "MATRIX_ROOM_ID" }
    $token = Get-BroadcasterValue -Data $envData -Name "MATRIX_TOKEN_$uAcct"
    if (-not $token) { $token = Get-BroadcasterValue -Data $envData -Name "MATRIX_TOKEN" }

    $statusMsg = $Message
    if ($Url -and (-not $statusMsg.Contains($Url))) {
        $statusMsg = "$statusMsg`n`n$Url"
    }
    if ($Account.Trim().ToLower() -eq "pennant") {
        $statusMsg = Add-PennantAttribution -Body $statusMsg -Protocol "matrix" -AccountName $Account
    }
    $formattedBody = ConvertTo-MatrixAttributionHtml -Text $statusMsg

    if ($DryRun) {
        Write-Host "    [DRY-RUN] Target Room: $room on $hs" -ForegroundColor Gray
        Write-Host "    [DRY-RUN] Message Body: $statusMsg" -ForegroundColor Gray
        Write-Host "    [DRY-RUN] format: org.matrix.custom.html" -ForegroundColor Gray
        Write-Host "    [DRY-RUN] formatted_body: $formattedBody" -ForegroundColor Gray
    } elseif (-not $hs -or -not $room -or -not $token) {
        Write-Warning "[-] Incomplete Matrix credentials in .env.broadcaster. Skipping Matrix."
    } else {
        $txId = [System.Guid]::NewGuid().ToString()
        $escapedRoom = [System.Uri]::EscapeDataString($room)
        $targetUrl = "$hs/_matrix/client/v3/rooms/$escapedRoom/send/m.room.message/$txId"
        $postJson = @{
            msgtype        = "m.text"
            body           = $statusMsg
            format         = "org.matrix.custom.html"
            formatted_body = $formattedBody
        } | ConvertTo-Json -Compress

        try {
            $resp = Invoke-RestMethod -Uri $targetUrl -Method Put -TimeoutSec 15 `
                -Headers @{ Authorization = "Bearer $token"; "Content-Type" = "application/json" } `
                -Body $postJson
            Write-Host "    [SUCCESS 200] Matrix Event Dispatched: $($resp.event_id)" -ForegroundColor Green
        } catch {
            Write-Error "[-] Matrix broadcast failed: $($_.Exception.Message)"
        }
    }
}

Write-Host "`n[OK] Broadcast dispatch routine complete.`n" -ForegroundColor Cyan

