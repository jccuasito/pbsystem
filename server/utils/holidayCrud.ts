import { createError, readBody } from 'h3'
import pool from '../connection/dbconnect'
import { requireSession } from './auth'
import { calendarDate, textInput } from './inputValidation'
import { normalizeLocality } from '../../shared/utils/holidayCoverage'

type HolidayBody = Record<string, unknown>

function holidayId(value: unknown) {
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) throw createError({ statusCode: 400, statusMessage: 'A valid holiday ID is required.' })
  return id
}

function holidayDate(value: unknown) {
  return calendarDate(value, 'holiday date')
}

function holidayName(value: unknown) {
  return textInput(value, 'holiday name', 150)
}

function holidayType(value: unknown) {
  if (value !== 'Legal' && value !== 'Special') throw createError({ statusCode: 400, statusMessage: 'Holiday type must be Legal or Special.' })
  return value
}

function status(value: unknown) {
  if (value === undefined || value === null || value === '') return 'Active'
  if (value === 'Active' || value === 'Inactive') return value
  throw createError({ statusCode: 400, statusMessage: 'Status must be Active or Inactive.' })
}

function recurring(value: unknown) {
  return value === true || value === 1 || value === '1' ? 1 : 0
}

function values(body: HolidayBody) {
  return [holidayName(body.HolidayName), holidayDate(body.HolidayDate), holidayType(body.HolidayType), recurring(body.Recurring), status(body.Status)] as const
}

function requireHolidayEdit(event: any, session: any) {
  if (session.userType === 'Viewer' || event.context?.moduleCanEdit === false) throw createError({ statusCode: 403, statusMessage: 'Holiday edit access is required.' })
}

async function coverageValues(body: HolidayBody, previous?: any) {
  if (body.HolidayType === 'Legal') return [null, null] as const
  const rawRegion = Object.hasOwn(body, 'RegionID') ? body.RegionID : previous?.RegionID
  const regionId = rawRegion === '' || rawRegion == null ? null : Number(rawRegion)
  if (regionId !== null && (!Number.isInteger(regionId) || regionId <= 0)) throw createError({ statusCode: 400, statusMessage: 'Choose a valid coverage region.' })
  const rawCity = Object.hasOwn(body, 'CityMunicipality') ? body.CityMunicipality : previous?.CityMunicipality
  if (rawCity != null && typeof rawCity !== 'string') throw createError({ statusCode: 400, statusMessage: 'Enter a valid city or municipality.' })
  const city = normalizeLocality(rawCity) || null
  if (city && (city.length > 120 || /[\u0000-\u001f\u007f]/.test(city))) throw createError({ statusCode: 400, statusMessage: 'City or municipality must be at most 120 characters without control characters.' })
  if (city && !regionId) throw createError({ statusCode: 400, statusMessage: 'Select a region before entering a city or municipality.' })
  if (regionId) {
    const [regions] = await pool.execute<any[]>('SELECT RegionID, Status FROM region WHERE RegionID = ?', [regionId])
    if (!regions[0] || (regions[0].Status !== 'Active' && Number(previous?.RegionID) !== regionId)) throw createError({ statusCode: 400, statusMessage: 'Choose an active coverage region.' })
  }
  return [regionId, city] as const
}

async function ensureNoDuplicate(name: string, date: string, excludeId?: number) {
  const sql = `SELECT HolidayID FROM holiday WHERE HolidayName = ? AND HolidayDate = ?${excludeId ? ' AND HolidayID <> ?' : ''} LIMIT 1`
  const [rows] = await pool.execute<any[]>(sql, excludeId ? [name, date, excludeId] : [name, date])
  if (rows[0]) throw createError({ statusCode: 409, statusMessage: 'A holiday with the same name and date already exists.' })
}

export async function listHolidays(event: any) {
  const session = requireSession(event)
  void session.sub
  const [items] = await pool.execute<any[]>(`SELECT h.HolidayID, h.HolidayName, h.HolidayDate, h.HolidayType, h.Recurring, h.Status, h.CreatedAt,
      h.RegionID, r.RegionName, h.CityMunicipality
    FROM holiday h LEFT JOIN region r ON r.RegionID = h.RegionID ORDER BY h.HolidayDate DESC, h.HolidayName`)
  const [regions] = await pool.execute<any[]>('SELECT RegionID, RegionCode, RegionName, Status FROM region ORDER BY RegionCode')
  return { items, regions }
}

export async function createHoliday(event: any) {
  const session = requireSession(event)
  requireHolidayEdit(event, session)
  const body = await readBody<HolidayBody>(event) || {}
  const [name, date, type, isRecurring, currentStatus] = values(body)
  const [regionId, city] = await coverageValues(body)
  await ensureNoDuplicate(name, date)
  const [result] = await pool.execute<any>(
    'INSERT INTO holiday (HolidayName, HolidayDate, HolidayType, Recurring, Status, CreatedBy, RegionID, CityMunicipality) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [name, date, type, isRecurring, currentStatus, session.sub, regionId, city]
  )
  return { id: result.insertId }
}

export async function updateHoliday(event: any) {
  const session = requireSession(event)
  requireHolidayEdit(event, session)
  const body = await readBody<HolidayBody>(event) || {}
  const id = holidayId(body.id)
  const [name, date, type, isRecurring, currentStatus] = values(body)
  const [[previous]] = await pool.execute<any[]>('SELECT RegionID, CityMunicipality FROM holiday WHERE HolidayID = ?', [id])
  if (!previous) throw createError({ statusCode: 404, statusMessage: 'Holiday not found.' })
  const [regionId, city] = await coverageValues(body, previous)
  await ensureNoDuplicate(name, date, id)
  const [result] = await pool.execute<any>(
    'UPDATE holiday SET HolidayName = ?, HolidayDate = ?, HolidayType = ?, Recurring = ?, Status = ?, RegionID = ?, CityMunicipality = ? WHERE HolidayID = ?',
    [name, date, type, isRecurring, currentStatus, regionId, city, id]
  )
  if (!result.affectedRows) throw createError({ statusCode: 404, statusMessage: 'Holiday not found.' })
  return { success: true }
}

export async function deactivateHoliday(event: any) {
  const session = requireSession(event)
  requireHolidayEdit(event, session)
  const body = await readBody<{ id?: unknown }>(event)
  const id = holidayId(body?.id)
  const [result] = await pool.execute<any>("UPDATE holiday SET Status = 'Inactive' WHERE HolidayID = ?", [id])
  if (!result.affectedRows) throw createError({ statusCode: 404, statusMessage: 'Holiday not found.' })
  return { success: true }
}
