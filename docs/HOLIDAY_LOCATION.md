# Optional holiday coverage and automatic Draft application

Implemented locally on 2026-12-04. No commit, push, or live deployment.

## Workflow

1. Organization > Sites: keep the existing Site region; optionally enter
   City / Municipality, for example `Pasay City`. Changing region clears city.
2. Holiday Manager: select Special, expand **Location coverage (Optional)**,
   select a region and optionally a city/municipality. The section starts closed
   for a new holiday and opens when editing an existing scoped holiday.
3. Open/load a Draft DTR: matching region/city holidays are automatically saved
   to `site_special_holiday` and applied before returning SH markers and
   attendance totals. No separate policy save or opening of settings is needed.
   Imports, attendance edits and compute use the same automatic selection path.
   The settings dialog refreshes DTR records before displaying the options.
4. To make an exception, uncheck/check holidays in DTR settings and Save policy.
   **Show all holidays** exposes other locations for manual exceptions.

Automatic application is lazy per Draft site/cutoff, inside the existing
attendance transaction; saving Holiday Manager does not launch a bulk rewrite
across all sites or payrolls. Existing open DTR screens need a refresh. The site
row is locked before reading defaults; locking reads see current preferences
even if an outer transaction already has an older snapshot. Automatic option
reads avoid the mapping join to avoid locking other sites' missing mapping gaps.
One parameterized bulk insert saves
only missing matching selections. The unique site/holiday key makes repeat loads
idempotent. Policy saves also lock the site, so a concurrent manual uncheck cannot
be overwritten by an earlier automatic read. Failures roll back mappings and
attendance together. There is no new schema/migration in this follow-up.

The site-policy GET remains read-only; AutoSelected can still describe a pending
match if records have not yet been refreshed. Records GET already synchronizes
editable Draft attendance and now also persists matching choices. Read-only module
access does not auto-save. Computed/locked DTRs do not auto-save or recalculate.
Positive site mappings retain their existing site-wide and recurring behavior;
they are not removed solely because coverage changes. Legal Holidays and payroll
formulae retain the existing behavior.

Holidays without coverage stay unchecked unless manually selected. Saving a
manual uncheck of a match stores `site_special_holiday_opt_out` for the site,
holiday and attendance date. It prevents automatic re-selection on later loads
of that cutoff. Re-selecting clears that opt-out. Manual positive mappings remain
authoritative, including choices made through older clients. As before, changing
a site-wide positive selection can affect other Draft cutoffs for that same site;
computed attendance is not rewritten.

Sites, rather than clients or head offices, supply the matching location. Cities
are normalized text, not a geographic catalogue: matching ignores case and extra
whitespace but `Pasay` and `Pasay City` are different. Use the same name in both
forms. A site without city metadata cannot match a city-specific holiday. No
location is inferred from street addresses or holiday names. Existing records
remain unscoped until a user chooses to add metadata; they stay available manually.

Saved exceptions are always visible, even when they no longer match the site's
location. Unchecking an initially selected exception does not immediately hide
it. Newly selected exceptions also stay visible when other locations are hidden.
All options remain in the parent's form state, so hiding entries cannot remove
their saved selections. The existing readonly/Draft restrictions still apply.

## Database changes and recovery

The later auto-check request also added `site_special_holiday_opt_out`, initially
empty, with indexed `(SiteID,HolidayID,AttendanceDate)` preferences and UpdatedBy/
timestamps. Installer: `node --env-file=.env scripts/apply-holiday-auto-selection.mjs --apply`.
Migration: `database/holiday-auto-selection.sql`. Local-only, idempotent and no
backfill or attendance/payroll rewrite. Snapshot:
`.data/holiday-location/auto-selection-before-2026-12-03T17-28-01-478Z.json`.
Existing saved mappings were verified unchanged. If reverting only the auto-check
code, this empty/metadata-only table can remain unused. Removing it with DROP TABLE
would discard saved checkbox opt-outs, so export them first if needed.

Local `pbsystem` migration applied with:

```powershell
node --env-file=.env scripts/apply-holiday-location-coverage.mjs --apply
```

The installer is loopback-only and restricted to `pbsystem`; without `--apply`
it prints pending changes. Re-running is idempotent. Added:

