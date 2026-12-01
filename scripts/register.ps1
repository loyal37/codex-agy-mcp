[CmdletBinding()]
param(
    [ValidatePattern('^[A-Za-z0-9_-]+$')]
    [string]$Name = 'codex-agy'
)

$ErrorActionPreference = 'Stop'
$bridgeRoot = Split-Path -Parent $PSScriptRoot
$bridgeEntry = Join-Path $bridgeRoot 'src\server.mjs'
$bridgeCodex = (Get-Command codex.exe -CommandType Application | Select-Object -First 1).Source
$bridgeNode = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$bridgeExisting = & $bridgeCodex mcp get $Name --json 2>$null
if ($LASTEXITCODE -eq 0) {
    $bridgeConfig = ($bridgeExisting | Out-String) | ConvertFrom-Json
    if ($bridgeConfig.transport.command -eq $bridgeNode -and
        @($bridgeConfig.transport.args).Count -eq 1 -and
        $bridgeConfig.transport.args[0] -eq $bridgeEntry) {
        Write-Output "Codex MCP server '$Name' is already registered."
        return
    }
    throw "Codex already uses '$Name' for a different MCP command. Pick another name with -Name."
}

if (-not (Test-Path -LiteralPath (Join-Path $bridgeRoot 'node_modules\@modelcontextprotocol\server'))) {
    Push-Location -LiteralPath $bridgeRoot
    try {
        & npm.cmd ci --ignore-scripts
        if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
    } finally {
        Pop-Location
    }
}

$bridgeArgs = @('mcp', 'add', $Name)
$bridgeAgy = $env:AGY_MCP_BIN
if (-not $bridgeAgy -and $env:LOCALAPPDATA) {
    $bridgeAgy = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
}
if ($bridgeAgy -and (Test-Path -LiteralPath $bridgeAgy -PathType Leaf)) {
    $bridgeArgs += @('--env', "AGY_MCP_BIN=$bridgeAgy")
}
$bridgeGit = $env:AGY_MCP_GIT_BIN
if (-not $bridgeGit) {
    $bridgeGit = (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
if ($bridgeGit -and (Test-Path -LiteralPath $bridgeGit -PathType Leaf)) {
    $bridgeArgs += @('--env', "AGY_MCP_GIT_BIN=$bridgeGit")
}
$bridgeArgs += @('--', $bridgeNode, $bridgeEntry)
& $bridgeCodex @bridgeArgs
if ($LASTEXITCODE -ne 0) { throw "Could not register Codex MCP server '$Name'." }
