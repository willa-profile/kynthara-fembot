#requires -Version 5.1
<#
.SYNOPSIS
Reproducible Windows benchmark for FemBot + local Ollama. Nothing runs unless
you execute this file manually. No telemetry, no cloud API, no secrets.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts/benchmark-windows.ps1 -Model qwen3.5:2b -Context 4096 -Runs 3

.NOTES
Requires a local Ollama instance (default http://127.0.0.1:11434).
Writes a JSON report with measured values only; unavailable metrics stay $null.
#>
[CmdletBinding()]
param(
  [string]$Model = 'qwen3.5:2b',
  [int]$Context = 4096,
  [ValidateRange(1, 20)][int]$Runs = 3,
  [string]$BaseUrl = 'http://127.0.0.1:11434',
  [string]$OutputPath = (Join-Path (Get-Location) 'benchmark-windows-report.json'),
  [string]$Prompt = 'фем, объясни подробно и без выдумок, почему длинный контекст замедляет модель на CPU. Ответь естественно.',
  [int]$LongContextChars = 16000
)

$ErrorActionPreference = 'Stop'

if (-not ('FembotSampler' -as [type])) {
  Add-Type @'
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Threading;

public static class FembotSampler
{
    private static readonly ConcurrentQueue<string> Samples = new ConcurrentQueue<string>();
    private static Timer Timer;

    public static void Start(int intervalMs)
    {
        Stop();
        Samples.Clear();
        Timer = new Timer(Sample, null, 0, Math.Max(100, intervalMs));
    }

    private static void Sample(object state)
    {
        var ollama = Process.GetProcessesByName("ollama");
        // All node processes are included: run the benchmark on an idle machine.
        var node = Process.GetProcessesByName("node");
        long ollamaBytes = ollama.Sum(p => { try { return p.WorkingSet64; } catch { return 0L; } });
        long nodeBytes = node.Sum(p => { try { return p.WorkingSet64; } catch { return 0L; } });
        double cpuSeconds = ollama.Concat(node).Sum(p => { try { return p.TotalProcessorTime.TotalSeconds; } catch { return 0d; } });
        Samples.Enqueue(string.Format(CultureInfo.InvariantCulture, "{0:0.###},{1},{2},{3}",
            (DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds,
            ollamaBytes, nodeBytes, cpuSeconds));
        foreach (var p in ollama.Concat(node)) { try { p.Dispose(); } catch { } }
    }

    public static void Stop()
    {
        var timer = Timer;
        Timer = null;
        if (timer != null) { timer.Dispose(); }
    }

    public static string[] Snapshot() { return Samples.ToArray(); }
}
'@
}

function Get-Metric($samples, $index, $startedMs) {
  $values = @()
  foreach ($line in $samples) {
    $parts = $line -split ','
    if ($parts.Count -ge 4) { $values += [double]::Parse($parts[$index], [System.Globalization.CultureInfo]::InvariantCulture) }
  }
  if ($values.Count -eq 0) { return $null }
  return [math]::Round(($values | Measure-Object -Maximum).Maximum, 2)
}

function Get-CpuPercent($samples, $startedMs, $endedMs) {
  if ($samples.Count -lt 2) { return $null }
  $first = [double]::Parse((($samples[0] -split ',')[3]), [System.Globalization.CultureInfo]::InvariantCulture)
  $last = [double]::Parse((($samples[-1] -split ',')[3]), [System.Globalization.CultureInfo]::InvariantCulture)
  $seconds = ($endedMs - $startedMs) / 1000.0
  if ($seconds -le 0) { return $null }
  $cores = [Environment]::ProcessorCount
  return [math]::Round((($last - $first) / ($seconds * $cores)) * 100, 2, [System.MidpointRounding]::AwayFromZero)
}

function Join-ReportRow([System.Collections.IDictionary]$base, [System.Collections.IDictionary]$metrics) {
  $row = [ordered]@{}
  foreach ($key in $base.Keys) { $row[$key] = $base[$key] }
  foreach ($key in $metrics.Keys) { $row[$key] = $metrics[$key] }
  return $row
}

function Invoke-Ollama($url, $body, [int]$timeoutMs = 180000) {
  $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Post, $url)
  $request.Content = [System.Net.Http.StringContent]::new(($body | ConvertTo-Json -Depth 8 -Compress), [System.Text.Encoding]::UTF8, 'application/json')
  $client = [System.Net.Http.HttpClient]::new()
  $client.Timeout = [timespan]::FromMilliseconds($timeoutMs)
  try {
    $response = $client.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
    if (-not $response.IsSuccessStatusCode) { throw "Ollama HTTP $([int]$response.StatusCode)" }
    return $response
  } catch {
    $request.Dispose(); $client.Dispose()
    throw
  }
}

function Invoke-MeasuredChat($model, $context, $userText, $longContext) {
  $history = @(
    @{ role = 'system'; content = 'Ты FemBot. Отвечай по существу, естественно, без выдумок.' },
    @{ role = 'user'; content = $userText }
  )
  if ($longContext) {
    # Deterministic filler: no private data, deliberately repetitive.
    $filler = ('контекст проверки производительности фембота; ' * [math]::Ceiling($LongContextChars / 48)).Substring(0, $LongContextChars)
    $history += @{ role = 'user'; content = "Фоновая справка для этого теста (можешь игнорировать): $filler" }
    $history += @{ role = 'user'; content = 'Ответь на последний вопрос кратко.' }
  }
  $body = @{
    model = $model
    messages = $history
    stream = $true
    think = $false
    options = @{ temperature = 0.7; num_ctx = $context; num_predict = 220 }
  }

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $startedMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  [FembotSampler]::Start(100)
  $response = $null
  $firstTokenMs = $null
  $characters = 0
  $evalCount = $null
  $evalDurationNs = $null
  try {
    $response = Invoke-Ollama "$BaseUrl/api/chat" $body
    $stream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::UTF8)
    try {
      while (($line = $reader.ReadLine()) -ne $null) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $chunk = $line | ConvertFrom-Json
        if ($null -eq $firstTokenMs -and -not [string]::IsNullOrEmpty($chunk.message.content)) {
          $firstTokenMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 2)
        }
        $characters += ([string]$chunk.message.content).Length
        if ($null -ne $chunk.eval_count) { $evalCount = [int]$chunk.eval_count }
        if ($null -ne $chunk.eval_duration) { $evalDurationNs = [long]$chunk.eval_duration }
      }
    } finally { $reader.Dispose() }
  } finally {
    if ($null -ne $response) { $response.Dispose() }
    $samples = [FembotSampler]::Snapshot()
    [FembotSampler]::Stop()
    $sw.Stop()
  }

  $endedMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $fullMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 2)
  $tokens = if ($null -ne $evalCount) { $evalCount } else { [math]::Round($characters / 4.0) }
  $tokensFromWall = if ($fullMs -gt 0) { [math]::Round($tokens / ($fullMs / 1000.0), 2, [System.MidpointRounding]::AwayFromZero) } else { $null }
  $tokensFromEngine = if ($null -ne $evalDurationNs -and $evalDurationNs -gt 0) {
    [math]::Round($tokens / ($evalDurationNs / 1e9), 2, [System.MidpointRounding]::AwayFromZero)
  } else { $null }

  return [ordered]@{
    fullResponseMs = $fullMs
    ttftMs = $firstTokenMs
    tokens = $tokens
    tokensPerSecondWall = $tokensFromWall
    tokensPerSecondEngine = $tokensFromEngine
    peakOllamaMemoryBytes = Get-Metric $samples 1 $startedMs
    peakBotMemoryBytes = Get-Metric $samples 2 $startedMs
    averageCpuPercent = Get-CpuPercent $samples $startedMs $endedMs
    sampleCount = @($samples).Count
    note = if ($null -eq $evalCount) { 'tokens estimated from characters; Ollama eval_count was absent' } else { $null }
  }
}

