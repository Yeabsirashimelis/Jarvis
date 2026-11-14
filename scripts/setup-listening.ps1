<#
.SYNOPSIS
  Downloads the voice activity detection and wake word models used by the core.

.EXAMPLE
  ./scripts/setup-listening.ps1
#>
param(
    [string]$Destination = (Join-Path $PSScriptRoot "..\models")
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
New-Item -ItemType Directory -Force $Destination | Out-Null

$oww = "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1"
$models = [ordered]@{
    "silero_vad.onnx"       = "https://raw.githubusercontent.com/snakers4/silero-vad/v6.2.3/src/silero_vad/data/silero_vad.onnx"
    "melspectrogram.onnx"   = "$oww/melspectrogram.onnx"
    "embedding_model.onnx"  = "$oww/embedding_model.onnx"
    "hey_jarvis_v0.1.onnx"  = "$oww/hey_jarvis_v0.1.onnx"
}

foreach ($name in $models.Keys) {
    $target = Join-Path $Destination $name
    if (Test-Path $target) { continue }
    Write-Host "Downloading $name..."
    Invoke-WebRequest $models[$name] -OutFile $target
}
Write-Host "Models are in $Destination"
