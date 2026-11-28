$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$storageFile = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$transcodeResult = [Windows.Media.Transcoding.PrepareTranscodeResult,Windows.Media.Transcoding,ContentType=WindowsRuntime]
$mediaTranscoder = [Windows.Media.Transcoding.MediaTranscoder,Windows.Media.Transcoding,ContentType=WindowsRuntime]
$encodingProfile = [Windows.Media.MediaProperties.MediaEncodingProfile,Windows.Media.MediaProperties,ContentType=WindowsRuntime]
$quality = [Windows.Media.MediaProperties.AudioEncodingQuality,Windows.Media.MediaProperties,ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$resultTask = $asTask | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$progressTask = $asTask | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncActionWithProgress`1' } | Select-Object -First 1

function Receive-Result($operation, $type) {
  $task = $resultTask.MakeGenericMethod($type).Invoke($null, @($operation))
  $task.Wait()
  $task.Result
}

$inputFile = Receive-Result ($storageFile::GetFileFromPathAsync($env:DDAY_AUDIO_INSPECTION_INPUT)) $storageFile
$outputFile = Receive-Result ($storageFile::GetFileFromPathAsync($env:DDAY_AUDIO_INSPECTION_OUTPUT)) $storageFile
$transcoder = [Activator]::CreateInstance($mediaTranscoder)
$profile = $encodingProfile::CreateWav($quality::Low)
$profile.Audio.SampleRate = 16000
$profile.Audio.ChannelCount = 1
$profile.Audio.BitsPerSample = 16
$profile.Audio.Bitrate = 256000

$prepared = Receive-Result ($transcoder.PrepareFileTranscodeAsync($inputFile, $outputFile, $profile)) $transcodeResult
if (!$prepared.CanTranscode) { throw 'Le MP3 ne peut pas être décodé.' }
$task = $progressTask.MakeGenericMethod([double]).Invoke($null, @($prepared.TranscodeAsync()))
$task.Wait()
