import mysql from 'mysql2/promise'
import { mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const host = process.env.DB_HOST || '127.0.0.1'
const database = process.env.DB_NAME || 'pbsystem'
if (!['127.0.0.1', 'localhost', '::1'].includes(host) || database !== 'pbsystem') throw Error('This installer is restricted to the local pbsystem database.')
const db = await mysql.createConnection({ host, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD, database })
try {
  const pending = []
  for (const [table, column, definition] of [['holiday', 'RegionID', 'INT NULL DEFAULT NULL'], ['holiday', 'CityMunicipality', 'VARCHAR(120) NULL DEFAULT NULL'], ['site', 'CityMunicipality', 'VARCHAR(120) NULL DEFAULT NULL']]) {
    const [[row]] = await db.execute('SELECT COUNT(*) AS total FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?', [database, table, column])
    if (!Number(row.total)) pending.push(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
  const [[constraint]] = await db.execute("SELECT COUNT(*) AS total FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME='holiday' AND CONSTRAINT_NAME='fk_holiday_coverage_region'", [database])
  if (!Number(constraint.total)) pending.push('ALTER TABLE holiday ADD CONSTRAINT fk_holiday_coverage_region FOREIGN KEY (RegionID) REFERENCES region (RegionID) ON DELETE SET NULL ON UPDATE CASCADE')
  if (!pending.length) { console.log('Holiday location coverage is already installed; no changes.'); }
  else if (!process.argv.includes('--apply')) console.log(JSON.stringify({ database, pending, applied: false }, null, 2))
  else {
    const schema = {}
    for (const table of ['holiday', 'site', 'region', 'site_special_holiday']) {
      const [[definition]] = await db.query(`SHOW CREATE TABLE ${table}`)
      const [[count]] = await db.query(`SELECT COUNT(*) AS total FROM ${table}`)
      schema[table] = { definition, count: Number(count.total) }
    }
    const [links] = await db.query('SELECT SiteID, HolidayID FROM site_special_holiday ORDER BY SiteID, HolidayID')
    const linkHash = createHash('sha256').update(JSON.stringify(links)).digest('hex')
    await mkdir('.data/holiday-location', { recursive: true })
    const backupPath = `.data/holiday-location/schema-before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    await writeFile(backupPath, JSON.stringify({ database, schema, linkHash, pending }, null, 2), { flag: 'wx' })
    for (const sql of pending) await db.query(sql)
    for (const table of Object.keys(schema)) {
      const [[count]] = await db.query(`SELECT COUNT(*) AS total FROM ${table}`)
      if (Number(count.total) !== schema[table].count) throw Error(`Unexpected row-count change in ${table}; inspect ${backupPath}`)
    }
    const [afterLinks] = await db.query('SELECT SiteID, HolidayID FROM site_special_holiday ORDER BY SiteID, HolidayID')
    if (createHash('sha256').update(JSON.stringify(afterLinks)).digest('hex') !== linkHash) throw Error('Unexpected Special Holiday selection change')
    // Force a fresh metadata-cache generation without touching payroll results.
    await db.execute('UPDATE system_runtime SET CacheEpoch=UUID() WHERE RuntimeID=1')
    console.log(JSON.stringify({ database, applied: pending, schemaSnapshot: backupPath, rowCountsUnchanged: true, savedHolidaySelectionsUnchanged: true }))
  }
} finally { await db.end() }
