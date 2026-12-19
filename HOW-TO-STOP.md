# How to stop FemBot

In short: the bot is an ordinary `node.exe` process. Stop the process and the bot
stops answering. Files, `.env` and the token are untouched, so everything can be
started again.

The bot folder used in the examples:

```text
C:\fembot
```

---

## 1. Stop it right now

Open PowerShell and run one command:

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like '*src/index.js*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

Verify that it is off:

```powershell
Get-Process node
```

If the command reports `Cannot find a process with the name "node"`, the bot is
stopped.

> Do not run `Stop-Process -Name node -Force` without the filter when other
> Node.js programs are running in other windows: that command closes them too.

## 2. Stop it with the script (no commands)

The bot folder contains `stop-bot.ps1`.

1. Open the folder `C:\fembot`.
2. Right-click `stop-bot.ps1`.
3. Choose **Run with PowerShell**.

The script finds and stops only the bot process.

## 3. If PowerShell does not open

1. Press `Ctrl + Shift + Esc` — Task Manager opens.
2. Open the **Details** tab.
3. Find `node.exe`.
4. Right-click → **End task**.

If several `node.exe` processes exist and it is not clear which one is the bot:
the bot has `src/index.js` in its **Command line** column.

## 4. The bot must not start by itself

Verified: the bot has no autostart — neither in Task Scheduler nor in the
Startup folder. If you ever add autostart, disable it here:

- **Task Scheduler**: `Win + R` → `taskschd.msc` → find a task containing
  `fembot` or `node.exe` → **Disable** / **Delete**.
- **Startup**: `Ctrl + Shift + Esc` → **Startup** tab → disable the suspicious
  entry.
- Or delete the shortcut from
  `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`.

## 5. Disable only the AI, keep the templates

If the bot should keep working but **not call Ollama**:

1. Open `C:\fembot\.env`.
2. Find the line `AI_ENABLED=true`.
3. Change it to `AI_ENABLED=false`.
4. Restart the bot.

Note: the bot still answers the trigger word with its local templates. This
disables only the model, not the bot.

## 6. Turn it off for good

Any one of these is enough:

- **Stop the process** (section 1) and do not start it again.
- **Remove the bot from the Discord server**: right-click the bot → **Kick**.
  Even if the process starts by accident, it cannot post to channels.
- **Delete the bot folder** — only if you are sure you do not need logs and
  settings. Delete or regenerate the token in `.env` first.

## 7. Start it again

In PowerShell:

```powershell
cd C:\fembot
& "C:\Program Files\nodejs\node.exe" src/index.js
```

Or in the background, with logs:

```powershell
Start-Process -FilePath "C:\Program Files\nodejs\node.exe" `
  -ArgumentList "src/index.js" `
  -WorkingDirectory "C:\fembot" `
  -RedirectStandardOutput "C:\fembot\bot.out.log" `
  -RedirectStandardError "C:\fembot\bot.err.log" `
  -WindowStyle Hidden
```

After starting, check `bot.out.log`: it must contain `Logged in as FemBot...`
and the reply-trigger line.

## 8. Ollama

Ollama is a separate program and does not make the bot answer. You can leave it
running. To free memory, first see which model is currently loaded, then stop that exact model:

```powershell
ollama ps
ollama stop qwen3.5:4b
```

Replace `qwen3.5:4b` with the model name shown by `ollama ps` if you switched models.

To close Ollama completely: right-click the Ollama icon in the tray →
**Quit Ollama**.

---

## Cheat sheet

| What you want | What to do |
|---|---|
| Stop the bot now | `stop-bot.ps1` or the command from section 1 |
| Verify it is off | `Get-Process node` |
| Turn off the AI only | `AI_ENABLED=false` in `.env`, then restart |
| Turn it off for good | stop the process and kick the bot from the server |
| Start it again | the command from section 7 |
| Free model memory | `ollama stop qwen3.5:0.8b` |
