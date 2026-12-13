import { createError, getQuery, getRouterParam, readBody } from 'h3'
import type { PoolConnection } from 'mysql2/promise'
import pool from '../connection/dbconnect'
import { requireSession } from './auth'
import { resolveBtrEmployee, btrDate, btrHundredths, summarizeBtr } from '../../shared/utils/dtrBtr'
import type { BtrAttendanceDay, BtrEmployee, BtrEntry } from '../../shared/utils/dtrBtr'
import { allocateBtrMatrixDay } from '../../shared/utils/dtrBtrMatrix'
import type { BtrMatrixCell } from '../../shared/utils/dtrBtrMatrix'

type Batch = { BatchID: number; AgencyID: number; PeriodStart: string; PeriodEnd: string; Status: string }
function id(value: unknown, label: string) {
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result <= 0) throw createError({ statusCode: 400, statusMessage: label+' is required.' })
  return result
}
function editable(batch: Batch) {
  if (batch.Status !== 'Draft') throw createError({ statusCode: 409, statusMessage: 'BTR can only be changed while the DTR is Draft.' })
}
async function batchFor(connection: PoolConnection, batchId: number, lock = false): Promise<Batch> {
  const [[batch]] = await connection.execute<any[]>('SELECT BatchID, AgencyID, PeriodStart, PeriodEnd, Status FROM attendance_dtr WHERE BatchID = ?'+(lock?' FOR UPDATE':''), [batchId])
  if (!batch) throw createError({ statusCode: 404, statusMessage: 'DTR not found.' })
  return { ...batch, PeriodStart: btrDate(batch.PeriodStart), PeriodEnd: btrDate(batch.PeriodEnd) }
}
function input(body: Record<string, unknown>, batch: Batch, employees: BtrEmployee[], relievers: BtrEmployee[]) {
  const date = String(body.AttendanceDate || '')
  const parsed = new Date(date+'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0,10) !== date ||
      date < batch.PeriodStart || date > batch.PeriodEnd) {
    throw createError({ statusCode: 400, statusMessage: 'Choose a valid date inside this DTR cutoff.' })
  }
  const restEmployee = resolveBtrEmployee(body.ReplacedEmployeeID, employees), btrEmployee = resolveBtrEmployee(body.RelieverEmployeeID, relievers)
  if (!restEmployee) throw createError({ statusCode: 400, statusMessage: 'REST employee ID / Employee No must match an employee enrolled in this DTR.' })
  if (!btrEmployee) throw createError({ statusCode: 400, statusMessage: 'BTR employee ID / Employee No must match an employee enrolled in this DTR. Add them to this DTR first.' })
  const replaced = Number(restEmployee.EmployeeID), reliever = Number(btrEmployee.EmployeeID)
  if (replaced === reliever) throw createError({ statusCode: 400, statusMessage: 'The reliever must be a different employee.' })
  const hours = Number(body.Hours)
  if (!['number','string'].includes(typeof body.Hours) || !Number.isFinite(hours) || hours <= 0 || hours > 24 || Math.abs(hours*100-Math.round(hours*100)) > 0.000001) {
    throw createError({ statusCode: 400, statusMessage: 'BTR hours must be greater than 0 and at most 24, with up to two decimal places.' })
  }
  return { date, replaced, reliever, hours }
}
async function entriesFor(connection: PoolConnection, batchId: number): Promise<BtrEntry[]> {
  const [rows] = await connection.execute<any[]>(`SELECT b.BTRID, b.AttendanceDate, b.ReplacedEmployeeID, b.RelieverEmployeeID, b.Hours, b.Revision, replaced.EmployeeNumber AS ReplacedEmployeeNumber, reliever.EmployeeNumber AS RelieverEmployeeNumber,
      CONCAT_WS(', ', replaced.LastName, CONCAT_WS(' ', replaced.FirstName, replaced.MiddleName)) AS ReplacedEmployeeName,
      CONCAT_WS(', ', reliever.LastName, CONCAT_WS(' ', reliever.FirstName, reliever.MiddleName)) AS RelieverEmployeeName
    FROM attendance_dtr_btr b
    INNER JOIN employee replaced ON replaced.EmployeeID = b.ReplacedEmployeeID
    INNER JOIN employee reliever ON reliever.EmployeeID = b.RelieverEmployeeID
    WHERE b.BatchID = ? AND b.Status = 'Active'
    ORDER BY b.AttendanceDate, ReplacedEmployeeName, RelieverEmployeeName, b.BTRID`, [batchId])
  return rows.map(row => ({ ...row, AttendanceDate: btrDate(row.AttendanceDate), Hours: Number(row.Hours) }))
}
async function employeesFor(connection: PoolConnection, batchId: number): Promise<BtrEmployee[]> {
  const [rows] = await connection.execute<any[]>(`SELECT e.EmployeeID, e.EmployeeNumber,
    CONCAT_WS(', ', e.LastName, CONCAT_WS(' ', e.FirstName, e.MiddleName)) AS EmployeeName
    FROM attendance_dtr_employee de INNER JOIN employee e ON e.EmployeeID = de.EmployeeID
    WHERE de.BatchID = ? ORDER BY e.LastName, e.FirstName, e.MiddleName`, [batchId])
  return rows
}
async function attendanceFor(connection: PoolConnection, batchId: number): Promise<BtrAttendanceDay[]> {
  // Match DTR worked-day detection, including holiday/OT allocations and time logs.
  // Breaks and deductions alone are not evidence of work.
  const workedColumns = ['RegularHours', 'OTHours', 'OTExtHours', 'NightDiffHours', 'RestDayHours', 'RestDayOTHours',
    'LegalHolidayHours', 'LegalHolidayOTHours', 'RestDayLegalHolidayHours', 'RestDayLegalHolidayOTHours',
    'SpecialHolidayHours', 'SpecialHolidayOTHours', 'RestDaySpecialHolidayHours', 'RestDaySpecialHolidayOTHours']
  const [rows] = await connection.execute<any[]>(`SELECT EmployeeID, AttendanceDate, AttendanceStatus,
    (COALESCE(AttendanceStatus, 'Present') NOT IN ('Absent', 'Rest Day', 'On-Leave', 'Reliever', 'Suspended')
      AND (${workedColumns.map(column => `COALESCE(${column}, 0) > 0`).join(' OR ')}
        OR TimeIn IS NOT NULL OR TimeOut IS NOT NULL)) AS HasWork
    FROM attendance WHERE BatchID = ?`, [batchId])
  return rows.map(row => ({ ...row, AttendanceDate: btrDate(row.AttendanceDate), HasWork: !!Number(row.HasWork) }))
}
// Missing worked attendance is advisory; membership/cutoff issues remain blockers.
export function btrIssues(entries: BtrEntry[], employees: BtrEmployee[], batch: Batch): BtrEntry[] {
  const enrolled = new Set(employees.map(employee => Number(employee.EmployeeID)))
  return entries.map(row => ({ ...row, Issue:
    row.AttendanceDate < btrDate(batch.PeriodStart) || row.AttendanceDate > btrDate(batch.PeriodEnd)
      ? 'Date is outside the current cutoff.'
      : !enrolled.has(Number(row.ReplacedEmployeeID)) ? 'The REST employee is no longer enrolled in this DTR.' : ''
  }))
}
export async function assertDtrBtrReady(connection: PoolConnection, batch: Batch) {
  const entries = await entriesFor(connection, batch.BatchID)
  if (!entries.length) return
  const reviewed = btrIssues(entries, await employeesFor(connection, batch.BatchID), batch)
  if (reviewed.some(row => row.Issue)) throw createError({ statusCode: 409, statusMessage: 'Review the flagged BTR entries before computing payroll.' })
}
export async function listDtrBtr(event: any) {
  const session = requireSession(event); void session.sub
  const batchId = id(getRouterParam(event, 'id'), 'DTR ID'), connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchFor(connection, batchId)
    const employees = await employeesFor(connection, batchId), relievers = employees
    const entries = btrIssues(await entriesFor(connection, batchId), employees, batch)
    const attendance = await attendanceFor(connection, batchId)
    await connection.commit()
    return { batch, employees, relievers, attendance, entries, totals: summarizeBtr(entries) }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}
