param(
  [ValidateSet("list", "calibrate", "track")]
  [string]$Mode = "track",
  [string]$BaseUrl = "http://localhost:3000",
  [string]$Backend = "dshow",
  [int]$Camera = 0
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

if (!(Test-Path ".\vision\.venv\Scripts\python.exe")) {
  python -m venv .\vision\.venv
}

& .\vision\.venv\Scripts\python.exe -m pip install -r .\vision\requirements.txt

if ($Mode -eq "list") {
  & .\vision\.venv\Scripts\python.exe .\vision\vision_service.py --list-cameras --backend $Backend
  exit 0
}

if ($Mode -eq "calibrate") {
  & .\vision\.venv\Scripts\python.exe .\vision\vision_calibrate.py --backend $Backend --camera $Camera --prompt-camera --output .\vision\config\calibration.json
  exit 0
}

& .\vision\.venv\Scripts\python.exe .\vision\vision_service.py --base-url $BaseUrl --backend $Backend --camera $Camera --prompt-camera --show
