import { createError, getQuery, getRouterParam, readBody } from 'h3'
import { listPage, pagination, listSearch } from './listPagination'
import { coalesceRead } from './requestCapacity'
import type { PoolConnection } from 'mysql2/promise'
import pool from '../connection/dbconnect'
import { requireSession } from './auth'
import { calendarDate } from './inputValidation'
import { holidayCoverageLabel, holidaySuggestedForSite, specialHolidayDefaultSelection } from '../../shared/utils/holidayCoverage'
import { flagDtrImportOverlaps, type DtrImportReviewRow } from '../../shared/utils/dtrImportReview'
import { automaticDtrAttendanceStatus } from '../../shared/utils/dtrAttendanceStatus'
import { assertDtrBtrReady } from './dtrBtrCrud'
import { alertMessages, DTR_EMPLOYEE_ALREADY_ADDED } from '../../components/alertmessage/messages'
import { attachPendingEmployeeStatuses, employeeStatusAttendanceStatuses } from './employeeStatusCrud.ts'
import { attendanceStatuses } from '../../shared/utils/attendanceStatuses'
import { effectiveAmountSql } from './rateVersions'
import { readyAdjustmentsForComputedDtr } from './payrollAdjustmentCrud'
import { recordDtrWorkflowEvent } from './dtrWorkflowAudit'
import { dtrDeploymentAtDate } from './dtrDeploymentDates'
import { attendanceFieldList, attendanceOverrideMap, permittedAttendanceOverrides, attendanceTimeConflict, reconcileAttendanceAllocations } from '../../shared/utils/attendanceFieldControls'

type DtrBody = Record<string, unknown>

function positiveId(value: unknown, label: string) {
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) throw createError({ statusCode: 400, statusMessage: `${label} is required.` })
  return id
}

function date(value: unknown, label: string) {
  return calendarDate(value, label)
}

// MySQL may return DATE/DATETIME values either as a Date instance or an ISO
// string.  Batch filling must always iterate the calendar dates, never the
// serialized timestamp text (which would otherwise produce an empty range).
function databaseDate(value: unknown) {
  if (value instanceof Date) return value.getFullYear() + '-' + String(value.getMonth() + 1).padStart(2, '0') + '-' + String(value.getDate()).padStart(2, '0')
  const match = String(value || '').match(/^\d{4}-\d{2}-\d{2}/)
  if (!match) throw createError({ statusCode: 500, statusMessage: 'Invalid DTR cutoff date.' })
  return match[0]
}

