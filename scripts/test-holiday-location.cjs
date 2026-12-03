const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{transformSync}=require('esbuild'),sfc=require('@vue/compiler-sfc')
const h3={createError:o=>Object.assign(new Error(o.statusMessage),o),readBody:async e=>e.body,getRouterParam:e=>e.resource,getQuery:e=>e.query||{}}
function evaluate(file,overrides={},extra=''){
 const module={exports:{}}
 vm.runInNewContext(transformSync(fs.readFileSync(file,'utf8')+extra,{loader:'ts',format:'cjs'}).code,{module,require:name=>{
  if(name==='h3')return h3
  if(name.includes('holidayCoverage'))return coverage
  if(name.includes('attendanceFieldControls'))return require('../shared/utils/attendanceFieldControls.ts')
  if(name.includes('attendanceStatuses'))return require('../shared/utils/attendanceStatuses.ts')
  if(name.includes('inputValidation'))return inputs
  if(name.includes('dbconnect'))return overrides.db||{}
  if(name==='./auth')return{requireSession:e=>{if(e.anonymous)throw h3.createError({statusCode:401});return e.session||{sub:1,userType:'Admin'}}}
  return{}
 }})
 return module.exports
}
const coverage=evaluate('shared/utils/holidayCoverage.ts'),inputs=evaluate('server/utils/inputValidation.ts')

test('location matching is conservative: same region, exact normalized city, and no address inference',()=>{
 const site={RegionID:1,CityMunicipality:'  PASAY   CITY '}
 assert.equal(coverage.holidaySuggestedForSite({RegionID:1},site),true)
 assert.equal(coverage.holidaySuggestedForSite({RegionID:1,CityMunicipality:'Pasay City'},site),true)
 assert.equal(coverage.holidaySuggestedForSite({RegionID:2},site),false)
 assert.equal(coverage.holidaySuggestedForSite({RegionID:1,CityMunicipality:'Manila'},site),false)
 assert.equal(coverage.holidaySuggestedForSite({RegionID:1,CityMunicipality:'Pasay City'},{RegionID:1,SiteAddress:'Pasay City'}),false)
 assert.equal(coverage.holidaySuggestedForSite({},site),false,'Legacy unrestricted holidays remain available but are not location suggestions')
})

test('default checkbox state preserves saved selections and opt-outs',()=>{
 assert.equal(coverage.specialHolidayDefaultSelection(0,true,0).Enabled,1)
 assert.equal(coverage.specialHolidayDefaultSelection(0,true,0).AutoSelected,true)
 assert.equal(coverage.specialHolidayDefaultSelection(0,false,0).Enabled,0)
 assert.equal(coverage.specialHolidayDefaultSelection(0,true,1).Enabled,0)
 assert.equal(coverage.specialHolidayDefaultSelection(1,false,0).Enabled,1)
 assert.equal(coverage.specialHolidayDefaultSelection(1,true,1).AutoSelected,false)
})

test('changed Vue pages, dialogs and site form compile including responsive styles',()=>{
 for(const file of ['app/pages/attendance/holiday-manager/index.vue','app/components/SpecialHolidayChoices.vue','app/components/DtrAttendanceWorkspace.vue','app/pages/organization/site/index.vue','components/OrganizationCrud.vue']){
  const{descriptor,errors}=sfc.parse(fs.readFileSync(file,'utf8'),{filename:file});assert.deepEqual(errors,[])
  const script=sfc.compileScript(descriptor,{id:'location-test'})
  assert.deepEqual(sfc.compileTemplate({source:descriptor.template.content,filename:file,id:'location-test',compilerOptions:{bindingMetadata:script.bindings}}).errors,[])
  for(const style of descriptor.styles)assert.deepEqual(sfc.compileStyle({source:style.content,filename:file,id:'location-test',scoped:style.scoped}).errors,[])
 }
})