export async function saveDtrBtr(event: any) {
  const session = requireSession(event)
  const batchId = id(getRouterParam(event, 'id'), 'DTR ID'), body = await readBody<Record<string, unknown>>(event) || {}
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    // Serialize the whole sheet: validation failure rolls back every submitted row.
    const batch = await batchFor(connection, batchId, true); editable(batch)
    if (Object.hasOwn(body,'SheetDays')) {
      if (Object.hasOwn(body,'Rows')) throw createError({statusCode:400,statusMessage:'Send either SheetDays or Rows, not both.'})
      const result=await saveMatrixDays(connection,batch,body.SheetDays,session.sub)
      await connection.commit();return result
    }
    const rows = Object.hasOwn(body, 'Rows') ? body.Rows : [body]
    if (!Array.isArray(rows) || !rows.length || rows.length > 1000) throw createError({ statusCode: 400, statusMessage: 'Submit between 1 and 1,000 BTR rows.' })
    const employees = await employeesFor(connection, batchId), relievers = employees
    const savedIds: number[] = []
    for (let index = 0; index < rows.length; index++) {
    const rowBody = rows[index]
    if (!rowBody || typeof rowBody !== 'object' || Array.isArray(rowBody)) throw createError({ statusCode: 400, statusMessage: 'Row '+(index+1)+': invalid BTR row.' })
    try {
    const value = input(rowBody, batch, employees, relievers), btrId = rowBody.BTRID == null ? null : id(rowBody.BTRID, 'BTR ID')
    let existing: any
    if (btrId) {
      const [[row]] = await connection.execute<any[]>('SELECT * FROM attendance_dtr_btr WHERE BTRID = ? AND BatchID = ? FOR UPDATE', [btrId, batchId])
      if (!row || row.Status !== 'Active') throw createError({ statusCode: 404, statusMessage: 'BTR entry not found. Refresh the list.' })
      if (id(rowBody.Revision, 'Revision') !== row.Revision) throw createError({ statusCode: 409, statusMessage: 'This BTR entry changed. Refresh before editing it again.' })
      existing = row
      if (btrDate(row.AttendanceDate) !== value.date || Number(row.ReplacedEmployeeID) !== value.replaced || Number(row.RelieverEmployeeID) !== value.reliever) {
        throw createError({ statusCode: 400, statusMessage: 'To change the date or employee pairing, remove this entry and add a new one.' })
      }
    } else {
      const [[row]] = await connection.execute<any[]>(`SELECT * FROM attendance_dtr_btr
        WHERE BatchID = ? AND AttendanceDate = ? AND ReplacedEmployeeID = ? AND RelieverEmployeeID = ? FOR UPDATE`,
      [batchId, value.date, value.replaced, value.reliever])
      if (row?.Status === 'Active') throw createError({ statusCode: 409, statusMessage: 'This employee/date/reliever already has a BTR entry. Edit its hours instead.' })
      existing = row
    }
    const [[coverage]] = await connection.execute<any[]>(`SELECT
      COALESCE(SUM(CASE WHEN ReplacedEmployeeID = ? THEN Hours ELSE 0 END),0) AS Covered,
      COALESCE(SUM(CASE WHEN RelieverEmployeeID = ? THEN Hours ELSE 0 END),0) AS Relieved
      FROM attendance_dtr_btr WHERE BatchID = ? AND AttendanceDate = ? AND Status = 'Active' AND BTRID <> ?`,
    [value.replaced, value.reliever, batchId, value.date, existing?.BTRID || 0])
    if (btrHundredths(coverage.Covered)+btrHundredths(value.hours) > 2400) {
      throw createError({ statusCode: 400, statusMessage: 'A REST employee cannot exceed 24 BTR hours on one date in this DTR.' })
    }
    if (btrHundredths(coverage.Relieved)+btrHundredths(value.hours) > 2400) {
      throw createError({ statusCode: 400, statusMessage: 'A reliever cannot exceed 24 BTR hours on one date in this DTR.' })
    }
    let savedId = existing?.BTRID
    if (existing) {
      await connection.execute(`UPDATE attendance_dtr_btr SET Hours = ?, Status = 'Active', Revision = Revision + 1, UpdatedBy = ?, UpdatedAt = CURRENT_TIMESTAMP WHERE BTRID = ? AND BatchID = ?`,
      [value.hours, session.sub, savedId, batchId])
    } else {
      const [result] = await connection.execute<any>(`INSERT INTO attendance_dtr_btr
        (BatchID, AttendanceDate, ReplacedEmployeeID, RelieverEmployeeID, Hours, CreatedBy) VALUES (?, ?, ?, ?, ?, ?)`,
      [batchId, value.date, value.replaced, value.reliever, value.hours, session.sub])
      savedId = result.insertId
    }
    savedIds.push(Number(savedId))
    } catch (error: any) {
      if (Array.isArray(body.Rows) && error.statusCode && error.statusCode < 500) {
        throw createError({ statusCode: error.statusCode, statusMessage: 'Row '+(index+1)+': '+(error.statusMessage || error.message) })
      }
      throw error
    }
    }
    await connection.commit()
    return { success: true, BTRID: savedIds[0], saved: savedIds.length }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}
