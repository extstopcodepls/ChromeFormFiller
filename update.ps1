#Requires -Version 5.0

$ErrorActionPreference = 'Stop'

$git = (Get-Command git -CommandType Application -TotalCount 1).Source
$pnpm = (Get-Command pnpm -CommandType Application -TotalCount 1).Source

Push-Location -LiteralPath $PSScriptRoot
try {
    & $git pull --ff-only
    if ($LASTEXITCODE -ne 0) {
        throw "git pull failed (exit code $LASTEXITCODE)."
    }

    & $pnpm install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) {
        throw "pnpm install failed (exit code $LASTEXITCODE)."
    }

    & $pnpm build
    if ($LASTEXITCODE -ne 0) {
        throw "pnpm build failed (exit code $LASTEXITCODE)."
    }
}
finally {
    Pop-Location
}
