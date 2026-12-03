import mysql from 'mysql2/promise'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const host = process.env.DB_HOST || '127.0.0.1', database = process.env.DB_NAME || 'pbsystem'
if (!['127.0.0.1', 'localhost', '::1'].includes(host) || database !== 'pbsystem') throw Error('Local pbsystem database only.')
const db = await mysql.createConnection({ host, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD, database })
try {
  const [[exists]] = await db.execute("SELECT COUNT(*) AS total FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME='site_special_holiday_opt_out'", [database])
  if (Number(exists.total)) console.log('Holiday auto-selection is already installed; no changes.')
  else if (!process.argv.includes('--apply')) console.log('Pending: create site_special_holiday_opt_out. Run with --apply on local pbsystem.')
  else {
    const [[definition]] = await db.query('SHOW CREATE TABLE site_special_holiday')
    const [rows] = await db.query('SELECT SiteID, HolidayID FROM site_special_holiday ORDER BY SiteID, HolidayID')
    const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    await mkdir('.data/holiday-location', { recursive: true })
    const snapshot = `.data/holiday-location/auto-selection-before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    await writeFile(snapshot, JSON.stringify({ database, definition, savedMappingCount: rows.length, savedMappingHash: hash(rows) }, null, 2), { flag: 'wx' })
    await db.query(await readFile(new URL('../database/holiday-auto-selection.sql', import.meta.url), 'utf8'))
    const [after] = await db.query('SELECT SiteID, HolidayID FROM site_special_holiday ORDER BY SiteID, HolidayID')
    if (hash(rows) !== hash(after)) throw Error('Saved mappings changed during migration; inspect snapshot.')
    console.log(JSON.stringify({ database, addedTable: 'site_special_holiday_opt_out', snapshot, savedSelectionsUnchanged: true, payrollAttendanceUntouched: true }))
  }
} finally { await db.end() }