- `holiday.RegionID INT NULL`, referencing `region.RegionID` with foreign key
  `fk_holiday_coverage_region` (SET NULL on delete, CASCADE on update).
- `holiday.CityMunicipality VARCHAR(120) NULL`.
- `site.CityMunicipality VARCHAR(120) NULL`.

Existing data was not backfilled. No attendance, payroll, or saved Special Holiday
mapping was changed. The installer checked unchanged counts for its four related
tables and an unchanged hash of saved holiday mappings, then refreshed the metadata
cache epoch. Schema/count snapshot (not a full database backup):
`.data/holiday-location/schema-before-2026-12-03T17-09-35-822Z.json`.

**Git discard does not reverse this migration.** Reverting the application files
is sufficient to use the previous behavior: the nullable metadata columns can
remain unused. No data restore is required for that. To remove the fields too,
first revert the new code and export any newly entered location/opt-out metadata, then
explicitly run the following against the local database only. This deletes only
the new metadata and is not part of the installer or automatic rollback:

```sql
DROP TABLE IF EXISTS site_special_holiday_opt_out;
ALTER TABLE holiday DROP FOREIGN KEY fk_holiday_coverage_region;
ALTER TABLE holiday DROP COLUMN CityMunicipality, DROP COLUMN RegionID;
ALTER TABLE site DROP COLUMN CityMunicipality;
```

## Verification

- Focused backend/holiday regression: 19 tests passed, including real MySQL
  connection-local temporary tables. No real holiday/site test records were added.
- Browser fixture passed: manual selections preserved, matched coverage checked, unscoped holidays unchecked,
  optional section, edit payload, readonly controls, and desktop/375px layout in
  light/dark themes. Actual parent DTR CSS is included to verify compact checkboxes.
- Installer re-run detected no pending changes.
- Auto-check production build passed in 58.6s; log:
  `.data/holiday-location/auto-selection-build.log`.
- Follow-up localhost GET check found one matching Draft cutoff with one staged
  auto-checked default. Saved mapping/opt-out hashes were unchanged after GET; log:
  `.data/holiday-location/auto-local-check.log`.
- Authenticated read-only localhost checks passed for holiday metadata, the paged
  Sites endpoint, and an existing DTR site-policy response. No business records
  were edited by that check (`.data/holiday-location/local-check.log`).
- Local Nuxt was not listening during the final smoke check; it was started on
  port 3000 and left running. This is unrelated to live hosting.
- Four older VM-based tests in `test-site-accounts.cjs` and
  `test-legal-holiday-defaults.cjs` fail because their mocks omit the existing
  `useServerList` / `useProgressiveList` composables. A read-only baseline run using
  the pre-change HEAD Vue sources reproduced the same four failures. Those tests
  were not changed; logs are under `.data/holiday-location/`.

```powershell
$env:HOLIDAY_LOCATION_DATABASE='1'
$env:HOLIDAY_TEST_DATABASE='1'
node --test scripts/test-holiday-location.cjs scripts/test-dtr-holidays.cjs scripts/test-dtr-site-policy.cjs

$env:NODE_PATH=(Resolve-Path '.data/assistant-browser-tools/node_modules').Path
$env:PORTAL_BROWSER_PATH='C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:HOLIDAY_LOCATION_BROWSER='1'
node --test scripts/test-holiday-location-browser.cjs
```

## Automatic save follow-up (2026-12-04)

Supersedes the earlier staged-only auto-checkbox behavior. No new DDL or data
backfill was executed for this follow-up. Normal Draft use now inserts matching
site/holiday mappings and synchronizes attendance automatically. Verification
uses connection-local synthetic temporary tables, including actual sync SQL,
SH regular/OT totals, rollback, repeat loads, explicit opt-outs, out-of-cutoff
and city mismatch cases, and computed/locked guards. The focused suite now has 20 passing checks, including stale-snapshot
opt-out handling. Another 56 import/time/compute/field-control regression checks
passed (one optional DB test skipped); the browser fixture passed in mobile and
desktop light/dark modes. Logs: `.data/holiday-location/auto-save-tests.log`,
`auto-save-regressions.log`, `auto-save-browser.log`, `auto-save-build.log`. Git discard does not remove selections already auto-saved
during normal app use; review/unselect those in DTR settings. Do not delete
existing mappings to revert the UI.
