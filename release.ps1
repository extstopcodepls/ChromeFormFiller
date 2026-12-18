#Requires -Version 5.0

param(
    [ValidatePattern('\Av?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\z')]
    [string] $Version
)

$ErrorActionPreference = 'Stop'
$git = (Get-Command git -CommandType Application -TotalCount 1).Source

Push-Location -LiteralPath $PSScriptRoot
try {
    $commit = & $git rev-parse --verify HEAD
    if ($LASTEXITCODE -ne 0) {
        throw 'Could not resolve HEAD.'
    }

    & $git cat-file -e "${commit}:.github/workflows/release.yml"
    if ($LASTEXITCODE -ne 0) {
        throw 'Commit .github/workflows/release.yml before tagging a release.'
    }

    $remoteRefs = & $git ls-remote --refs --tags origin 'refs/tags/v*'
    if ($LASTEXITCODE -ne 0) {
        throw 'Could not read release tags from origin.'
    }
    $remoteTags = $remoteRefs | ForEach-Object { ($_ -split '\t', 2)[1] }

    if ($Version) {
        $nextVersion = [version] ($Version -replace '^v')
    }
    else {
        $latestVersion = $remoteTags | ForEach-Object {
            if ($_ -cmatch '^refs/tags/v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$') {
                [version] $Matches[1]
            }
        } | Sort-Object -Descending | Select-Object -First 1

        if ($null -eq $latestVersion) {
            $packageJson = & $git show "${commit}:package.json"
            if ($LASTEXITCODE -ne 0) {
                throw 'Could not read package.json from the release commit.'
            }
            $latestVersion = [version] ($packageJson | ConvertFrom-Json).version
        }

        $nextVersion = [version]::new($latestVersion.Major, ($latestVersion.Minor + 1), 0)
    }

    $tag = "v$nextVersion"
    $tagRef = "refs/tags/$tag"
    if ($tagRef -cin $remoteTags) {
        throw "Tag $tag already exists on origin. Choose a new version."
    }

    $manifestPaths = @('manifest.json', 'public/manifest.json')
    $localTag = & $git tag --list "$tag"
    if ($LASTEXITCODE -ne 0) {
        throw 'Could not list local tags.'
    }
    if ($localTag) {
        $tagCommit = & $git rev-parse --verify "${tagRef}^{commit}"
        if ($LASTEXITCODE -ne 0 -or $tagCommit -ne $commit) {
            throw "Local tag $tag points to a different commit. Choose a new version."
        }
        foreach ($path in $manifestPaths) {
            $manifestJson = & $git show "${tagCommit}:$path"
            if ($LASTEXITCODE -ne 0 -or ($manifestJson | ConvertFrom-Json).version -cne "$nextVersion") {
                throw "Local tag $tag does not contain version $nextVersion in $path. Choose a new version."
            }
        }
    }
    else {
        $manifestChanges = foreach ($path in $manifestPaths) {
            $status = & $git status --porcelain -- "$path"
            if ($LASTEXITCODE -ne 0 -or $status) {
                throw "Commit or discard local changes to $path before releasing."
            }

            $fullPath = Join-Path $PSScriptRoot $path
            $original = [System.IO.File]::ReadAllText($fullPath)
            $versionPattern = '(?m)^([ \t]*"version"[ \t]*:[ \t]*)"[^"\r\n]*"'
            if ([regex]::Matches($original, $versionPattern).Count -ne 1) {
                throw "Could not identify the version in $path."
            }

            $updated = $original -creplace $versionPattern, ('${1}"' + $nextVersion + '"')
            if ($updated -cne $original) {
                [pscustomobject] @{ Path = $fullPath; Original = $original; Updated = $updated }
            }
        }

        if ($manifestChanges) {
            try {
                foreach ($change in $manifestChanges) {
                    [System.IO.File]::WriteAllText($change.Path, $change.Updated)
                }

                & $git commit --only -m "Bump extension version to $nextVersion" -- @manifestPaths
                if ($LASTEXITCODE -ne 0) {
                    throw 'Could not commit the manifest version updates.'
                }
            }
            catch {
                foreach ($change in $manifestChanges) {
                    if ([System.IO.File]::ReadAllText($change.Path) -ceq $change.Updated) {
                        [System.IO.File]::WriteAllText($change.Path, $change.Original)
                    }
                }
                throw
            }

            $commit = & $git rev-parse --verify HEAD
            if ($LASTEXITCODE -ne 0) {
                throw 'Could not resolve the manifest version commit.'
            }
        }

        & $git tag "$tag" "$commit"
        if ($LASTEXITCODE -ne 0) {
            throw "Could not create tag $tag."
        }
    }

    & $git push --no-follow-tags origin "${tagRef}:${tagRef}"
    if ($LASTEXITCODE -ne 0) {
        throw "Could not push $tag. To retry from the same commit, use -Version $nextVersion."
    }

    Write-Output "Pushed $tag to origin. GitHub Actions will build the release."
}
finally {
    Pop-Location
}
