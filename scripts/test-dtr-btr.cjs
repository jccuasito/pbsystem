const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { test } = require('node:test')
const { transformSync } = require('esbuild')
const vue = require('vue')
const { parse, compileScript, compileTemplate, compileStyle } = require('@vue/compiler-sfc')

function moduleFrom(filename, dependencies = {}, globals = {}) {
  const module = { exports: {} }
  vm.runInNewContext(transformSync(fs.readFileSync(filename, 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    { module, Date, require: name => name.endsWith('/requestError') ? require('../shared/utils/requestError.ts') : name.endsWith('/dtrBtrMatrix') ? matrix : dependencies[name] || {}, ...globals })
  return module.exports
}
const shared = moduleFrom('shared/utils/dtrBtr.ts')
const matrix = moduleFrom('shared/utils/dtrBtrMatrix.ts')
const sheetHelpers = moduleFrom('shared/utils/dtrBtrSheet.ts')
const h3 = { createError: value => Object.assign(new Error(value.statusMessage), value),
  getRouterParam: event => String(event.batchId), getQuery: event => event.query || {}, readBody: async event => event.body }
const server = moduleFrom('server/utils/dtrBtrCrud.ts', { h3, '../../shared/utils/dtrBtr': shared })
const batch = { BatchID: 5, AgencyID: 1, PeriodStart: '2026-08-16', PeriodEnd: '2026-08-31', Status: 'Draft' }
const entry = { BTRID: 1, AttendanceDate: '2026-08-16', ReplacedEmployeeID: 1, ReplacedEmployeeName: 'Name, Example Data',
  RelieverEmployeeID: 2, RelieverEmployeeName: 'Doe, John Example', Hours: 1, Revision: 1 }
const attendance = { EmployeeID: 1, AttendanceDate: '2026-08-16', AttendanceStatus: 'Present', RegularHours: 8, OTHours: 4 }
const fixture = { batch, employees: [{ EmployeeID: 1, EmployeeName: entry.ReplacedEmployeeName, EmployeeNumber: 'DJA-0001' }, { EmployeeID: 2, EmployeeName: entry.RelieverEmployeeName, EmployeeNumber: 'DJA-NOID001' }],
  relievers: [{ EmployeeID: 2, EmployeeName: entry.RelieverEmployeeName, EmployeeNumber: 'DJA-NOID001' }], attendance: [attendance], entries: [] }

test('BTR totals balance across days and employees without changing attendance allocations', () => {
  const before = JSON.stringify(attendance)
  const totals = shared.summarizeBtr([entry, { ...entry, BTRID: 2, AttendanceDate: '2026-08-17', Hours: 0.5 },
    { ...entry, BTRID: 3, ReplacedEmployeeID: 3, ReplacedEmployeeName: 'Another Employee', Hours: 1 }])
  assert.equal(totals.TotalHours, 2.5)
  assert.equal(totals.relievers[0].Hours, 2.5)
  assert.equal(totals.replaced.reduce((sum, row) => sum + row.Hours, 0), 2.5)
  assert.equal(totals.pairs.find(row => row.ReplacedEmployeeID === 1).Hours, 1.5)
  assert.equal(JSON.stringify(attendance), before)
  assert.equal(shared.summarizeBtr([{ ...entry, Hours: 0.1 }, { ...entry, Hours: 0.2 }]).TotalHours, 0.3)
})

test('BTR accepts either ID or Employee No, gives ID priority, and rejects ambiguous numbers', () => {
  const people = fixture.employees
  for (const key of [1, '1', 'EMP-0001', ' emp-0001 ', 'dja-0001']) assert.equal(shared.resolveBtrEmployee(key, people).EmployeeID, 1)
  for (const key of ['EMP-0002', 'DJA-NOID001']) assert.equal(shared.resolveBtrEmployee(key, people).EmployeeID, 2)
  assert.equal(shared.resolveBtrEmployee('unknown', people), undefined)
  assert.equal(shared.resolveBtrEmployee('', people), undefined)
  assert.equal(shared.resolveBtrEmployee('Name, Example Data', people), undefined)
  assert.equal(shared.resolveBtrEmployee(true, people), undefined)
  const collision = [{ EmployeeID: 1, EmployeeNumber: '2' }, { EmployeeID: 2, EmployeeNumber: 'EMP-0001' }]
  assert.equal(shared.resolveBtrEmployee('2', collision).EmployeeID, 2)
  assert.equal(shared.resolveBtrEmployee('EMP-0001', collision).EmployeeID, 1)
  assert.equal(shared.resolveBtrEmployee('SAME', [{ EmployeeID: 1, EmployeeNumber: 'SAME' }, { EmployeeID: 2, EmployeeNumber: 'same' }]), undefined)
})

test('only cutoff and REST membership trigger review; attendance status/hours never gate BTR', () => {
  assert.equal(server.btrIssues([entry], fixture.employees, batch)[0].Issue, '')
  assert.match(server.btrIssues([entry], [], batch)[0].Issue, /no longer enrolled/)
  assert.match(server.btrIssues([entry], fixture.employees, { ...batch, PeriodStart: '2026-08-17' })[0].Issue, /outside/)
  assert.equal(server.btrIssues([{ ...entry, Hours: 9 }], fixture.employees, batch)[0].Issue, '')
})

test('REST attendance warning checks the exact employee/date and reports non-work status', () => {
  const days = [{ EmployeeID: 1, AttendanceDate: '2026-08-16', AttendanceStatus: 'Late', HasWork: true }]
  assert.equal(shared.btrAttendanceWarning(1, '2026-08-16', days), '')
  assert.match(shared.btrAttendanceWarning(1, '2026-08-17', days), /No worked attendance.*2026-08-17/)
  assert.match(shared.btrAttendanceWarning(2, '2026-08-16', days), /No worked attendance/)
  for (const status of ['Present', 'Absent', 'Rest Day', 'On-Leave', 'Reliever']) {
    assert.ok(shared.btrAttendanceWarning(1, '2026-08-16', [{ ...days[0], HasWork: false, AttendanceStatus: status }]).includes('status: '+status))
  }
})

test('BTR attendance badges distinguish missing, non-working and worked attendance without inferring absence', () => {
  assert.equal(shared.btrAttendanceIndicator().label, 'No entry')
  assert.equal(shared.btrAttendanceIndicator().tone, 'missing')
  for (const [status,label,tone] of [['Absent','Absent','absent'],['Rest Day','Day off','off'],['On-Leave','On leave','leave'],['Vacation Leave','Vacation','leave'],['Sick Leave','Sick Leave','leave'],['Suspended','Suspended','no-work'],['Reliever','Reliever','no-work'],['Present','No work','no-work'],['Holiday','No work','no-work']]) {
    const indicator=shared.btrAttendanceIndicator({EmployeeID:1,AttendanceDate:'2026-08-16',AttendanceStatus:status,HasWork:false})
    assert.equal(indicator.label,label);assert.equal(indicator.tone,tone);assert.equal(indicator.hasWork,false)
  }
  for (const status of ['Present','Late','Half-Day','Holiday']) {
    const indicator=shared.btrAttendanceIndicator({EmployeeID:1,AttendanceDate:'2026-08-16',AttendanceStatus:status,HasWork:true})
    assert.equal(indicator.tone,'worked');assert.equal(indicator.hasWork,true)
  }
})

test('sheet parser accepts the Excel template, Employee No headers, and supported dates', () => {
  const rows = [sheetHelpers.btrSheetHeaders,
    ['EMP-0002', 'Doe', '16-Aug-26', 1, 'DJA-0001', 'Name'],
    ['DJA-NOID001', 'Doe', '08/17/2026', 1, 'EMP-0001', 'Name'],
    ['EMP-0002', 'Doe', '2026-08-18', 1, 'DJA-0001', 'Name'], []]
  const parsed = sheetHelpers.parseBtrSheet(rows, () => '')
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0].RelieverEmployeeID, 'EMP-0002'); assert.equal(parsed[0].ReplacedEmployeeID, 'DJA-0001')
  assert.deepEqual(Array.from(parsed, row => row.AttendanceDate), ['2026-08-16', '2026-08-17', '2026-08-18'])
  assert.equal(sheetHelpers.parseBtrSheet([['BTR EMPLOYEE NO', 'REST EMPLOYEE NO', 'DATE', 'HOURS'], ['DJA-NOID001','DJA-0001','2026-08-16',1]], ()=>'')[0].ReplacedEmployeeID, 'DJA-0001')
  assert.throws(() => sheetHelpers.parseBtrSheet([['Name'], ['Doe']], ()=>''), /Required columns/)
})

