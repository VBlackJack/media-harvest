# Copyright 2026 Julien Bombled
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Usage:
#   .\install_companion.ps1                        Firefox only
#   .\install_companion.ps1 -ExtensionId <id>      Firefox and Chromium (Chrome, Edge)
# <id> is the 32-character Chromium extension id (letters a-p).
param(
  [Parameter(Mandatory = $false)]
  [ValidatePattern('^[a-p]{32}$')]
  [string]$ExtensionId
)

$ErrorActionPreference = 'Stop'

$HostName = 'com.mediaharvest.companion'
$FirefoxExtensionId = 'media-harvest@julienbombled.dev'
$ScriptDir = $PSScriptRoot
$BatchPath = Join-Path $ScriptDir 'media_harvest_host.bat'
$HostScriptPath = Join-Path $ScriptDir 'media_harvest_host.py'
if (-not (Test-Path -LiteralPath $BatchPath)) {
  throw "Missing host launcher: $BatchPath"
}
if (-not (Test-Path -LiteralPath $HostScriptPath)) {
  throw "Missing host script: $HostScriptPath"
}

$AppDataDir = Join-Path $env:LOCALAPPDATA 'MediaHarvest'
New-Item -ItemType Directory -Path $AppDataDir -Force | Out-Null

$ManifestPath = Join-Path $AppDataDir "$HostName.json"
$HasChromiumId = -not [string]::IsNullOrEmpty($ExtensionId)
if ($HasChromiumId) {
  $ManifestObj = [ordered]@{
    name = $HostName
    description = 'Media Harvest Native Messaging companion for yt-dlp and ffmpeg'
    path = $BatchPath
    type = 'stdio'
    allowed_origins = @(
      "chrome-extension://$ExtensionId/"
    )
  }
  $ManifestJson = $ManifestObj | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($ManifestPath, $ManifestJson, [System.Text.UTF8Encoding]::new($false))
}

$FirefoxManifestPath = Join-Path $AppDataDir "$HostName.firefox.json"
$FirefoxManifestObj = [ordered]@{
  name = $HostName
  description = 'Media Harvest Native Messaging companion for yt-dlp and ffmpeg'
  path = $BatchPath
  type = 'stdio'
  allowed_extensions = @(
    $FirefoxExtensionId
  )
}
$FirefoxManifestJson = $FirefoxManifestObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($FirefoxManifestPath, $FirefoxManifestJson, [System.Text.UTF8Encoding]::new($false))

$RegistryPaths = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)
if ($HasChromiumId) {
  foreach ($RegPath in $RegistryPaths) {
    New-Item -Path $RegPath -Force | Out-Null
    Set-ItemProperty -Path $RegPath -Name '(Default)' -Value $ManifestPath
  }
}
$FirefoxRegPath = "HKCU:\Software\Mozilla\NativeMessagingHosts\$HostName"
New-Item -Path $FirefoxRegPath -Force | Out-Null
Set-ItemProperty -Path $FirefoxRegPath -Name '(Default)' -Value $FirefoxManifestPath

$HasPython = $false
try {
  & python --version *> $null
  if ($LASTEXITCODE -eq 0) { $HasPython = $true }
} catch { }
if (-not $HasPython) {
  try {
    & py -3 --version *> $null
    if ($LASTEXITCODE -eq 0) { $HasPython = $true }
  } catch { }
}
$HasYtDlp = [bool](Get-Command yt-dlp -ErrorAction SilentlyContinue)
$HasFfmpeg = [bool](Get-Command ffmpeg -ErrorAction SilentlyContinue)

if ($HasChromiumId) {
  Write-Host "Registered Native Messaging host manifests at $ManifestPath and $FirefoxManifestPath"
} else {
  Write-Host "Registered the Firefox Native Messaging host manifest at $FirefoxManifestPath"
  Write-Host "Chromium registration skipped: pass -ExtensionId <32-char-id> to register Chrome and Edge."
}
Write-Host "Checks -> Python: $HasPython | yt-dlp: $HasYtDlp | ffmpeg: $HasFfmpeg"
