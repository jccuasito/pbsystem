# Initial project checkpoint

Recorded: 2026-12-04 (Asia/Singapore). Historical context; verify current files.

- Project: DJA Payroll & Billing System, Nuxt/Nitro, local workspace pbsystem.
- User preferences: local development only; no commit, push, or live deployment
  unless explicitly requested. Tagalog conversation; English application text.
- Ordinary local application database is `pbsystem`. `pbsystem_scale_*` databases
  were created for isolated synthetic capacity tests. Do not confuse them with
  production or remove them without a request.
- Previous work included server-side pagination, bounded caching, financial job
  queues, DTR import review, employee lifecycle UI, and activity history. These
  are historical changes, not a guarantee of live deployment or hosting capacity.
- Activity history uses a rolling seven-day recent view and an archive view for
  older entries; records are retained. Archive access uses a header icon and the
  lists load in server-side batches. Verify implementation before changing it.
- Latest backup UI work: saved copies start hidden, View shows five latest,
  full history has year/month/week filters, and Upload backup remains accessible.
  Full history currently batches already-loaded metadata in the browser; do not
  describe that backup history as server-side pagination.
- Backup UI validation previously passed production build, focused browser
  checks, and a read-only localhost check. No backup restore/import was executed.
- Last fixed issue: an already-running Nuxt dev process retained a stale second
  settings stylesheet reference after style blocks were consolidated. A complete
  local Nuxt restart cleared the failed stylesheet request and development
  overlay. Check actual errors before attributing a new issue to the same cause.
- Memory setup requested today: local Mnemosyne MCP, no cloud sync, no remote
  embeddings/LLM, no conversation-log ingestion. Only concise non-sensitive notes.

See `docs/PROJECT_MEMORY.md` for installation, recall, and checkpoint commands.

2026-12-12 deployment checkpoint (supersedes older live-status assumptions):
User explicitly authorized deploying latest local code and replacing unused live
data, without Git commit/push. Verified release
20261212T063358Z-cacbe00b5c11-dc37e2 serves on pmstest.jccuasito.top,
Node 24.24.0/Linux; commit=null, reviewed uncommitted snapshot. Imported 97 base
tables plus one view and transferred private files; canonical UTC/text-JSON
checksums and full hosting temporary-table restore passed. Previous output and
pre-cutover DB/private backups retained privately on hosting; no offsite copy of
that backup obtained. Health, paging, seven business read routes and permission
checks passed. Local/deployment dbconnect.ts now sets jsonStrings=true, with a
real-DB temporary-table regression; API docs updated and maps regenerated.
No local business data/schema changed by the compatibility fix; no commit/push.
Payroll queue/in-process worker and app backup timer enabled; no independent
cron/always-on worker. Manual Google/portal login, SMTP, financial acceptance,
hosting load measurement and private credential rotation remain. Deployment
ledger in the sibling repository has exact release/hash/evidence; private local
evidence is in .data/deploy-20261212/verified-deployment.json. Never treat earlier
failed cutover-result.json as the final result; the verified evidence supersedes it.

Setup completed on 2026-12-04: Mnemosyne 4.0.0 / MCP 2.3.0 are installed in
`.data/mnemosyne/venv`. The actual user's Codex configuration resolves the enabled
`pbsystem_memory` project server. MCP save, recall across server restarts, test
note removal, and storage isolation passed. Nine initial notes plus one setup
completion note are saved. CLI fallback works immediately; restart the Codex
extension/session once to load the newly configured MCP tool catalog. No payroll
application/server/database behavior was changed, and no commit was made.
