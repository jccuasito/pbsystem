const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm')
const {transformSync}=require('esbuild'),vue=require('vue'),sfc=require('@vue/compiler-sfc')
function mod(file,deps={},globals={}){const module={exports:{}};vm.runInNewContext(transformSync(fs.readFileSync(file,'utf8'),{loader:'ts',format:'cjs'}).code,{module,Date,require:name=>deps[name]||{},...globals});return module.exports}
const matrix=mod('shared/utils/dtrBtrMatrix.ts'),shared=mod('shared/utils/dtrBtr.ts')
const cell=(id,btr=0,rest=0)=>({EmployeeID:id,BtrHours:btr,RestHours:rest})
const date='2026-08-16',batch={BatchID:5,AgencyID:1,Status:'Draft',PeriodStart:date,PeriodEnd:'2026-08-31'}
const employee=Array.from({length:6},(_,i)=>({EmployeeID:i+1,EmployeeName:'Employee '+(i+1),EmployeeNumber:'TEST-'+(i+1)}))

test('matrix balances fractions and multiple relievers, preserves per-person earnings/deductions and old links',()=>{
  const cells=[cell(1,3),cell(2,1),cell(3,0,1),cell(4,0,1),cell(5,0,1),cell(6,0,1)],before=JSON.stringify(cells)
  const existing=[{BTRID:1,RelieverEmployeeID:2,ReplacedEmployeeID:6,Hours:1}]
  const plan=matrix.allocateBtrMatrixDay(cells,existing)
  assert.equal(plan.errors.length,0);assert.equal(plan.rows.length,4)
  for(const item of cells){
    assert.equal(plan.rows.filter(row=>row.RelieverEmployeeID===item.EmployeeID).reduce((sum,row)=>sum+row.Hours,0),item.BtrHours)
    assert.equal(plan.rows.filter(row=>row.ReplacedEmployeeID===item.EmployeeID).reduce((sum,row)=>sum+row.Hours,0),item.RestHours)
  }
  assert.ok(plan.rows.some(row=>row.RelieverEmployeeID===2&&row.ReplacedEmployeeID===6))
  assert.equal(JSON.stringify(cells),before)
  assert.equal(matrix.allocateBtrMatrixDay([cell(1,.3),cell(2,0,.1),cell(3,0,.2)]).totals.difference,0)
  assert.equal(matrix.matrixDayTotals([cell(1,1),cell(2,0,2)]).difference,-1)
  assert.equal(matrix.matrixDayTotals([cell(1,2),cell(2,0,1)]).difference,1)
  for(const invalid of [[cell(1,1),cell(2,0,2)],[cell(1,1,1)],[cell(1,1.001),cell(2,0,1.001)],[cell(1,25),cell(2,0,25)],[cell(1,1),cell(1,0,1)],[cell(1,true)]])assert.ok(matrix.allocateBtrMatrixDay(invalid).errors.length)
})

