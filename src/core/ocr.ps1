param([string]$Image, [string]$Out)
# WinRT OCR wrapper (ASCII only - Windows PowerShell 5.1 reads no-BOM files as ANSI).
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1') })[0]
  function Await($t, $rt) { $at = $asTaskGeneric.MakeGenericMethod($rt); $nt = $at.Invoke($null, @($t)); $nt.Wait(-1) | Out-Null; $nt.Result }
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if (-not $engine) { throw 'OCR engine unavailable: zh language pack missing' }
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Image)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()
  foreach ($line in $result.Lines) {
    $words = @()
    foreach ($w in $line.Words) {
      $words += @{ t = $w.Text; x = [math]::Round($w.BoundingRect.X); y = [math]::Round($w.BoundingRect.Y); w = [math]::Round($w.BoundingRect.Width); h = [math]::Round($w.BoundingRect.Height) }
    }
    if ($words.Count -gt 0) { $lines += @{ text = $line.Text; y = $words[0].y; words = $words } }
  }
  $json = ConvertTo-Json @{ ok = $true; lang = $engine.RecognizerLanguage.LanguageTag; lines = $lines } -Depth 5 -Compress
  $sw = New-Object System.IO.StreamWriter($Out, $false, (New-Object System.Text.UTF8Encoding($false)))
  $sw.Write($json)
  $sw.Close()
  exit 0
} catch {
  $msg = ($_.Exception.Message -replace '"', "'") -replace "[\r\n]+", ' '
  $json = ConvertTo-Json @{ ok = $false; err = $msg } -Depth 3 -Compress
  $sw = New-Object System.IO.StreamWriter($Out, $false, (New-Object System.Text.UTF8Encoding($false)))
  $sw.Write($json)
  $sw.Close()
  exit 1
}