test('holiday endpoints enforce session and edit permission before database access',async()=>{
 const api=evaluate('server/utils/holidayCrud.ts',{db:{execute:()=>{throw Error('Unexpected database access')}}})
 await assert.rejects(()=>api.listHolidays({anonymous:true}),e=>e.statusCode===401)
 for(const method of ['createHoliday','updateHoliday','deactivateHoliday']){
  await assert.rejects(()=>api[method]({session:{sub:1,userType:'Viewer'},body:{}}),e=>e.statusCode===403)
  await assert.rejects(()=>api[method]({context:{moduleCanEdit:false},body:{}}),e=>e.statusCode===403)
 }
})

test('site city is optional, normalized and preserved when older clients omit the field',async()=>{
 const queries=[]
 const connection={beginTransaction:async()=>{},commit:async()=>{},rollback:async()=>{},release(){},execute:async(sql,args)=>{
  queries.push({sql,args})
  if(sql.startsWith('SELECT AgencyID FROM agency'))return[[{AgencyID:1}]]
  if(sql.startsWith('SELECT SiteAccountID'))return[[{SiteAccountID:2,Status:'Active'}]]
  if(sql.startsWith('SELECT SiteID, RegionID'))return[[{SiteID:5,RegionID:1}]]
  if(sql.startsWith('SELECT AgencyID,SiteAccountID'))return[[{AgencyID:1,SiteAccountID:2}]]
  if(sql.startsWith('SELECT AgencyID FROM site_agency'))return[[{AgencyID:1}]]
  if(sql.startsWith('SELECT'))return[[]]
  return[{insertId:5,affectedRows:1}]
 }}
 const api=evaluate('server/utils/organizationCrud.ts',{db:{...connection,getConnection:async()=>connection}})
 const body={ClientID:1,RegionID:1,SiteName:'Synthetic site',SiteAddress:'Example',Status:'Active',AgencyIDs:[1],SiteAccountID:2,CityMunicipality:'  Pasay   City '}
 await api.createOrganizationResource({resource:'site',body})
 const insert=queries.find(q=>q.sql.startsWith('INSERT INTO site ('))
 assert.match(insert.sql,/CityMunicipality/);assert.equal(insert.args.at(-1),'Pasay City')
 queries.length=0
 const legacy={...body};delete legacy.CityMunicipality
 await api.createOrganizationResource({resource:'site',body:legacy})
 assert.doesNotMatch(queries.find(q=>q.sql.startsWith('INSERT INTO site (')).sql,/CityMunicipality/)
 queries.length=0
 await api.updateOrganizationResource({resource:'site',body:{id:5,...legacy}})
 assert.doesNotMatch(queries.find(q=>q.sql.startsWith('UPDATE site SET')).sql,/CityMunicipality/)
 queries.length=0
 await api.updateOrganizationResource({resource:'site',body:{id:5,...legacy,RegionID:2}})
 assert.match(queries.find(q=>q.sql.startsWith('UPDATE site SET')).sql,/CityMunicipality = NULL/)
 await assert.rejects(()=>api.createOrganizationResource({resource:'site',body:{...body,CityMunicipality:'x'.repeat(121)}}),e=>e.statusCode===400)
})