test('BTR API returns only the current DTR roster and rejects non-enrolled relievers before writing', async () => {
  const outsider = { EmployeeID: 99, EmployeeName: 'Same agency, another DTR', EmployeeNumber: 'OUTSIDE-99' }
  const calls = [], writes = [], transactions = []
  const connection = {
    async execute(sql, params) {
      calls.push({ sql, params })
      if (sql.startsWith('SELECT BatchID')) return [[batch]]
      if (sql.includes('FROM attendance_dtr_employee de INNER JOIN employee')) return [fixture.employees]
      if (sql.includes('FROM employee e LEFT JOIN agency_position')) return [[...fixture.employees,outsider]]
      if (sql.includes('FROM attendance_dtr_btr b')) return [[entry]]
      if (sql.includes('FROM attendance WHERE BatchID')) return [[]]
      if (/^(INSERT|UPDATE|DELETE)/.test(sql)) writes.push({ sql, params })
      throw new Error('Unexpected database access: '+sql)
    },
    async beginTransaction() { transactions.push('begin') }, async commit() { transactions.push('commit') },
    async rollback() { transactions.push('rollback') }, release() { transactions.push('release') }
  }
  const api = moduleFrom('server/utils/dtrBtrCrud.ts', { h3, '../../shared/utils/dtrBtr': shared,
    '../connection/dbconnect': { getConnection: async () => connection }, './auth': { requireSession: () => ({ sub: 1 }) } })
  const listing = await api.listDtrBtr({ batchId: batch.BatchID })
  assert.deepEqual(Array.from(listing.relievers, row => row.EmployeeID), [1,2])
  assert.equal(calls.filter(call => call.sql.includes('FROM attendance_dtr_employee')).length, 1, 'One roster query serves both roles')
  assert.equal(calls.some(call => call.sql.includes('agency_position')), false, 'No agency-wide lookup')
  assert.equal(listing.entries[0].BTRID, 1, 'Existing saved history is still returned')
  for (const reference of [99, 'EMP-0099', 'OUTSIDE-99']) for (const bulk of [false,true]) {
    const row = { AttendanceDate: '2026-08-16', ReplacedEmployeeID: 1, RelieverEmployeeID: reference, Hours: 1 }
    await assert.rejects(api.saveDtrBtr({ batchId: batch.BatchID, body: bulk ? { Rows: [row] } : row }), error => error.statusCode===400 && /enrolled in this DTR/.test(error.message))
    assert.equal(transactions.at(-2), 'rollback'); assert.equal(transactions.at(-1), 'release')
  }
  assert.equal(writes.length, 0, 'Manual/import/quick non-enrolled requests fail before BTR writes')
})