function apiFixture(){
  let rows=[{BTRID:1,Revision:1,BatchID:5,AttendanceDate:date,ReplacedEmployeeID:3,RelieverEmployeeID:1,Hours:1,Status:'Active'},
    {BTRID:2,Revision:1,BatchID:5,AttendanceDate:'2026-08-17',ReplacedEmployeeID:4,RelieverEmployeeID:2,Hours:1,Status:'Active'}]
  let snapshot,failAfter=0,writes=0
  const calls=[],transactions=[],state={status:'Draft'}
  const connection={
    async beginTransaction(){snapshot=structuredClone(rows);transactions.push('begin')},async commit(){transactions.push('commit')},async rollback(){rows=snapshot;transactions.push('rollback')},release(){transactions.push('release')},
    async execute(sql,params){
      calls.push({sql,params})
      if(sql.startsWith('SELECT BatchID'))return [[{...batch,Status:state.status}]]
      if(sql.includes('FROM attendance_dtr_employee'))return [employee]
      if(sql.includes('FROM attendance_dtr_btr b'))return [rows.filter(row=>row.Status==='Active').map(row=>({...row,RelieverEmployeeName:'BTR '+row.RelieverEmployeeID,ReplacedEmployeeName:'REST '+row.ReplacedEmployeeID}))]
      if(++writes===failAfter)throw new Error('Synthetic write failure')
      if(sql.startsWith('UPDATE attendance_dtr_btr')){const row=rows.find(row=>row.BTRID===params[2]);row.Status='Inactive';row.Revision++;return [{affectedRows:1}]}
      if(sql.startsWith('INSERT INTO attendance_dtr_btr')){
        const [BatchID,AttendanceDate,ReplacedEmployeeID,RelieverEmployeeID,Hours]=params
        const row=rows.find(row=>row.AttendanceDate===AttendanceDate&&row.ReplacedEmployeeID===ReplacedEmployeeID&&row.RelieverEmployeeID===RelieverEmployeeID)
        if(row){row.Hours=Hours;row.Status='Active';row.Revision++}else rows.push({BTRID:Math.max(...rows.map(row=>row.BTRID))+1,Revision:1,BatchID,AttendanceDate,ReplacedEmployeeID,RelieverEmployeeID,Hours,Status:'Active'})
        return [{affectedRows:1}]
      }
      throw new Error('Unexpected SQL '+sql)
    }
  }
  const h3={createError:value=>Object.assign(new Error(value.statusMessage),value),getRouterParam:event=>String(event.batchId),readBody:async event=>event.body}
  const api=mod('server/utils/dtrBtrCrud.ts',{h3,'../connection/dbconnect':{getConnection:async()=>connection},'./auth':{requireSession:()=>({sub:7})},'../../shared/utils/dtrBtr':shared,'../../shared/utils/dtrBtrMatrix':matrix})
  return {api,state,calls,transactions,rows:()=>structuredClone(rows),failNextWriteAfter:n=>{failAfter=writes+n},save:days=>api.saveDtrBtr({batchId:5,body:{SheetDays:days}})}
}
const day=(Cells,ExpectedEntries=[{BTRID:1,Revision:1}],AttendanceDate=date)=>({AttendanceDate,Cells,ExpectedEntries})

test('sheet API saves multiple BTRs atomically, preserves other days and revisions, and soft-removes cleared days',async()=>{
  const f=apiFixture(),other=JSON.stringify(f.rows()[1])
  const result=await f.save([day([cell(1,3),cell(2,1),cell(3,0,1),cell(4,0,1),cell(5,0,1),cell(6,0,1)])])
  assert.equal(result.saved,4);assert.equal(result.changed,3);assert.equal(JSON.stringify(f.rows().find(row=>row.BTRID===2)),other)
  assert.equal(f.rows()[0].Revision,1,'Unchanged links keep their revision')
  const active=f.rows().filter(row=>row.AttendanceDate===date&&row.Status==='Active')
  assert.equal(active.filter(row=>row.ReplacedEmployeeID===1||row.ReplacedEmployeeID===2).length,0,'Checked BTR employees get no REST deductions')
  await f.save([day([],active.map(({BTRID,Revision})=>({BTRID,Revision})))])
  assert.equal(f.rows().filter(row=>row.AttendanceDate===date&&row.Status==='Active').length,0)
  assert.ok(f.rows().find(row=>row.BTRID===1).Revision>1)
  assert.equal(JSON.stringify(f.rows().find(row=>row.BTRID===2)),other)
  assert.equal(f.calls.some(call=>/^(UPDATE|INSERT|DELETE).*attendance(?!_dtr_btr)/.test(call.sql)),false)
})

test('sheet API rejects stale/invalid/unbalanced days before writes and rolls back write failure',async()=>{
  for(const days of [[day([cell(1,2),cell(3,0,1)])],[day([cell(1,1),cell(3,0,1)],[{BTRID:1,Revision:99}])],
    [day([cell(99,1),cell(3,0,1)])],[day([cell(1,1),cell(3,0,1)],[],'1900-01-01')],
    [day([cell(1,1),cell(3,0,1)]),day([],[],'2026-02-30')],[day([cell(1,1),cell(3,0,1)]),day([],[])],
    [day([cell(1,1,1)])],[day([cell(1,true)])]]){
    const f=apiFixture(),before=JSON.stringify(f.rows())
    await assert.rejects(f.save(days));assert.equal(JSON.stringify(f.rows()),before)
    assert.equal(f.calls.some(call=>/^(INSERT|UPDATE|DELETE)/.test(call.sql)),false)
    assert.deepEqual(f.transactions.slice(-2),['rollback','release'])
  }
  const f=apiFixture(),before=JSON.stringify(f.rows());f.failNextWriteAfter(2)
  await assert.rejects(f.save([day([cell(1,2),cell(3,0,.5),cell(4,0,1.5)])]),/Synthetic write failure/)
  assert.equal(JSON.stringify(f.rows()),before,'Earlier writes are rolled back')
  f.state.status='Computed to Payroll';await assert.rejects(f.save([day([])]),/Draft/)
})

