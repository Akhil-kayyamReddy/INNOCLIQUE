# Local preview only. Read plain UTF-8 text or raw 16 kHz mono PCM on stdin.
param([ValidateSet('speak','listen')][string]$Mode)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$inputStream = [Console]::OpenStandardInput()
$buffer = [IO.MemoryStream]::new()
$format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, 16, 1)
try {
    if ($Mode -eq 'speak') {
        $reader = [IO.StreamReader]::new($inputStream, [Text.Encoding]::UTF8)
        $voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
        $voice.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Female)
        $voice.SetOutputToWaveStream($buffer)
        $voice.Speak($reader.ReadToEnd())
        $voice.SetOutputToNull()
        $buffer.WriteTo([Console]::OpenStandardOutput())
    } else {
        $inputStream.CopyTo($buffer)
        $buffer.Position = 0
        $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new([Globalization.CultureInfo]::GetCultureInfo('en-US'))
        $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
        $engine.SetInputToAudioStream($buffer, $format)
        $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(8)
        $lines = [Collections.Generic.List[string]]::new()
        while ($null -ne ($phrase = $engine.Recognize())) {
            if ($phrase.Confidence -ge 0.18) { $lines.Add($phrase.Text) }
        }
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        [Console]::Write(($lines -join ' '))
    }
} finally {
    if ($voice) { $voice.Dispose() }
    if ($engine) { $engine.Dispose() }
    $buffer.Dispose()
}
