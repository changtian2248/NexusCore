# Rebuild the multi-resolution desktop and installer icons from the extracted master.
# The optional source is the original 1080p launch film. Requires Node and FFmpeg.
param([string]$Video)
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '..\..\..\..\scripts\package\brand-assets.mjs'
if ($Video) { node $script $Video } else { node $script }
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