test('new BTR components compile and parent guards sheet balance and Excel enrollment',async()=>{
  for(const filename of ['app/components/DtrBtrModal.vue','app/components/DtrBtrInlineGrid.vue']){
    const {descriptor,errors}=sfc.parse(fs.readFileSync(filename,'utf8'),{filename});assert.deepEqual(errors,[])
    const compiled=sfc.compileScript(descriptor,{id:'btr-test'})
    assert.deepEqual(sfc.compileTemplate({source:descriptor.template.content,filename,id:'btr-test',compilerOptions:{bindingMetadata:compiled.bindings}}).errors,[])
    assert.deepEqual(sfc.compileStyle({source:descriptor.styles[0].content,filename,id:'btr-test',scoped:true}).errors,[])
  }
  const {descriptor}=sfc.parse(fs.readFileSync('app/components/DtrBtrModal.vue','utf8'))
  const module={exports:{}},scope=vue.effectScope(),calls=[],sheetHelpers=mod('shared/utils/dtrBtrSheet.ts')
  scope.run(()=>vm.runInNewContext(transformSync(descriptor.scriptSetup.content+'\nmodule.exports={load,changes,ready,save,imported,data,rowError};',{loader:'ts',format:'cjs'}).code,{...vue,Date,onMounted(){},defineProps:()=>({dtr:batch}),defineEmits:()=>()=>{},module,
    require:name=>name.endsWith('/requestError')?require('../shared/utils/requestError.ts'):name.endsWith('/dtrBtrSheet')?sheetHelpers:shared,
    $fetch:async(url,options)=>{calls.push({url,options});return options?{success:true}:{batch,employees:employee,entries:[],attendance:[]}}}))
  try{
    const state=module.exports;await state.load();state.changes.value={days:[day([cell(1,2),cell(3,0,1)],[])],valid:false}
    await state.save();assert.equal(calls.filter(call=>call.options).length,0)
    state.changes.value={days:[day([cell(1,1),cell(3,0,1)],[])],valid:true};await state.save()
    assert.equal(calls.filter(call=>call.options).length,1);assert.equal(calls.find(call=>call.options).options.body.SheetDays.length,1)
    state.imported.value=[{RelieverEmployeeID:'EMP-0099',ReplacedEmployeeID:'EMP-0001',AttendanceDate:date,Hours:1}]
    assert.equal(state.ready.value,false);assert.match(state.rowError(state.imported.value[0]),/enrolled/)
  }finally{scope.stop()}
})

