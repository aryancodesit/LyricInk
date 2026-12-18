# Windows only: one JSON line per second = fullscreen-app flag + current media session (if any).
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class Qs { [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int s); }'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }
$mgrT  = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
$propT = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]
$mgr = Await ($mgrT::RequestAsync()) $mgrT
while ($true) {
  $o = @{ fs = $false; ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
  try {
    $st = 0; [void][Qs]::SHQueryUserNotificationState([ref]$st); $o.fs = ($st -ge 2 -and $st -le 4)
    $s = $mgr.GetCurrentSession()
    if ($s) {
      $p = Await ($s.TryGetMediaPropertiesAsync()) $propT
      $tl = $s.GetTimelineProperties()
      $playing = ($s.GetPlaybackInfo().PlaybackStatus -eq 'Playing')
      $now = [DateTimeOffset]::UtcNow
      $pos = $tl.Position.TotalSeconds
      if ($playing) { $pos += ($now - $tl.LastUpdatedTime).TotalSeconds }
      $o.artist = $p.Artist; $o.title = $p.Title; $o.album = $p.AlbumTitle
      $o.duration = $tl.EndTime.TotalSeconds; $o.position = $pos; $o.playing = $playing
      $o.ts = $now.ToUnixTimeMilliseconds()
    }
  } catch {}
  $o | ConvertTo-Json -Compress | Write-Output
  Start-Sleep -Milliseconds 1000
}