$report = [ordered]@{
  schemaVersion = 1
  generatedAt = (Get-Date).ToUniversalTime().ToString('o')
  model = $Model
  context = $Context
  runs = $Runs
  baseUrl = $BaseUrl
  machine = [ordered]@{
    os = [System.Runtime.InteropServices.RuntimeInformation]::OSDescription
    cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty Name)
    logicalCores = [Environment]::ProcessorCount
    totalMemoryBytes = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
  }
  protocol = 'Manual run only. Cold = after keep_alive 0 unload; warm = subsequent calls. TTFT from first streamed chunk. CPU estimate from process CPU time / (wall seconds * cores).'
  results = @()
}

try {
  # Verify local Ollama. No silent fallback to a cloud endpoint.
  $tags = Invoke-RestMethod -Uri "$BaseUrl/api/tags" -TimeoutSec 10
  if ($null -eq $tags.models) { throw 'Ollama /api/tags returned no model list' }
  $report.results += [ordered]@{ phase = 'availability'; ok = $true; installedModels = @($tags.models | ForEach-Object { $_.name }) }

  if ($Model -notin @($tags.models | ForEach-Object { $_.name })) {
    throw "Model '$Model' is not installed in local Ollama; no measurements were taken."
  }

  # Unload once to create a reproducible cold start.
  $unload = Invoke-Ollama "$BaseUrl/api/generate" @{ model = $Model; keep_alive = 0 } 30000
  $unload.Dispose()
  Start-Sleep -Seconds 2

  for ($i = 1; $i -le $Runs; $i++) {
    $phase = if ($i -eq 1) { 'cold' } else { 'warm' }
    $row = Join-ReportRow ([ordered]@{ phase = $phase; run = $i }) (Invoke-MeasuredChat $Model $Context $Prompt $false)
    $report.results += $row
  }
  $row = Join-ReportRow ([ordered]@{ phase = 'long-context'; run = 1; longContextChars = $LongContextChars }) (Invoke-MeasuredChat $Model $Context $Prompt $true)
  $report.results += $row
  $report.note = 'All numbers are measured on this machine. Missing metrics remain null.'
} catch {
  $report.results += [ordered]@{ phase = 'error'; message = $_.Exception.Message }
  $report.note = 'Benchmark did not complete; no measured performance values are claimed.'
}

$json = $report | ConvertTo-Json -Depth 12
Set-Content -LiteralPath $OutputPath -Value $json -Encoding UTF8
Write-Host "Report written: $OutputPath"
Write-Host $json
