#Requires -Version 5.0

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$installDir = $PSScriptRoot
$scriptName = Split-Path -Leaf $PSCommandPath
$workName = '.chrome-form-filler-update'
$workDir = Join-Path $installDir $workName
$releaseUrl = 'https://github.com/extstopcodepls/ChromeFormFiller/releases/latest/download/chrome-form-filler.zip'

if (Test-Path -LiteralPath (Join-Path $installDir '.git')) {
    throw 'Copy this script into the dedicated extension folder before running it.'
}
if (Test-Path -LiteralPath $workDir) {
    throw "An update is in progress or left recovery files in '$workDir'."
}
New-Item -ItemType Directory -Path $workDir | Out-Null

$cleanup = $true
try {
    $oldItems = @(Get-ChildItem -LiteralPath $installDir -Force | Where-Object {
        $_.Name -notin @($scriptName, $workName)
    })
    if ($oldItems.Count -gt 0) {
        $oldManifestPath = Join-Path $installDir 'manifest.json'
        if (!(Test-Path -LiteralPath $oldManifestPath -PathType Leaf)) {
            throw 'Use an empty folder containing only this script or an existing Chrome Form Filler installation.'
        }
        $oldManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $oldManifestPath | ConvertFrom-Json
        if ($oldManifest.name -ne 'Chrome Form Filler') {
            throw 'The target folder contains a different Chrome extension.'
        }
    }

    $zip = Join-Path $workDir 'release.zip'
    $stagingDir = Join-Path $workDir 'staging'
    $backupDir = Join-Path $workDir 'backup'
    Invoke-WebRequest -UseBasicParsing -Uri $releaseUrl -OutFile $zip -TimeoutSec 120

    if (-not ('System.IO.Compression.ZipFile' -as [type])) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
    }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $stagingDir)

    $manifestPath = Join-Path $stagingDir 'manifest.json'
    $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestPath | ConvertFrom-Json
    if ($manifest.name -ne 'Chrome Form Filler' -or $manifest.manifest_version -ne 3 -or !$manifest.version) {
        throw 'The archive does not contain a valid Chrome Form Filler manifest.'
    }

    $newItems = Get-ChildItem -LiteralPath $stagingDir -Force
    if ($newItems.Name | Where-Object { $_ -in @($scriptName, $workName, '.git') }) {
        throw 'The archive contains a reserved file or folder name.'
    }

    New-Item -ItemType Directory -Path $backupDir | Out-Null
    $installedItems = [System.Collections.Generic.List[string]]::new()
    try {
        foreach ($item in $oldItems) {
            Move-Item -LiteralPath $item.FullName -Destination $backupDir
        }
        foreach ($item in $newItems) {
            Move-Item -LiteralPath $item.FullName -Destination $installDir
            $installedItems.Add((Join-Path $installDir $item.Name))
        }
    }
    catch {
        $cleanup = $false
        try {
            foreach ($path in $installedItems) {
                Move-Item -LiteralPath $path -Destination $stagingDir
            }
            foreach ($item in (Get-ChildItem -LiteralPath $backupDir -Force)) {
                Move-Item -LiteralPath $item.FullName -Destination $installDir
            }
            $cleanup = $true
        }
        catch {
            throw "Could not restore the previous installation. Recovery files are in '$workDir'. $($_.Exception.Message)"
        }
        throw
    }
}
finally {
    if ($cleanup) {
        [System.IO.Directory]::Delete($workDir, $true)
    }
}

Write-Output "Installed Chrome Form Filler $($manifest.version). Reload the extension in chrome://extensions."