test('local MySQL temporary-table BTR grid save, upsert, revision checks and soft clearing', {skip:process.env.BTR_MATRIX_SQL!=='1'},async()=>{
  const env=require('node:util').parseEnv(fs.readFileSync('.env','utf8'))
  assert.ok(['127.0.0.1','localhost','::1'].includes(env.DB_HOST||'127.0.0.1'),'This test is local only')
  const connection=await require('mysql2/promise').createConnection({host:env.DB_HOST||'127.0.0.1',port:Number(env.DB_PORT||3306),user:env.DB_USER||'root',password:env.DB_PASSWORD,database:env.DB_NAME||'pbsystem',dateStrings:true})
  try{
    // These four connection-local tables shadow every table touched by SheetDays.
    // They disappear on disconnect. No real employee/DTR/payroll rows are read or written.
    await connection.execute('CREATE TEMPORARY TABLE attendance_dtr (BatchID INT PRIMARY KEY,AgencyID INT,PeriodStart DATE,PeriodEnd DATE,Status VARCHAR(40)) ENGINE=InnoDB')
    await connection.execute('CREATE TEMPORARY TABLE employee (EmployeeID INT PRIMARY KEY,EmployeeNumber VARCHAR(50),LastName VARCHAR(50),FirstName VARCHAR(50),MiddleName VARCHAR(50)) ENGINE=InnoDB')
    await connection.execute('CREATE TEMPORARY TABLE attendance_dtr_employee (BatchID INT,EmployeeID INT,PRIMARY KEY(BatchID,EmployeeID)) ENGINE=InnoDB')
    await connection.execute("CREATE TEMPORARY TABLE attendance_dtr_btr (BTRID INT AUTO_INCREMENT PRIMARY KEY,BatchID INT,AttendanceDate DATE,ReplacedEmployeeID INT,RelieverEmployeeID INT,Hours DECIMAL(5,2),Status VARCHAR(20) DEFAULT 'Active',Revision INT DEFAULT 1,CreatedBy INT,UpdatedBy INT,UpdatedAt DATETIME,UNIQUE KEY pairing(BatchID,AttendanceDate,ReplacedEmployeeID,RelieverEmployeeID)) ENGINE=InnoDB")
    await connection.execute('INSERT INTO attendance_dtr VALUES (?,?,?,?,?)',[5,1,date,'2026-08-31','Draft'])
    for(const person of employee){await connection.execute('INSERT INTO employee VALUES (?,?,?,?,?)',[person.EmployeeID,person.EmployeeNumber,'Synthetic','Person '+person.EmployeeID,null]);await connection.execute('INSERT INTO attendance_dtr_employee VALUES (?,?)',[5,person.EmployeeID])}
    await connection.execute('INSERT INTO attendance_dtr_btr (BatchID,AttendanceDate,ReplacedEmployeeID,RelieverEmployeeID,Hours) VALUES (?,?,?,?,?),(?,?,?,?,?)',[5,date,3,1,1,5,'2026-08-17',4,2,1])
    const h3={createError:value=>Object.assign(new Error(value.statusMessage),value),getRouterParam:event=>String(event.batchId),readBody:async event=>event.body}
    const wrapped={execute:(...args)=>connection.execute(...args),beginTransaction:()=>connection.beginTransaction(),commit:()=>connection.commit(),rollback:()=>connection.rollback(),release(){}}
    const api=mod('server/utils/dtrBtrCrud.ts',{h3,'../connection/dbconnect':{getConnection:async()=>wrapped},'./auth':{requireSession:()=>({sub:7})},'../../shared/utils/dtrBtr':shared,'../../shared/utils/dtrBtrMatrix':matrix})
    const save=days=>api.saveDtrBtr({batchId:5,body:{SheetDays:days}})
    await save([day([cell(1,3),cell(2,1),cell(3,0,1),cell(4,0,1),cell(5,0,1),cell(6,0,1)])])
    const [active]=await connection.execute("SELECT * FROM attendance_dtr_btr WHERE AttendanceDate=? AND Status='Active'",[date])
    assert.equal(active.length,4);assert.equal(active.filter(row=>row.ReplacedEmployeeID<3).length,0)
    assert.equal(active.filter(row=>row.RelieverEmployeeID===1).reduce((sum,row)=>sum+Number(row.Hours),0),3)
    assert.equal(active.filter(row=>row.RelieverEmployeeID===2).reduce((sum,row)=>sum+Number(row.Hours),0),1)
    const expected=active.map(({BTRID,Revision})=>({BTRID,Revision}))
    // Change the amounts to exercise ON DUPLICATE KEY UPDATE with existing keys.
    await save([day([cell(1,2),cell(2,2),cell(3,0,1),cell(4,0,1),cell(5,0,1),cell(6,0,1)],expected)])
    await assert.rejects(save([day([],expected)]),/changed/)
    const [updated]=await connection.execute("SELECT BTRID,Revision FROM attendance_dtr_btr WHERE AttendanceDate=? AND Status='Active'",[date])
    await save([day([],updated)])
    const [[count]]=await connection.execute("SELECT COUNT(*) AS n FROM attendance_dtr_btr WHERE AttendanceDate=? AND Status='Active'",[date]);assert.equal(count.n,0)
    const [[other]]=await connection.execute('SELECT Hours,Status,Revision FROM attendance_dtr_btr WHERE AttendanceDate=?',['2026-08-17']);assert.equal(Number(other.Hours),1);assert.equal(other.Status,'Active');assert.equal(other.Revision,1)
    await connection.execute("UPDATE attendance_dtr SET Status='Computed to Payroll'")
    await assert.rejects(save([day([],[])]),/Draft/)
  }finally{await connection.end()}
})