test('temporary MySQL tables verify holiday CRUD, automatic Draft persistence, calculations and manual overrides',{skip:process.env.HOLIDAY_LOCATION_DATABASE!=='1'},async()=>{
 const mysql=require('mysql2/promise'),env={...require('node:util').parseEnv(fs.readFileSync('.env','utf8')),...process.env}
 const host=env.DB_HOST||'127.0.0.1';assert.ok(['127.0.0.1','localhost','::1'].includes(host))
 const db=await mysql.createConnection({host,port:Number(env.DB_PORT||3306),user:env.DB_USER||'root',password:env.DB_PASSWORD,database:env.DB_NAME||'pbsystem',dateStrings:true})
 try{
  await db.query('CREATE TEMPORARY TABLE holiday(HolidayID INT AUTO_INCREMENT PRIMARY KEY,HolidayName VARCHAR(150),HolidayDate DATE,HolidayType VARCHAR(20),Recurring INT,Status VARCHAR(20),CreatedBy INT,CreatedAt DATETIME,RegionID INT NULL,CityMunicipality VARCHAR(120) NULL)')
  await db.query('CREATE TEMPORARY TABLE region(RegionID INT PRIMARY KEY,RegionCode VARCHAR(20),RegionName VARCHAR(100),Status VARCHAR(20))')
  await db.query('CREATE TEMPORARY TABLE site(SiteID INT PRIMARY KEY,RegionID INT,CityMunicipality VARCHAR(120))')
  await db.query('CREATE TEMPORARY TABLE site_special_holiday(SiteSpecialHolidayID INT AUTO_INCREMENT PRIMARY KEY,SiteID INT,HolidayID INT,UNIQUE KEY(SiteID,HolidayID))')
  await db.query('CREATE TEMPORARY TABLE site_special_holiday_opt_out(SiteID INT,HolidayID INT,AttendanceDate DATE,UpdatedBy INT,UpdatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(SiteID,HolidayID,AttendanceDate))')
  await db.query("INSERT INTO region VALUES(1,'13','NCR','Active'),(2,'07','Example other region','Active'),(3,'01','Inactive example','Inactive')")
  await db.query("INSERT INTO site VALUES(1,1,'Pasay City'),(2,1,NULL),(3,2,'Pasay City')")
  const api=evaluate('server/utils/holidayCrud.ts',{db})
  const body={HolidayName:'Synthetic Pasay day',HolidayDate:'2026-12-04',HolidayType:'Special',Recurring:0,Status:'Active',RegionID:1,CityMunicipality:'  PASAY   CITY '}
  const {id}=await api.createHoliday({body})
  await api.updateHoliday({body:{id,...body,CityMunicipality:'Pasay City'}})
  // Old callers cannot silently erase newly saved coverage.
  const legacy={id,...body};delete legacy.RegionID;delete legacy.CityMunicipality
  await api.updateHoliday({body:legacy})
  let [[saved]]=await db.query('SELECT RegionID,CityMunicipality FROM holiday WHERE HolidayID=?',[id])
  assert.equal(saved.RegionID,1);assert.equal(saved.CityMunicipality,'Pasay City')
  for(const invalid of [{RegionID:null,CityMunicipality:'Pasay City'},{RegionID:999},{RegionID:3},{RegionID:-1},{CityMunicipality:'x'.repeat(121)},{CityMunicipality:{value:'City'}}]){
   await assert.rejects(()=>api.createHoliday({body:{...body,HolidayName:'Invalid example',...invalid}}),e=>e.statusCode===400)
  }
  const unscoped=await api.createHoliday({body:{...body,HolidayName:'Synthetic legacy',RegionID:null,CityMunicipality:null}})
  const elsewhere=await api.createHoliday({body:{...body,HolidayName:'Synthetic elsewhere',RegionID:2,CityMunicipality:null}})
  await db.execute('INSERT INTO site_special_holiday VALUES(1,1,?)',[elsewhere.id])
  const dtr=evaluate('server/utils/dtrCrud.ts',{db},'\nmodule.exports.locationTests={specialHolidayOptionsForBatch,activeHolidaysByDate,saveSpecialHolidaySelections,autoSaveMatchingSpecialHolidays,syncBatchHolidays,hourColumns};').locationTests
  const batch={SiteID:1,Status:'Draft',PeriodStart:'2026-12-01',PeriodEnd:'2026-12-15'}
  let options=await dtr.specialHolidayOptionsForBatch(db,batch)
  assert.equal(options.find(h=>h.HolidayID===id).Suggested,true)
  assert.equal(options.find(h=>h.HolidayID===id).Enabled,1,'Draft matches are auto-checked')
  assert.equal(options.find(h=>h.HolidayID===id).AutoSelected,true)
  assert.equal(options.find(h=>h.HolidayID===id).SavedEnabled,0,'Default is not a database write')
  assert.equal(options.find(h=>h.HolidayID===unscoped.id).Enabled,0,'No coverage stays manual')
  assert.equal(options.find(h=>h.HolidayID===elsewhere.id).Enabled,1,'Out-of-region manual choice is preserved')
  assert.equal(options.find(h=>h.HolidayID===unscoped.id).RegionID,null)
  options=await dtr.specialHolidayOptionsForBatch(db,{...batch,SiteID:2})
  assert.equal(options.find(h=>h.HolidayID===id).Suggested,false,'No city means no city-specific match')
  const applied=await dtr.activeHolidaysByDate(db,['2026-12-04'],1)
  assert.equal(applied.get('2026-12-04').HolidayID,elsewhere.id,'Saved mapping, not geographic metadata, remains authoritative')
  // Loading/syncing a Draft now saves the matching choice without policy PUT.
  await db.beginTransaction()
  assert.equal(await dtr.autoSaveMatchingSpecialHolidays(db,batch),1)
  assert.equal(await dtr.autoSaveMatchingSpecialHolidays(db,batch),0,'Repeated loads do not write duplicates')
  await db.rollback()
  assert.equal((await dtr.specialHolidayOptionsForBatch(db,batch)).find(h=>h.HolidayID===id).SavedEnabled,0,'Outer transaction rollback also rolls back automatic mappings')
  for(const Status of ['Computed to Payroll','Computed to Billing','Computed to Both','Locked','Approved']){
   const noQueries={execute:()=>{throw Error('Read-only cutoff must not access auto-save tables')}}
   assert.equal(await dtr.autoSaveMatchingSpecialHolidays(noQueries,{...batch,Status}),0)
  }
  // Test the actual sync SQL and holiday totals, shadowing every touched table.
  await db.query(`CREATE TEMPORARY TABLE attendance(AttendanceID INT PRIMARY KEY,EmployeeID INT,BatchID INT,AttendanceDate DATE,AttendanceStatus VARCHAR(30),TimeIn DATETIME NULL,TimeOut DATETIME NULL,HolidayID INT NULL,WorkdayCount INT,ManualFieldOverrides JSON NULL,IsWDO INT DEFAULT 0,UpdatedBy INT NULL,${dtr.hourColumns.map(c=>c+' DECIMAL(10,2) DEFAULT 0').join(',')})`)
  await db.query('CREATE TEMPORARY TABLE attendance_dtr(BatchID INT PRIMARY KEY,AgencyID INT)')
  await db.query('CREATE TEMPORARY TABLE attendance_dtr_employee(BatchID INT,EmployeeID INT,DeploymentID INT,AttendanceType VARCHAR(30))')
  await db.query('CREATE TEMPORARY TABLE site_policy(SiteID INT,Status VARCHAR(20),DayShiftNDEnabled INT,AutoBreakEnabled INT,DefaultBreakMinutes INT,RelieverPositionOverrideEnabled INT,AutoWDOEnabled INT,SundayWDOOTEnabled INT)')
  await db.query('CREATE TEMPORARY TABLE site_attendance_field_control(SiteID INT,EditableFields JSON)')
  await db.execute("INSERT INTO attendance(AttendanceID,EmployeeID,BatchID,AttendanceDate,AttendanceStatus,WorkdayCount,RegularHours,OTHours) VALUES(1,1,1,'2026-12-04','Present',1,8,4)")
  const draft={...batch,BatchID:1,AgencyID:1}
  await db.beginTransaction()
  await dtr.syncBatchHolidays(db,draft,1)
  await db.commit()
  let [[autoRow]]=await db.query('SELECT HolidayID,SpecialHolidayHours,SpecialHolidayOTHours FROM attendance WHERE AttendanceID=1')
  assert.equal(autoRow.HolidayID,id);assert.equal(Number(autoRow.SpecialHolidayHours),8);assert.equal(Number(autoRow.SpecialHolidayOTHours),4)
  assert.equal((await dtr.specialHolidayOptionsForBatch(db,batch)).find(h=>h.HolidayID===id).SavedEnabled,1)
  // Restore just this synthetic match so the explicit-uncheck case below starts fresh.
  await db.execute('DELETE FROM site_special_holiday WHERE SiteID=1 AND HolidayID=?',[id])
  const [[manualCount]]=await db.query('SELECT COUNT(*) n FROM site_special_holiday WHERE SiteID=1 AND HolidayID=?',[unscoped.id])
  assert.equal(manualCount.n,0,'No coverage never auto-saves')
  await db.beginTransaction()
  assert.equal(await dtr.autoSaveMatchingSpecialHolidays(db,{...batch,SiteID:2}),0,'City-specific coverage cannot auto-save a site without that city')
  assert.equal(await dtr.autoSaveMatchingSpecialHolidays(db,{...batch,PeriodStart:'2026-12-16',PeriodEnd:'2026-12-31'}),0,'Holidays outside the cutoff do not auto-save')
  await db.rollback()
  const selectedDraft=await dtr.specialHolidayOptionsForBatch(db,batch)
  await assert.rejects(()=>dtr.saveSpecialHolidaySelections(db,batch,selectedDraft,[999],1),e=>e.statusCode===400)
  await db.beginTransaction()
  await dtr.saveSpecialHolidaySelections(db,batch,selectedDraft,[elsewhere.id],1)
  await db.commit()
  options=await dtr.specialHolidayOptionsForBatch(db,batch)
  assert.equal(options.find(h=>h.HolidayID===id).Enabled,0,'Saved manual uncheck survives reopening')
  const [overrides]=await db.query('SELECT HolidayID,AttendanceDate FROM site_special_holiday_opt_out')
  assert.equal(overrides.length,1);assert.equal(overrides[0].HolidayID,id)
  await db.beginTransaction()
  assert.equal(await dtr.autoSaveMatchingSpecialHolidays(db,batch),0,'Automatic load must honor saved manual uncheck')
  await dtr.syncBatchHolidays(db,draft,1)
  await db.commit()
  ;[[autoRow]]=await db.query('SELECT HolidayID FROM attendance WHERE AttendanceID=1')
  assert.equal(autoRow.HolidayID,elsewhere.id,'Opt-out prevents the location match from reappearing during calculation')
  await db.beginTransaction()
  await dtr.saveSpecialHolidaySelections(db,batch,options,[id,elsewhere.id],1)
  await db.commit()
  options=await dtr.specialHolidayOptionsForBatch(db,batch)
  assert.equal(options.find(h=>h.HolidayID===id).Enabled,1)
  assert.equal(options.find(h=>h.HolidayID===id).AutoSelected,false,'After saving, selection is no longer a staged default')
  assert.equal((await dtr.activeHolidaysByDate(db,['2026-12-04'],1)).get('2026-12-04').HolidayID,id,'Save applies the checked default through the existing mapping')
  const [cleared]=await db.query('SELECT * FROM site_special_holiday_opt_out');assert.equal(cleared.length,0)
  const [beforeFailure]=await db.query('SELECT SiteID,HolidayID FROM site_special_holiday ORDER BY HolidayID')
  await db.beginTransaction()
  const failed={execute:async(sql,args)=>{if(sql.startsWith('INSERT INTO site_special_holiday_opt_out'))throw Error('Synthetic preference failure');return db.execute(sql,args)}}
  await assert.rejects(()=>dtr.saveSpecialHolidaySelections(failed,batch,options,[],1),/Synthetic preference failure/)
  await db.rollback()
  const [afterFailure]=await db.query('SELECT SiteID,HolidayID FROM site_special_holiday ORDER BY HolidayID');assert.deepEqual(afterFailure,beforeFailure)
  const locked=await dtr.specialHolidayOptionsForBatch(db,{...batch,SiteID:3,Status:'Computed'})
  assert.equal(locked.find(h=>h.HolidayID===elsewhere.id).Enabled,0,'Read-only DTR shows saved selection, not unsaved defaults')

  await api.updateHoliday({body:{...body,id,HolidayType:'Legal'}})
  ;[[saved]]=await db.query('SELECT RegionID,CityMunicipality FROM holiday WHERE HolidayID=?',[id])
  assert.equal(saved.RegionID,null);assert.equal(saved.CityMunicipality,null)
  assert.equal((await dtr.activeHolidaysByDate(db,['2026-12-04'],1)).get('2026-12-04').HolidayType,'Legal')
  assert.ok((await api.listHolidays({})).regions.length===3)
  await api.deactivateHoliday({body:{id}})
  assert.equal((await dtr.specialHolidayOptionsForBatch(db,batch)).some(h=>h.HolidayID===id),false)
  const regional=await api.createHoliday({body:{...body,HolidayName:'Synthetic whole region',HolidayDate:'2026-12-05',CityMunicipality:null}})
  const regionalBatch={...batch,SiteID:2,PeriodStart:'2026-12-05',PeriodEnd:'2026-12-05'}
  await db.beginTransaction()
  assert.equal(await dtr.autoSaveMatchingSpecialHolidays(db,regionalBatch),1,'Region-only coverage also applies to a site with blank city')
  assert.equal((await dtr.activeHolidaysByDate(db,['2026-12-05'],2)).get('2026-12-05').HolidayID,regional.id)
  assert.equal(await dtr.autoSaveMatchingSpecialHolidays(db,{...regionalBatch,SiteID:3}),0,'A different region is never auto-saved')
  await db.rollback()
 }finally{await db.end()}
})

