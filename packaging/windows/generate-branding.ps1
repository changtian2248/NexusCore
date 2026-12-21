# NexusCore Windows installer branding generator (ASCII source; Chinese strings via Unicode code points).
# Generates: packaging/windows/assets/{welcome.bmp,header.bmp,installer.ico} and PNG previews in .dispatch/verify/installer-preview/.
# Requires Windows PowerShell 5.1 + System.Drawing. Output: 24-bit BMP for NSIS MUI2 (welcome 164x314, header 150x57).
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function U([int[]]$codes) { -join ($codes | ForEach-Object { [char]$_ }) }
$DOT = [string][char]0x00B7
$T_SUBTITLE = U 0x67A2,0x6838,0x5DE5,0x4F5C,0x53F0                       # product subtitle (unicode code points)
$T_INSTALLER = U 0x5B89,0x88C5,0x7A0B,0x5E8F                            # installer
$T_TAGLINE = U 0x672C,0x5730,0x4F18,0x5148,0x00B7,0x591A,0x0020,0x48,0x61,0x72,0x6E,0x65,0x73,0x73,0x0020,0x534F,0x4F5C
$T_VERSION = U 0x7248,0x672C                                        # version

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$assets = Join-Path $scriptDir 'assets'
$preview = Join-Path (Split-Path -Parent (Split-Path -Parent $scriptDir)) '.dispatch\verify\installer-preview'
New-Item -ItemType Directory -Force -Path $assets | Out-Null
New-Item -ItemType Directory -Force -Path $preview | Out-Null

function New-Canvas([int]$w, [int]$h) {
  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  return @{ bmp = $bmp; g = $g; w = $w; h = $h }
}

function Fill-Gradient($c, [string]$hex1, [string]$hex2, [float]$angle) {
  $rect = New-Object System.Drawing.Rectangle(0, 0, $c.w, $c.h)
  $b = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.ColorTranslator]::FromHtml($hex1), [System.Drawing.ColorTranslator]::FromHtml($hex2), $angle)
  $c.g.FillRectangle($b, $rect)
  $b.Dispose()
}

function Draw-HexLogo($c, [float]$cx, [float]$cy, [float]$r, [float]$penW, [float]$fontSize) {
  $pts = @()
  for ($i = 0; $i -lt 6; $i++) {
    $ang = (-90 + 60 * $i) * [Math]::PI / 180.0
    $pts += New-Object System.Drawing.PointF([float]($cx + $r * [Math]::Cos($ang)), [float]($cy + $r * [Math]::Sin($ang)))
  }
  $pen = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml('#3BA8FF'), $penW)
  $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $c.g.DrawPolygon($pen, $pts)
  $pen.Dispose()
  if ($fontSize -gt 0) {
    $f = New-Object System.Drawing.Font('Segoe UI', $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $b = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $rect = New-Object System.Drawing.RectangleF([float]($cx - $r), [float]($cy - $r), [float](2 * $r), [float](2 * $r))
    $c.g.DrawString('N', $f, $b, $rect, $sf)
    $b.Dispose(); $sf.Dispose(); $f.Dispose()
  }
}

function Draw-Text($c, [string]$text, [string]$fontName, [float]$size, [string]$hex, [float]$x, [float]$y, [float]$w, [string]$align = 'center') {
  $f = New-Object System.Drawing.Font($fontName, $size, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  $b = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($hex))
  $sf = New-Object System.Drawing.StringFormat
  if ($align -eq 'center') { $sf.Alignment = [System.Drawing.StringAlignment]::Center }
  elseif ($align -eq 'left') { $sf.Alignment = [System.Drawing.StringAlignment]::Near }
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $rect = New-Object System.Drawing.RectangleF([float]$x, [float]$y, [float]$w, [float]40)
  $c.g.DrawString($text, $f, $b, $rect, $sf)
  $sf.Dispose(); $b.Dispose(); $f.Dispose()
}

function Save-Asset($c, [string]$name) {
  $bmpPath = Join-Path $assets ($name + '.bmp')
  $pngPath = Join-Path $preview ($name + '.png')
  $c.bmp.Save($bmpPath, [System.Drawing.Imaging.ImageFormat]::Bmp)
  $c.bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $c.g.Dispose(); $c.bmp.Dispose()
}

# ---- welcome / finish sidebar: 164 x 314 ----
$w = New-Canvas 164 314
Fill-Gradient $w '#0B0F14' '#101B2D' 90
# subtle glow
$glow = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(40, 59, 168, 255))
$w.g.FillEllipse($glow, 22, 38, 120, 120)
$glow.Dispose()
Draw-HexLogo $w 82 98 34 4.0 30
Draw-Text $w 'NexusCore' 'Segoe UI' 20 '#FFFFFF' 0 148 164
Draw-Text $w $T_SUBTITLE 'Microsoft YaHei' 12.5 '#A9CCFF' 0 178 164
$line = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml('#2B3D57'), 1)
$w.g.DrawLine($line, 42, 210, 122, 210)
$line.Dispose()
Draw-Text $w ($T_VERSION + ' 0.1.0') 'Microsoft YaHei' 9 '#8FA7C7' 0 218 164
Draw-Text $w $T_TAGLINE 'Microsoft YaHei' 8 '#7C92B0' 0 268 164
Draw-Text $w ('MIT + NO ANTHROPIC ' + $DOT + ' No Claude') 'Segoe UI' 8 '#5E7593' 0 288 164
Save-Asset $w 'welcome'

# ---- inner-page header: 150 x 57 (left aligned) ----
$h = New-Canvas 150 57
Fill-Gradient $h '#0E1624' '#13233A' 0
Draw-HexLogo $h 26 28 12.5 2.2 12
Draw-Text $h 'NexusCore' 'Segoe UI' 13 '#FFFFFF' 44 10 104 'left'
Draw-Text $h ($T_SUBTITLE + ' ' + $DOT + ' Setup') 'Microsoft YaHei' 8.2 '#9DC6FF' 45 28 103 'left'
Save-Asset $h 'header'

# ---- uninstaller sidebar: 164 x 314 (reuse welcome visual) ----
$u = New-Canvas 164 314
Fill-Gradient $u '#0B0F14' '#101B2D' 90
$glow2 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(40, 59, 168, 255))
$u.g.FillEllipse($glow2, 22, 38, 120, 120)
$glow2.Dispose()
Draw-HexLogo $u 82 98 34 4.0 30
Draw-Text $u 'NexusCore' 'Segoe UI' 20 '#FFFFFF' 0 148 164
Draw-Text $u $T_SUBTITLE 'Microsoft YaHei' 12.5 '#A9CCFF' 0 178 164
Draw-Text $u $T_TAGLINE 'Microsoft YaHei' 8 '#7C92B0' 0 268 164
Save-Asset $u 'unwelcome'

# ---- installer icon (copy Tauri icon) ----
$iconSrc = Join-Path (Split-Path -Parent (Split-Path -Parent $scriptDir)) 'apps\desktop\src-tauri\icons\icon.ico'
Copy-Item $iconSrc (Join-Path $assets 'installer.ico') -Force

Get-ChildItem $assets | ForEach-Object { $_.Name + ' ' + $_.Length }
