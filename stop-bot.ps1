# Stops the FemBot process only.
# Run: right-click -> "Run with PowerShell".

$ErrorActionPreference = 'Stop'

$stopped = @()

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like '*src/index.js*' } |
  ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force
    $stopped += $_.ProcessId
  }

if ($stopped.Count -gt 0) {
  Write-Host "Bot stopped. PID: $($stopped -join ', ')" -ForegroundColor Green
} else {
  Write-Host "Bot is not running: no node.exe process is running src/index.js." -ForegroundColor Yellow
}

Read-Host "Press Enter to close"