// Model an outer transaction that established its snapshot before another user
// committed an uncheck. A locking read sees the newer committed preference.
test('automatic Draft selection respects a newly committed uncheck despite an older read snapshot',async()=>{
 const writes=[]
 const db={execute:async(sql,args)=>{
  if(/^(INSERT|UPDATE|DELETE) /.test(sql)){writes.push(sql);return[{affectedRows:1}]}
  if(sql.startsWith('SELECT SiteID FROM site'))return[[{SiteID:1}]]
  if(sql.startsWith('SELECT RegionID, CityMunicipality'))return[[{RegionID:1}]]
  const holiday={HolidayID:1,HolidayName:'Synthetic regional day',HolidayDate:'2026-12-04',HolidayType:'Special',Recurring:0,RegionID:1,Enabled:0}
  if(sql.includes('FROM holiday h'))return[[holiday]]
  if(sql.startsWith('SELECT HolidayID, AttendanceDate FROM site_special_holiday_opt_out'))return[sql.includes('LOCK IN SHARE MODE')?[{HolidayID:1,AttendanceDate:'2026-12-04'}]:[]]
  if(sql.includes('FROM holiday WHERE'))return[[holiday]]
  if(sql.startsWith('SELECT HolidayID FROM site_special_holiday WHERE'))return[sql.includes('LOCK IN SHARE MODE')?[]:[{HolidayID:1}]]
  throw Error('Unexpected query '+sql)
 }}
 const dtr=evaluate('server/utils/dtrCrud.ts',{db},'\nmodule.exports.readTest={activeHolidaysByDate};').readTest
 const result=await dtr.activeHolidaysByDate(db,['2026-12-04'],1,{SiteID:1,Status:'Draft',PeriodStart:'2026-12-01',PeriodEnd:'2026-12-15'})
 assert.equal(result.has('2026-12-04'),false,'Current committed opt-out must determine both persistence and marker')
 assert.equal(writes.length,0,'An older snapshot must never reinsert a manually unchecked match')
})
