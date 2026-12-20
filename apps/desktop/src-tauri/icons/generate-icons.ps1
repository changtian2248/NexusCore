# NexusCore desktop icon generator (Windows PowerShell 5.1 / System.Drawing).
# Generates:
#   icon.ico    : multi-size ICO (16/32/48/256, PNG-compressed entries)
#   icon.png    : 128x128
#   32x32.png   : 32x32
#   128x128.png : 128x128
# Design: dark background (#0B0F14) + sky-blue hexagon outline + white letter "N".
# Kept ASCII-only so Windows PowerShell 5.1 parses it regardless of file encoding.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$outDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function New-IconPng {
    param([int]$Size)

    $bmp = [System.Drawing.Bitmap]::new($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::FromArgb(255, 11, 15, 20))

    $s = [double]$Size
    $cx = $s / 2.0
    $cy = $s / 2.0

    # Hexagon outline (flat-top), matching the "N / hexagon" brand motif.
    $accent = [System.Drawing.Color]::FromArgb(255, 56, 189, 248)
    $penW = [single][Math]::Max(1.5, $s * 0.055)
    $pen = [System.Drawing.Pen]::new($accent, $penW)
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $r = $s * 0.44
    $pts = @()
    for ($i = 0; $i -lt 6; $i++) {
        $ang = [Math]::PI / 180.0 * (60.0 * $i)
        $x = [single]($cx + $r * [Math]::Cos($ang))
        $y = [single]($cy + $r * [Math]::Sin($ang))
        $pts += [System.Drawing.PointF]::new($x, $y)
    }
    $g.DrawPolygon($pen, [System.Drawing.PointF[]]$pts)

    # Letter "N" drawn with three strokes (font independent).
    $white = [System.Drawing.Color]::FromArgb(255, 248, 250, 252)
    $nW = [single][Math]::Max(2.0, $s * 0.115)
    $nPen = [System.Drawing.Pen]::new($white, $nW)
    $nPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $nPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $nPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $lx = [single]($cx - $s * 0.20)
    $rx = [single]($cx + $s * 0.20)
    $ty = [single]($cy - $s * 0.27)
    $by = [single]($cy + $s * 0.27)
    $g.DrawLine($nPen, $lx, $ty, $lx, $by)
    $g.DrawLine($nPen, $lx, $ty, $rx, $by)
    $g.DrawLine($nPen, $rx, $ty, $rx, $by)

    $ms = [System.IO.MemoryStream]::new()
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes = $ms.ToArray()

    $ms.Dispose()
    $nPen.Dispose()
    $pen.Dispose()
    $g.Dispose()
    $bmp.Dispose()
    return ,$bytes
}

function Write-PngFile {
    param([string]$Name, [int]$Size)
    $bytes = New-IconPng -Size $Size
    [System.IO.File]::WriteAllBytes((Join-Path $outDir $Name), $bytes)
    Write-Output ("wrote {0} ({1} bytes, {2}x{2})" -f $Name, $bytes.Length, $Size)
}

Write-PngFile 'icon.png' 128
Write-PngFile '32x32.png' 32
Write-PngFile '128x128.png' 128

# Multi-size icon.ico: 16 / 32 / 48 / 256, each entry is a PNG blob (Vista+ format).
$sizes = @(16, 32, 48, 256)
$images = @()
foreach ($sz in $sizes) {
    $bytes = New-IconPng -Size $sz
    $images += ,@($sz, $bytes)
}

$icoPath = Join-Path $outDir 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
$bw = [System.IO.BinaryWriter]::new($fs)
$bw.Write([UInt16]0)                      # reserved
$bw.Write([UInt16]1)                      # type: 1 = ICO
$bw.Write([UInt16]$sizes.Count)           # image count

$offset = 6 + 16 * $sizes.Count
foreach ($img in $images) {
    $sz = [int]$img[0]
    $bytes = [byte[]]$img[1]
    $dim = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
    $bw.Write($dim)                       # width (0 means 256)
    $bw.Write($dim)                       # height
    $bw.Write([byte]0)                    # palette count
    $bw.Write([byte]0)                    # reserved
    $bw.Write([UInt16]1)                  # color planes
    $bw.Write([UInt16]32)                 # bits per pixel
    $bw.Write([UInt32]$bytes.Length)      # payload size
    $bw.Write([UInt32]$offset)            # payload offset
    $offset += $bytes.Length
}
foreach ($img in $images) {
    $bw.Write([byte[]]$img[1])
}
$bw.Flush()
$bw.Dispose()
$fs.Dispose()
Write-Output ("wrote icon.ico ({0} bytes, entries: {1})" -f (Get-Item $icoPath).Length, ($sizes -join '/'))