function dateOffset(value: string, days: number) {
  const date = new Date(value + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function timeOverlap(leftIn: string, leftOut: string, rightIn: string, rightOut: string) {
  return leftIn < rightOut && rightIn < leftOut
}

// Serialize attendance writes for an employee before checking other DTRs. The
// database key keeps each DTR's row separate; this guard protects actual duty
// intervals across sites, including a night shift crossing midnight.
async function lockAttendanceEmployee(connection: any, employeeId: number) {
  const [[employee]] = await connection.execute<any[]>('SELECT EmployeeID FROM employee WHERE EmployeeID = ? FOR UPDATE', [employeeId])
  if (!employee) throw createError({ statusCode: 404, statusMessage: 'Employee not found.' })
}

async function otherDtrAttendance(connection: any, employeeId: number, batchId: number, attendanceDate: string) {
  const [rows] = await connection.execute<any[]>(`SELECT at.AttendanceID, at.AttendanceDate, at.AttendanceStatus,
    DATE_FORMAT(at.TimeIn, '%Y-%m-%d %H:%i:%s') AS TimeIn,
    DATE_FORMAT(at.TimeOut, '%Y-%m-%d %H:%i:%s') AS TimeOut,
    at.RegularHours, at.OTHours, at.OTExtHours, at.RestDayHours, at.LegalHolidayHours, at.SpecialHolidayHours,
    s.SiteName, ad.Status AS DtrStatus
    FROM attendance at LEFT JOIN attendance_dtr ad ON ad.BatchID = at.BatchID
    LEFT JOIN site s ON s.SiteID = ad.SiteID
    WHERE at.EmployeeID = ? AND at.AttendanceDate BETWEEN ? AND ?
      AND (at.BatchID IS NULL OR at.BatchID <> ?) FOR UPDATE`,
  [employeeId, dateOffset(attendanceDate, -1), dateOffset(attendanceDate, 1), batchId])
  return rows
}

function attendanceConflict(rows: any[], attendanceDate: string, timeIn: string | null, timeOut: string | null, noWorkStatus = false) {
  const dayStart = `${attendanceDate} 00:00:00`, dayEnd = `${dateOffset(attendanceDate, 1)} 00:00:00`
  for (const row of rows) {
    const status = normalizeAttendanceStatus(row.AttendanceStatus)
    const otherDate = databaseDate(row.AttendanceDate)
    if (isEmployeeStatusLeave(status)) {
      const leaveStart = `${otherDate} 00:00:00`, leaveEnd = `${dateOffset(otherDate, 1)} 00:00:00`
      if (noWorkStatus ? otherDate === attendanceDate : timeIn && timeOut && timeOverlap(timeIn, timeOut, leaveStart, leaveEnd)) return `HR-approved ${status} on ${otherDate} must be corrected in Employee Status first.`
      continue
    }
    if (noWorkAttendanceStatuses.has(status)) continue
    const paidHours = ['RegularHours', 'OTHours', 'OTExtHours', 'RestDayHours', 'LegalHolidayHours', 'SpecialHolidayHours'].some(key => Number(row[key] || 0) > 0)
    if (!row.TimeIn && !row.TimeOut && !paidHours) continue
    const site = row.SiteName || 'another site'
    if (noWorkStatus) {
      if (!row.TimeIn || !row.TimeOut || timeOverlap(dayStart, dayEnd, String(row.TimeIn), String(row.TimeOut))) return `This employee already worked at ${site} on ${otherDate}. Choose a worked shift at this site or correct the other DTR.`
      continue
    }
    if (!timeIn || !timeOut || !row.TimeIn || !row.TimeOut) return `Attendance at ${site} has no complete time range. Enter both time in and time out in each DTR before recording another site on the same day.`
    const otherIn = String(row.TimeIn).replace('T', ' ').slice(0, 19)
    const otherOut = String(row.TimeOut).replace('T', ' ').slice(0, 19)
    if (timeOverlap(timeIn, timeOut, otherIn, otherOut)) return `This shift overlaps attendance at ${site} (${otherIn} to ${otherOut}). Use a non-overlapping shift or correct the other DTR.`
  }
  return null
}

function batchId(event: any) { return positiveId(getRouterParam(event, 'id'), 'DTR ID') }

function optionalBoolean(value: unknown, label: string) {
  if (value === undefined) return null
  if (value === true || value === 1 || value === '1') return true
  if (value === false || value === 0 || value === '0') return false
  throw createError({ statusCode: 400, statusMessage: `${label} must be on or off.` })
}

function fixedSiteForDtrType(type: 'Regular' | 'Reliever', requested: unknown) {
  const fixed = type === 'Regular'
  const submitted = optionalBoolean(requested, 'Permanent site')
  if (submitted !== null && submitted !== fixed) {
    throw createError({ statusCode: 400, statusMessage: 'Regular employees must be Fixed; Relievers must be Cutoff-only.' })
  }
  return fixed
}

function wholeMinutes(value: unknown, label: string) {
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 240) throw createError({ statusCode: 400, statusMessage: `${label} must be a whole number from 0 to 240.` })
  return minutes
}

async function validateAssignment(connection: any, agencyId: number, clientId: number, siteId: number) {
  const [[siteRate]] = await connection.execute<any[]>(
    `SELECT sr.SiteRateID
     FROM site_rate sr
     INNER JOIN site s ON s.SiteID = sr.SiteID
     INNER JOIN payroll_rate pr ON pr.PayrollRateID = sr.PayrollRateID
     INNER JOIN agency_position ap ON ap.AgencyPositionID = pr.AgencyPositionID
     WHERE ap.AgencyID = ? AND s.ClientID = ? AND sr.SiteID = ?
       AND sr.Status = 'Active' AND s.Status = 'Active' AND pr.Status = 'Active'
     ORDER BY sr.SiteRateID DESC LIMIT 1`,
    [agencyId, clientId, siteId]
  )
  if (!siteRate) throw createError({ statusCode: 400, statusMessage: 'This site has no active rate under the selected agency.' })
  const [[site]] = await connection.execute<any[]>('SELECT SiteID FROM site WHERE SiteID = ? AND ClientID = ? AND Status = \'Active\' LIMIT 1', [siteId, clientId])
  if (!site) throw createError({ statusCode: 400, statusMessage: 'Select an active site belonging to the selected client.' })
}

async function ensureUniqueBatch(connection: any, agencyId: number, siteId: number, periodStart: string, periodEnd: string, exceptId?: number) {
  const sql = `SELECT BatchID FROM attendance_dtr WHERE AgencyID = ? AND SiteID = ? AND PeriodStart = ? AND PeriodEnd = ?${exceptId ? ' AND BatchID <> ?' : ''} LIMIT 1`
  const [rows] = await connection.execute<any[]>(sql, exceptId ? [agencyId, siteId, periodStart, periodEnd, exceptId] : [agencyId, siteId, periodStart, periodEnd])
  if (rows[0]) throw createError({ statusCode: 409, statusMessage: 'A DTR already exists for this agency, site, and cutoff.' })
}

async function lookups() {
  const [agencies, clients, sites] = await Promise.all([
    pool.execute<any[]>("SELECT AgencyID, AgencyName FROM agency WHERE Status = 'Active' ORDER BY AgencyName").then(([rows]) => rows),
    pool.execute<any[]>(`SELECT DISTINCT ap.AgencyID, s.ClientID, c.ClientName
      FROM site_rate sr
      INNER JOIN site s ON s.SiteID = sr.SiteID
      INNER JOIN payroll_rate pr ON pr.PayrollRateID = sr.PayrollRateID
      INNER JOIN agency_position ap ON ap.AgencyPositionID = pr.AgencyPositionID
      INNER JOIN client c ON c.ClientID = s.ClientID
      WHERE sr.Status = 'Active' AND s.Status = 'Active' AND pr.Status = 'Active' AND c.Status = 'Active'
      ORDER BY c.ClientName`).then(([rows]) => rows),
    pool.execute<any[]>(`SELECT s.SiteID, s.ClientID, s.SiteName, c.ClientName, owner.AgencyID
      FROM site s INNER JOIN client c ON c.ClientID = s.ClientID
      INNER JOIN site_agency owner ON owner.SiteID=s.SiteID AND owner.Status='Active'
      WHERE s.Status = 'Active' AND c.Status = 'Active' ORDER BY c.ClientName, s.SiteName`).then(([rows]) => rows)
  ])
  return { agencies, clients, sites }
}

export async function listDtrs(event: any) {
  const session = requireSession(event); void session.sub
  const query = getQuery(event) as Record<string, string | undefined>
  return coalesceRead('dtr-directory:'+JSON.stringify(query),async()=>{
  const filters: string[] = []
  const values: any[] = []
  if (query.agencyId) { filters.push('d.AgencyID = ?'); values.push(positiveId(query.agencyId, 'Agency')) }
  if (query.clientId) { filters.push('d.ClientID = ?'); values.push(positiveId(query.clientId, 'Client')) }
  if (query.siteId) { filters.push('d.SiteID = ?'); values.push(positiveId(query.siteId, 'Site')) }
  if (query.periodStart) { filters.push('d.PeriodStart = ?'); values.push(date(query.periodStart, 'Period start')) }
  if (query.periodEnd) { filters.push('d.PeriodEnd = ?'); values.push(date(query.periodEnd, 'Period end')) }
  filters.push(...listSearch(query.search, ['CAST(d.BatchID AS CHAR)', 'c.ClientName', 's.SiteName', 'a.AgencyName'], values))
  const request = listPage(query)
  let meta: ReturnType<typeof pagination> | undefined
  if (request) {
    const from = `FROM attendance_dtr d INNER JOIN agency a ON a.AgencyID=d.AgencyID INNER JOIN client c ON c.ClientID=d.ClientID INNER JOIN site s ON s.SiteID=d.SiteID${filters.length ? ' WHERE '+filters.join(' AND ') : ''}`
    const [[count]] = await pool.execute<any[]>(`SELECT COUNT(*) AS Total ${from}`, values)
    meta = pagination(Number(count.Total), request)
    const [page] = await pool.execute<any[]>(`SELECT d.BatchID ${from} ORDER BY d.PeriodStart DESC,d.BatchID DESC LIMIT ? OFFSET ?`, [...values,meta.pageSize,(meta.page-1)*meta.pageSize])
    // Restrict attendance aggregates to this batch, rather than grouping all history first.
    filters.splice(0,filters.length,`d.BatchID IN (${page.length ? page.map(() => '?').join(',') : 'NULL'})`)
    values.splice(0,values.length,...page.map(row => row.BatchID))
  }
  const sql = request ? `SELECT d.BatchID,d.AgencyID,a.AgencyName,d.ClientID,c.ClientName,d.SiteID,s.SiteName,d.PeriodStart,d.PeriodEnd,d.Status,d.CreatedAt,
    CASE WHEN a.LogoData IS NULL THEN 0 ELSE 1 END AS AgencyHasLogo,
    CASE WHEN s.LogoData IS NULL THEN 0 ELSE 1 END AS SiteHasLogo,
    (SELECT COUNT(*) FROM attendance_dtr_employee roster WHERE roster.BatchID=d.BatchID) AS PeopleCount,
    COALESCE(totals.RegularHours,0) AS RegularHours,COALESCE(totals.OTHours,0) AS OTHours,COALESCE(totals.NightDiffHours,0) AS NightDiffHours
    FROM attendance_dtr d JOIN agency a ON a.AgencyID=d.AgencyID JOIN client c ON c.ClientID=d.ClientID JOIN site s ON s.SiteID=d.SiteID
    LEFT JOIN (SELECT BatchID,SUM(RegularHours) AS RegularHours,SUM(OTHours) AS OTHours,SUM(NightDiffHours) AS NightDiffHours
      FROM attendance WHERE BatchID IN (${values.length?values.map(()=>'?').join(','):'NULL'}) GROUP BY BatchID) totals ON totals.BatchID=d.BatchID
    WHERE ${filters.join(' AND ')} ORDER BY d.PeriodStart DESC,d.BatchID DESC`
    : `SELECT d.BatchID, d.AgencyID, a.AgencyName, d.ClientID, c.ClientName, d.SiteID, s.SiteName, d.PeriodStart, d.PeriodEnd, d.Status, d.CreatedAt,
    MAX(CASE WHEN a.LogoData IS NULL THEN 0 ELSE 1 END) AS AgencyHasLogo,
    MAX(CASE WHEN s.LogoData IS NULL THEN 0 ELSE 1 END) AS SiteHasLogo,
    (SELECT COUNT(*) FROM attendance_dtr_employee roster WHERE roster.BatchID = d.BatchID) AS PeopleCount,
    COALESCE(SUM(at.RegularHours), 0) AS RegularHours, COALESCE(SUM(at.OTHours), 0) AS OTHours, COALESCE(SUM(at.NightDiffHours), 0) AS NightDiffHours
    FROM attendance_dtr d INNER JOIN agency a ON a.AgencyID = d.AgencyID INNER JOIN client c ON c.ClientID = d.ClientID INNER JOIN site s ON s.SiteID = d.SiteID
    LEFT JOIN attendance at ON at.BatchID = d.BatchID ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
    GROUP BY d.BatchID ORDER BY d.PeriodStart DESC, d.BatchID DESC`
  const [[items], lookupData] = await Promise.all([pool.execute<any[]>(sql, request?[...values,...values]:values), (!request || query.includeLookups !== '0') ? lookups() : Promise.resolve({})])
  return { items, ...lookupData, ...(meta ? {pagination:meta} : {}) }
  })
}

export async function createDtr(event: any) {
  const session = requireSession(event)
  const body = await readBody<DtrBody>(event) || {}
  const agencyId = positiveId(body.AgencyID, 'Agency'), clientId = positiveId(body.ClientID, 'Client'), siteId = positiveId(body.SiteID, 'Site')
  const periodStart = date(body.PeriodStart, 'Period start'), periodEnd = date(body.PeriodEnd, 'Period end')
  if (periodStart > periodEnd) throw createError({ statusCode: 400, statusMessage: 'Period end must not be before period start.' })
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    await validateAssignment(connection, agencyId, clientId, siteId)
    await ensureUniqueBatch(connection, agencyId, siteId, periodStart, periodEnd)
    const [result] = await connection.execute<any>('INSERT INTO attendance_dtr (AgencyID, ClientID, SiteID, PeriodStart, PeriodEnd, Status, CreatedBy) VALUES (?, ?, ?, ?, ?, \'Draft\', ?)', [agencyId, clientId, siteId, periodStart, periodEnd, session.sub])
    await syncPermanentSiteEmployees(connection, { BatchID: result.insertId, AgencyID: agencyId, ClientID: clientId, SiteID: siteId, PeriodStart: periodStart, PeriodEnd: periodEnd, Status: 'Draft' }, session.sub)
    await connection.commit()
    return { id: result.insertId }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function updateDtr(event: any) {
  const session = requireSession(event); void session.sub
  const id = batchId(event); const body = await readBody<DtrBody>(event) || {}
  const agencyId = positiveId(body.AgencyID, 'Agency'), clientId = positiveId(body.ClientID, 'Client'), siteId = positiveId(body.SiteID, 'Site')
  const periodStart = date(body.PeriodStart, 'Period start'), periodEnd = date(body.PeriodEnd, 'Period end')
  if (periodStart > periodEnd) throw createError({ statusCode: 400, statusMessage: 'Period end must not be before period start.' })
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [[current]] = await connection.execute<any[]>('SELECT Status FROM attendance_dtr WHERE BatchID = ? FOR UPDATE', [id])
    if (!current) throw createError({ statusCode: 404, statusMessage: 'DTR not found.' })
    if (String(current.Status).startsWith('Computed') || current.Status === 'Locked' || current.Status === 'Approved') throw createError({ statusCode: 409, statusMessage: 'This DTR is already computed or locked and cannot be edited.' })
    await validateAssignment(connection, agencyId, clientId, siteId)
    await ensureUniqueBatch(connection, agencyId, siteId, periodStart, periodEnd, id)
    await connection.execute('UPDATE attendance_dtr SET AgencyID = ?, ClientID = ?, SiteID = ?, PeriodStart = ?, PeriodEnd = ?, Status = \'Draft\' WHERE BatchID = ?', [agencyId, clientId, siteId, periodStart, periodEnd, id])
    await connection.commit(); return { success: true }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function deleteDtr(event: any) {
  const session = requireSession(event)
  const id = batchId(event); const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [[current]] = await connection.execute<any[]>('SELECT Status, PeriodStart, PeriodEnd FROM attendance_dtr WHERE BatchID = ? FOR UPDATE', [id])
    if (!current) throw createError({ statusCode: 404, statusMessage: 'DTR not found.' })
    if (current.Status !== 'Draft') throw createError({ statusCode: 409, statusMessage: 'Only Draft DTRs can be deleted.' })
    const [[workflowHistory]] = await connection.execute<any[]>(
      'SELECT EventID FROM dtr_workflow_event WHERE BatchID = ? LIMIT 1', [id])
    if (workflowHistory) throw createError({ statusCode: 409, statusMessage: 'This DTR has payroll or billing workflow history and cannot be deleted.' })
    // Only deployments created for this cutoff may leave the fixed timeline.
    // A real, pre-existing deployment can be shared by many DTRs and must survive.
    const [createdDeployments] = await connection.execute<any[]>(`SELECT ed.DeploymentID
      FROM attendance_dtr_employee de INNER JOIN employee_deployment ed ON ed.DeploymentID = de.DeploymentID
      WHERE de.BatchID = ? AND DATE(ed.StartDate) = DATE(?)
        AND ed.Remarks IN ('Created from DTR attendance assignment', 'Set as permanent from DTR assignment')
      FOR UPDATE`, [id, current.PeriodStart])
    const [preservedResult] = await connection.execute<any>(`UPDATE attendance SET BatchID = NULL, UpdatedBy = ?
      WHERE BatchID = ? AND AttendanceStatus IN (${employeeStatusAttendanceStatuses.map(() => '?').join(', ')})`, [session.sub, id, ...employeeStatusAttendanceStatuses])
    const [attendanceResult] = await connection.execute<any>('DELETE FROM attendance WHERE BatchID = ?', [id])
    await connection.execute<any>('DELETE FROM attendance_dtr WHERE BatchID = ?', [id])
    let removedDtrCreatedDeployments = 0
    for (const deployment of createdDeployments) {
      const [result] = await connection.execute<any>(`UPDATE employee_deployment ed
        SET ed.IsPermanentSite = 0, ed.EndDate = COALESCE(ed.EndDate, DATE(?))
        WHERE ed.DeploymentID = ?
          AND NOT EXISTS (SELECT 1 FROM attendance_dtr_employee de WHERE de.DeploymentID = ed.DeploymentID)
          AND NOT EXISTS (SELECT 1 FROM attendance at WHERE at.DeploymentID = ed.DeploymentID)`,
      [current.PeriodEnd, deployment.DeploymentID])
      removedDtrCreatedDeployments += result.affectedRows
    }
    await connection.commit(); return { success: true, deleted: true, deletedAttendanceRows: attendanceResult.affectedRows, preservedEmployeeStatusDays: preservedResult.affectedRows, removedDtrCreatedDeployments }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function computeDtr(event: any) {
  const session = requireSession(event); void session.sub
  const id = batchId(event); const body = await readBody<{ target?: unknown }>(event)
  const target = body?.target === 'payroll' || body?.target === 'billing' ? body.target : null
  if (!target) throw createError({ statusCode: 400, statusMessage: 'Compute target must be payroll or billing.' })
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [[current]] = await connection.execute<any[]>('SELECT BatchID, AgencyID, SiteID, PeriodStart, PeriodEnd, Status FROM attendance_dtr WHERE BatchID = ? FOR UPDATE', [id])
    if (!current) throw createError({ statusCode: 404, statusMessage: 'DTR not found.' })
    if (current.Status === 'Locked' || current.Status === 'Approved') throw createError({ statusCode: 409, statusMessage: 'This DTR is locked and cannot be computed.' })
    if (current.Status === 'Computed to Both' || current.Status === (target === 'payroll' ? 'Computed to Payroll' : 'Computed to Billing')) {
      throw createError({ statusCode: 409, statusMessage: `This DTR was already computed to ${target}.` })
    }
    const uncodedWorkCondition = `at.AttendanceID IS NOT NULL
      AND COALESCE(at.AttendanceStatus, 'Present') NOT IN ('Absent', 'Rest Day', 'On-Leave', 'Vacation Leave', 'Reliever', 'Sick Leave', 'Suspended')
      AND at.ShiftCodeID IS NULL AND duty.AttendanceID IS NULL`
    const [roster] = await connection.execute<any[]>(`SELECT de.EmployeeID, e.EmployeeNumber,
        CONCAT_WS(' ', e.FirstName, e.LastName) AS EmployeeName,
        COUNT(DISTINCT at.AttendanceID) AS AttendanceCount,
        COUNT(DISTINCT CASE WHEN ${uncodedWorkCondition} THEN at.AttendanceID END) AS UncodedWorkCount,
        GROUP_CONCAT(DISTINCT CASE WHEN ${uncodedWorkCondition} THEN DATE_FORMAT(at.AttendanceDate, '%Y-%m-%d') END
          ORDER BY at.AttendanceDate SEPARATOR ', ') AS UncodedWorkDates
      FROM attendance_dtr_employee de
      INNER JOIN employee e ON e.EmployeeID = de.EmployeeID
      LEFT JOIN attendance at ON at.BatchID = de.BatchID AND at.EmployeeID = de.EmployeeID
      LEFT JOIN attendance_duty duty ON duty.AttendanceID = at.AttendanceID
      WHERE de.BatchID = ?
      GROUP BY de.EmployeeID, e.EmployeeNumber, e.FirstName, e.LastName
      ORDER BY e.LastName, e.FirstName, de.EmployeeID`, [id])
    if (!roster.length) throw createError({ statusCode: 409, statusMessage: 'Add at least one employee to this DTR before computing it.' })
    const missing = roster.filter((employee: any) => Number(employee.AttendanceCount) === 0)
    if (missing.length) {
      const names = missing.slice(0, 3).map((employee: any) => employee.EmployeeNumber || employee.EmployeeName).join(', ')
      throw createError({ statusCode: 409, statusMessage: `${missing.length} employee${missing.length === 1 ? '' : 's'} in this DTR ${missing.length === 1 ? 'has' : 'have'} no saved attendance for this cutoff (${names}${missing.length > 3 ? ', ...' : ''}). Encode attendance or a no-work status in Edit DTR before computing to ${target}.` })
    }
    const uncoded = roster.filter((employee: any) => Number(employee.UncodedWorkCount) > 0)
    if (uncoded.length) {
      const names = uncoded.slice(0, 3).map((employee: any) => `${employee.EmployeeNumber || employee.EmployeeName}${employee.UncodedWorkDates ? ': ' + employee.UncodedWorkDates : ''}`).join('; ')
      throw createError({ statusCode: 409, statusMessage: `${uncoded.length} employee${uncoded.length === 1 ? '' : 's'} ${uncoded.length === 1 ? 'has' : 'have'} worked attendance without a shift code (${names}${uncoded.length > 3 ? ', ...' : ''}). Select a shift code for the affected dates in Edit DTR before computing to ${target}.` })
    }
    if (current.Status === 'Draft') await restoreDisabledAttendanceOverrides(connection, current, await sitePolicyForBatch(connection, current))
    await syncBatchHolidays(connection, current, session.sub)
    if (target === 'payroll') await assertDtrBtrReady(connection, current)
    const nextStatus = current.Status === 'Computed to Both'
      ? 'Computed to Both'
      : current.Status === 'Computed to Payroll' && target === 'billing' || current.Status === 'Computed to Billing' && target === 'payroll'
        ? 'Computed to Both'
        : target === 'payroll' ? 'Computed to Payroll' : 'Computed to Billing'
    await connection.execute('UPDATE attendance_dtr SET Status = ? WHERE BatchID = ?', [nextStatus, id])
    await readyAdjustmentsForComputedDtr(connection, id, session.sub)
    if (target === 'payroll') {
      await connection.execute(`INSERT INTO payroll_processing_review
        (BatchID, ReviewStatus, SnapshotJson, ApprovedBy, ApprovedAt, RejectedBy, RejectedAt, RejectionReason)
        VALUES (?, 'Pending', NULL, NULL, NULL, NULL, NULL, NULL)
        ON DUPLICATE KEY UPDATE ReviewStatus = 'Pending', SnapshotJson = NULL,
          ApprovedBy = NULL, ApprovedAt = NULL, RejectedBy = NULL, RejectedAt = NULL, RejectionReason = NULL`, [id])
    }
    await recordDtrWorkflowEvent(connection, { batchId: id,
      action: target === 'payroll' ? 'Compute Payroll' : 'Compute Billing',
      previousStatus: current.Status, nextStatus, actorUserId: session.sub })
    await connection.commit(); return { success: true, status: nextStatus }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function dtrSummary(event: any) {
  const session = requireSession(event); void session.sub
  const id = batchId(event)
  const [[batchRows], [summaryRows], [records], [attendanceRows]] = await Promise.all([
    pool.execute<any[]>(`SELECT d.BatchID, d.AgencyID, a.AgencyName, a.AgencyAddress, a.AgencyContact,
      d.ClientID, c.ClientName, d.SiteID, s.SiteName, s.SiteAddress, d.PeriodStart, d.PeriodEnd, d.Status,
      CASE WHEN a.LogoData IS NULL THEN 0 ELSE 1 END AS AgencyHasLogo,
      CASE WHEN s.LogoData IS NULL THEN 0 ELSE 1 END AS SiteHasLogo
      FROM attendance_dtr d
      INNER JOIN agency a ON a.AgencyID = d.AgencyID
      INNER JOIN client c ON c.ClientID = d.ClientID
      INNER JOIN site s ON s.SiteID = d.SiteID
      WHERE d.BatchID = ? LIMIT 1`, [id]),
    pool.execute<any[]>(`SELECT d.BatchID, d.Status,
      (SELECT COUNT(*) FROM attendance_dtr_employee roster WHERE roster.BatchID = d.BatchID) AS PeopleCount,
      COUNT(at.AttendanceID) AS AttendanceCount,
      COALESCE(SUM(at.RegularHours), 0) AS RegularHours, COALESCE(SUM(at.OTHours), 0) AS OTHours, COALESCE(SUM(at.NightDiffHours), 0) AS NightDiffHours,
      COALESCE(SUM(at.LateHours), 0) AS LateHours, COALESCE(SUM(at.UndertimeHours), 0) AS UndertimeHours
      FROM attendance_dtr d LEFT JOIN attendance at ON at.BatchID = d.BatchID WHERE d.BatchID = ? GROUP BY d.BatchID`, [id]),
    pool.execute<any[]>(`SELECT de.EmployeeID, e.EmployeeNumber,
      CONCAT_WS(', ', e.LastName, CONCAT_WS(' ', e.FirstName, e.MiddleName)) AS EmployeeName,
      p.PositionName, de.AttendanceType AS DeploymentType, de.DefaultShiftCodeID
      FROM attendance_dtr_employee de
      INNER JOIN employee e ON e.EmployeeID = de.EmployeeID
      INNER JOIN employee_deployment position_ed ON position_ed.DeploymentID=de.DeploymentID
      INNER JOIN site_rate position_sr ON position_sr.SiteRateID=position_ed.SiteRateID
      INNER JOIN payroll_rate position_pr ON position_pr.PayrollRateID=position_sr.PayrollRateID
      INNER JOIN agency_position ap ON ap.AgencyPositionID = position_pr.AgencyPositionID
      INNER JOIN \`position\` p ON p.PositionID = ap.PositionID
      WHERE de.BatchID = ?
      ORDER BY e.LastName, e.FirstName, e.MiddleName`, [id]),
    pool.execute<any[]>(`SELECT at.EmployeeID, at.AttendanceDate, at.ShiftCodeID, at.AttendanceStatus, at.WorkdayCount, at.IsWDO,
      at.TimeIn, at.TimeOut, ${hourColumns.map(column => `at.${column}`).join(', ')},
      sc.ShiftCode, sc.ShiftType,
      CASE WHEN EXISTS (
        SELECT 1 FROM attendance_duty flexible_duty
        INNER JOIN shift_code flexible_shift ON flexible_shift.ShiftCodeID = flexible_duty.ShiftCodeID
        WHERE flexible_duty.AttendanceID = at.AttendanceID AND flexible_shift.ShiftType = 'Flexible'
      ) AND EXISTS (
        SELECT 1 FROM attendance_duty scheduled_duty
        INNER JOIN shift_code scheduled_shift ON scheduled_shift.ShiftCodeID = scheduled_duty.ShiftCodeID
        WHERE scheduled_duty.AttendanceID = at.AttendanceID AND scheduled_shift.ShiftType <> 'Flexible'
      ) THEN 1 ELSE 0 END AS IsStraightDuty
      FROM attendance at
      LEFT JOIN shift_code sc ON sc.ShiftCodeID = at.ShiftCodeID
      WHERE at.BatchID = ?
      ORDER BY at.EmployeeID, at.AttendanceDate`, [id])
  ])
  const batch = batchRows[0]
  const summary = summaryRows[0]
  if (!batch || !summary) throw createError({ statusCode: 404, statusMessage: 'DTR not found.' })
  return { batch, summary, records, attendanceRows }
}

const hourColumns = ['RegularHours', 'OTHours', 'OTExtHours', 'NightDiffHours', 'RestDayHours', 'RestDayOTHours', 'LegalHolidayHours', 'LegalHolidayOTHours', 'RestDayLegalHolidayHours', 'RestDayLegalHolidayOTHours', 'SpecialHolidayHours', 'SpecialHolidayOTHours', 'RestDaySpecialHolidayHours', 'RestDaySpecialHolidayOTHours', 'LateHours', 'UndertimeHours', 'BreakHours'] as const
type HourColumn = typeof hourColumns[number]
const holidayHourColumns = ['LegalHolidayHours', 'LegalHolidayOTHours', 'RestDayLegalHolidayHours', 'RestDayLegalHolidayOTHours', 'SpecialHolidayHours', 'SpecialHolidayOTHours', 'RestDaySpecialHolidayHours', 'RestDaySpecialHolidayOTHours'] as const
const ordinaryWorkedHourColumns = hourColumns.filter(column => ![...holidayHourColumns, 'LateHours', 'UndertimeHours', 'BreakHours'].includes(column))

// Saved zero-hour placeholders (for example Absent, Rest Day, and Reliever)
// belong in the audit trail, but are not days actually worked.
const workedHourColumns = hourColumns.filter(column => !['LateHours', 'UndertimeHours', 'BreakHours'].includes(column))
const noWorkAttendanceStatuses = new Set(['Absent', 'Rest Day', 'On-Leave', 'Vacation Leave', 'Reliever', 'Sick Leave', 'Suspended'])
const employeeStatusLeaveStatuses = new Set<string>(employeeStatusAttendanceStatuses)

function normalizeAttendanceStatus(value: unknown) {
  const status = String(value ?? '').trim()
  return (attendanceStatuses as readonly string[]).includes(status) ? status : 'Present'
}

function isEmployeeStatusLeave(value: unknown) {
  return employeeStatusLeaveStatuses.has(normalizeAttendanceStatus(value))
}

function workedAttendanceCondition(prefix = '') {
  const field = (column: string) => `${prefix}${column}`
  const paidTime = workedHourColumns.map(column => `COALESCE(${field(column)}, 0) > 0`).join(' OR ')
  return `COALESCE(${field('AttendanceStatus')}, 'Present') NOT IN ('Absent', 'Rest Day', 'On-Leave', 'Vacation Leave', 'Reliever', 'Sick Leave', 'Suspended')
    AND (${paidTime} OR ${field('TimeIn')} IS NOT NULL OR ${field('TimeOut')} IS NOT NULL)`
}

function hours(value: unknown, label: string) {
  if (value === '' || value === undefined || value === null) return 0
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 24) throw createError({ statusCode: 400, statusMessage: `${label} must be between 0 and 24.` })
  return parsed
}
function mysqlDateTime(value: unknown, label: string) {
  if (value === '' || value === undefined || value === null) return null
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) throw createError({ statusCode: 400, statusMessage: `${label} must use YYYY-MM-DD HH:mm.` })
  return `${value.slice(0, 16).replace('T', ' ')}:00`
}
function normalizedOvernightTimeOut(timeIn: string | null, timeOut: string | null, shift: any) {
  if (!timeIn || !timeOut || !shift || String(shift.TimeOut).slice(0, 5) > String(shift.TimeIn).slice(0, 5)) return timeOut
  const start = new Date(timeIn.replace(' ', 'T')), end = new Date(timeOut.replace(' ', 'T'))
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end > start) return timeOut
  if (timeIn.slice(0, 10) !== timeOut.slice(0, 10)) return timeOut
  end.setDate(end.getDate() + 1)
  return end.getFullYear() + '-' + String(end.getMonth() + 1).padStart(2, '0') + '-' + String(end.getDate()).padStart(2, '0') + ' ' + String(end.getHours()).padStart(2, '0') + ':' + String(end.getMinutes()).padStart(2, '0') + ':00'
}
function nightDifferentialHours(timeIn: string | null, timeOut: string | null, enabled: unknown, startTime: unknown, endTime: unknown) {
  if (!enabled || !timeIn || !timeOut || !startTime || !endTime) return 0
  const workStart = new Date(timeIn.replace(' ', 'T')), workEnd = new Date(timeOut.replace(' ', 'T'))
  if (!Number.isFinite(workStart.getTime()) || !Number.isFinite(workEnd.getTime()) || workEnd <= workStart) return 0
  const startClock = String(startTime).slice(0, 5), endClock = String(endTime).slice(0, 5)
  const cursor = new Date(workStart); cursor.setHours(0, 0, 0, 0); cursor.setDate(cursor.getDate() - 1)
  let totalMilliseconds = 0
  while (cursor <= workEnd) {
    const dateValue = cursor.getFullYear() + '-' + String(cursor.getMonth() + 1).padStart(2, '0') + '-' + String(cursor.getDate()).padStart(2, '0')
    const windowStart = new Date(dateValue + 'T' + startClock)
    const windowEnd = new Date(dateValue + 'T' + endClock)
    if (endClock <= startClock) windowEnd.setDate(windowEnd.getDate() + 1)
    const overlapStart = Math.max(workStart.getTime(), windowStart.getTime())
    const overlapEnd = Math.min(workEnd.getTime(), windowEnd.getTime())
    if (overlapEnd > overlapStart) totalMilliseconds += overlapEnd - overlapStart
    cursor.setDate(cursor.getDate() + 1)
  }
  return Math.round((totalMilliseconds / 3600000) * 100) / 100
}
function nightDifferentialWindowHours(startTime: unknown, endTime: unknown) {
  if (!startTime || !endTime) return 0
  const [startHour, startMinute] = String(startTime).slice(0, 5).split(':').map(Number)
  const [endHour, endMinute] = String(endTime).slice(0, 5).split(':').map(Number)
  const start = startHour * 60 + startMinute, end = endHour * 60 + endMinute
  if (![start, end].every(Number.isFinite)) return 0
  const minutes = (end - start + 1440) % 1440
  return (minutes || 1440) / 60
}
async function batchDetail(connection: any, id: number, lock = false) {
  const [[batch]] = await connection.execute<any[]>('SELECT BatchID, AgencyID, ClientID, SiteID, PeriodStart, PeriodEnd, Status FROM attendance_dtr WHERE BatchID = ?' + (lock ? ' FOR UPDATE' : ''), [id])
  if (!batch) throw createError({ statusCode: 404, statusMessage: 'DTR not found.' })
  return batch
}

async function sitePolicyForBatch(connection: any, batch: any) {
  const [[policy]] = await connection.execute<any[]>(`SELECT
      COALESCE(sp.DayShiftNDEnabled, 0) AS DayShiftNDEnabled,
      COALESCE(sp.AutoBreakEnabled, 0) AS AutoBreakEnabled,
      COALESCE(sp.DefaultBreakMinutes, 0) AS DefaultBreakMinutes,
      COALESCE(sp.RelieverPositionOverrideEnabled, 0) AS RelieverPositionOverrideEnabled,
      COALESCE(sp.AutoWDOEnabled, 1) AS AutoWDOEnabled,
      COALESCE(sp.SundayWDOOTEnabled, 0) AS SundayWDOOTEnabled,
      COALESCE(fc.EditableFields, '[]') AS AttendanceEditableFields
    FROM site s
    LEFT JOIN site_policy sp ON sp.SiteID = s.SiteID AND sp.Status = 'Active'
    LEFT JOIN site_attendance_field_control fc ON fc.SiteID = s.SiteID
    WHERE s.SiteID = ?`, [batch.SiteID])
  if (policy) return { ...policy, AttendanceEditableFields: attendanceFieldList(policy.AttendanceEditableFields) }
  return { AttendanceEditableFields: [], DayShiftNDEnabled: 0, AutoBreakEnabled: 0, DefaultBreakMinutes: 0, RelieverPositionOverrideEnabled: 0, AutoWDOEnabled: 1, SundayWDOOTEnabled: 0 }
}

function autoBreakHours(policy: any) {
  if (Number(policy?.AutoBreakEnabled) !== 1) return 0
  return Math.round(Math.max(0, Number(policy?.DefaultBreakMinutes || 0)) / 60 * 100) / 100
}

function applyAutoBreak(values: number[], policy: any) {
  const breakHours = autoBreakHours(policy)
  if (!breakHours) return values
  const result = [...values]
  result[hourColumns.indexOf('BreakHours')] = breakHours
  let remaining = breakHours
  // Deduct the scheduled break before touching time earned beyond the shift.
  // For a 09:00–18:00 shift (8 regular + 1 OT), a one-hour break consumes
  // that scheduled OT hour; a real 18:30 time-out still earns 0.5 extension.
  for (const column of ['OTHours', 'RegularHours', 'OTExtHours'] as const) {
    const index = hourColumns.indexOf(column)
    const deduction = Math.min(Math.max(0, Number(result[index] || 0)), remaining)
    result[index] = Math.round((Number(result[index] || 0) - deduction) * 100) / 100
    remaining = Math.round((remaining - deduction) * 100) / 100
    if (!remaining) break
  }
  return result
}

function isDayShift(shift: any) { return ['DS', 'DAY'].includes(String(shift?.ShiftType || '').toUpperCase()) }

function shiftNightDifferentialHours(timeIn: string | null, timeOut: string | null, shift: any, policy: any) {
  // DS is the site's exception: the enabled site policy uses the standard
  // statutory window. All other shift types remain fully shift-code based.
  if (isDayShift(shift)) return nightDifferentialHours(timeIn, timeOut, Number(policy?.DayShiftNDEnabled) === 1, '22:00', '06:00')
  return nightDifferentialHours(timeIn, timeOut, shift?.NDEnabled, shift?.NDStartTime, shift?.NDEndTime)
}

export async function getDtrSitePolicy(event: any) {
  const session = requireSession(event); void session.sub
  const batch = await batchDetail(pool, batchId(event))
  return { batch, policy: await sitePolicyForBatch(pool, batch), specialHolidays: await specialHolidayOptionsForBatch(pool, batch) }
}

export async function updateDtrSitePolicy(event: any) {
  const session = requireSession(event)
  const id = batchId(event), body = await readBody<Record<string, unknown>>(event) || {}
  if (body.FieldControlsOnly === true) return updateAttendanceFieldControls(id, body, session.sub)
  const dayShiftNDEnabled = optionalBoolean(body.DayShiftNDEnabled, 'Day shift Night Differential')
  const autoBreakEnabled = optionalBoolean(body.AutoBreakEnabled, 'Automatic break')
  const relieverPositionOverrideEnabled = optionalBoolean(body.RelieverPositionOverrideEnabled, 'Reliever position override')
  const requestedAutoWDOEnabled = optionalBoolean(body.AutoWDOEnabled, 'Automatic WDO')
  const requestedSundayWDOOTEnabled = optionalBoolean(body.SundayWDOOTEnabled, 'Sunday WDO OT')
  const requestedSpecialHolidayIds = body.SpecialHolidayIDs
  if (dayShiftNDEnabled === null || autoBreakEnabled === null || relieverPositionOverrideEnabled === null || body.DefaultBreakMinutes === undefined) throw createError({ statusCode: 400, statusMessage: 'Day shift Night Differential, automatic break, reliever position override, and break minutes are required.' })
  if (requestedSpecialHolidayIds !== undefined && !Array.isArray(requestedSpecialHolidayIds)) throw createError({ statusCode: 400, statusMessage: 'Special Holiday selections must be a list.' })
  const specialHolidayIds = requestedSpecialHolidayIds === undefined ? null : [...new Set(requestedSpecialHolidayIds.map(value => positiveId(value, 'Special Holiday')))]
  const defaultBreakMinutes = wholeMinutes(body.DefaultBreakMinutes, 'Break minutes')
  if (autoBreakEnabled && defaultBreakMinutes === 0) throw createError({ statusCode: 400, statusMessage: 'Enter break minutes before enabling the automatic break.' })
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    await connection.execute('SELECT SiteID FROM site WHERE SiteID = ? FOR UPDATE', [batch.SiteID])
    const currentPolicy = await sitePolicyForBatch(connection, batch)
    const autoWDOEnabled = requestedAutoWDOEnabled ?? Number(currentPolicy.AutoWDOEnabled) === 1
    const sundayWDOOTEnabled = requestedSundayWDOOTEnabled ?? Number(currentPolicy.SundayWDOOTEnabled) === 1
    await connection.execute(`INSERT INTO site_policy
      (SiteID, NDEnabled, NDStartTime, NDEndTime, DayShiftNDEnabled, AutoBreakEnabled, DefaultBreakMinutes, RelieverPositionOverrideEnabled, AutoWDOEnabled, SundayWDOOTEnabled, GraceMinutes, LateAfterMinutes, ComputeLate, ComputeUndertime, ComputeOT, ComputeHoliday, ComputeRestDay, Status)
      SELECT s.SiteID, COALESCE(v.NDEnabled, 0), v.NDStartTime, v.NDEndTime, ?, ?, ?, ?, ?, ?, COALESCE(v.GraceMinutes, 0), COALESCE(v.LateAfterMinutes, 0), COALESCE(v.ComputeLate, 1), COALESCE(v.ComputeUndertime, 1), COALESCE(v.ComputeOT, 1), COALESCE(v.ComputeHoliday, 1), COALESCE(v.ComputeRestDay, 1), 'Active'
      FROM site s LEFT JOIN vw_effective_site_policy v ON v.SiteID = s.SiteID
      WHERE s.SiteID = ?
      ON DUPLICATE KEY UPDATE DayShiftNDEnabled = VALUES(DayShiftNDEnabled), AutoBreakEnabled = VALUES(AutoBreakEnabled), DefaultBreakMinutes = VALUES(DefaultBreakMinutes), RelieverPositionOverrideEnabled = VALUES(RelieverPositionOverrideEnabled), AutoWDOEnabled = VALUES(AutoWDOEnabled), SundayWDOOTEnabled = VALUES(SundayWDOOTEnabled), Status = 'Active'`,
    [dayShiftNDEnabled ? 1 : 0, autoBreakEnabled ? 1 : 0, defaultBreakMinutes, relieverPositionOverrideEnabled ? 1 : 0, autoWDOEnabled ? 1 : 0, sundayWDOOTEnabled ? 1 : 0, batch.SiteID])
    if (specialHolidayIds !== null) {
      const availableSpecialHolidays = await specialHolidayOptionsForBatch(connection, batch)
      await saveSpecialHolidaySelections(connection, batch, availableSpecialHolidays, specialHolidayIds, session.sub)
    }
    const policy = await sitePolicyForBatch(connection, batch)
    const recalculatedDayShiftRecords = await syncDayShiftNightDifferential(connection, batch, policy, session.sub)
    await syncBatchHolidays(connection, batch, session.sub)
    const [enrollments] = await connection.execute<any[]>('SELECT EmployeeID FROM attendance_dtr_employee WHERE BatchID = ?', [batch.BatchID])
    for (const enrollment of enrollments) await syncAutoWdo(connection, batch, Number(enrollment.EmployeeID), policy)
    const specialHolidays = await specialHolidayOptionsForBatch(connection, batch)
    await connection.commit()
    return { success: true, policy, specialHolidays, recalculatedDayShiftRecords, recalculatedWdoEmployees: enrollments.length }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

function checkedManualOverrides(value: unknown, policy: any) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw createError({ statusCode: 400, statusMessage: 'Manual field overrides must be an object.' })
  const parsed = attendanceOverrideMap(value), allowed = new Set(attendanceFieldList(policy.AttendanceEditableFields))
  for (const [key, amount] of Object.entries(value)) {
    if (!(key in parsed) || typeof amount !== 'number' || !allowed.has(key as any)) throw createError({ statusCode: 400, statusMessage: `Manual editing is disabled or the value is invalid for ${key}.` })
  }
  return parsed
}

async function applySavedAttendanceOverrides(connection: any, batch: any, policy?: any, employeeId?: number) {
  if (batch.Status !== 'Draft') return
  const [records] = await connection.execute<any[]>(`SELECT AttendanceID, AttendanceStatus, ManualFieldOverrides, IsWDO, ${hourColumns.join(', ')} FROM attendance WHERE BatchID = ? AND ManualFieldOverrides IS NOT NULL${employeeId ? ' AND EmployeeID = ?' : ''} FOR UPDATE`, employeeId ? [batch.BatchID, employeeId] : [batch.BatchID])
  if (!records.length) return
  const settings = policy || await sitePolicyForBatch(connection, batch)
  for (const record of records) {
    if (noWorkAttendanceStatuses.has(normalizeAttendanceStatus(record.AttendanceStatus))) continue
    const manual = permittedAttendanceOverrides(record.ManualFieldOverrides, settings.AttendanceEditableFields)
    const entries = Object.entries(manual)
    if (!entries.length) continue
    const changed = entries.filter(([key, value]) => Number(record[key]) !== Number(value))
    const updates = changed.map(([key]) => `${key} = ?`), values: any[] = changed.map(([, value]) => value)
    if (entries.some(([key]) => key.startsWith('RestDay'))) {
      const merged = { ...record, ...manual }
      const isWdo = ['RestDayHours', 'RestDayOTHours', 'RestDayLegalHolidayHours', 'RestDayLegalHolidayOTHours', 'RestDaySpecialHolidayHours', 'RestDaySpecialHolidayOTHours'].some(key => Number(merged[key]) > 0) ? 1 : 0
      if (Number(record.IsWDO) !== isWdo) { updates.push('IsWDO = ?'); values.push(isWdo) }
    }
    if (!updates.length) continue
    await connection.execute(`UPDATE attendance SET ${updates.join(', ')} WHERE AttendanceID = ?`, [...values, record.AttendanceID])
  }
}

async function restoreDisabledAttendanceOverrides(connection: any, batch: any, policy: any) {
  if (batch.Status !== 'Draft') return 0
  const [records] = await connection.execute<any[]>(`SELECT at.*, DATE_FORMAT(at.TimeIn, '%Y-%m-%d %H:%i:%s') AS InputTimeIn, DATE_FORMAT(at.TimeOut, '%Y-%m-%d %H:%i:%s') AS InputTimeOut, sc.ShiftType, sc.TimeIn AS ScheduledTimeIn, sc.TimeOut AS ScheduledTimeOut, sc.RegularHours AS ScheduledRegularHours, sc.RegularOTCap, sc.NDEnabled, sc.NDStartTime, sc.NDEndTime
    FROM attendance at LEFT JOIN shift_code sc ON sc.ShiftCodeID = at.ShiftCodeID
    WHERE at.BatchID = ? AND at.ManualFieldOverrides IS NOT NULL FOR UPDATE`, [batch.BatchID])
  let changed = 0
  for (const record of records) {
    const previous = attendanceOverrideMap(record.ManualFieldOverrides)
    const noWork = noWorkAttendanceStatuses.has(normalizeAttendanceStatus(record.AttendanceStatus))
    const manual = noWork ? {} : permittedAttendanceOverrides(previous, policy.AttendanceEditableFields)
    if (!noWork && Object.keys(previous).every(key => key in manual)) continue
    let automatic = hourColumns.map(column => Number(record[column] || 0))
    const timeIn = mysqlDateTime(record.InputTimeIn, 'Time in'), timeOut = mysqlDateTime(record.InputTimeOut, 'Time out')
    if (record.ShiftCodeID && timeIn && timeOut) {
      const shift = { ...record, TimeIn: record.ScheduledTimeIn, TimeOut: record.ScheduledTimeOut, RegularHours: record.ScheduledRegularHours }
      automatic = applyAutoBreak(importedDutyHours(shift, databaseDate(record.AttendanceDate), timeIn, timeOut, policy), policy)
    } else if (!record.ShiftCodeID) {
      const [[duty]] = await connection.execute<any[]>(`SELECT ${['RegularHours','OTHours','OTExtHours','NightDiffHours','LateHours','UndertimeHours'].map(column => `COALESCE(SUM(${column}),0) AS ${column}`).join(', ')} FROM attendance_duty WHERE AttendanceID = ?`, [record.AttendanceID])
      automatic = applyAutoBreak(hourColumns.map(column => Number(duty?.[column] || 0)), policy)
    }
    if (noWorkAttendanceStatuses.has(normalizeAttendanceStatus(record.AttendanceStatus))) automatic = hourColumns.map(() => 0)
    const reconciled = reconcileAttendanceAllocations({ ...Object.fromEntries(hourColumns.map((key,index) => [key,automatic[index]])), TimeIn: timeIn, TimeOut: timeOut }, manual, policy)
    automatic = hourColumns.map(key => Number(reconciled[key] || 0))
    await connection.execute(`UPDATE attendance SET ${hourColumns.map(column => `${column} = ?`).join(', ')}, ManualFieldOverrides = ? WHERE AttendanceID = ?`, [...automatic, Object.keys(manual).length ? JSON.stringify(manual) : null, record.AttendanceID])
    changed++
  }
  return changed
}

async function updateAttendanceFieldControls(id: number, body: any, actorId: number) {
  const fields = attendanceFieldList(body.AttendanceEditableFields)
  if (!Array.isArray(body.AttendanceEditableFields) || fields.length !== body.AttendanceEditableFields.length) throw createError({ statusCode: 400, statusMessage: 'Choose only supported attendance fields, without duplicates.' })
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    await connection.execute(`INSERT INTO site_attendance_field_control (SiteID, EditableFields, UpdatedBy) VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE EditableFields = VALUES(EditableFields), UpdatedBy = VALUES(UpdatedBy)`, [batch.SiteID, JSON.stringify(fields), actorId])
    const policy = await sitePolicyForBatch(connection, batch)
    const restoredRecords = await restoreDisabledAttendanceOverrides(connection, batch, policy)
    await syncDayShiftNightDifferential(connection, batch, policy, actorId)
    await syncBatchHolidays(connection, batch, actorId)
    const [enrollments] = await connection.execute<any[]>('SELECT EmployeeID FROM attendance_dtr_employee WHERE BatchID = ?', [id])
    for (const row of enrollments) await syncAutoWdo(connection, batch, Number(row.EmployeeID), policy)
    await applySavedAttendanceOverrides(connection, batch, policy)
    await connection.commit()
    return { success: true, policy, restoredRecords }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

async function syncPermanentSiteEmployees(connection: any, batch: any, createdBy: unknown) {
  if (batch.Status !== 'Draft') return
  const [permanentEmployees] = await connection.execute<any[]>(`SELECT ed.EmployeeID, ed.DeploymentID, ed.DeploymentType
    FROM employee_deployment ed
    INNER JOIN employee e ON e.EmployeeID = ed.EmployeeID
    INNER JOIN site_rate sr ON sr.SiteRateID = ed.SiteRateID
    INNER JOIN payroll_rate pr ON pr.PayrollRateID = sr.PayrollRateID
    INNER JOIN agency_position ap ON ap.AgencyPositionID = pr.AgencyPositionID
    WHERE ed.IsPermanentSite = 1 AND ed.DeploymentType = 'Regular' AND e.Status = 'Active' AND ap.AgencyID = ? AND sr.SiteID = ? AND ed.SiteID = ?
      AND ed.StartDate <= ? AND (ed.EndDate IS NULL OR ed.EndDate >= ?)
      AND NOT EXISTS (SELECT 1 FROM attendance_dtr_employee_exclusion excluded WHERE excluded.BatchID=? AND excluded.EmployeeID=ed.EmployeeID)
    ORDER BY ed.StartDate DESC, ed.DeploymentID DESC`, [batch.AgencyID, batch.SiteID, batch.SiteID, batch.PeriodEnd, batch.PeriodStart, batch.BatchID])
  const synchronized = new Set<number>()
  for (const employee of permanentEmployees) {
    if (synchronized.has(Number(employee.EmployeeID))) continue
    synchronized.add(Number(employee.EmployeeID))
    await connection.execute(`INSERT INTO attendance_dtr_employee (BatchID, EmployeeID, DeploymentID, AttendanceType, IsPermanentSite, CreatedBy)
      VALUES (?, ?, ?, ?, 1, ?)
      ON DUPLICATE KEY UPDATE DeploymentID = VALUES(DeploymentID)`, [batch.BatchID, employee.EmployeeID, employee.DeploymentID, employee.DeploymentType, createdBy])
  }
  await attachPendingEmployeeStatuses(connection, batch, createdBy)
}

async function matchingDtrRate(connection: any, employeeId: number, batch: any) {
  const [[historical]] = await connection.execute<any[]>(`SELECT ed.SiteRateID FROM employee_deployment ed
    INNER JOIN site_rate sr ON sr.SiteRateID=ed.SiteRateID
    INNER JOIN payroll_rate pr ON pr.PayrollRateID=sr.PayrollRateID
    INNER JOIN agency_position ap ON ap.AgencyPositionID=pr.AgencyPositionID
    WHERE ed.EmployeeID=? AND ed.SiteID=? AND ap.AgencyID=? AND ed.IsPermanentSite=1
      AND ed.StartDate<=? AND (ed.EndDate IS NULL OR ed.EndDate>=?)
    ORDER BY ed.StartDate DESC, ed.DeploymentID DESC LIMIT 1`, [employeeId, batch.SiteID, batch.AgencyID, batch.PeriodEnd, batch.PeriodStart])
  if (historical) return historical
  const [[rate]] = await connection.execute<any[]>(`SELECT sr.SiteRateID
    FROM employee e
    INNER JOIN payroll_rate employeeRate ON employeeRate.AgencyPositionID = e.AgencyPositionID
    INNER JOIN site_rate sr ON sr.PayrollRateID = employeeRate.PayrollRateID
    WHERE e.EmployeeID = ? AND sr.SiteID = ?
      AND sr.Status = 'Active' AND employeeRate.Status = 'Active'
    ORDER BY employeeRate.EffectiveDate DESC, sr.SiteRateID DESC LIMIT 1`, [employeeId, batch.SiteID])
  if (!rate) throw createError({ statusCode: 400, statusMessage: 'This employee has no active matching site rate for the DTR site.' })
  return rate
}

async function matchingWorkPositionRate(connection: any, batch: any, agencyPositionId: number, attendanceDate: string) {
  const [[rate]] = await connection.execute<any[]>(`SELECT ap.AgencyPositionID, sr.SiteRateID, p.PositionName,
      ${effectiveAmountSql('payroll-rate', 'pr', 'RegularRate', 'DATE(?)')} AS PayrollRegularRate,
      ${effectiveAmountSql('billing-rate', 'br', 'RegularRate', 'DATE(?)')} AS BillingRegularRate
    FROM site_rate sr
    INNER JOIN payroll_rate pr ON pr.PayrollRateID = sr.PayrollRateID
    INNER JOIN billing_rate br ON br.BillingRateID = sr.BillingRateID
    INNER JOIN agency_position ap ON ap.AgencyPositionID = pr.AgencyPositionID
    INNER JOIN \`position\` p ON p.PositionID = ap.PositionID
    WHERE ap.AgencyPositionID = ? AND ap.AgencyID = ? AND sr.SiteID = ?
      AND sr.Status = 'Active' AND pr.Status = 'Active' AND br.Status = 'Active' AND p.Status = 'Active'
      AND (pr.EffectiveDate IS NULL OR DATE(pr.EffectiveDate) <= ?)
      AND (br.EffectiveDate IS NULL OR DATE(br.EffectiveDate) <= ?)
    ORDER BY pr.EffectiveDate DESC, br.EffectiveDate DESC, sr.SiteRateID DESC LIMIT 1`, [attendanceDate, attendanceDate, agencyPositionId, batch.AgencyID, batch.SiteID, attendanceDate, attendanceDate])
  if (!rate) throw createError({ statusCode: 400, statusMessage: 'This position has no active site payroll and billing rate for the attendance date.' })
  return rate
}

function workPositionValues(rate: any) {
  return rate ? [rate.AgencyPositionID, rate.SiteRateID, rate.PositionName, rate.PayrollRegularRate, rate.BillingRegularRate] : [null, null, null, null, null]
}

async function applyWorkPositionThrough(connection: any, batch: any, employeeId: number, startDate: string, endDate: string, agencyPositionId: number, updatedBy: unknown) {
  const [rows] = await connection.execute<any[]>(`SELECT AttendanceID, AttendanceDate, WorkAgencyPositionID FROM attendance
    WHERE BatchID = ? AND EmployeeID = ? AND AttendanceDate BETWEEN ? AND ?
      AND ${workedAttendanceCondition()} FOR UPDATE`, [batch.BatchID, employeeId, startDate, endDate])
  let updatedRows = 0
  for (const row of rows) {
    if (Number(row.WorkAgencyPositionID) === agencyPositionId) continue
    const rate = await matchingWorkPositionRate(connection, batch, agencyPositionId, databaseDate(row.AttendanceDate))
    await connection.execute(`UPDATE attendance SET WorkAgencyPositionID = ?, WorkSiteRateID = ?, WorkPositionName = ?, WorkPayrollRegularRate = ?, WorkBillingRegularRate = ?, UpdatedBy = ? WHERE AttendanceID = ?`, [...workPositionValues(rate), updatedBy, row.AttendanceID])
    updatedRows++
  }
  return updatedRows
}

async function applyWorkPositionDates(connection: any, batch: any, employeeId: number, attendanceDates: string[], agencyPositionId: number, updatedBy: unknown) {
  const [rows] = await connection.execute<any[]>(`SELECT AttendanceID, AttendanceDate, WorkAgencyPositionID FROM attendance
    WHERE BatchID = ? AND EmployeeID = ? AND AttendanceDate IN (${attendanceDates.map(() => '?').join(', ')})
      AND ${workedAttendanceCondition()} FOR UPDATE`, [batch.BatchID, employeeId, ...attendanceDates])
  let updatedRows = 0
  for (const row of rows) {
    if (Number(row.WorkAgencyPositionID) === agencyPositionId) continue
    const rate = await matchingWorkPositionRate(connection, batch, agencyPositionId, databaseDate(row.AttendanceDate))
    await connection.execute(`UPDATE attendance SET WorkAgencyPositionID = ?, WorkSiteRateID = ?, WorkPositionName = ?, WorkPayrollRegularRate = ?, WorkBillingRegularRate = ?, UpdatedBy = ? WHERE AttendanceID = ?`, [...workPositionValues(rate), updatedBy, row.AttendanceID])
    updatedRows++
  }
  return updatedRows
}

async function promoteDtrEmployeeToPermanentSite(connection: any, batch: any, employeeId: number, deploymentType: 'Regular' | 'Reliever', currentDeploymentId: number | null, createdBy: unknown) {
  // The employee lock serializes fixed-post changes across different site DTRs.
  const [[employee]] = await connection.execute<any[]>(`SELECT e.EmployeeID, ap.AgencyID, DATE_FORMAT(e.LastRehireDate, '%Y-%m-%d') AS LastRehireDate FROM employee e
    INNER JOIN agency_position ap ON ap.AgencyPositionID=e.AgencyPositionID
    WHERE e.EmployeeID=? AND e.Status='Active' FOR UPDATE`, [employeeId])
  if (!employee || Number(employee.AgencyID) !== Number(batch.AgencyID)) throw createError({ statusCode: 400, statusMessage: 'Select an active employee under this DTR agency. Agency transfers are managed from Employee List.' })
  if (employee.LastRehireDate && employee.LastRehireDate > databaseDate(batch.PeriodEnd)) throw createError({ statusCode: 409, statusMessage: 'This DTR ends before the employee return date.' })
  if (employee.LastRehireDate && employee.LastRehireDate > databaseDate(batch.PeriodStart)) batch = { ...batch, PeriodStart: employee.LastRehireDate }
  const rate = await matchingDtrRate(connection, employeeId, batch)
  // A backdated cutoff cannot turn into an ongoing assignment across a later
  // original deployment. Its fixed period ends immediately before that move.
  const [[nextPermanent]] = await connection.execute<any[]>(`SELECT StartDate FROM employee_deployment
    WHERE EmployeeID = ? AND IsPermanentSite = 1 AND StartDate > ?
    ORDER BY StartDate ASC, DeploymentID ASC LIMIT 1 FOR UPDATE`, [employeeId, batch.PeriodStart])
  const nextPermanentStart = nextPermanent ? databaseDate(nextPermanent.StartDate) : null
  if (nextPermanentStart && nextPermanentStart <= databaseDate(batch.PeriodEnd)) {
    throw createError({ statusCode: 409, statusMessage: 'A later fixed deployment already starts within this DTR cutoff.' })
  }
  const [otherFixed] = await connection.execute<any[]>(`SELECT ed.DeploymentID, ed.SiteID, ed.StartDate, ap.AgencyID
    FROM employee_deployment ed INNER JOIN site_rate sr ON sr.SiteRateID=ed.SiteRateID
    INNER JOIN payroll_rate pr ON pr.PayrollRateID=sr.PayrollRateID
    INNER JOIN agency_position ap ON ap.AgencyPositionID=pr.AgencyPositionID
    WHERE ed.EmployeeID=? AND ed.IsPermanentSite=1 AND ed.StartDate<=?
      AND (ed.EndDate IS NULL OR ed.EndDate>=?) AND (ed.SiteID<>? OR ed.SiteRateID<>?)
    ORDER BY ed.StartDate DESC, ed.DeploymentID DESC FOR UPDATE`,
  [employeeId, batch.PeriodStart, batch.PeriodStart, batch.SiteID, rate.SiteRateID])
  if (otherFixed.length > 1) throw createError({ statusCode: 409, statusMessage: 'Overlapping fixed postings must be reviewed in Deployment History before adding a new fixed post.' })
  for (const previous of otherFixed) {
    if (Number(previous.AgencyID) !== Number(batch.AgencyID)) throw createError({ statusCode: 409, statusMessage: 'The existing fixed posting belongs to another agency. Use Employee List for an agency transfer.' })
    if (databaseDate(previous.StartDate) >= databaseDate(batch.PeriodStart)) throw createError({ statusCode: 409, statusMessage: 'Another fixed posting starts on this cutoff start date. Review its deployment dates before adding a second fixed post.' })
    const checks: [string, any[], string][] = [
      ['SELECT AttendanceID FROM attendance WHERE DeploymentID=? AND AttendanceDate>=? LIMIT 1 FOR UPDATE', [previous.DeploymentID, batch.PeriodStart], 'Attendance already exists at the previous fixed posting on or after this cutoff starts. Review it before adding the new fixed post.'],
      ["SELECT PayrollID FROM payroll WHERE DeploymentID=? AND EndDate>=? AND Status<>'Cancelled' LIMIT 1 FOR UPDATE", [previous.DeploymentID, batch.PeriodStart], 'Payroll already covers the previous fixed posting from this cutoff onward. Review it before adding the new fixed post.'],
      ["SELECT d.BatchID FROM attendance_dtr_employee de INNER JOIN attendance_dtr d ON d.BatchID=de.BatchID WHERE de.EmployeeID=? AND de.DeploymentID=? AND d.PeriodEnd>=? AND d.Status<>'Draft' LIMIT 1 FOR UPDATE", [employeeId, previous.DeploymentID, batch.PeriodStart], 'A computed or locked DTR still covers the previous fixed posting from this cutoff onward. Return it to Draft before changing the fixed post.'],
      ["SELECT b.BTRID FROM attendance_dtr_btr b INNER JOIN attendance_dtr d ON d.BatchID=b.BatchID WHERE d.SiteID=? AND b.AttendanceDate>=? AND b.Status='Active' AND (b.ReplacedEmployeeID=? OR b.RelieverEmployeeID=?) LIMIT 1 FOR UPDATE", [previous.SiteID, batch.PeriodStart, employeeId, employeeId], 'Active BTR coverage still uses the previous fixed posting from this cutoff onward. Review it before adding the new fixed post.'],
    ]
    for (const [sql, values, message] of checks) {
      const [[conflict]] = await connection.execute<any[]>(sql, values)
      if (conflict) throw createError({ statusCode: 409, statusMessage: message })
    }
  }
  // Closing the earlier posting keeps its historical deployment ID and rate.
  // Only empty future Draft roster rows can leave the old site's roster.
  for (const previous of otherFixed) {
    await connection.execute('UPDATE employee_deployment SET EndDate=DATE_SUB(?, INTERVAL 1 DAY) WHERE DeploymentID=?', [batch.PeriodStart, previous.DeploymentID])
    await connection.execute(`DELETE de FROM attendance_dtr_employee de INNER JOIN attendance_dtr d ON d.BatchID=de.BatchID
      WHERE de.EmployeeID=? AND de.DeploymentID=? AND de.IsPermanentSite=1 AND d.SiteID=? AND d.Status='Draft' AND d.PeriodStart>=?
        AND NOT EXISTS (SELECT 1 FROM attendance at WHERE at.BatchID=de.BatchID AND at.EmployeeID=de.EmployeeID)
        AND NOT EXISTS (SELECT 1 FROM attendance_dtr_btr b WHERE b.BatchID=de.BatchID AND b.Status='Active' AND (b.ReplacedEmployeeID=de.EmployeeID OR b.RelieverEmployeeID=de.EmployeeID))`,
    [employeeId, previous.DeploymentID, previous.SiteID, batch.PeriodStart])
  }
  const [[existingPermanent]] = await connection.execute<any[]>(`SELECT DeploymentID FROM employee_deployment
    WHERE EmployeeID = ? AND SiteRateID = ? AND SiteID = ? AND IsPermanentSite = 1
      AND StartDate <= ? AND (EndDate IS NULL OR EndDate >= DATE_SUB(?, INTERVAL 1 DAY))
      AND (? IS NULL OR StartDate>=?)
    ORDER BY StartDate DESC, DeploymentID DESC LIMIT 1 FOR UPDATE`, [employeeId, rate.SiteRateID, batch.SiteID, batch.PeriodEnd, batch.PeriodStart, employee.LastRehireDate || null, employee.LastRehireDate || null])
  if (existingPermanent) {
    await connection.execute(`UPDATE employee_deployment
      SET DeploymentType = ?, EndDate = CASE WHEN ? IS NULL THEN NULL ELSE DATE_SUB(?, INTERVAL 1 DAY) END
      WHERE DeploymentID = ?`, [deploymentType, nextPermanentStart, nextPermanentStart, existingPermanent.DeploymentID])
    return Number(existingPermanent.DeploymentID)
  }

  if (currentDeploymentId) {
    const [[currentDeployment]] = await connection.execute<any[]>(`SELECT DeploymentID, Remarks FROM employee_deployment
      WHERE DeploymentID = ? AND EmployeeID = ? FOR UPDATE`, [currentDeploymentId, employeeId])
    if (currentDeployment && String(currentDeployment.Remarks || '').includes('Created from DTR attendance assignment')) {
      await connection.execute(`UPDATE employee_deployment
        SET IsPermanentSite = 1, DeploymentType = ?, EndDate = CASE WHEN ? IS NULL THEN NULL ELSE DATE_SUB(?, INTERVAL 1 DAY) END,
          Remarks = 'Set as permanent from DTR assignment'
        WHERE DeploymentID = ?`, [deploymentType, nextPermanentStart, nextPermanentStart, currentDeployment.DeploymentID])
      await connection.execute(`UPDATE employee_deployment
        SET EndDate = DATE_SUB(?, INTERVAL 1 DAY)
        WHERE EmployeeID = ? AND IsPermanentSite = 1 AND DeploymentID <> ?
          AND StartDate <= ? AND (EndDate IS NULL OR EndDate >= ?)`, [batch.PeriodStart, employeeId, currentDeployment.DeploymentID, batch.PeriodStart, batch.PeriodStart])
      return Number(currentDeployment.DeploymentID)
    }
  }

  await connection.execute(`UPDATE employee_deployment
    SET EndDate = DATE_SUB(?, INTERVAL 1 DAY)
    WHERE EmployeeID = ? AND IsPermanentSite = 1 AND StartDate <= ? AND (EndDate IS NULL OR EndDate >= ?)`, [batch.PeriodStart, employeeId, batch.PeriodStart, batch.PeriodStart])
  const [result] = await connection.execute<any>(`INSERT INTO employee_deployment
    (EmployeeID, SiteRateID, SiteID, DeploymentType, IsPermanentSite, StartDate, EndDate, Remarks, CreatedBy)
    VALUES (?, ?, ?, ?, 1, ?, CASE WHEN ? IS NULL THEN NULL ELSE DATE_SUB(?, INTERVAL 1 DAY) END,
      'Set as permanent from DTR assignment', ?)`, [employeeId, rate.SiteRateID, batch.SiteID, deploymentType, batch.PeriodStart, nextPermanentStart, nextPermanentStart, createdBy])
  return Number(result.insertId)
}
function assertEditableBatch(batch: any) {
  if (String(batch.Status).startsWith('Computed') || batch.Status === 'Locked' || batch.Status === 'Approved') throw createError({ statusCode: 409, statusMessage: 'This DTR is already computed or locked and cannot be changed.' })
}

// Reconcile Draft attendance using the same classification as the live form.
async function syncAutomaticAttendanceStatuses(connection: PoolConnection, batch: any, employeeId?: number) {
  if (batch.Status !== 'Draft') return
  const [attendanceRows] = await connection.execute<any[]>(`SELECT at.AttendanceID, at.AttendanceStatus, at.TimeIn, at.TimeOut,
      ${hourColumns.map(column => `at.${column}`).join(', ')},
      COALESCE(sc.RegularHours, duty_shift.RegularHours) AS ShiftRegularHours
    FROM attendance at
    LEFT JOIN shift_code sc ON sc.ShiftCodeID = at.ShiftCodeID
    LEFT JOIN (
      SELECT ad.AttendanceID, MAX(ds.RegularHours) AS RegularHours
      FROM attendance_duty ad INNER JOIN shift_code ds ON ds.ShiftCodeID = ad.ShiftCodeID
      INNER JOIN attendance source_at ON source_at.AttendanceID = ad.AttendanceID
      WHERE source_at.BatchID = ? GROUP BY ad.AttendanceID
    ) duty_shift ON duty_shift.AttendanceID = at.AttendanceID
    WHERE at.BatchID = ?${employeeId === undefined ? '' : ' AND at.EmployeeID = ?'} FOR UPDATE`,
  employeeId === undefined ? [batch.BatchID, batch.BatchID] : [batch.BatchID, batch.BatchID, employeeId])
  for (const row of attendanceRows) {
    const status = automaticDtrAttendanceStatus(row, row.ShiftRegularHours)
    if (status !== row.AttendanceStatus) await connection.execute('UPDATE attendance SET AttendanceStatus = ? WHERE AttendanceID = ?', [status, row.AttendanceID])
  }
}

// WDO is a persisted payroll marker. Its thresholds follow the inclusive
// calendar length of this batch, within the attendance/status transaction.
function automaticWdoCount(workedDays: number, periodStart: unknown, periodEnd: unknown, enabled: unknown) {
  if (Number(enabled) !== 1) return 0
  const cutoffDays = cutoffDates(periodStart, periodEnd).length
  if (workedDays < 1 || cutoffDays < 1) return 0
  return workedDays >= cutoffDays ? 2 : workedDays >= cutoffDays - 1 ? 1 : 0
}

function workedCalendarDayCount(workedRows: { AttendanceDate: unknown }[]) {
  return new Set(workedRows.map(row => databaseDate(row.AttendanceDate))).size
}

function isSundayAttendanceDate(attendanceDate: unknown) {
  const normalizedDate = databaseDate(attendanceDate)
  return new Date(normalizedDate + 'T00:00:00Z').getUTCDay() === 0
}

function sundayWdoOtHours(attendanceDate: unknown, overtimeHours: unknown, overtimeExtensionHours: unknown, enabled: unknown) {
  if (Number(enabled) !== 1) return 0
  if (!isSundayAttendanceDate(attendanceDate)) return 0
  const totalHours =
    Math.max(0, Number(overtimeHours || 0)) +
    Math.max(0, Number(overtimeExtensionHours || 0))
  return Math.round(totalHours * 100) / 100
}

function wdoPayrollAllocation(row: any, isWdo: boolean, sundayWdoOtEnabled: unknown) {
  if (!isWdo) return { restDayHours: 0, restDayOtHours: 0 }
  if (Number(sundayWdoOtEnabled) === 1 && isSundayAttendanceDate(row.AttendanceDate)) {
    return {
      restDayHours: Math.round(Math.max(0, Number(row.RegularHours || 0)) * 100) / 100,
      restDayOtHours: sundayWdoOtHours(row.AttendanceDate, row.OTHours, row.OTExtHours, sundayWdoOtEnabled),
    }
  }
  return { restDayHours: 8, restDayOtHours: 0 }
}

function wdoAttendanceIds(workedRows: any[], automaticCount: number, sundayWdoOtEnabled: unknown) {
  const selected = new Set<number>()
  if (Number(sundayWdoOtEnabled) === 1) {
    for (const row of workedRows) if (isSundayAttendanceDate(row.AttendanceDate)) selected.add(Number(row.AttendanceID))
  }
  for (const row of workedRows) {
    if (selected.size >= automaticCount) break
    selected.add(Number(row.AttendanceID))
  }
  return [...selected]
}

async function syncAutoWdo(connection: any, batch: any, employeeId: number, suppliedPolicy?: any) {
  const policy = suppliedPolicy || await sitePolicyForBatch(connection, batch)
  await connection.execute('UPDATE attendance SET IsWDO = 0, RestDayHours = 0, RestDayOTHours = 0 WHERE BatchID = ? AND EmployeeID = ?', [batch.BatchID, employeeId])
  await syncAutomaticAttendanceStatuses(connection, batch, employeeId)
  const periodStart = databaseDate(batch.PeriodStart), periodEnd = databaseDate(batch.PeriodEnd)
  const [workedRows] = await connection.execute<any[]>(`SELECT at.AttendanceID, at.AttendanceDate, at.RegularHours, at.OTHours, at.OTExtHours
    FROM attendance at
    WHERE BatchID = ? AND EmployeeID = ? AND AttendanceDate BETWEEN ? AND ?
    AND ${workedAttendanceCondition('at.')}
    ORDER BY at.AttendanceDate DESC, at.AttendanceID DESC
    FOR UPDATE`, [batch.BatchID, employeeId, periodStart, periodEnd])
  const workedDays = workedCalendarDayCount(workedRows)
  const wdoCount = automaticWdoCount(workedDays, periodStart, periodEnd, policy.AutoWDOEnabled)
  const markerIds = wdoAttendanceIds(workedRows, wdoCount, policy.SundayWDOOTEnabled)
  const markerIdSet = new Set(markerIds)
  for (const row of workedRows) {
    if (!markerIdSet.has(Number(row.AttendanceID))) continue
    const allocation = wdoPayrollAllocation(row, true, policy.SundayWDOOTEnabled)
    await connection.execute(
      'UPDATE attendance SET IsWDO = 1, RestDayHours = ?, RestDayOTHours = ? WHERE AttendanceID = ?',
      [allocation.restDayHours, allocation.restDayOtHours, row.AttendanceID],
    )
  }
  await applySavedAttendanceOverrides(connection, batch, policy, employeeId)
  return markerIds.length
}

export async function listDtrRecords(event: any) {
  const session = requireSession(event)
  const id = batchId(event)
  const includeDuties = getQuery(event).includeDuties !== '0'
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true)
    const policy = await sitePolicyForBatch(connection, batch)
    if (batch.Status === 'Draft' && event.context.moduleCanEdit !== false) await restoreDisabledAttendanceOverrides(connection, batch, policy)
    if (event.context.moduleCanEdit !== false) {
      await syncPermanentSiteEmployees(connection, batch, session.sub)
      await attachPendingEmployeeStatuses(connection, batch, session.sub)
      await syncBatchHolidays(connection, batch, session.sub)
      await syncAutomaticAttendanceStatuses(connection, batch)
    }
    if (batch.Status === 'Draft' && event.context.moduleCanEdit !== false) {
      const [enrollments] = await connection.execute<any[]>('SELECT EmployeeID FROM attendance_dtr_employee WHERE BatchID = ? ORDER BY EmployeeID FOR UPDATE', [id])
      for (const enrollment of enrollments) await syncAutoWdo(connection, batch, Number(enrollment.EmployeeID), policy)
    }
    const holidays = await activeHolidaysByDate(connection, cutoffDates(batch.PeriodStart, batch.PeriodEnd), Number(batch.SiteID), event.context.moduleCanEdit !== false ? batch : undefined)
    const [[records], [shifts], [attendanceRows], [dutyRows], [workPositions]] = await Promise.all([connection.execute<any[]>(`SELECT de.EmployeeID, e.EmployeeNumber,
      CONCAT_WS(', ', e.LastName, CONCAT_WS(' ', e.FirstName, e.MiddleName)) AS EmployeeName, p.PositionName, ed.DeploymentID, CASE WHEN ed.IsPermanentSite=1 THEN (SELECT MIN(span_ed.StartDate) FROM employee_deployment span_ed WHERE span_ed.EmployeeID=e.EmployeeID AND span_ed.SiteID=ed.SiteID AND span_ed.IsPermanentSite=1 AND span_ed.StartDate<=DATE(?) AND (span_ed.EndDate IS NULL OR span_ed.EndDate>=DATE(?))) ELSE ed.StartDate END AS DeploymentStartDate,
      CASE WHEN ed.IsPermanentSite=1 THEN (SELECT CASE WHEN SUM(span_ed.EndDate IS NULL)>0 THEN NULL ELSE MAX(span_ed.EndDate) END FROM employee_deployment span_ed WHERE span_ed.EmployeeID=e.EmployeeID AND span_ed.SiteID=ed.SiteID AND span_ed.IsPermanentSite=1 AND span_ed.StartDate<=DATE(?) AND (span_ed.EndDate IS NULL OR span_ed.EndDate>=DATE(?))) ELSE ed.EndDate END AS DeploymentEndDate, de.IsPermanentSite, de.AttendanceType AS DeploymentType, de.DefaultShiftCodeID,
      COALESCE(SUM(CASE WHEN ${workedAttendanceCondition('at.')} THEN at.WorkdayCount ELSE 0 END), 0) AS Days, COALESCE(SUM(CASE WHEN ${workedAttendanceCondition('at.')} THEN at.IsWDO ELSE 0 END), 0) AS WDODays, ${hourColumns.map(column => `COALESCE(SUM(at.${column}), 0) AS ${column}`).join(', ')}
      FROM attendance_dtr_employee de INNER JOIN employee e ON e.EmployeeID = de.EmployeeID
      INNER JOIN site_rate position_sr ON position_sr.SiteRateID=(SELECT assignment.SiteRateID FROM employee_deployment assignment WHERE assignment.DeploymentID=de.DeploymentID)
      INNER JOIN payroll_rate position_pr ON position_pr.PayrollRateID=position_sr.PayrollRateID
      INNER JOIN agency_position ap ON ap.AgencyPositionID = position_pr.AgencyPositionID
      INNER JOIN \`position\` p ON p.PositionID = ap.PositionID
      INNER JOIN employee_deployment ed ON ed.DeploymentID = de.DeploymentID
      LEFT JOIN attendance at ON at.BatchID = de.BatchID AND at.EmployeeID = de.EmployeeID
      WHERE de.BatchID = ? GROUP BY de.EmployeeID, p.PositionName, ed.DeploymentID, ed.StartDate, ed.EndDate, de.IsPermanentSite, de.AttendanceType, e.EmployeeNumber, e.FirstName, e.MiddleName, e.LastName
      ORDER BY e.LastName, e.FirstName, e.MiddleName`, [batch.PeriodEnd, batch.PeriodStart, batch.PeriodEnd, batch.PeriodStart, id]), connection.execute<any[]>(`SELECT ShiftCodeID, ShiftCode, ShiftName, ShiftType, TimeIn, TimeOut, RegularHours, RegularOTCap, WorkdayCount, NDEnabled, NDStartTime, NDEndTime
        FROM shift_code WHERE AgencyID = ? AND Status = 'Active' ORDER BY ShiftCode, ShiftName`, [batch.AgencyID]), connection.execute<any[]>(`SELECT at.AttendanceID, at.EmployeeID, at.AttendanceDate, at.ShiftCodeID, at.AttendanceStatus, at.AttendanceType, at.IsWDO, at.HolidayID,
        at.TimeIn, at.TimeOut, at.Remarks, at.ManualFieldOverrides, at.WorkdayCount, at.WorkAgencyPositionID, at.WorkSiteRateID, at.WorkPositionName, at.WorkPayrollRegularRate, at.WorkBillingRegularRate, ${hourColumns.map(column => `at.${column}`).join(', ')}, sc.ShiftCode, sc.ShiftName, sc.ShiftType, h.HolidayName, h.HolidayType,
        COALESCE(sc.RegularHours, (SELECT MAX(status_shift.RegularHours) FROM attendance_duty status_duty INNER JOIN shift_code status_shift ON status_shift.ShiftCodeID = status_duty.ShiftCodeID WHERE status_duty.AttendanceID = at.AttendanceID)) AS ShiftRegularHours,
        CASE WHEN EXISTS (
          SELECT 1 FROM attendance_duty flexible_duty
          INNER JOIN shift_code flexible_shift ON flexible_shift.ShiftCodeID = flexible_duty.ShiftCodeID
          WHERE flexible_duty.AttendanceID = at.AttendanceID AND flexible_shift.ShiftType = 'Flexible'
        ) AND EXISTS (
          SELECT 1 FROM attendance_duty scheduled_duty
          INNER JOIN shift_code scheduled_shift ON scheduled_shift.ShiftCodeID = scheduled_duty.ShiftCodeID
          WHERE scheduled_duty.AttendanceID = at.AttendanceID AND scheduled_shift.ShiftType <> 'Flexible'
        ) THEN 1 ELSE 0 END AS IsStraightDuty
        FROM attendance at LEFT JOIN shift_code sc ON sc.ShiftCodeID = at.ShiftCodeID LEFT JOIN holiday h ON h.HolidayID = at.HolidayID
        WHERE at.BatchID = ? ORDER BY at.EmployeeID, at.AttendanceDate`, [id]), includeDuties ? connection.execute<any[]>(`SELECT at.EmployeeID, e.EmployeeNumber,
          CONCAT_WS(', ', e.LastName, CONCAT_WS(' ', e.FirstName, e.MiddleName)) AS EmployeeName, at.AttendanceDate, at.AttendanceStatus,
          CASE WHEN COALESCE(duty_count.DutyCount, 0) <= 1 THEN COALESCE(saved_shift.ShiftCode, duty_shift.ShiftCode) ELSE duty_shift.ShiftCode END AS ShiftCode,
          CASE WHEN COALESCE(duty_count.DutyCount, 0) <= 1 THEN at.TimeIn ELSE duty.TimeIn END AS TimeIn,
          CASE WHEN COALESCE(duty_count.DutyCount, 0) <= 1 THEN at.TimeOut ELSE duty.TimeOut END AS TimeOut,
          COALESCE(duty.SourceRowNumber, 0) AS SourceRowNumber
          FROM attendance at
          INNER JOIN employee e ON e.EmployeeID = at.EmployeeID
          LEFT JOIN attendance_duty duty ON duty.AttendanceID = at.AttendanceID
          LEFT JOIN (SELECT AttendanceID, COUNT(*) AS DutyCount FROM attendance_duty GROUP BY AttendanceID) duty_count ON duty_count.AttendanceID = at.AttendanceID
          LEFT JOIN shift_code duty_shift ON duty_shift.ShiftCodeID = duty.ShiftCodeID
          LEFT JOIN shift_code saved_shift ON saved_shift.ShiftCodeID = at.ShiftCodeID
          WHERE at.BatchID = ? AND (duty.AttendanceDutyID IS NOT NULL OR at.TimeIn IS NOT NULL OR at.TimeOut IS NOT NULL)
          ORDER BY e.LastName, e.FirstName, e.MiddleName, at.AttendanceDate, duty.SourceRowNumber, at.AttendanceID`, [id]) : Promise.resolve([[]]), connection.execute<any[]>(`SELECT ap.AgencyPositionID, p.PositionName, sr.SiteRateID,
          ${effectiveAmountSql('payroll-rate', 'pr', 'RegularRate', 'DATE(?)')} AS PayrollRegularRate,
          ${effectiveAmountSql('billing-rate', 'br', 'RegularRate', 'DATE(?)')} AS BillingRegularRate, pr.EffectiveDate
          FROM site_rate sr
          INNER JOIN payroll_rate pr ON pr.PayrollRateID = sr.PayrollRateID
          INNER JOIN billing_rate br ON br.BillingRateID = sr.BillingRateID
          INNER JOIN agency_position ap ON ap.AgencyPositionID = pr.AgencyPositionID
          INNER JOIN \`position\` p ON p.PositionID = ap.PositionID
          WHERE ap.AgencyID = ? AND sr.SiteID = ?
            AND sr.Status = 'Active' AND pr.Status = 'Active' AND br.Status = 'Active' AND p.Status = 'Active'
          ORDER BY p.PositionName, pr.EffectiveDate DESC, sr.SiteRateID DESC`, [databaseDate(batch.PeriodEnd), databaseDate(batch.PeriodEnd), batch.AgencyID, batch.SiteID])])
    const [deploymentRanges] = await connection.execute<any[]>(`SELECT ed.EmployeeID,
      DATE_FORMAT(ed.StartDate, '%Y-%m-%d') AS StartDate, DATE_FORMAT(ed.EndDate, '%Y-%m-%d') AS EndDate
      FROM employee_deployment ed WHERE ed.SiteID=? AND ed.IsPermanentSite=1
        AND ed.StartDate<=? AND (ed.EndDate IS NULL OR ed.EndDate>=?)
        AND EXISTS (SELECT 1 FROM attendance_dtr_employee de WHERE de.BatchID=? AND de.EmployeeID=ed.EmployeeID AND de.IsPermanentSite=1)
      ORDER BY ed.EmployeeID, ed.StartDate`, [batch.SiteID, databaseDate(batch.PeriodEnd), databaseDate(batch.PeriodStart), id])
    for (const record of records) if (Number(record.IsPermanentSite)) {
      record.DeploymentRanges = deploymentRanges.filter(range => Number(range.EmployeeID) === Number(record.EmployeeID))
    }
    const [relieverElsewhereRows] = await connection.execute<any[]>(`SELECT at.EmployeeID, at.AttendanceDate, s.SiteName, sc.ShiftCode, sc.ShiftType,
      DATE_FORMAT(at.TimeIn, '%Y-%m-%d %H:%i:%s') AS TimeIn,
      DATE_FORMAT(at.TimeOut, '%Y-%m-%d %H:%i:%s') AS TimeOut
      FROM attendance at
      INNER JOIN attendance_dtr source ON source.BatchID = at.BatchID
      INNER JOIN attendance_dtr_employee source_enrollment ON source_enrollment.BatchID = at.BatchID AND source_enrollment.EmployeeID = at.EmployeeID
      INNER JOIN site s ON s.SiteID = source.SiteID
      LEFT JOIN shift_code sc ON sc.ShiftCodeID = at.ShiftCodeID
      WHERE at.BatchID <> ? AND at.AttendanceDate BETWEEN ? AND ?
        AND source_enrollment.AttendanceType = 'Reliever'
        AND EXISTS (SELECT 1 FROM attendance_dtr_employee here WHERE here.BatchID = ? AND here.EmployeeID = at.EmployeeID)
        AND ${workedAttendanceCondition('at.')}
      ORDER BY at.EmployeeID, at.AttendanceDate, at.TimeIn`, [id, databaseDate(batch.PeriodStart), databaseDate(batch.PeriodEnd), id])
    await connection.commit()
    return { batch, policy, records, shifts, attendanceRows, relieverElsewhereRows, dutyRows, workPositions, holidays: Array.from(holidays, ([AttendanceDate, holiday]) => ({ AttendanceDate, ...holiday })) }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function listDtrEmployees(event: any) {
  const session = requireSession(event); void session.sub
  const id = batchId(event), query = getQuery(event) as Record<string, string | undefined>
  const connection = await pool.getConnection()
  try {
    const batch = await batchDetail(connection, id, true)
    const values: any[] = [id, batch.SiteID, batch.PeriodEnd, batch.PeriodStart, id, batch.AgencyID, batch.SiteID]
    let searchSql = ''
    if (query.search?.trim()) {
      const value = `%${query.search.trim()}%`; values.push(value, value, value, value)
      searchSql = ' AND (CAST(e.EmployeeID AS CHAR) LIKE ? OR e.EmployeeNumber LIKE ? OR e.FirstName LIKE ? OR e.LastName LIKE ?)' 
    }
    const [employees] = await connection.execute<any[]>(`SELECT e.EmployeeID, e.EmployeeNumber, CONCAT_WS(', ', e.LastName, CONCAT_WS(' ', e.FirstName, e.MiddleName)) AS EmployeeName, p.PositionName,
      COALESCE((SELECT enrolled.IsPermanentSite FROM attendance_dtr_employee enrolled
        WHERE enrolled.BatchID = ? AND enrolled.EmployeeID = e.EmployeeID LIMIT 1),
      EXISTS (SELECT 1 FROM employee_deployment permanent_deployment
        WHERE permanent_deployment.EmployeeID = e.EmployeeID AND permanent_deployment.SiteID = ? AND permanent_deployment.IsPermanentSite = 1
          AND permanent_deployment.StartDate <= ? AND (permanent_deployment.EndDate IS NULL OR permanent_deployment.EndDate >= ?))) AS IsPermanentSite,
      EXISTS (SELECT 1 FROM attendance_dtr_employee enrolled WHERE enrolled.BatchID = ? AND enrolled.EmployeeID = e.EmployeeID) AS IsAdded
      FROM employee e INNER JOIN agency_position ap ON ap.AgencyPositionID = e.AgencyPositionID
      INNER JOIN payroll_rate pr ON pr.AgencyPositionID = e.AgencyPositionID
      INNER JOIN site_rate sr ON sr.PayrollRateID = pr.PayrollRateID
      INNER JOIN \`position\` p ON p.PositionID = ap.PositionID
      WHERE e.Status = 'Active' AND ap.AgencyID = ? AND sr.SiteID = ?
        AND pr.Status = 'Active' AND sr.Status = 'Active'${searchSql}
      GROUP BY e.EmployeeID, e.EmployeeNumber, e.FirstName, e.MiddleName, e.LastName, p.PositionName ORDER BY e.LastName, e.FirstName, e.MiddleName`, values)
    return { employees }
  } finally { connection.release() }
}

export async function addDtrEmployee(event: any) {
  const session = requireSession(event)
  const id = batchId(event), body = await readBody<{ EmployeeID?: unknown, DeploymentType?: unknown, IsPermanentSite?: unknown }>(event) || {}
  const employeeId = positiveId(body.EmployeeID, 'Employee')
  const deploymentType = body.DeploymentType === 'Reliever' ? 'Reliever' : body.DeploymentType === 'Regular' ? 'Regular' : null
  if (!deploymentType) throw createError({ statusCode: 400, statusMessage: 'Deployment type must be Regular or Reliever.' })
  const isPermanentSite = fixedSiteForDtrType(deploymentType, body.IsPermanentSite)
  const alreadyAdded = () => createError({ statusCode: 409, statusMessage: alertMessages.dtrEmployeeAlreadyAdded().title, data: { code: DTR_EMPLOYEE_ALREADY_ADDED } })
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    // Serialize additions to this cutoff and reject repeats before any deployment writes.
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const [enrolled] = await connection.execute<any[]>('SELECT EmployeeID FROM attendance_dtr_employee WHERE BatchID = ? AND EmployeeID = ? FOR UPDATE', [id, employeeId])
    if (enrolled.length) throw alreadyAdded()
    const [[employee]] = await connection.execute<any[]>("SELECT EmployeeID, Status, DATE_FORMAT(LastRehireDate, '%Y-%m-%d') AS LastRehireDate FROM employee WHERE EmployeeID=? FOR UPDATE", [employeeId])
    if (!employee || employee.Status !== 'Active') throw createError({ statusCode: 409, statusMessage: 'Select an active employee for this DTR.' })
    if (employee.LastRehireDate && employee.LastRehireDate > databaseDate(batch.PeriodEnd)) throw createError({ statusCode: 409, statusMessage: 'This DTR ends before the employee return date.' })
    // A mid-cutoff return starts a new assignment on the return date, never in the gap.
    const assignmentBatch = employee.LastRehireDate && employee.LastRehireDate > databaseDate(batch.PeriodStart) ? { ...batch, PeriodStart: employee.LastRehireDate } : batch
    const rate = await matchingDtrRate(connection, employeeId, assignmentBatch)
    const [[existing]] = await connection.execute<any[]>(`SELECT DeploymentID FROM employee_deployment
      WHERE EmployeeID = ? AND SiteRateID = ? AND SiteID = ? AND StartDate <= ? AND (EndDate IS NULL OR EndDate >= ?)
      ORDER BY StartDate DESC LIMIT 1`, [employeeId, rate.SiteRateID, batch.SiteID, batch.PeriodEnd, assignmentBatch.PeriodStart])
    let deploymentId = existing?.DeploymentID
    if (isPermanentSite) {
      deploymentId = await promoteDtrEmployeeToPermanentSite(connection, assignmentBatch, employeeId, deploymentType, deploymentId ? Number(deploymentId) : null, session.sub)
    } else if (!deploymentId) {
      const [result] = await connection.execute<any>(`INSERT INTO employee_deployment
        (EmployeeID, SiteRateID, SiteID, DeploymentType, IsPermanentSite, StartDate, EndDate, Remarks, CreatedBy)
        VALUES (?, ?, ?, ?, 0, ?, ?, 'Created from DTR attendance assignment', ?)`, [employeeId, rate.SiteRateID, batch.SiteID, deploymentType, assignmentBatch.PeriodStart, batch.PeriodEnd, session.sub])
      deploymentId = result.insertId
    }
    try {
      await connection.execute(`INSERT INTO attendance_dtr_employee (BatchID, EmployeeID, DeploymentID, AttendanceType, IsPermanentSite, CreatedBy)
        VALUES (?, ?, ?, ?, ?, ?)`, [id, employeeId, deploymentId, deploymentType, isPermanentSite ? 1 : 0, session.sub])
    } catch (error: any) {
      // A concurrent permanent-site sync can also enroll this employee. Roll back all writes.
      if (error?.code === 'ER_DUP_ENTRY') throw alreadyAdded()
      throw error
    }
    await connection.execute('DELETE FROM attendance_dtr_employee_exclusion WHERE BatchID=? AND EmployeeID=?', [id, employeeId])
    if (isPermanentSite) await syncPermanentSiteEmployees(connection, batch, session.sub)
    await attachPendingEmployeeStatuses(connection, batch, session.sub)
    await connection.commit(); return { success: true, deploymentId }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function removeDtrEmployee(event: any) {
  const session = requireSession(event)
  const id = batchId(event), body = await readBody<{ EmployeeID?: unknown }>(event) || {}
  const employeeId = positiveId(body.EmployeeID, 'Employee')
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const [[enrollment]] = await connection.execute<any[]>(
      'SELECT EmployeeID, DeploymentID, IsPermanentSite FROM attendance_dtr_employee WHERE BatchID = ? AND EmployeeID = ? FOR UPDATE',
      [id, employeeId],
    )
    if (!enrollment) throw createError({ statusCode: 404, statusMessage: 'Employee is not added to this DTR.' })
    const [[activeBtr]] = await connection.execute<any[]>(`SELECT BTRID FROM attendance_dtr_btr
      WHERE BatchID = ? AND Status = 'Active' AND (ReplacedEmployeeID = ? OR RelieverEmployeeID = ?) LIMIT 1`,
    [id, employeeId, employeeId])
    if (activeBtr) throw createError({ statusCode: 409, statusMessage: 'Remove this employee from the active BTR coverage before removing them from the DTR.' })
    const [preservedResult] = await connection.execute<any>(
      `UPDATE attendance SET BatchID = NULL, UpdatedBy = ?
       WHERE BatchID = ? AND EmployeeID = ? AND AttendanceStatus IN (${employeeStatusAttendanceStatuses.map(() => '?').join(', ')})`,
      [session.sub, id, employeeId, ...employeeStatusAttendanceStatuses],
    )
    const [attendanceResult] = await connection.execute<any>('DELETE FROM attendance WHERE BatchID = ? AND EmployeeID = ?', [id, employeeId])
    await connection.execute('DELETE FROM attendance_dtr_employee WHERE BatchID = ? AND EmployeeID = ?', [id, employeeId])
    // Removal is local to this cutoff. Keep shared fixed-site history intact and
    // suppress only this roster's automatic enrollment until explicitly re-added.
    await connection.execute(`INSERT INTO attendance_dtr_employee_exclusion (BatchID, EmployeeID, RemovedBy)
      VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE RemovedBy=VALUES(RemovedBy), RemovedAt=CURRENT_TIMESTAMP`, [id, employeeId, session.sub])
    await connection.commit()
    return { success: true, deletedAttendanceRows: attendanceResult.affectedRows, preservedEmployeeStatusDays: preservedResult.affectedRows }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function updateDtrEmployeeType(event: any) {
  const session = requireSession(event)
  const id = batchId(event), body = await readBody<{ EmployeeID?: unknown, DeploymentType?: unknown, IsPermanentSite?: unknown }>(event) || {}
  const employeeId = positiveId(body.EmployeeID, 'Employee')
  const deploymentType = body.DeploymentType === undefined ? null : body.DeploymentType === 'Reliever' ? 'Reliever' : body.DeploymentType === 'Regular' ? 'Regular' : null
  if (body.DeploymentType !== undefined && !deploymentType) throw createError({ statusCode: 400, statusMessage: 'Deployment type must be Regular or Reliever.' })
  const requestedPermanentSite = optionalBoolean(body.IsPermanentSite, 'Permanent site')
  if (deploymentType === null && requestedPermanentSite === null) throw createError({ statusCode: 400, statusMessage: 'Choose an attendance type or permanent site status.' })
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const [[enrollment]] = await connection.execute<any[]>('SELECT DeploymentID, AttendanceType, IsPermanentSite FROM attendance_dtr_employee WHERE BatchID = ? AND EmployeeID = ? FOR UPDATE', [id, employeeId])
    if (!enrollment) throw createError({ statusCode: 404, statusMessage: 'Employee is not added to this DTR.' })
    const effectiveType = deploymentType || (enrollment.AttendanceType === 'Reliever' ? 'Reliever' : 'Regular')
    const isPermanentSite = fixedSiteForDtrType(effectiveType, body.IsPermanentSite)
    let deploymentId = Number(enrollment.DeploymentID), syncedAttendanceRows = 0
    if (isPermanentSite && (Number(enrollment.IsPermanentSite) !== 1 || enrollment.AttendanceType === 'Reliever')) {
      deploymentId = await promoteDtrEmployeeToPermanentSite(connection, batch, employeeId, effectiveType, deploymentId, session.sub)
      await connection.execute('UPDATE attendance_dtr_employee SET DeploymentID = ?, IsPermanentSite = 1 WHERE BatchID = ? AND EmployeeID = ?', [deploymentId, id, employeeId])
      await syncPermanentSiteEmployees(connection, batch, session.sub)
    } else if (!isPermanentSite && Number(enrollment.IsPermanentSite) !== 0) {
      const [[deployment]] = await connection.execute<any[]>(`SELECT DeploymentID, StartDate, Remarks FROM employee_deployment
        WHERE DeploymentID = ? AND EmployeeID = ? FOR UPDATE`, [deploymentId, employeeId])
      if (!deployment) throw createError({ statusCode: 404, statusMessage: 'Employee deployment was not found.' })
      await connection.execute('UPDATE attendance_dtr_employee SET IsPermanentSite = 0 WHERE BatchID = ? AND EmployeeID = ?', [id, employeeId])
      // This cutoff-only assignment is a snapshot. Never shorten or relabel an original
      // fixed deployment merely because one DTR enrollment is cutoff-only.
      if (databaseDate(deployment.StartDate) === databaseDate(batch.PeriodStart)
        && ['Created from DTR attendance assignment', 'Set as permanent from DTR assignment'].includes(String(deployment.Remarks || ''))) {
        await connection.execute(`UPDATE employee_deployment ed
          SET ed.IsPermanentSite = 0, ed.EndDate = DATE(?)
          WHERE ed.DeploymentID = ?
            AND NOT EXISTS (SELECT 1 FROM attendance_dtr_employee de
              WHERE de.DeploymentID = ed.DeploymentID AND de.BatchID <> ?)
            AND NOT EXISTS (SELECT 1 FROM attendance at
              WHERE at.DeploymentID = ed.DeploymentID AND at.BatchID <> ?)`,
        [batch.PeriodEnd, deploymentId, id, id])
      }
    }
    if (deploymentType) {
      await connection.execute('UPDATE attendance_dtr_employee SET AttendanceType = ? WHERE BatchID = ? AND EmployeeID = ?', [deploymentType, id, employeeId])
      const [attendanceResult] = await connection.execute<any>(
        'UPDATE attendance SET AttendanceType = ?, UpdatedBy = ? WHERE BatchID = ? AND EmployeeID = ?',
        [deploymentType, session.sub, id, employeeId],
      )
      syncedAttendanceRows = attendanceResult.affectedRows
    }
    await connection.commit(); return { success: true, deploymentId, syncedAttendanceRows }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

function dateTimeForShift(value: string, time: unknown, nextDay = false) {
  const dateValue = new Date(value + 'T00:00:00')
  if (nextDay) dateValue.setDate(dateValue.getDate() + 1)
  const timeValue = String(time).slice(0, 5)
  return dateValue.getFullYear() + '-' + String(dateValue.getMonth() + 1).padStart(2, '0') + '-' + String(dateValue.getDate()).padStart(2, '0') + ' ' + timeValue + ':00'
}

function cutoffDates(start: unknown, end: unknown) {
  const dates: string[] = []
  const periodStart = databaseDate(start), periodEnd = databaseDate(end)
  for (const value = new Date(periodStart + 'T00:00:00'); value <= new Date(periodEnd + 'T00:00:00'); value.setDate(value.getDate() + 1)) {
    dates.push(value.getFullYear() + '-' + String(value.getMonth() + 1).padStart(2, '0') + '-' + String(value.getDate()).padStart(2, '0'))
  }
  return dates
}

type ActiveHoliday = { HolidayID: number; HolidayName: string; HolidayType: 'Legal' | 'Special' }

async function specialHolidayOptionsForBatch(connection: any, batch: any, automaticOnly = false) {
  const dates = cutoffDates(batch.PeriodStart, batch.PeriodEnd)
  if (!dates.length) return []
  const [[site]] = await connection.execute<any[]>('SELECT RegionID, CityMunicipality FROM site WHERE SiteID = ?' + (automaticOnly ? ' FOR UPDATE' : ''), [batch.SiteID])
  const [rows] = await connection.execute<any[]>(`SELECT h.HolidayID, h.HolidayName, h.HolidayDate, h.Recurring, h.RegionID, r.RegionName, h.CityMunicipality,
      ${automaticOnly ? '0' : 'CASE WHEN ssh.SiteSpecialHolidayID IS NULL THEN 0 ELSE 1 END'} AS Enabled
    FROM holiday h
    LEFT JOIN region r ON r.RegionID = h.RegionID
    ${automaticOnly ? '' : 'LEFT JOIN site_special_holiday ssh ON ssh.HolidayID = h.HolidayID AND ssh.SiteID = ?'}
    WHERE h.Status = 'Active' AND h.HolidayType = 'Special'
    ORDER BY h.HolidayDate, h.HolidayName${automaticOnly ? ' LOCK IN SHARE MODE' : ''}`, automaticOnly ? [] : [batch.SiteID])
  const [optOuts] = await connection.execute<any[]>('SELECT HolidayID, AttendanceDate FROM site_special_holiday_opt_out WHERE SiteID = ? AND AttendanceDate BETWEEN ? AND ?' + (automaticOnly ? ' LOCK IN SHARE MODE' : ''), [batch.SiteID, batch.PeriodStart, batch.PeriodEnd])
  const excluded = new Set(optOuts.map(row => `${Number(row.HolidayID)}:${databaseDate(row.AttendanceDate)}`))
  const options: any[] = []
  for (const attendanceDate of dates) {
    const monthDay = attendanceDate.slice(5)
    for (const holiday of rows) {
      const holidayDate = databaseDate(holiday.HolidayDate)
      if (holidayDate !== attendanceDate && !(Number(holiday.Recurring) === 1 && holidayDate.slice(5) === monthDay)) continue
      const suggested = holidaySuggestedForSite(holiday, site || {})
      const selection = specialHolidayDefaultSelection(holiday.Enabled, suggested && batch.Status === 'Draft', excluded.has(`${Number(holiday.HolidayID)}:${attendanceDate}`) ? 1 : 0)
      options.push({ HolidayID: Number(holiday.HolidayID), HolidayName: String(holiday.HolidayName), AttendanceDate: attendanceDate, ...selection,
        SavedEnabled: Number(holiday.Enabled),
        RegionID: holiday.RegionID ? Number(holiday.RegionID) : null, CityMunicipality: holiday.CityMunicipality || null,
        CoverageLabel: holidayCoverageLabel(holiday), Suggested: suggested })
    }
  }
  return options
}

// Caller owns the DTR policy transaction, including the subsequent recalculation.
async function saveSpecialHolidaySelections(connection: any, batch: any, available: any[], selectedIds: number[], actorId: number) {
  const availableIdSet = new Set<number>(available.map(item => Number(item.HolidayID)))
  const availableIds = [...availableIdSet], selected = new Set(selectedIds)
  if (selectedIds.some(id => !availableIdSet.has(id))) throw createError({ statusCode: 400, statusMessage: 'Select only active Special Holidays within this cutoff.' })
  if (availableIds.length) await connection.execute(`DELETE FROM site_special_holiday WHERE SiteID = ? AND HolidayID IN (${availableIds.map(() => '?').join(', ')})`, [batch.SiteID, ...availableIds])
  for (const holidayId of selectedIds) await connection.execute('INSERT INTO site_special_holiday (SiteID, HolidayID) VALUES (?, ?)', [batch.SiteID, holidayId])
  // An explicit selection replaces any earlier opt-out for the same cutoff date.
  if (selectedIds.length) await connection.execute(`DELETE FROM site_special_holiday_opt_out WHERE SiteID = ? AND AttendanceDate BETWEEN ? AND ? AND HolidayID IN (${selectedIds.map(() => '?').join(', ')})`, [batch.SiteID, batch.PeriodStart, batch.PeriodEnd, ...selectedIds])
  const uncheckedMatches = available.filter(item => item.Suggested && !selected.has(Number(item.HolidayID)))
  if (uncheckedMatches.length) await connection.execute(`INSERT INTO site_special_holiday_opt_out (SiteID, HolidayID, AttendanceDate, UpdatedBy)
    VALUES ${uncheckedMatches.map(() => '(?, ?, ?, ?)').join(', ')} ON DUPLICATE KEY UPDATE UpdatedBy = VALUES(UpdatedBy), UpdatedAt = CURRENT_TIMESTAMP`, uncheckedMatches.flatMap(item => [batch.SiteID, item.HolidayID, item.AttendanceDate, actorId]))
}

// Called only inside the caller's existing Draft attendance transaction. Persist
// the site's matching choices before resolving markers or calculating hours.
// No scan/write across other sites or cutoffs, and saved opt-outs take priority
// over a new location default. Locking reads see current committed preferences
// even if the outer transaction already established a repeatable-read snapshot.
// Automatic reads avoid the mapping join (and cross-site insert-gap locks).
// INSERT IGNORE skips only valid site/holiday pairs already protected by the
// unique key; parent rows are locked above, so concurrent deletion cannot race.
async function autoSaveMatchingSpecialHolidays(connection: any, batch: any) {
  if (batch.Status !== 'Draft' || !batch.SiteID) return 0
  await connection.execute('SELECT SiteID FROM site WHERE SiteID = ? FOR UPDATE', [batch.SiteID])
  const options = await specialHolidayOptionsForBatch(connection, batch, true)
  const ids = [...new Set<number>(options.filter(item => item.AutoSelected).map(item => Number(item.HolidayID)))]
  if (!ids.length) return 0
  const [result] = await connection.execute(`INSERT IGNORE INTO site_special_holiday (SiteID, HolidayID)
    VALUES ${ids.map(() => '(?, ?)').join(', ')}`, ids.flatMap(id => [batch.SiteID, id]))
  return Number(result.affectedRows)
}

async function activeHolidaysByDate(connection: any, dates: string[], siteId?: number, batch?: any) {
  if (batch) await autoSaveMatchingSpecialHolidays(connection, batch)
  const currentRead = batch?.Status === 'Draft'
  const [rows] = await connection.execute<any[]>(`SELECT HolidayID, HolidayName, HolidayDate, HolidayType, Recurring
    FROM holiday WHERE Status = 'Active'${currentRead ? ' LOCK IN SHARE MODE' : ''}`)
  const enabledSpecialHolidayIds = new Set<number>()
  if (siteId) {
    const [siteRows] = await connection.execute<any[]>('SELECT HolidayID FROM site_special_holiday WHERE SiteID = ?' + (currentRead ? ' LOCK IN SHARE MODE' : ''), [siteId])
    for (const row of siteRows) enabledSpecialHolidayIds.add(Number(row.HolidayID))
  }
  const result = new Map<string, ActiveHoliday>()
  for (const attendanceDate of dates) {
    const monthDay = attendanceDate.slice(5)
    const match = rows
      .filter(holiday => (holiday.HolidayType === 'Legal' || !siteId || enabledSpecialHolidayIds.has(Number(holiday.HolidayID))) && (databaseDate(holiday.HolidayDate) === attendanceDate || (Number(holiday.Recurring) === 1 && databaseDate(holiday.HolidayDate).slice(5) === monthDay)))
      .sort((left, right) => {
        const leftExact = databaseDate(left.HolidayDate) === attendanceDate ? 0 : 1
        const rightExact = databaseDate(right.HolidayDate) === attendanceDate ? 0 : 1
        if (leftExact !== rightExact) return leftExact - rightExact
        if (left.HolidayType !== right.HolidayType) return left.HolidayType === 'Legal' ? -1 : 1
        return Number(left.HolidayID) - Number(right.HolidayID)
      })[0]
    if (match) result.set(attendanceDate, { HolidayID: Number(match.HolidayID), HolidayName: String(match.HolidayName), HolidayType: match.HolidayType })
  }
  return result
}

function hasHolidayWork(values: number[], attendanceStatus: string, timeIn: string | null, timeOut: string | null) {
  return !noWorkAttendanceStatuses.has(attendanceStatus) && (
    ordinaryWorkedHourColumns.some(column => Number(values[hourColumns.indexOf(column)] || 0) > 0)
    || Boolean(timeIn && timeOut && new Date(timeOut).getTime() > new Date(timeIn).getTime())
  )
}

function previousHolidayDate(value: string) {
  const day = new Date(value + 'T00:00:00Z')
  day.setUTCDate(day.getUTCDate() - 1)
  return day.toISOString().slice(0, 10)
}

function holidayHours(values: number[], attendanceStatus: string, timeIn: string | null, timeOut: string | null, holiday?: ActiveHoliday, eligibleUnworked = false, sundayWdoOtApplies = false) {
  const result = [...values]
  for (const column of holidayHourColumns) result[hourColumns.indexOf(column)] = 0
  const hasWork = hasHolidayWork(result, attendanceStatus, timeIn, timeOut)
  if (!holiday) return { values: result, holidayId: null, paidUnworked: false }
  if (!hasWork) {
    const paidUnworked = attendanceStatus !== 'Suspended' && holiday.HolidayType === 'Legal' && eligibleUnworked
    if (paidUnworked) result[hourColumns.indexOf('LegalHolidayHours')] = 8
    return { values: result, holidayId: paidUnworked ? holiday.HolidayID : null, paidUnworked }
  }

  // A holiday is credited once per calendar attendance date. A straight duty
  // can contain two duty lines, but it must not turn one LH/SH into two paid
  // holiday days. The daily holiday allocation is therefore one 8/4 set.
  const regularHours = Math.min(8, Number(result[hourColumns.indexOf('RegularHours')] || 0))
  const overtimeHours = Math.min(4, Number(result[hourColumns.indexOf('OTHours')] || 0))
  if (holiday.HolidayType === 'Legal') {
    result[hourColumns.indexOf('LegalHolidayHours')] = regularHours
    result[hourColumns.indexOf('LegalHolidayOTHours')] = overtimeHours
  } else {
    const hoursColumn = sundayWdoOtApplies ? 'RestDaySpecialHolidayHours' : 'SpecialHolidayHours'
    const overtimeColumn = sundayWdoOtApplies ? 'RestDaySpecialHolidayOTHours' : 'SpecialHolidayOTHours'
    result[hourColumns.indexOf(hoursColumn)] = regularHours
    result[hourColumns.indexOf(overtimeColumn)] = overtimeHours
  }
  return { values: result, holidayId: holiday.HolidayID, paidUnworked: false }
}

async function syncBatchHolidays(connection: Pick<PoolConnection, 'execute'>, batch: any, updatedBy: number) {
  // Computed/locked DTRs are payroll snapshots and must stay immutable.
  if (batch.Status !== 'Draft') return 0
  const dates = cutoffDates(batch.PeriodStart, batch.PeriodEnd)
  if (!dates.length) return 0
  const sundayWdoOtEnabled = batch.SiteID && Number((await sitePolicyForBatch(connection, batch)).SundayWDOOTEnabled) === 1
  const holidays = await activeHolidaysByDate(connection, dates, Number(batch.SiteID), batch)
  const [attendanceRows] = await connection.execute<any[]>(`SELECT AttendanceID, EmployeeID, AttendanceDate, AttendanceStatus, TimeIn, TimeOut, HolidayID, WorkdayCount,
    ${hourColumns.join(', ')} FROM attendance WHERE BatchID = ? FOR UPDATE`, [batch.BatchID])
  const [enrollments] = await connection.execute<any[]>('SELECT EmployeeID, DeploymentID, AttendanceType FROM attendance_dtr_employee WHERE BatchID = ?', [batch.BatchID])
  // The previous day may belong to the preceding cutoff. Never borrow a record
  // from another agency or infer work from BTR / paid unworked holiday hours.
  const [previousRows] = await connection.execute<any[]>(`SELECT at.EmployeeID, at.AttendanceDate, at.AttendanceStatus, at.TimeIn, at.TimeOut,
    ${hourColumns.map(column => `at.${column}`).join(', ')}
    FROM attendance at INNER JOIN attendance_dtr source_batch ON source_batch.BatchID = at.BatchID
    INNER JOIN attendance_dtr_employee de ON de.EmployeeID = at.EmployeeID AND de.BatchID = ?
    WHERE source_batch.AgencyID = ? AND at.AttendanceDate = ?`, [batch.BatchID, batch.AgencyID, previousHolidayDate(dates[0]!)])
  const byDay = new Map([...previousRows, ...attendanceRows].map(row => [Number(row.EmployeeID) + ':' + databaseDate(row.AttendanceDate), row]))
  const eligible = (employeeId: number, date: string) => {
    const previous = byDay.get(employeeId + ':' + previousHolidayDate(date))
    return !!previous && hasHolidayWork(hourColumns.map(column => Number(previous[column] || 0)), normalizeAttendanceStatus(previous.AttendanceStatus), previous.TimeIn, previous.TimeOut)
  }
  let changed = 0
  // An empty holiday cell still needs a persisted entitlement, but must not
  // acquire punches, ordinary hours, a worked day, or someone else's DTR row.
  for (const enrollment of enrollments) for (const [date, holiday] of holidays) {
    if (holiday.HolidayType !== 'Legal' || byDay.has(Number(enrollment.EmployeeID) + ':' + date) || !eligible(Number(enrollment.EmployeeID), date)) continue
    const [[elsewhere]] = await connection.execute<any[]>('SELECT AttendanceID FROM attendance WHERE EmployeeID = ? AND AttendanceDate = ? FOR UPDATE', [enrollment.EmployeeID, date])
    if (elsewhere) continue
    const datedEnrollment = await dtrDeploymentAtDate(connection, enrollment, Number(enrollment.EmployeeID), date)
    if (!datedEnrollment) continue
    const [inserted] = await connection.execute<any>(`INSERT INTO attendance
      (EmployeeID, DeploymentID, BatchID, AttendanceDate, AttendanceStatus, AttendanceType, WorkdayCount, TimeIn, TimeOut, LegalHolidayHours, HolidayID, IsManualEdit, CreatedBy)
      VALUES (?, ?, ?, ?, 'Absent', ?, 1, NULL, NULL, 8, ?, 0, ?)`, [enrollment.EmployeeID, datedEnrollment.DeploymentID, batch.BatchID, date, enrollment.AttendanceType, holiday.HolidayID, updatedBy])
    attendanceRows.push({ AttendanceID: inserted.insertId, EmployeeID: enrollment.EmployeeID, AttendanceDate: date, AttendanceStatus: 'Absent', WorkdayCount: 1, LegalHolidayHours: 8, HolidayID: holiday.HolidayID })
    changed++
  }
  for (const row of attendanceRows) {
    const values = hourColumns.map(column => Number(row[column] || 0))
    const next = holidayHours(values, normalizeAttendanceStatus(row.AttendanceStatus), row.TimeIn, row.TimeOut, holidays.get(databaseDate(row.AttendanceDate)), eligible(Number(row.EmployeeID), databaseDate(row.AttendanceDate)), sundayWdoOtEnabled && isSundayAttendanceDate(row.AttendanceDate))
    // Existing explicit non-work statuses are retained. An empty Present or
    // Holiday placeholder must not become an actual worked day through LH pay.
    const status = next.paidUnworked && !noWorkAttendanceStatuses.has(normalizeAttendanceStatus(row.AttendanceStatus)) ? 'Absent' : normalizeAttendanceStatus(row.AttendanceStatus)
    const workdayCount = next.holidayId ? 1 : Number(row.WorkdayCount || 1)
    const differs = status !== row.AttendanceStatus || Number(row.HolidayID || 0) !== Number(next.holidayId || 0) || Number(row.WorkdayCount || 1) !== workdayCount || holidayHourColumns.some(column => Number(row[column] || 0) !== Number(next.values[hourColumns.indexOf(column)] || 0))
    if (!differs) continue
    await connection.execute(`UPDATE attendance SET HolidayID = ?, WorkdayCount = ?, AttendanceStatus = ?, ${holidayHourColumns.map(column => `${column} = ?`).join(', ')}, UpdatedBy = ? WHERE AttendanceID = ?`, [next.holidayId, workdayCount, status, ...holidayHourColumns.map(column => next.values[hourColumns.indexOf(column)]), updatedBy, row.AttendanceID])
    changed++
  }
  await applySavedAttendanceOverrides(connection, batch)
  return changed
}

// A saved DS policy immediately persists the correct ND on existing Day Shift
// attendance in this Draft cutoff. DATE_FORMAT intentionally returns local
// timestamp strings, avoiding the MySQL Date-object timezone conversion that
// would otherwise make ordinary 07:00–19:00 duty look like night work.
async function syncDayShiftNightDifferential(connection: any, batch: any, policy: any, updatedBy: number) {
  if (batch.Status !== 'Draft') return 0
  const [attendanceRows] = await connection.execute<any[]>(`SELECT at.AttendanceID, at.NightDiffHours, at.ManualFieldOverrides, sc.ShiftType,
    DATE_FORMAT(at.TimeIn, '%Y-%m-%d %H:%i:%s') AS TimeIn,
    DATE_FORMAT(at.TimeOut, '%Y-%m-%d %H:%i:%s') AS TimeOut
    FROM attendance at
    INNER JOIN shift_code sc ON sc.ShiftCodeID = at.ShiftCodeID
    WHERE at.BatchID = ? AND UPPER(sc.ShiftType) IN ('DS', 'DAY')
    FOR UPDATE`, [batch.BatchID])
  let changed = 0
  for (const row of attendanceRows) {
    const nightDiffHours = permittedAttendanceOverrides(row.ManualFieldOverrides, policy.AttendanceEditableFields).NightDiffHours ?? shiftNightDifferentialHours(row.TimeIn, row.TimeOut, row, policy)
    if (Number(row.NightDiffHours || 0) === nightDiffHours) continue
    await connection.execute('UPDATE attendance SET NightDiffHours = ?, UpdatedBy = ? WHERE AttendanceID = ?', [nightDiffHours, updatedBy, row.AttendanceID])
    changed++
  }
  return changed
}

async function applyDtrShiftBatchBody(event: any, body: { EmployeeID?: unknown, ShiftCodeID?: unknown, OnlyEmpty?: unknown }, session: any) {
  const id = batchId(event)
  const employeeId = positiveId(body.EmployeeID, 'Employee')
  const shiftCodeId = positiveId(body.ShiftCodeID, 'Shift code')
  const onlyEmpty = body.OnlyEmpty !== false
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const periodStart = databaseDate(batch.PeriodStart), periodEnd = databaseDate(batch.PeriodEnd), policy = await sitePolicyForBatch(connection, batch)
    const [[enrollment]] = await connection.execute<any[]>('SELECT de.DeploymentID, de.AttendanceType FROM attendance_dtr_employee de WHERE de.BatchID = ? AND de.EmployeeID = ? FOR UPDATE', [id, employeeId])
    if (!enrollment) throw createError({ statusCode: 400, statusMessage: 'Add the employee to this DTR before applying a shift.' })
    await lockAttendanceEmployee(connection, employeeId)
    const [[shift]] = await connection.execute<any[]>('SELECT ShiftCodeID, ShiftType, TimeIn, TimeOut, RegularHours, RegularOTCap, WorkdayCount, NDEnabled, NDStartTime, NDEndTime FROM shift_code WHERE ShiftCodeID = ? AND AgencyID = ? AND Status = \'Active\' FOR UPDATE', [shiftCodeId, batch.AgencyID])
    if (!shift) throw createError({ statusCode: 400, statusMessage: 'Shift code must be active under this DTR agency.' })
    if (!shift.TimeIn || !shift.TimeOut) throw createError({ statusCode: 400, statusMessage: 'A Flexible shift without default times cannot be applied to every cutoff day. Import or enter its biometric times per duty instead.' })
    await attachPendingEmployeeStatuses(connection, batch, session.sub)
    const [currentRows] = await connection.execute<any[]>('SELECT AttendanceID, BatchID, AttendanceDate, AttendanceStatus FROM attendance WHERE EmployeeID = ? AND AttendanceDate BETWEEN ? AND ? FOR UPDATE', [employeeId, periodStart, periodEnd])
    const currentByDate = new Map<string, any>()
    for (const row of currentRows) if (Number(row.BatchID) === id || row.BatchID === null) currentByDate.set(databaseDate(row.AttendanceDate), row)
    const columns = hourColumns.join(', '), placeholders = hourColumns.map(() => '?').join(', ')
    const holidays = await activeHolidaysByDate(connection, cutoffDates(periodStart, periodEnd), Number(batch.SiteID), batch)
    let changed = 0, preservedEmployeeStatusDays = 0
    const skippedElsewhereDates: string[] = []
    for (const attendanceDate of cutoffDates(periodStart, periodEnd)) {
      const datedEnrollment = await dtrDeploymentAtDate(connection, enrollment, employeeId, attendanceDate)
      if (!datedEnrollment) continue
      const shiftTimeIn = dateTimeForShift(attendanceDate, shift.TimeIn)
      const shiftTimeOut = dateTimeForShift(attendanceDate, shift.TimeOut, String(shift.TimeOut).slice(0, 5) <= String(shift.TimeIn).slice(0, 5))
      const baseHourValues = applyAutoBreak(hourColumns.map(column => column === 'RegularHours' ? Number(shift.RegularHours || 0) : column === 'OTHours' ? Number(shift.RegularOTCap || 0) : column === 'NightDiffHours' ? shiftNightDifferentialHours(shiftTimeIn, shiftTimeOut, shift, policy) : 0), policy)
      const holiday = holidayHours(baseHourValues, 'Present', shiftTimeIn, shiftTimeOut, holidays.get(attendanceDate))
      const hourValues = holiday.values
      const workdayCount = holiday.holidayId ? 1 : Number(shift.WorkdayCount || 1)
      const current = currentByDate.get(attendanceDate)
      if (current && isEmployeeStatusLeave(current.AttendanceStatus)) {
        preservedEmployeeStatusDays++
        continue
      }
      const conflict = attendanceConflict(await otherDtrAttendance(connection, employeeId, id, attendanceDate), attendanceDate, shiftTimeIn, shiftTimeOut)
      if (conflict) { skippedElsewhereDates.push(attendanceDate); continue }
      if (current) {
        // Legacy/unbatched attendance belongs to no DTR yet, so adopt it into this cutoff.
        // Only entries already belonging to this DTR are preserved by the blank-days option.
        if (current.BatchID !== null && onlyEmpty) continue
        const updateColumns = hourColumns.map(column => column + ' = ?').join(', ')
        // A cutoff apply is an intentional reset: replace every per-day status, manual
        // time/hours, holiday marker, and remark with the selected shift's clean values.
        await connection.execute('UPDATE attendance SET DeploymentID = ?, BatchID = ?, ShiftCodeID = ?, WorkdayCount = ?, TimeIn = ?, TimeOut = ?, ' + updateColumns + ', AttendanceStatus = \'Present\', AttendanceType = ?, HolidayID = ?, Remarks = NULL, ManualFieldOverrides = NULL, IsManualEdit = 1, UpdatedBy = ? WHERE AttendanceID = ?', [datedEnrollment.DeploymentID, id, shiftCodeId, workdayCount, shiftTimeIn, shiftTimeOut, ...hourValues, enrollment.AttendanceType, holiday.holidayId, session.sub, current.AttendanceID])
      } else {
        await connection.execute<any>('INSERT INTO attendance (EmployeeID, DeploymentID, ShiftCodeID, WorkdayCount, BatchID, AttendanceDate, TimeIn, TimeOut, ' + columns + ', HolidayID, AttendanceStatus, AttendanceType, IsManualEdit, CreatedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ' + placeholders + ', ?, \'Present\', ?, 1, ?)', [employeeId, datedEnrollment.DeploymentID, shiftCodeId, workdayCount, id, attendanceDate, shiftTimeIn, shiftTimeOut, ...hourValues, holiday.holidayId, enrollment.AttendanceType, session.sub])
      }
      changed++
    }
    await connection.execute('UPDATE attendance_dtr_employee SET DefaultShiftCodeID = ? WHERE BatchID = ? AND EmployeeID = ?', [shiftCodeId, id, employeeId])
    await syncBatchHolidays(connection, batch, session.sub)
    const wdoCount = await syncAutoWdo(connection, batch, employeeId)
    await connection.commit()
    return { success: true, changed, preservedEmployeeStatusDays, skippedElsewhereDates, onlyEmpty, wdoCount }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

async function resetDtrAttendanceBatchBody(event: any, body: { EmployeeID?: unknown }, session: any) {
  const id = batchId(event)
  const employeeId = positiveId(body.EmployeeID, 'Employee')
  void session.sub
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const [[enrollment]] = await connection.execute<any[]>(
      'SELECT EmployeeID FROM attendance_dtr_employee WHERE BatchID = ? AND EmployeeID = ? FOR UPDATE',
      [id, employeeId],
    )
    if (!enrollment) throw createError({ statusCode: 404, statusMessage: 'Employee is not added to this DTR.' })
    const [[preserved]] = await connection.execute<any[]>(
      `SELECT COUNT(*) AS PreservedCount FROM attendance
       WHERE BatchID = ? AND EmployeeID = ? AND AttendanceStatus IN (${employeeStatusAttendanceStatuses.map(() => '?').join(', ')}) FOR UPDATE`,
      [id, employeeId, ...employeeStatusAttendanceStatuses],
    )
    const [attendanceResult] = await connection.execute<any>(
      `DELETE FROM attendance WHERE BatchID = ? AND EmployeeID = ?
       AND AttendanceStatus NOT IN (${employeeStatusAttendanceStatuses.map(() => '?').join(', ')})`,
      [id, employeeId, ...employeeStatusAttendanceStatuses],
    )
    await connection.execute('UPDATE attendance_dtr_employee SET DefaultShiftCodeID = NULL WHERE BatchID = ? AND EmployeeID = ?', [id, employeeId])
    await connection.commit()
    return { success: true, deletedAttendanceRows: attendanceResult.affectedRows, preservedEmployeeStatusDays: Number(preserved?.PreservedCount || 0) }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

async function clearDtrAttendanceBody(event: any, body: { EmployeeID?: unknown, AttendanceDate?: unknown }, session: any) {
  const id = batchId(event)
  const employeeId = positiveId(body.EmployeeID, 'Employee'), attendanceDate = date(body.AttendanceDate, 'Attendance date')
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const [[enrollment]] = await connection.execute<any[]>('SELECT EmployeeID FROM attendance_dtr_employee WHERE BatchID = ? AND EmployeeID = ? FOR UPDATE', [id, employeeId])
    if (!enrollment) throw createError({ statusCode: 404, statusMessage: 'Employee is not added to this DTR.' })
    const [[existing]] = await connection.execute<any[]>('SELECT AttendanceID, AttendanceStatus FROM attendance WHERE BatchID = ? AND EmployeeID = ? AND AttendanceDate = ? FOR UPDATE', [id, employeeId, attendanceDate])
    if (existing && isEmployeeStatusLeave(existing.AttendanceStatus)) throw createError({ statusCode: 409, statusMessage: 'HR-approved status cannot be cleared from the DTR. Update it from Employee Status.' })
    const [result] = await connection.execute<any>('DELETE FROM attendance WHERE BatchID = ? AND EmployeeID = ? AND AttendanceDate = ?', [id, employeeId, attendanceDate])
    await syncBatchHolidays(connection, batch, session.sub)
    const wdoCount = await syncAutoWdo(connection, batch, employeeId)
    await connection.commit()
    return { success: true, deletedAttendanceRows: result.affectedRows, wdoCount }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

type ImportedDtrRow = {
  RowNumber?: unknown
  EmployeeID?: unknown
  EmployeeNumber?: unknown
  AttendanceDate?: unknown
  ShiftCode?: unknown
  DateIn?: unknown
  TimeIn?: unknown
  DateOut?: unknown
  TimeOut?: unknown
  AttendanceStatus?: unknown
}

function importText(value: unknown) { return String(value ?? '').trim() }
function importKey(value: unknown) { return importText(value).toUpperCase() }
function importedEmployeeId(value: unknown) {
  const match = importText(value).match(/^(?:EMP[- ]?)?0*(\d+)$/i)
  return match ? Number(match[1]) : null
}

async function importDtrAttendanceRows(event: any, body: { Rows?: unknown }, session: any) {
  const id = batchId(event)
  if (!Array.isArray(body.Rows) || !body.Rows.length) throw createError({ statusCode: 400, statusMessage: 'Choose an Excel file with at least one attendance row.' })
  if (body.Rows.length > 1000) throw createError({ statusCode: 400, statusMessage: 'Import a maximum of 1,000 rows at a time.' })
  const sourceRows = body.Rows as ImportedDtrRow[]
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const periodStart = databaseDate(batch.PeriodStart), periodEnd = databaseDate(batch.PeriodEnd)
    const [[enrollments], [shiftRows]] = await Promise.all([
      connection.execute<any[]>(`SELECT de.EmployeeID, de.DeploymentID, de.AttendanceType, e.EmployeeNumber
        FROM attendance_dtr_employee de INNER JOIN employee e ON e.EmployeeID = de.EmployeeID
        WHERE de.BatchID = ? FOR UPDATE`, [id]),
      connection.execute<any[]>(`SELECT ShiftCodeID, ShiftCode, TimeIn, TimeOut, RegularHours, RegularOTCap, WorkdayCount,
          NDEnabled, NDStartTime, NDEndTime FROM shift_code
        WHERE AgencyID = ? AND Status = 'Active' FOR UPDATE`, [batch.AgencyID]),
    ])
    const enrollmentById = new Map(enrollments.map((row: any) => [Number(row.EmployeeID), row]))
    const enrollmentByNumber = new Map(enrollments.filter((row: any) => importKey(row.EmployeeNumber)).map((row: any) => [importKey(row.EmployeeNumber), row]))
    const shiftByCode = new Map(shiftRows.map((row: any) => [importKey(row.ShiftCode), row]))
    const holidays = await activeHolidaysByDate(connection, cutoffDates(periodStart, periodEnd), Number(batch.SiteID), batch)
    const columns = hourColumns.join(', '), placeholders = hourColumns.map(() => '?').join(', ')
    const affectedEmployeeIds = new Set<number>()
    const issues: { row: number; reason: string }[] = []
    let imported = 0, updated = 0, skipped = 0
    for (let index = 0; index < sourceRows.length; index++) {
      const source = sourceRows[index] || {}
      const rowNumber = Number(source.RowNumber) || index + 2
      const employeeValue = importText(source.EmployeeID)
      const employeeNumber = importText(source.EmployeeNumber)
      const attendanceDate = importText(source.AttendanceDate)
      const shiftCode = importText(source.ShiftCode)
      const skip = (reason: string) => { skipped++; if (issues.length < 12) issues.push({ row: rowNumber, reason }) }
      let enrollment = null as any
      const employeeId = importedEmployeeId(employeeValue)
      if (employeeId) enrollment = enrollmentById.get(employeeId) || null
      // Employee No. is the preferred value when that column is used.  An
      // exported EMP-0004 fallback in that same column still resolves by ID.
      if (!enrollment && employeeNumber) enrollment = enrollmentByNumber.get(importKey(employeeNumber)) || null
      if (!enrollment) { const fallbackEmployeeId = importedEmployeeId(employeeNumber); if (fallbackEmployeeId) enrollment = enrollmentById.get(fallbackEmployeeId) || null }
      // Some source files put the external employee number in the "Employee ID"
      // column (for example DJA-5157). Keep that supported as the final fallback.
      if (!enrollment) enrollment = enrollmentByNumber.get(importKey(employeeValue)) || null
      if (!enrollment) { skip('Employee ID / Employee No. is not in this DTR.'); continue }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) { skip('Date is missing or invalid.'); continue }
      if (attendanceDate < periodStart || attendanceDate > periodEnd) { skip('Date is outside this DTR cutoff.'); continue }
      const attendanceStatus = normalizeAttendanceStatus(source.AttendanceStatus)
      const noWorkStatus = noWorkAttendanceStatuses.has(attendanceStatus)
      const shift = noWorkStatus ? null : shiftByCode.get(importKey(shiftCode))
      if (!noWorkStatus && !shift) {
        skip(shiftCode ? `Shift code "${shiftCode}" does not exist or is inactive for this DTR agency.` : 'Shift code is blank.')
        continue
      }
      let timeIn: string | null = null, timeOut: string | null = null
      try {
        const importedTimeIn = importText(source.TimeIn), importedTimeOut = importText(source.TimeOut)
        timeIn = noWorkStatus || !importedTimeIn ? null : mysqlDateTime(importText(source.DateIn || attendanceDate) + ' ' + importedTimeIn, 'Time in')
        timeOut = noWorkStatus || !importedTimeOut ? null : mysqlDateTime(importText(source.DateOut || attendanceDate) + ' ' + importedTimeOut, 'Time out')
        if (!noWorkStatus && !timeIn) timeIn = dateTimeForShift(attendanceDate, shift.TimeIn)
        if (!noWorkStatus && !timeOut) timeOut = dateTimeForShift(attendanceDate, shift.TimeOut, String(shift.TimeOut).slice(0, 5) <= String(shift.TimeIn).slice(0, 5))
        timeOut = normalizedOvernightTimeOut(timeIn, timeOut, shift)
      } catch { skip('Date in/time in or date out/time out is invalid.'); continue }
      if (timeIn && timeOut && new Date(timeOut.replace(' ', 'T')) <= new Date(timeIn.replace(' ', 'T'))) { skip('Time out must be after time in.'); continue }
      const baseValues = noWorkStatus ? hourColumns.map(() => 0) : hourColumns.map(column =>
        column === 'RegularHours' ? Number(shift.RegularHours || 0) :
        column === 'OTHours' ? Number(shift.RegularOTCap || 0) :
        column === 'NightDiffHours' ? nightDifferentialHours(timeIn, timeOut, shift.NDEnabled, shift.NDStartTime, shift.NDEndTime) : 0,
      )
      const holiday = holidayHours(baseValues, attendanceStatus, timeIn, timeOut, holidays.get(attendanceDate))
      const workdayCount = holiday.holidayId ? 1 : Number(shift?.WorkdayCount || 1)
      await lockAttendanceEmployee(connection, Number(enrollment.EmployeeID))
      enrollment = await dtrDeploymentAtDate(connection, enrollment, Number(enrollment.EmployeeID), attendanceDate)
      if (!enrollment) { skip('No fixed deployment covers this date at this site.'); continue }
      const [[existing]] = await connection.execute<any[]>('SELECT AttendanceID, BatchID FROM attendance WHERE EmployeeID = ? AND AttendanceDate = ? AND (BatchID = ? OR BatchID IS NULL) ORDER BY BatchID DESC LIMIT 1 FOR UPDATE', [enrollment.EmployeeID, attendanceDate, id])
      const conflict = attendanceConflict(await otherDtrAttendance(connection, Number(enrollment.EmployeeID), id, attendanceDate), attendanceDate, timeIn, timeOut, noWorkStatus)
      if (conflict) { skip(conflict); continue }
      if (existing) {
        await connection.execute(`UPDATE attendance SET DeploymentID = ?, ShiftCodeID = ?, WorkdayCount = ?, TimeIn = ?, TimeOut = ?, ${hourColumns.map(column => `${column} = ?`).join(', ')}, HolidayID = ?, AttendanceStatus = ?, AttendanceType = ?, IsManualEdit = 1, Remarks = NULL, ManualFieldOverrides = NULL, UpdatedBy = ? WHERE AttendanceID = ?`, [enrollment.DeploymentID, shift?.ShiftCodeID || null, workdayCount, timeIn, timeOut, ...holiday.values, holiday.holidayId, attendanceStatus, enrollment.AttendanceType, session.sub, existing.AttendanceID])
        updated++
      } else {
        await connection.execute(`INSERT INTO attendance (EmployeeID, DeploymentID, ShiftCodeID, WorkdayCount, BatchID, AttendanceDate, TimeIn, TimeOut, ${columns}, HolidayID, AttendanceStatus, AttendanceType, IsManualEdit, CreatedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${placeholders}, ?, ?, ?, 1, ?)`, [enrollment.EmployeeID, enrollment.DeploymentID, shift?.ShiftCodeID || null, workdayCount, id, attendanceDate, timeIn, timeOut, ...holiday.values, holiday.holidayId, attendanceStatus, enrollment.AttendanceType, session.sub])
        imported++
      }
      affectedEmployeeIds.add(Number(enrollment.EmployeeID))
    }
    await syncBatchHolidays(connection, batch, session.sub)
    for (const employeeId of affectedEmployeeIds) await syncAutoWdo(connection, batch, employeeId)
    await connection.commit()
    return { success: true, imported, updated, skipped, issues }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

function importedDutyDuration(timeIn: string | null, timeOut: string | null) {
  if (!timeIn || !timeOut) return 0
  const start = new Date(timeIn.replace(' ', 'T')).getTime(), end = new Date(timeOut.replace(' ', 'T')).getTime()
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0
  return Math.round(((end - start) / 3600000) * 100) / 100
}

function importedDutyHours(shift: any, attendanceDate: string, timeIn: string, timeOut: string, policy: any, referenceShift?: any) {
  const values = hourColumns.map(() => 0)
  if (String(shift.ShiftType) === 'Flexible') {
    const duration = importedDutyDuration(timeIn, timeOut)
    const regularLimit = Number(shift.RegularHours || 0), otLimit = Number(shift.RegularOTCap || 0)
    // An augmentation shorter than the regular block is extra work only. Once
    // it reaches that block, the first block is regular and the remainder is OT.
    const regularHours = duration >= regularLimit && regularLimit > 0 ? regularLimit : 0
    const overtime = Math.max(0, duration - regularHours)
    values[hourColumns.indexOf('RegularHours')] = regularHours
    values[hourColumns.indexOf('OTHours')] = Math.min(overtime, otLimit)
    values[hourColumns.indexOf('OTExtHours')] = Math.max(0, overtime - otLimit)
    // A Flexible augmentation has no default time of its own. If it follows a
    // scheduled duty on the same DTR date, use that duty's scheduled end as its
    // import-only reference start to calculate late and undertime minutes.
    if (referenceShift?.TimeIn && referenceShift?.TimeOut) {
      const referenceStart = dateTimeForShift(attendanceDate, referenceShift.TimeOut, String(referenceShift.TimeOut).slice(0, 5) <= String(referenceShift.TimeIn).slice(0, 5))
      const referenceStartDate = new Date(referenceStart.replace(' ', 'T'))
      const referenceEndDate = new Date(referenceStartDate.getTime() + (regularLimit + otLimit) * 3600000)
      const actualIn = new Date(timeIn.replace(' ', 'T')), actualOut = new Date(timeOut.replace(' ', 'T'))
      const rounded = (value: number) => Math.round(Math.max(0, value) * 100) / 100
      // Late does not consume the employee's earned extension. The actual
      // time out is compared directly with the reference shift end.
      values[hourColumns.indexOf('RegularHours')] = regularLimit
      values[hourColumns.indexOf('OTHours')] = otLimit
      values[hourColumns.indexOf('OTExtHours')] = rounded((actualOut.getTime() - referenceEndDate.getTime()) / 3600000)
      values[hourColumns.indexOf('LateHours')] = rounded((actualIn.getTime() - referenceStartDate.getTime()) / 3600000)
      values[hourColumns.indexOf('UndertimeHours')] = rounded((referenceEndDate.getTime() - actualOut.getTime()) / 3600000)
    }
  } else {
    const regularLimit = Number(shift.RegularHours || 0), otLimit = Number(shift.RegularOTCap || 0)
    const scheduledIn = dateTimeForShift(attendanceDate, shift.TimeIn)
    const scheduledOut = dateTimeForShift(attendanceDate, shift.TimeOut, String(shift.TimeOut).slice(0, 5) <= String(shift.TimeIn).slice(0, 5))
    const actualIn = new Date(timeIn.replace(' ', 'T')), actualOut = new Date(timeOut.replace(' ', 'T'))
    const scheduledStart = new Date(scheduledIn.replace(' ', 'T')), scheduledEnd = new Date(scheduledOut.replace(' ', 'T'))
    const rounded = (value: number) => Math.round(Math.max(0, value) * 100) / 100
    // DTR stores scheduled allocations before late/undertime deductions. Keep
    // both metrics separate for downstream payroll, without deducting twice.
    values[hourColumns.indexOf('RegularHours')] = regularLimit
    values[hourColumns.indexOf('OTHours')] = otLimit
    // Time after the schedule's configured time out is extension, including minutes.
    values[hourColumns.indexOf('OTExtHours')] = rounded((actualOut.getTime() - scheduledEnd.getTime()) / 3600000)
    values[hourColumns.indexOf('LateHours')] = rounded((actualIn.getTime() - scheduledStart.getTime()) / 3600000)
    // Early departure is measured against the entire scheduled shift, including
    // its OT block, so exported 18:36 on a 07:00–19:00 shift reimports as 24 min.
    values[hourColumns.indexOf('UndertimeHours')] = rounded((scheduledEnd.getTime() - actualOut.getTime()) / 3600000)
  }
  const nightHours = shiftNightDifferentialHours(timeIn, timeOut, shift, policy)
  // One flexible augmentation represents one extra duty, even when the raw
  // biometric range crosses more than one calendar night.
  values[hourColumns.indexOf('NightDiffHours')] = String(shift.ShiftType) === 'Flexible'
    ? Math.min(nightHours, nightDifferentialWindowHours(shift.NDStartTime, shift.NDEndTime))
    : nightHours
  return values
}

async function importDtrAttendanceDutyRows(event: any, body: { Rows?: unknown }, session: any) {
  const id = batchId(event)
  if (!Array.isArray(body.Rows) || !body.Rows.length) throw createError({ statusCode: 400, statusMessage: 'Choose an Excel file with at least one attendance row.' })
  if (body.Rows.length > 1000) throw createError({ statusCode: 400, statusMessage: 'Import a maximum of 1,000 rows at a time.' })
  const sourceRows = body.Rows as ImportedDtrRow[]
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const policy = await sitePolicyForBatch(connection, batch)
    const periodStart = databaseDate(batch.PeriodStart), periodEnd = databaseDate(batch.PeriodEnd)
    await attachPendingEmployeeStatuses(connection, batch, session.sub)
    const [[enrollments], [shiftRows]] = await Promise.all([
      connection.execute<any[]>(`SELECT de.EmployeeID, de.DeploymentID, de.AttendanceType, e.EmployeeNumber,
          CONCAT_WS(', ', e.LastName, CONCAT_WS(' ', e.FirstName, NULLIF(e.MiddleName, ''))) AS EmployeeName
        FROM attendance_dtr_employee de INNER JOIN employee e ON e.EmployeeID = de.EmployeeID
        WHERE de.BatchID = ? FOR UPDATE`, [id]),
      connection.execute<any[]>(`SELECT ShiftCodeID, ShiftCode, ShiftType, TimeIn, TimeOut, RegularHours, RegularOTCap, WorkdayCount,
          NDEnabled, NDStartTime, NDEndTime FROM shift_code WHERE AgencyID = ? AND Status = 'Active' FOR UPDATE`, [batch.AgencyID]),
    ])
    const enrollmentById = new Map(enrollments.map((row: any) => [Number(row.EmployeeID), row]))
    const enrollmentByNumber = new Map(enrollments.filter((row: any) => importKey(row.EmployeeNumber)).map((row: any) => [importKey(row.EmployeeNumber), row]))
    const shiftByCode = new Map(shiftRows.map((row: any) => [importKey(row.ShiftCode), row]))
    const holidays = await activeHolidaysByDate(connection, cutoffDates(periodStart, periodEnd), Number(batch.SiteID), batch)
    const clearedDutyAttendanceIds = new Set<number>(), affectedEmployeeIds = new Set<number>()
    const preservedEmployeeStatusDates = new Set<string>()
    const issues: { row: number; reason: string }[] = []
    const reviewRows: DtrImportReviewRow[] = []
    let imported = 0, updated = 0, skipped = 0, blank = 0, cleared = 0
    for (let index = 0; index < sourceRows.length; index++) {
      const source = sourceRows[index] || {}, rowNumber = Number(source.RowNumber) || index + 2
      const employeeValue = importText(source.EmployeeID), employeeNumber = importText(source.EmployeeNumber)
      const attendanceDate = importText(source.AttendanceDate), shiftCode = importText(source.ShiftCode)
      const report: DtrImportReviewRow = {
        row: rowNumber, employeeId: null, employeeNumber: '', employeeName: '', sourceEmployee: employeeNumber || employeeValue,
        attendanceDate, shiftCode, sourceStatus: importText(source.AttendanceStatus),
        timeIn: importText(source.TimeIn) ? `${importText(source.DateIn) || attendanceDate} ${importText(source.TimeIn)}` : null,
        timeOut: importText(source.TimeOut) ? `${importText(source.DateOut) || attendanceDate} ${importText(source.TimeOut)}` : null,
        expectedTimeIn: null, expectedTimeOut: null, lateMinutes: 0, undertimeMinutes: 0,
        outcome: 'skipped', flags: [], reason: '', canReview: false,
      }
      reviewRows.push(report)
      const skip = (reason: string, preserved = false) => {
        skipped++; if (issues.length < 12) issues.push({ row: rowNumber, reason })
        report.outcome = preserved ? 'preserved' : 'skipped'
        report.reason = reason; report.flags.push(preserved ? 'preserved' : 'skipped')
      }
      let enrollment = null as any
      const employeeId = importedEmployeeId(employeeValue)
      if (employeeId) enrollment = enrollmentById.get(employeeId) || null
      if (!enrollment && employeeNumber) enrollment = enrollmentByNumber.get(importKey(employeeNumber)) || null
      if (!enrollment) { const fallbackEmployeeId = importedEmployeeId(employeeNumber); if (fallbackEmployeeId) enrollment = enrollmentById.get(fallbackEmployeeId) || null }
      if (!enrollment) enrollment = enrollmentByNumber.get(importKey(employeeValue)) || null
      if (!enrollment) { skip('Employee ID / Employee No. is not in this DTR.'); continue }
      report.employeeId = Number(enrollment.EmployeeID); report.employeeName = String(enrollment.EmployeeName || ''); report.employeeNumber = String(enrollment.EmployeeNumber || '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) { skip('Date is missing or invalid.'); continue }
      if (attendanceDate < periodStart || attendanceDate > periodEnd) { skip('Date is outside this DTR cutoff.'); continue }
      await lockAttendanceEmployee(connection, Number(enrollment.EmployeeID))
      enrollment = await dtrDeploymentAtDate(connection, enrollment, Number(enrollment.EmployeeID), attendanceDate)
      if (!enrollment) { skip('No fixed deployment covers this date at this site.'); continue }
      report.canReview = true
      const [[existing]] = await connection.execute<any[]>('SELECT AttendanceID, BatchID, AttendanceStatus FROM attendance WHERE EmployeeID = ? AND AttendanceDate = ? AND (BatchID = ? OR BatchID IS NULL) ORDER BY BatchID DESC LIMIT 1 FOR UPDATE', [enrollment.EmployeeID, attendanceDate, id])
      if (existing && isEmployeeStatusLeave(existing.AttendanceStatus)) {
        preservedEmployeeStatusDates.add(`${enrollment.EmployeeID}:${attendanceDate}`)
        skip(`HR-approved ${normalizeAttendanceStatus(existing.AttendanceStatus)} was preserved; the Excel row was not applied.`, true)
        continue
      }
      const attendanceStatus = normalizeAttendanceStatus(source.AttendanceStatus), noWorkStatus = noWorkAttendanceStatuses.has(attendanceStatus)
      const importedTimeIn = importText(source.TimeIn), importedTimeOut = importText(source.TimeOut)
      if (noWorkStatus) report.flags.push('non-work')
      // Incomplete punches cannot establish absence. Keep the existing blank-row
      // behavior and expose the missing input for manual review instead of guessing.
      if (!importedTimeIn || !importedTimeOut) {
        blank++
        report.outcome = 'blank'
        report.flags.push(!importedTimeIn && !importedTimeOut ? 'no-punches' : !importedTimeIn ? 'missing-in' : 'missing-out')
        report.reason = !importedTimeIn && !importedTimeOut ? 'No time-in or time-out in this Excel row.' : !importedTimeIn ? 'Time-in is missing from this Excel row.' : 'Time-out is missing from this Excel row.'
        report.reason += ' Confirm the punches or the correct non-work status in the DTR; a blank does not confirm absence.'
        const existingAttendanceId = Number(existing?.AttendanceID || 0)
        // Do not remove a valid earlier duty for the same employee/date when a
        // second spreadsheet row is merely blank (for example, empty augmentation).
        if (existingAttendanceId && Number(existing.BatchID) === id && !clearedDutyAttendanceIds.has(existingAttendanceId)) {
          await connection.execute('DELETE FROM attendance WHERE AttendanceID = ?', [existingAttendanceId])
          affectedEmployeeIds.add(Number(enrollment.EmployeeID)); cleared++
          report.cleared = true; report.reason += ' Previous attendance for this DTR date was cleared.'
        }
        continue
      }
      const shift = noWorkStatus ? null : shiftByCode.get(importKey(shiftCode))
      if (!noWorkStatus && !shift) { skip(shiftCode ? `Shift code "${shiftCode}" does not exist or is inactive for this DTR agency.` : 'Shift code is blank.'); continue }
      let timeIn: string | null = null, timeOut: string | null = null
      try {
        timeIn = noWorkStatus ? null : mysqlDateTime(importText(source.DateIn || attendanceDate) + ' ' + importedTimeIn, 'Time in')
        timeOut = noWorkStatus ? null : mysqlDateTime(importText(source.DateOut || attendanceDate) + ' ' + importedTimeOut, 'Time out')
        timeOut = normalizedOvernightTimeOut(timeIn, timeOut, shift)
      } catch { skip('Date in/time in or date out/time out is invalid.'); continue }
      if (!noWorkStatus && (!timeIn || !timeOut)) { skip('Time in and time out are required for this shift.'); continue }
      if (timeIn && timeOut && new Date(timeOut.replace(' ', 'T')) <= new Date(timeIn.replace(' ', 'T'))) { skip('Time out must be after time in.'); continue }
      report.timeIn = timeIn; report.timeOut = timeOut
      const conflict = attendanceConflict(await otherDtrAttendance(connection, Number(enrollment.EmployeeID), id, attendanceDate), attendanceDate, timeIn, timeOut, noWorkStatus)
      if (conflict) { skip(conflict); continue }
      report.outcome = existing?.AttendanceID ? 'updated' : 'added'
      report.reason = noWorkStatus ? `Source status: ${attendanceStatus}.` : 'Duty imported; review any flags before payroll.'
      let attendanceId = Number(existing?.AttendanceID || 0)
      if (!attendanceId) {
        const [result] = await connection.execute<any>(`INSERT INTO attendance (EmployeeID, DeploymentID, ShiftCodeID, WorkdayCount, BatchID, AttendanceDate, TimeIn, TimeOut, ${hourColumns.join(', ')}, HolidayID, AttendanceStatus, AttendanceType, IsManualEdit, CreatedBy) VALUES (?, ?, ?, 1, ?, ?, NULL, NULL, ${hourColumns.map(() => '?').join(', ')}, NULL, ?, ?, 1, ?)`, [enrollment.EmployeeID, enrollment.DeploymentID, null, id, attendanceDate, ...hourColumns.map(() => 0), attendanceStatus, enrollment.AttendanceType, session.sub])
        attendanceId = Number(result.insertId); imported++
      } else updated++
      if (!clearedDutyAttendanceIds.has(attendanceId)) {
        await connection.execute('DELETE FROM attendance_duty WHERE AttendanceID = ?', [attendanceId])
        clearedDutyAttendanceIds.add(attendanceId)
      }
      if (!noWorkStatus) {
        let referenceShift: any = null
        if (String(shift.ShiftType) === 'Flexible') {
          const [[reference]] = await connection.execute<any[]>(`SELECT sc.TimeIn, sc.TimeOut
            FROM attendance_duty ad INNER JOIN shift_code sc ON sc.ShiftCodeID = ad.ShiftCodeID
            WHERE ad.AttendanceID = ? AND sc.ShiftType <> 'Flexible'
            ORDER BY ad.TimeOut DESC LIMIT 1`, [attendanceId])
          referenceShift = reference || null
        }
        const dutyValues = importedDutyHours(shift, attendanceDate, timeIn!, timeOut!, policy, referenceShift)
        report.lateMinutes = Math.round(Number(dutyValues[hourColumns.indexOf('LateHours')] || 0) * 60)
        report.undertimeMinutes = Math.round(Number(dutyValues[hourColumns.indexOf('UndertimeHours')] || 0) * 60)
        if (report.lateMinutes > 0) report.flags.push('late')
        if (report.undertimeMinutes > 0) report.flags.push('undertime')
        if (String(shift.ShiftType) !== 'Flexible') {
          report.expectedTimeIn = dateTimeForShift(attendanceDate, shift.TimeIn)
          report.expectedTimeOut = dateTimeForShift(attendanceDate, shift.TimeOut, String(shift.TimeOut).slice(0,5) <= String(shift.TimeIn).slice(0,5))
        }
        await connection.execute(`INSERT INTO attendance_duty (AttendanceID, ShiftCodeID, SourceRowNumber, TimeIn, TimeOut, RegularHours, OTHours, OTExtHours, NightDiffHours, LateHours, UndertimeHours, CreatedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE ShiftCodeID = VALUES(ShiftCodeID), TimeIn = VALUES(TimeIn), TimeOut = VALUES(TimeOut), RegularHours = VALUES(RegularHours), OTHours = VALUES(OTHours), OTExtHours = VALUES(OTExtHours), NightDiffHours = VALUES(NightDiffHours), LateHours = VALUES(LateHours), UndertimeHours = VALUES(UndertimeHours), UpdatedBy = VALUES(CreatedBy)`, [attendanceId, shift.ShiftCodeID, rowNumber, timeIn, timeOut, dutyValues[hourColumns.indexOf('RegularHours')], dutyValues[hourColumns.indexOf('OTHours')], dutyValues[hourColumns.indexOf('OTExtHours')], dutyValues[hourColumns.indexOf('NightDiffHours')], dutyValues[hourColumns.indexOf('LateHours')], dutyValues[hourColumns.indexOf('UndertimeHours')], session.sub])
      }
      const [[summary]] = await connection.execute<any[]>(`SELECT COUNT(*) AS DutyCount, MIN(TimeIn) AS TimeIn, MAX(TimeOut) AS TimeOut,
        MIN(ShiftCodeID) AS OnlyShiftCodeID, COALESCE(SUM(RegularHours), 0) AS RegularHours, COALESCE(SUM(OTHours), 0) AS OTHours,
        COALESCE(SUM(OTExtHours), 0) AS OTExtHours, COALESCE(SUM(NightDiffHours), 0) AS NightDiffHours,
        COALESCE(SUM(LateHours), 0) AS LateHours, COALESCE(SUM(UndertimeHours), 0) AS UndertimeHours
        FROM attendance_duty WHERE AttendanceID = ? FOR UPDATE`, [attendanceId])
      const baseValues = applyAutoBreak(hourColumns.map(column => Number(summary[column] || 0)), policy)
      const holiday = holidayHours(baseValues, attendanceStatus, summary.TimeIn, summary.TimeOut, holidays.get(attendanceDate))
      const payableDays = noWorkStatus || holiday.holidayId ? 1 : Math.max(1, Math.floor(Number(summary.RegularHours || 0) / 8))
      const summaryShiftCodeId = Number(summary.DutyCount || 0) === 1 ? Number(summary.OnlyShiftCodeID) : null
      await connection.execute(`UPDATE attendance SET DeploymentID = ?, BatchID = ?, ShiftCodeID = ?, WorkdayCount = ?, TimeIn = ?, TimeOut = ?, ${hourColumns.map(column => `${column} = ?`).join(', ')}, HolidayID = ?, AttendanceStatus = ?, AttendanceType = ?, IsManualEdit = 1, Remarks = NULL, ManualFieldOverrides = NULL, UpdatedBy = ? WHERE AttendanceID = ?`, [enrollment.DeploymentID, id, summaryShiftCodeId, payableDays, summary.TimeIn || null, summary.TimeOut || null, ...holiday.values, holiday.holidayId, attendanceStatus, enrollment.AttendanceType, session.sub, attendanceId])
      affectedEmployeeIds.add(Number(enrollment.EmployeeID))
    }
    await syncBatchHolidays(connection, batch, session.sub)
    for (const employeeId of affectedEmployeeIds) await syncAutoWdo(connection, batch, employeeId)
    flagDtrImportOverlaps(reviewRows)
    await connection.commit()
    return { success: true, imported, updated, skipped, blank, cleared, preservedEmployeeStatusDays: preservedEmployeeStatusDates.size, issues, reviewRows }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function applyDtrShiftBatch(event: any) {
  const session = requireSession(event)
  const body = await readBody<{ EmployeeID?: unknown, ShiftCodeID?: unknown, OnlyEmpty?: unknown }>(event) || {}
  return applyDtrShiftBatchBody(event, body, session)
}

async function applyDtrWorkPositionBody(event: any, body: Record<string, unknown>, session: any) {
  const id = batchId(event), employeeId = positiveId(body.EmployeeID, 'Employee')
  const agencyPositionId = positiveId(body.WorkAgencyPositionID, 'Work position')
  const attendanceDates = Array.isArray(body.AttendanceDates) ? [...new Set(body.AttendanceDates.map(value => date(value, 'Attendance date')))] : []
  const startDate = attendanceDates.length ? null : date(body.StartDate, 'Start date')
  const endDate = attendanceDates.length ? null : date(body.EndDate, 'End date')
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const policy = await sitePolicyForBatch(connection, batch)
    if (Number(policy.RelieverPositionOverrideEnabled) !== 1) throw createError({ statusCode: 400, statusMessage: 'Reliever position and rate override is disabled for this DTR site.' })
    if (!attendanceDates.length && (startDate! > endDate! || startDate! < databaseDate(batch.PeriodStart) || endDate! > databaseDate(batch.PeriodEnd))) throw createError({ statusCode: 400, statusMessage: 'Choose a valid date range within this DTR cutoff.' })
    if (attendanceDates.some(value => value < databaseDate(batch.PeriodStart) || value > databaseDate(batch.PeriodEnd))) throw createError({ statusCode: 400, statusMessage: 'Choose attendance dates within this DTR cutoff.' })
    const [[enrollment]] = await connection.execute<any[]>('SELECT EmployeeID FROM attendance_dtr_employee WHERE BatchID = ? AND EmployeeID = ? FOR UPDATE', [id, employeeId])
    if (!enrollment) throw createError({ statusCode: 404, statusMessage: 'Employee is not added to this DTR.' })
    const updatedRows = attendanceDates.length ? await applyWorkPositionDates(connection, batch, employeeId, attendanceDates, agencyPositionId, session.sub) : await applyWorkPositionThrough(connection, batch, employeeId, startDate!, endDate!, agencyPositionId, session.sub)
    await connection.commit()
    return { success: true, updatedRows }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}

export async function createDtrAttendance(event: any) {
  const session = requireSession(event)
  const id = batchId(event), body = await readBody<Record<string, unknown>>(event) || {}
  // Kept on the established /records endpoint too so an already-running Nitro dev
  // server can process batch fills without needing to discover a newly added route.
  if (body.ApplyBatch === true) return applyDtrShiftBatchBody(event, body, session)
  if (body.ResetBatch === true) return resetDtrAttendanceBatchBody(event, body, session)
  if (body.ClearAttendance === true) return clearDtrAttendanceBody(event, body, session)
  if (body.ImportRows === true) return importDtrAttendanceDutyRows(event, body, session)
  if (body.ApplyWorkPosition === true) return applyDtrWorkPositionBody(event, body, session)
  const employeeId = positiveId(body.EmployeeID, 'Employee'), attendanceDate = date(body.AttendanceDate, 'Attendance date')
  const requestedShiftCodeId = body.ShiftCodeID === '' || body.ShiftCodeID === null || body.ShiftCodeID === undefined ? null : positiveId(body.ShiftCodeID, 'Shift code')
  const requestedWorkAgencyPositionId = body.WorkAgencyPositionID === '' || body.WorkAgencyPositionID === null || body.WorkAgencyPositionID === undefined ? null : positiveId(body.WorkAgencyPositionID, 'Work position')
  const workPositionApplyThrough = body.WorkPositionApplyThrough === '' || body.WorkPositionApplyThrough === null || body.WorkPositionApplyThrough === undefined ? null : date(body.WorkPositionApplyThrough, 'Apply work position through')
  if (workPositionApplyThrough && !requestedWorkAgencyPositionId) throw createError({ statusCode: 400, statusMessage: 'Choose a work position before applying it through a date range.' })
  const attendanceStatus = normalizeAttendanceStatus(body.AttendanceStatus)
  const noWorkStatus = noWorkAttendanceStatuses.has(attendanceStatus)
  const shiftCodeId = noWorkStatus ? null : requestedShiftCodeId
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchDetail(connection, id, true); assertEditableBatch(batch)
    const policy = await sitePolicyForBatch(connection, batch)
    if (attendanceDate < batch.PeriodStart || attendanceDate > batch.PeriodEnd) throw createError({ statusCode: 400, statusMessage: 'Attendance date must be inside the DTR cutoff.' })
    if (workPositionApplyThrough && (workPositionApplyThrough < attendanceDate || workPositionApplyThrough > batch.PeriodEnd)) throw createError({ statusCode: 400, statusMessage: 'Apply-through date must be within this DTR cutoff and not before the attendance date.' })
    let [[deployment]] = await connection.execute<any[]>('SELECT DeploymentID, AttendanceType FROM attendance_dtr_employee WHERE BatchID = ? AND EmployeeID = ?', [id, employeeId])
    if (!deployment) throw createError({ statusCode: 400, statusMessage: 'Add the employee to this DTR before entering attendance.' })
    await lockAttendanceEmployee(connection, employeeId)
    deployment = await dtrDeploymentAtDate(connection, deployment, employeeId, attendanceDate)
    if (!deployment) throw createError({ statusCode: 409, statusMessage: 'No fixed deployment covers this date at this site.' })
    const attendanceType = deployment.AttendanceType === 'Reliever' ? 'Reliever' : 'Regular'
    let shift: any = null
    if (shiftCodeId) {
      const [[activeShift]] = await connection.execute<any[]>('SELECT ShiftCodeID, ShiftType, TimeIn, TimeOut, RegularHours, RegularOTCap, WorkdayCount, NDEnabled, NDStartTime, NDEndTime FROM shift_code WHERE ShiftCodeID = ? AND AgencyID = ? AND Status = \'Active\'', [shiftCodeId, batch.AgencyID])
      shift = activeShift
      if (!shift) throw createError({ statusCode: 400, statusMessage: 'Shift code must be active under this DTR agency.' })
    }
    const timeIn = noWorkStatus ? null : mysqlDateTime(body.TimeIn, 'Time in')
    const timeOut = noWorkStatus ? null : normalizedOvernightTimeOut(timeIn, mysqlDateTime(body.TimeOut, 'Time out'), shift)
    if (timeIn && timeOut && new Date(timeOut.replace(' ', 'T')) <= new Date(timeIn.replace(' ', 'T'))) throw createError({ statusCode: 400, statusMessage: 'Time out must be after time in. For an overnight shift, use the next calendar date.' })
    if (!noWorkStatus && shift && (!timeIn || !timeOut)) throw createError({ statusCode: 400, statusMessage: 'Enter both Time in and Time out for worked attendance.' })
    const manual = noWorkStatus ? {} : checkedManualOverrides(body.ManualFieldOverrides, policy)
    const [[existing]] = await connection.execute<any[]>(`SELECT AttendanceID, BatchID, AttendanceStatus, WorkAgencyPositionID, WorkSiteRateID, WorkPositionName, WorkPayrollRegularRate, WorkBillingRegularRate,
      EXISTS (SELECT 1 FROM attendance_duty duty WHERE duty.AttendanceID = attendance.AttendanceID) AS HasImportedDuty
      FROM attendance WHERE EmployeeID = ? AND AttendanceDate = ? AND (BatchID = ? OR BatchID IS NULL) ORDER BY BatchID DESC LIMIT 1 FOR UPDATE`, [employeeId, attendanceDate, id])
    let rawValues = hourColumns.map(column => hours(body[column], column))
    if (!noWorkStatus && !shift && Number(existing?.HasImportedDuty || 0)) {
      const [[duty]] = await connection.execute<any[]>(`SELECT ${['RegularHours','OTHours','OTExtHours','NightDiffHours','LateHours','UndertimeHours'].map(column => `COALESCE(SUM(${column}),0) AS ${column}`).join(', ')} FROM attendance_duty WHERE AttendanceID = ?`, [existing.AttendanceID])
      rawValues = applyAutoBreak(hourColumns.map(column => Number(duty?.[column] || 0)), policy)
    }
    const baseValues = noWorkStatus ? hourColumns.map(() => 0)
      : shift && timeIn && timeOut ? applyAutoBreak(importedDutyHours(shift, attendanceDate, timeIn, timeOut, policy), policy) : rawValues
    const matchingHolidays = await activeHolidaysByDate(connection, [attendanceDate], Number(batch.SiteID), batch)
    const holiday = holidayHours(baseValues, attendanceStatus, timeIn, timeOut, matchingHolidays.get(attendanceDate))
    const values = holiday.values
    const reconciled = reconcileAttendanceAllocations({ ...Object.fromEntries(hourColumns.map((key,index) => [key,values[index]])), TimeIn: timeIn, TimeOut: timeOut }, manual, policy)
    for (let index=0; index<hourColumns.length; index++) values[index] = Number(reconciled[hourColumns[index]!] || 0)
    if (Object.keys(manual).length) {
      const conflict = attendanceTimeConflict({ ...Object.fromEntries(hourColumns.map((key,index) => [key,values[index]])), AttendanceDate: attendanceDate, TimeIn: timeIn, TimeOut: timeOut, WorkdayCount: shift?.WorkdayCount || 1 }, manual, shift, policy)
      if (conflict) throw createError({ statusCode: 400, statusMessage: conflict })
    }
    const manualJson = Object.keys(manual).length ? JSON.stringify(manual) : null
    const workdayCount = holiday.holidayId ? 1 : Number(shift?.WorkdayCount || 1)
    const columns = hourColumns.join(', '), placeholders = hourColumns.map(() => '?').join(', ')
    const remarks = typeof body.Remarks === 'string' ? body.Remarks.trim() || null : null
    if (attendanceStatus === 'Suspended' && !remarks) throw createError({ statusCode: 400, statusMessage: 'A reason is required for Suspended.' })
    // Consolidated imported duties have their own shifts. An ordinary daily
    // entry must retain a shift now rather than fail only at cutoff computation.
    if (!noWorkStatus && !shiftCodeId && !Number(existing?.HasImportedDuty || 0)) {
      throw createError({ statusCode: 400, statusMessage: `Select a shift code for ${attendanceDate} before saving worked attendance.` })
    }
    const conflict = attendanceConflict(await otherDtrAttendance(connection, employeeId, id, attendanceDate), attendanceDate, timeIn, timeOut, noWorkStatus)
    if (conflict) throw createError({ statusCode: 409, statusMessage: conflict })
    if (existing && isEmployeeStatusLeave(existing.AttendanceStatus)) throw createError({ statusCode: 409, statusMessage: 'HR-approved status cannot be changed from the DTR. Update it from Employee Status.' })
    // Attendance edits and reapplying the same position must retain the original
    // snapshot, including after the site's override setting has been disabled.
    const preserveWorkPosition = !noWorkStatus && existing && (body.WorkAgencyPositionID === undefined || (requestedWorkAgencyPositionId !== null && requestedWorkAgencyPositionId === Number(existing.WorkAgencyPositionID)))
    const changingWorkPosition = !noWorkStatus && body.WorkAgencyPositionID !== undefined && Number(requestedWorkAgencyPositionId) !== Number(existing?.WorkAgencyPositionID || 0)
    if ((changingWorkPosition || workPositionApplyThrough) && Number(policy.RelieverPositionOverrideEnabled) !== 1) throw createError({ statusCode: 400, statusMessage: 'Reliever position and rate override is disabled for this DTR site.' })
    const workRate = preserveWorkPosition ? {
      AgencyPositionID: existing.WorkAgencyPositionID, SiteRateID: existing.WorkSiteRateID,
      PositionName: existing.WorkPositionName, PayrollRegularRate: existing.WorkPayrollRegularRate, BillingRegularRate: existing.WorkBillingRegularRate,
    } : noWorkStatus || !requestedWorkAgencyPositionId ? null : await matchingWorkPositionRate(connection, batch, requestedWorkAgencyPositionId, attendanceDate)
    if (existing) {
      await connection.execute(`UPDATE attendance SET DeploymentID = ?, ShiftCodeID = ?, WorkAgencyPositionID = ?, WorkSiteRateID = ?, WorkPositionName = ?, WorkPayrollRegularRate = ?, WorkBillingRegularRate = ?, WorkdayCount = ?, TimeIn = ?, TimeOut = ?, ${hourColumns.map(column => `${column} = ?`).join(', ')}, HolidayID = ?, AttendanceStatus = ?, AttendanceType = ?, IsManualEdit = 1, Remarks = ?, ManualFieldOverrides = ?, UpdatedBy = ? WHERE AttendanceID = ?`, [deployment.DeploymentID, shiftCodeId, ...workPositionValues(workRate), workdayCount, timeIn, timeOut, ...values, holiday.holidayId, attendanceStatus, attendanceType, remarks, manualJson, session.sub, existing.AttendanceID])
      const relieverPositionRows = workPositionApplyThrough && requestedWorkAgencyPositionId ? await applyWorkPositionThrough(connection, batch, employeeId, attendanceDate, workPositionApplyThrough, requestedWorkAgencyPositionId, session.sub) : 0
      await syncBatchHolidays(connection, batch, session.sub)
      const wdoCount = await syncAutoWdo(connection, batch, employeeId)
      await connection.commit(); return { id: existing.AttendanceID, updated: true, wdoCount, relieverPositionRows }
    }
    const [result] = await connection.execute<any>(`INSERT INTO attendance
      (EmployeeID, DeploymentID, ShiftCodeID, WorkAgencyPositionID, WorkSiteRateID, WorkPositionName, WorkPayrollRegularRate, WorkBillingRegularRate, WorkdayCount, BatchID, AttendanceDate, TimeIn, TimeOut, ${columns}, HolidayID, AttendanceStatus, AttendanceType, IsManualEdit, Remarks, ManualFieldOverrides, CreatedBy)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${placeholders}, ?, ?, ?, 1, ?, ?, ?)`, [employeeId, deployment.DeploymentID, shiftCodeId, ...workPositionValues(workRate), workdayCount, id, attendanceDate, timeIn, timeOut, ...values, holiday.holidayId, attendanceStatus, attendanceType, remarks, manualJson, session.sub])
    const relieverPositionRows = workPositionApplyThrough && requestedWorkAgencyPositionId ? await applyWorkPositionThrough(connection, batch, employeeId, attendanceDate, workPositionApplyThrough, requestedWorkAgencyPositionId, session.sub) : 0
    await syncBatchHolidays(connection, batch, session.sub)
    const wdoCount = await syncAutoWdo(connection, batch, employeeId)
    await connection.commit(); return { id: result.insertId, updated: false, wdoCount, relieverPositionRows }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}
