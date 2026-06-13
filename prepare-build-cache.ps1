# prepare-build-cache.ps1
# 解决 electron-builder 打包时 winCodeSign 解压报「无法创建符号链接」的问题。
# 根因：winCodeSign 包内含 macOS 的 .dylib 符号链接，非管理员/未开开发者模式的
# Windows 账户无权创建。但 Windows 打包只需其中的 rcedit/signtool，与符号链接无关。
# 办法：用 7za 的 -snl-（跳过符号链接）预解压到 electron-builder 期望的缓存目录，
# 让它检测到缓存已存在而跳过自己那步会失败的解压。
#
# 打包前运行一次即可（缓存常驻，除非清过缓存或换 electron-builder 版本）。

$ErrorActionPreference = 'Stop'
$ver = '2.6.0'
$cache = Join-Path $env:LOCALAPPDATA "electron-builder\Cache\winCodeSign"
$dest = Join-Path $cache "winCodeSign-$ver"
$sevenZip = Join-Path $PSScriptRoot "node_modules\7zip-bin\win\x64\7za.exe"
$mirror = "https://npmmirror.com/mirrors/electron-builder-binaries/winCodeSign-$ver/winCodeSign-$ver.7z"

if (Test-Path (Join-Path $dest "rcedit-x64.exe")) {
  Write-Host "winCodeSign 缓存已就绪：$dest" -ForegroundColor Green
  exit 0
}
if (-not (Test-Path $sevenZip)) {
  Write-Host "找不到 7za：$sevenZip（先 npm install）" -ForegroundColor Red; exit 1
}

New-Item -ItemType Directory -Force -Path $cache | Out-Null
$tmp = Join-Path $cache "wcs-download.7z"
Write-Host "下载 winCodeSign-$ver ..." -ForegroundColor Cyan
Invoke-WebRequest -Uri $mirror -OutFile $tmp

Write-Host "解压（跳过符号链接）到 $dest ..." -ForegroundColor Cyan
& $sevenZip x -y -snl- $tmp "-o$dest" | Out-Null
Remove-Item $tmp -Force

if (Test-Path (Join-Path $dest "rcedit-x64.exe")) {
  Write-Host "✅ winCodeSign 缓存就绪，可以 npm run dist 了" -ForegroundColor Green
} else {
  Write-Host "❌ 解压后未见 rcedit-x64.exe，请检查" -ForegroundColor Red; exit 1
}
