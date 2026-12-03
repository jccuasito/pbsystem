# Local coding-assistant memory

Mnemosyne is an assistant development tool, separate from the Nuxt application,
MySQL database, payroll queues, activity history, and application backups.
It stores selected project notes, not an automatic transcript of every chat.

## Installed configuration

- Python environment: `.data/mnemosyne/venv` (Python 3.14 on this machine).
- Package: `mnemosyne-memory[mcp]==4.0.0`; exact installed dependencies are in
  `.codex/mnemosyne-requirements.txt`.
- Codex server: `pbsystem_memory` in the ignored `.codex/config.toml`.
- Launcher: `.codex/mnemosyne-local.py`.
- SQLite data: `.data/mnemosyne/data/`; ignored by Git and separate from MySQL.
- Seed/fallback checkpoint: `.codex/PROJECT_MEMORY.md`.

The launcher isolates Mnemosyne/Hermes environment settings, supplies an empty
dotenv file, and disables remote embeddings, LLMs, media processing, telemetry,
and automatic sleep. MCP uses stdio with no HTTP listener. No scheduled sync
worker is installed. Codex exposes only remember, recall, forget, and stats.
Keyword search works without downloading embedding models. Working-memory TTL
is ten years with a 10,000-note cap; this is not an unlimited archival service.
SQLite files are local plaintext, so protect them like other private local data.

The memory tools return notes into the coding assistant's context. Local storage
does not mean recalled text is hidden from the assistant service. Never store
credentials, tokens, `.env` values, employee personal data, or payroll records.

## Use

Restart the Codex extension/session after configuring MCP. Project configuration
requires a trusted project. Verify `pbsystem_memory` is enabled in MCP settings.
Do not restart the payroll/Nuxt server for this integration.

From the project root, CLI fallback works even before the MCP tools are loaded:

```powershell
.data/mnemosyne/venv/Scripts/python.exe -I .codex/mnemosyne-local.py recall 'project preferences' 5 --json
.data/mnemosyne/venv/Scripts/python.exe -I .codex/mnemosyne-local.py store 'YYYY-MM-DD: concise verified project checkpoint' project-checkpoint 0.9
.data/mnemosyne/venv/Scripts/python.exe -I .codex/mnemosyne-local.py stats
```

Recall relevant notes at the start of a task. Save a short dated checkpoint after
meaningful work, including evidence and remaining work. State when a new note
supersedes an old one. Verify historical claims against current code and tests.
Current user instructions always take precedence over retrieved notes.

## Reinstall / move the checkout

```powershell
python -m venv .data/mnemosyne/venv
.data/mnemosyne/venv/Scripts/python.exe -m pip install --only-binary=:all: -r .codex/mnemosyne-requirements.txt
```

The ignored Codex configuration uses absolute paths for this machine. Update the
command, launcher argument, and cwd if moving the checkout. Preserve other MCP
entries when configuring it:

```toml
[mcp_servers.pbsystem_memory]
command = "D:/MyFiles/CODE/pbsystem/pbsystem/.data/mnemosyne/venv/Scripts/python.exe"
args = ["-I", "D:/MyFiles/CODE/pbsystem/pbsystem/.codex/mnemosyne-local.py", "mcp"]
cwd = "D:/MyFiles/CODE/pbsystem/pbsystem"
startup_timeout_sec = 30
tool_timeout_sec = 30
enabled_tools = ["mnemosyne_remember", "mnemosyne_recall", "mnemosyne_forget", "mnemosyne_stats"]
```

To disable, set `enabled = false` on this server and restart Codex. This does not
delete existing notes. The `.data` tree is not a permanent backup: before cleaning
it or moving computers, preserve the memory data separately with a consistent
SQLite backup. Payroll application backups do not include this assistant store.

Sources: [Mnemosyne](https://github.com/mnemosyne-oss/mnemosyne),
[official Codex MCP documentation](https://developers.openai.com/codex/mcp).

## Verification (2026-12-04)

- `pip check`: no broken requirements.
- MCP initialized and listed the four configured tools.
- A synthetic note was saved, recalled after a new server process started, then
  removed; no test note was left in the store. An inherited data-dir override
  could not redirect storage away from this project.
- Nine initial project checkpoints were saved from `.codex/PROJECT_MEMORY.md`;
  preferences and backup-history context were recalled in separate processes.
- A read-only Codex app-server `config/read` check under the actual Windows user
  resolved `pbsystem_memory`, enabled, from the trusted project configuration.
  The sandbox's separate Codex profile does not inherit the user's project trust;
  no trust or permission policy was changed to work around that separation.
- This does not establish that an already-running IDE session has refreshed its
  tool catalog. Restart Codex once to activate the newly configured MCP tools.

Repeat the local smoke test:

```powershell
.data/mnemosyne/venv/Scripts/python.exe scripts/test-project-memory.py
```
