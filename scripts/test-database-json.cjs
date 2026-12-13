const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{transformSync}=require('esbuild')

test('shared database options preserve JSON snapshot text through reads and parameterized reuse',
 {skip:process.env.DATABASE_JSON_TEST!=='1'},async()=>{
 let captured
 const module={exports:{}}
 vm.runInNewContext(transformSync(fs.readFileSync('server/connection/dbconnect.ts','utf8'),{loader:'ts',format:'cjs'}).code,{
  module,process,console,require:name=>{
   if(name==='mysql2/promise')return{createPool:options=>{captured=options;return{}}}
   if(name==='./managedPool')return{managePool:pool=>({pool,metrics:()=>({})})}
   if(name==='../utils/requestCapacity')return{boundedSetting:(_name,fallback)=>fallback}
   throw Error('Unexpected dependency '+name)
  }
 })
 const pool=require('mysql2/promise').createPool({...captured,connectionLimit:2})
 let db
 try{
  db=await pool.getConnection()
  await db.query('CREATE TEMPORARY TABLE pbs_json_compat_fixture (id INT PRIMARY KEY, snapshot JSON NOT NULL)')
  const snapshot=JSON.stringify({employee:{EmployeeID:42},cutoff:{payrollIds:[7],net:1234.56}})
  await db.execute('INSERT INTO pbs_json_compat_fixture VALUES (?,?)',[1,snapshot])
  for(const method of ['query','execute']){
   const [[row]]=await db[method]('SELECT snapshot FROM pbs_json_compat_fixture WHERE id=?',[1])
   assert.equal(typeof row.snapshot,'string',method+' must preserve stored JSON text')
   assert.deepEqual(JSON.parse(row.snapshot),JSON.parse(snapshot))
   await db.execute('INSERT INTO pbs_json_compat_fixture VALUES (?,?)',[method==='query'?2:3,row.snapshot])
  }
  const [[count]]=await db.query('SELECT COUNT(*) AS total FROM pbs_json_compat_fixture')
  assert.equal(count.total,3)
 }finally{db?.release();await pool.end()}
})