test('MySQL BTR attendance warnings read current batch attendance without changing records', { skip: process.env.BTR_TEST_DATABASE !== '1' }, async () => {
  const mysql = require('mysql2/promise')
  const env = { ...require('node:util').parseEnv(fs.readFileSync('.env', 'utf8')), ...process.env }
  const connection = await mysql.createConnection({ host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 3306),
    user: env.DB_USER || 'root', password: env.DB_PASSWORD, database: env.DB_NAME || 'pbsystem', dateStrings: true })
  try {
    const [batches] = await connection.execute('SELECT DISTINCT BatchID FROM attendance WHERE BatchID IS NOT NULL')
    assert.ok(batches.length, 'Existing DTR attendance is needed for this read-only check')
    const api = moduleFrom('server/utils/dtrBtrCrud.ts', { h3, '../../shared/utils/dtrBtr': shared,
      '../connection/dbconnect': { getConnection: async () => ({ execute: (...args) => connection.execute(...args),
        beginTransaction: () => connection.query('START TRANSACTION READ ONLY'), commit: () => connection.commit(), rollback: () => connection.rollback(), release() {} }) },
      './auth': { requireSession: () => ({ sub: 1 }) } })
    for (const { BatchID } of batches) {
      const listing = await api.listDtrBtr({ batchId: BatchID })
      const [rows] = await connection.execute('SELECT * FROM attendance WHERE BatchID=?', [BatchID])
      assert.equal(listing.attendance.length, rows.length)
      for (const row of rows) {
        const day = listing.attendance.find(item => item.EmployeeID === row.EmployeeID && item.AttendanceDate === row.AttendanceDate)
        const worked = !['Absent','Rest Day','On-Leave','Reliever'].includes(row.AttendanceStatus) &&
          (Object.entries(row).some(([key,value]) => key.endsWith('Hours') && !['BreakHours','LateHours','UndertimeHours'].includes(key) && Number(value) > 0) || row.TimeIn != null || row.TimeOut != null)
        assert.equal(day.HasWork, worked)
        assert.equal(!!shared.btrAttendanceWarning(row.EmployeeID, row.AttendanceDate, listing.attendance), !worked)
      }
    }
  } finally { await connection.end() }
})

