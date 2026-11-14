<#
.SYNOPSIS
  Downloads the Piper text-to-speech engine and a voice for the core.

.EXAMPLE
  ./scripts/setup-piper.ps1
  ./scripts/setup-piper.ps1 -Destination D:\jarvis-assets -Voice en_GB-northern_english_male-medium
#>
param(
    [string]$Destination = (Join-Path $PSScriptRoot ".."),
    [string]$Voice = "en_GB-alan-medium"
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$release = "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip"
$binDir = Join-Path $Destination "bin"
$modelDir = Join-Path $Destination "models"
New-Item -ItemType Directory -Force $binDir, $modelDir | Out-Null

$piperExe = Join-Path $binDir "piper\piper.exe"
if (-not (Test-Path $piperExe)) {
    Write-Host "Downloading Piper..."
    $zip = Join-Path $binDir "piper.zip"
    Invoke-WebRequest $release -OutFile $zip
    Expand-Archive $zip -DestinationPath $binDir -Force
    Remove-Item $zip
}

# Voice names look like <lang>_<REGION>-<name>-<quality>.
$parts = $Voice -split "-"
if ($parts.Count -lt 3) { throw "Voice '$Voice' should look like en_GB-alan-medium" }
$locale = $parts[0]
$lang = ($locale -split "_")[0]
$quality = $parts[-1]
$name = ($parts[1..($parts.Count - 2)]) -join "-"
$base = "https://huggingface.co/rhasspy/piper-voices/resolve/main/$lang/$locale/$name/$quality/$Voice"

foreach ($ext in ".onnx", ".onnx.json") {
    $target = Join-Path $modelDir "$Voice$ext"
    if (-not (Test-Path $target)) {
        Write-Host "Downloading $Voice$ext..."
        Invoke-WebRequest "$base$ext" -OutFile $target
    }
}

$voicePath = Join-Path $modelDir "$Voice.onnx"
Write-Host ""
Write-Host "Done. If you used a custom destination, set:"
Write-Host "  `$env:JARVIS_PIPER_BIN   = `"$piperExe`""
Write-Host "  `$env:JARVIS_PIPER_VOICE = `"$voicePath`""