async function saveMatrixDays(connection:PoolConnection,batch:Batch,submitted:unknown,actor:number) {
  if (!Array.isArray(submitted)||!submitted.length||submitted.length>31) throw createError({statusCode:400,statusMessage:'Submit 1–31 edited BTR days at a time.'})
  const employees=await employeesFor(connection,batch.BatchID),enrolled=new Set(employees.map(row=>Number(row.EmployeeID)))
  const entries=await entriesFor(connection,batch.BatchID),dates=new Set<string>()
  const plans:{date:string;old:BtrEntry[];rows:{ReplacedEmployeeID:number;RelieverEmployeeID:number;Hours:number}[]}[]=[]
  let cellCount=0,expectedCount=0,rowCount=0
  for (const day of submitted) {
    if (!day||typeof day!=='object'||Array.isArray(day)) throw createError({statusCode:400,statusMessage:'Invalid BTR sheet day.'})
    const date=String(day.AttendanceDate||''),parsed=new Date(date+'T00:00:00Z')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)||Number.isNaN(parsed.getTime())||parsed.toISOString().slice(0,10)!==date||date<batch.PeriodStart||date>batch.PeriodEnd||dates.has(date)) throw createError({statusCode:400,statusMessage:'Choose distinct, valid days within this DTR cutoff.'})
    dates.add(date)
    if (!Array.isArray(day.Cells)||!Array.isArray(day.ExpectedEntries)) throw createError({statusCode:400,statusMessage:'Send cells and the saved-entry revisions for each edited day.'})
    cellCount+=day.Cells.length;expectedCount+=day.ExpectedEntries.length
    if (cellCount>2000||expectedCount>1000) throw createError({statusCode:400,statusMessage:'Save at most 2,000 populated cells and 1,000 saved entries at a time.'})
    const old=entries.filter(row=>row.AttendanceDate===date),expected=new Map<number,number>()
    for (const value of day.ExpectedEntries) {
      if (!value||typeof value!=='object'||Array.isArray(value)) throw createError({statusCode:400,statusMessage:'Invalid BTR saved-entry revision.'})
      const key=id(value.BTRID,'BTR ID')
      if (expected.has(key)) throw createError({statusCode:400,statusMessage:'Repeated saved BTR entry.'})
      expected.set(key,id(value.Revision,'Revision'))
    }
    if (old.length!==expected.size||old.some(row=>expected.get(Number(row.BTRID))!==Number(row.Revision))) throw createError({statusCode:409,statusMessage:'BTR changed on '+date+'. Reopen the sheet before saving your changes.'})
    const cells:BtrMatrixCell[]=day.Cells.map((value:any)=>{
      if (!value||typeof value!=='object'||Array.isArray(value)) throw createError({statusCode:400,statusMessage:'Invalid BTR sheet cell.'})
      const employeeId=id(value.EmployeeID,'Employee ID')
      if (!enrolled.has(employeeId)) throw createError({statusCode:400,statusMessage:'Every BTR and REST employee must be enrolled in this DTR.'})
      return {EmployeeID:employeeId,BtrHours:value.BtrHours,RestHours:value.RestHours}
    })
    const plan=allocateBtrMatrixDay(cells,old)
    if (plan.errors.length) throw createError({statusCode:400,statusMessage:date+': '+plan.errors[0]})
    rowCount+=plan.rows.length
    if (rowCount>1000) throw createError({statusCode:400,statusMessage:'Save up to 1,000 BTR pair assignments at a time.'})
    plans.push({date,old,rows:plan.rows})
  }
  // Validate every day and revision before the first write. The batch lock also
  // serializes legacy row saves/removal, preventing partial-day overwrites.
  let changed=0
  const key=(row:{ReplacedEmployeeID:number;RelieverEmployeeID:number})=>row.ReplacedEmployeeID+':'+row.RelieverEmployeeID
  for (const plan of plans) {
    const wanted=new Map(plan.rows.map(row=>[key(row),row])),previous=new Map(plan.old.map(row=>[key(row),row]))
    for (const row of plan.old) if (!wanted.has(key(row))) {
      await connection.execute("UPDATE attendance_dtr_btr SET Status='Inactive', Revision=Revision+1, UpdatedBy=?, UpdatedAt=CURRENT_TIMESTAMP WHERE BatchID=? AND BTRID=?",[actor,batch.BatchID,row.BTRID]);changed++
    }
    for (const row of plan.rows) {
      if (previous.has(key(row))&&btrHundredths(previous.get(key(row))!.Hours)===btrHundredths(row.Hours)) continue
      await connection.execute(`INSERT INTO attendance_dtr_btr (BatchID,AttendanceDate,ReplacedEmployeeID,RelieverEmployeeID,Hours,CreatedBy)
        VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE Hours=VALUES(Hours),Status='Active',Revision=Revision+1,UpdatedBy=?,UpdatedAt=CURRENT_TIMESTAMP`,
      [batch.BatchID,plan.date,row.ReplacedEmployeeID,row.RelieverEmployeeID,row.Hours,actor,actor]);changed++
    }
  }
  return {success:true,saved:rowCount,changed,days:plans.length}
}
export async function removeDtrBtr(event: any) {
  const session = requireSession(event), query = getQuery(event)
  const batchId = id(getRouterParam(event, 'id'), 'DTR ID'), btrId = id(query.btrId, 'BTR ID'), revision = id(query.revision, 'Revision')
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const batch = await batchFor(connection, batchId, true); editable(batch)
    const [result] = await connection.execute<any>(`UPDATE attendance_dtr_btr
      SET Status = 'Inactive', Revision = Revision + 1, UpdatedBy = ?, UpdatedAt = CURRENT_TIMESTAMP
      WHERE BTRID = ? AND BatchID = ? AND Revision = ? AND Status = 'Active'`, [session.sub, btrId, batchId, revision])
    if (!result.affectedRows) throw createError({ statusCode: 409, statusMessage: 'This BTR entry changed or was removed. Refresh the list.' })
    await connection.commit(); return { success: true }
  } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
}