test('MySQL BTR CRUD, atomic sheet save, membership guards, soft removal, and payroll review (all writes rolled back)', { skip: process.env.BTR_TEST_DATABASE !== '1' }, async () => {
  const mysql = require('mysql2/promise')
  const env = { ...require('node:util').parseEnv(fs.readFileSync('.env', 'utf8')), ...process.env }
  const connection = await mysql.createConnection({ host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 3306),
    user: env.DB_USER || 'root', password: env.DB_PASSWORD, database: env.DB_NAME || 'pbsystem', dateStrings: true })
  await connection.beginTransaction()
  try {
    const [[actor]] = await connection.execute('SELECT UserID FROM user ORDER BY UserID LIMIT 1')
    const [[worked]] = await connection.execute(`SELECT d.BatchID, d.AgencyID, d.PeriodStart, d.PeriodEnd, d.Status,
      a.EmployeeID, a.AttendanceDate, a.RegularHours, a.OTHours FROM attendance_dtr d
      INNER JOIN attendance a ON a.BatchID=d.BatchID
      INNER JOIN attendance_dtr_employee de ON de.BatchID=d.BatchID AND de.EmployeeID=a.EmployeeID
      WHERE d.Status='Draft' AND a.RegularHours>=2 AND a.AttendanceStatus IN ('Present','Late','Half-Day','Holiday')
      AND NOT EXISTS (SELECT 1 FROM attendance_dtr_btr b WHERE b.BatchID=d.BatchID)
      AND EXISTS (SELECT 1 FROM attendance_dtr_employee candidate WHERE candidate.BatchID=d.BatchID AND candidate.EmployeeID<>a.EmployeeID)
      ORDER BY d.BatchID,a.AttendanceDate LIMIT 1`)
    assert.ok(worked, 'A Draft DTR with worked attendance and two enrolled employees is needed for this integration check')
    const [[reliever]] = await connection.execute(`SELECT e.EmployeeID, e.EmployeeNumber FROM employee e INNER JOIN attendance_dtr_employee de ON de.EmployeeID=e.EmployeeID
      WHERE de.BatchID=? AND e.EmployeeID<>? ORDER BY e.EmployeeID LIMIT 1`, [worked.BatchID, worked.EmployeeID])
    const [[outsider]] = await connection.execute(`SELECT e.EmployeeID FROM employee e INNER JOIN agency_position ap ON ap.AgencyPositionID=e.AgencyPositionID
      WHERE ap.AgencyID=? AND e.Status='Active' AND NOT EXISTS
        (SELECT 1 FROM attendance_dtr_employee de WHERE de.BatchID=? AND de.EmployeeID=e.EmployeeID)
      ORDER BY e.EmployeeID LIMIT 1`, [worked.AgencyID, worked.BatchID])
    const wrapped = { execute: (...args) => connection.execute(...args),
      beginTransaction: () => connection.query('SAVEPOINT btr_api_test'),
      commit: () => connection.query('RELEASE SAVEPOINT btr_api_test'),
      rollback: () => connection.query('ROLLBACK TO SAVEPOINT btr_api_test'), release() {} }
    const api = moduleFrom('server/utils/dtrBtrCrud.ts', { h3, '../../shared/utils/dtrBtr': shared,
      '../connection/dbconnect': { getConnection: async () => wrapped }, './auth': { requireSession: () => ({ sub: actor.UserID }) } })
    const body = { AttendanceDate: worked.AttendanceDate, ReplacedEmployeeID: worked.EmployeeID, RelieverEmployeeID: reliever.EmployeeID, Hours: 1 }
    const event = { batchId: worked.BatchID, body }
    const before = await connection.execute('SELECT * FROM attendance WHERE BatchID=? ORDER BY AttendanceID', [worked.BatchID])
    const enrolledBefore = await connection.execute('SELECT * FROM attendance_dtr_employee WHERE BatchID=? ORDER BY EmployeeID', [worked.BatchID])
    const saved = await api.saveDtrBtr(event)
    let listing = await api.listDtrBtr(event)
    assert.equal(listing.entries.length, 1); assert.equal(listing.totals.TotalHours, 1)
    assert.equal(listing.entries[0].Issue, '')
    assert.equal(shared.btrAttendanceWarning(worked.EmployeeID, worked.AttendanceDate, listing.attendance), '')
    await assert.rejects(api.saveDtrBtr(event), /already has/)
    await assert.rejects(api.saveDtrBtr({ ...event, body: { ...body, RelieverEmployeeID: body.ReplacedEmployeeID } }), /different employee/)
    await assert.rejects(api.saveDtrBtr({ ...event, body: { ...body, AttendanceDate: '2026-02-30' } }), /valid date/)
    await assert.rejects(api.saveDtrBtr({ ...event, body: { ...body, AttendanceDate: '1900-01-01' } }), /cutoff/)
    if (outsider) await assert.rejects(api.saveDtrBtr({ ...event, body: { ...body, RelieverEmployeeID: outsider.EmployeeID } }), /enrolled in this DTR/)
    await assert.rejects(api.saveDtrBtr({ ...event, body: { ...body, Hours: 0 } }), /hours/)
    await assert.rejects(api.saveDtrBtr({ ...event, body: { ...body, Hours: 0.001 } }), /decimal/)
    await assert.rejects(api.saveDtrBtr({ ...event, body: { ...body, BTRID: saved.BTRID, Revision: 99 } }), /changed/)
    await assert.rejects(api.saveDtrBtr({ ...event, body: { ...body, BTRID: saved.BTRID, Revision: 1, Hours: 24.01 } }), /at most 24/)
    await api.saveDtrBtr({ ...event, body: { ...body, BTRID: saved.BTRID, Revision: 1, Hours: 1.5 } })
    listing = await api.listDtrBtr(event)
    assert.equal(listing.totals.TotalHours, 1.5); assert.equal(listing.entries[0].Revision, 2)
    assert.equal(JSON.stringify((await connection.execute('SELECT * FROM attendance WHERE BatchID=? ORDER BY AttendanceID', [worked.BatchID]))[0]), JSON.stringify(before[0]))
    assert.equal(JSON.stringify((await connection.execute('SELECT * FROM attendance_dtr_employee WHERE BatchID=? ORDER BY EmployeeID', [worked.BatchID]))[0]), JSON.stringify(enrolledBefore[0]))
    await api.assertDtrBtrReady(wrapped, worked)
    await connection.execute('UPDATE attendance SET RegularHours=0 WHERE BatchID=? AND EmployeeID=? AND AttendanceDate=?', [worked.BatchID, worked.EmployeeID, worked.AttendanceDate])
    await api.assertDtrBtrReady(wrapped, worked)
    listing = await api.listDtrBtr(event)
    assert.equal(listing.entries[0].Issue, '')
    // Blank/no-work attendance no longer prevents recording; the employee is enrolled.
    await api.saveDtrBtr({ ...event, body: { ...body, BTRID: saved.BTRID, Revision: 2, Hours: 2 } })
    for (const status of ['Absent','Rest Day','On-Leave','Reliever']) {
      await connection.query('SAVEPOINT btr_status_case')
      await connection.execute('UPDATE attendance SET AttendanceStatus=?, RegularHours=0 WHERE BatchID=? AND EmployeeID=? AND AttendanceDate=?', [status, worked.BatchID, worked.EmployeeID, worked.AttendanceDate])
      await api.saveDtrBtr({ ...event, body: { ...body, BTRID: saved.BTRID, Revision: 3, Hours: 2 } })
      const reviewed = await api.listDtrBtr(event)
      assert.equal(reviewed.entries[0].Issue, '')
      assert.ok(shared.btrAttendanceWarning(worked.EmployeeID, worked.AttendanceDate, reviewed.attendance).includes('status: '+status))
      await connection.query('ROLLBACK TO SAVEPOINT btr_status_case')
    }
    await connection.query('SAVEPOINT btr_blank_case')
    await connection.execute('DELETE FROM attendance WHERE BatchID=? AND EmployeeID=? AND AttendanceDate=?', [worked.BatchID, worked.EmployeeID, worked.AttendanceDate])
    await api.saveDtrBtr({ ...event, body: { ...body, BTRID: saved.BTRID, Revision: 3, Hours: 2 } })
    await connection.query('ROLLBACK TO SAVEPOINT btr_blank_case')
    const nextDate = new Date(worked.PeriodStart+'T00:00:00'); nextDate.setDate(nextDate.getDate()+1)
    const secondDate = shared.btrDate(nextDate)
    const thirdDate = new Date(nextDate); thirdDate.setDate(thirdDate.getDate()+1)
    const row2 = { ...body, AttendanceDate: secondDate, RelieverEmployeeID: 'EMP-'+String(reliever.EmployeeID).padStart(4,'0') }
    await assert.rejects(api.saveDtrBtr({ ...event, body: { Rows: [row2, { ...body, AttendanceDate: shared.btrDate(thirdDate), ReplacedEmployeeID: 'missing-employee' }] } }), /Row 2/)
    assert.equal((await api.listDtrBtr(event)).entries.length, 1, 'The first row rolls back when another row fails')
    const [[rest]] = await connection.execute('SELECT EmployeeNumber FROM employee WHERE EmployeeID=?', [worked.EmployeeID])
    await api.saveDtrBtr({ ...event, body: { Rows: [{ ...row2, ReplacedEmployeeID: rest.EmployeeNumber || 'EMP-'+worked.EmployeeID }] } })
    assert.equal((await api.listDtrBtr(event)).entries.length, 2)
    await connection.query('SAVEPOINT btr_membership_test')
    await connection.execute('DELETE FROM attendance_dtr_employee WHERE BatchID=? AND EmployeeID=?', [worked.BatchID, worked.EmployeeID])
    await assert.rejects(api.assertDtrBtrReady(wrapped, worked), /Review/)
    await connection.query('ROLLBACK TO SAVEPOINT btr_membership_test')
    await connection.execute("UPDATE attendance_dtr SET Status='Computed to Payroll' WHERE BatchID=?", [worked.BatchID])
    await assert.rejects(api.removeDtrBtr({ batchId: worked.BatchID, query: { btrId: saved.BTRID, revision: 3 } }), /Draft/)
    await connection.execute("UPDATE attendance_dtr SET Status='Draft' WHERE BatchID=?", [worked.BatchID])
    await api.removeDtrBtr({ batchId: worked.BatchID, query: { btrId: saved.BTRID, revision: 3 } })
    assert.equal((await api.listDtrBtr(event)).entries.length, 1)
    const [[removed]] = await connection.execute('SELECT Status FROM attendance_dtr_btr WHERE BTRID=?', [saved.BTRID])
    assert.equal(removed.Status, 'Inactive')
  } finally { await connection.rollback(); await connection.end() }
})
