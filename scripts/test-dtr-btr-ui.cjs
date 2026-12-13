// Synthetic browser QA. No application server, database, or real employee accounts.
const { test } = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), esbuild = require('esbuild'), sfc = require('@vue/compiler-sfc')
const root = path.resolve(__dirname, '..')
async function bundle() {
  const styles = ['base','theme','components'].map(name => fs.readFileSync(path.join(root, 'assets/css/'+name+'.css'), 'utf8'))
  const result = await esbuild.build({ stdin: { contents: "import {createApp} from 'vue';import Sheet from './app/components/DtrBtrModal.vue';createApp(Sheet,{dtr:window.btrFixture.batch}).mount('#app')", resolveDir: root }, bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' }, plugins: [{ name: 'btr-fixture', setup(build) {
      build.onResolve({ filter: /^~~\// }, args => ({ path: path.join(root, args.path.slice(3))+(path.extname(args.path)?'':'.ts') }))
      build.onLoad({ filter: /\.vue$/ }, args => {
        const { descriptor, errors } = sfc.parse(fs.readFileSync(args.path, 'utf8'), { filename: args.path }); assert.deepEqual(errors, [])
        const id = 'data-v-'+path.basename(args.path).replace(/\W/g,'')
        const compiled = sfc.compileScript(descriptor, { id, inlineTemplate: true, genDefaultAs: '__component' })
        for (const style of descriptor.styles) {
          const css = sfc.compileStyle({ source: style.content, filename: args.path, id, scoped: style.scoped }); assert.deepEqual(css.errors, []); styles.push(css.code)
        }
        return { contents: "import {ref,computed,watch,onMounted,nextTick} from 'vue';\n"+compiled.content+`;__component.__scopeId=${JSON.stringify(id)};export default __component;`, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    } }] })
  return { js: result.outputFiles[0].text, css: styles.join('\n') }
}

test('inline BTR checkmarks and hours balance multiple relievers, save once, clear safely and adapt to themes', {skip:process.env.BTR_BROWSER_TEST!=='1'},async()=>{
  const built=await bundle(),{chromium}=require('playwright'),vm=require('node:vm')
  const module={exports:{}};vm.runInNewContext(esbuild.transformSync(fs.readFileSync(path.join(root,'shared/utils/dtrBtrMatrix.ts'),'utf8'),{loader:'ts',format:'cjs'}).code,{module})
  const browser=await chromium.launch({executablePath:process.env.PORTAL_BROWSER_PATH||undefined,headless:true})
  const output=path.join(root,'.data/btr-inline-grid');fs.mkdirSync(output,{recursive:true})
  try{
    const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[]
    page.on('pageerror',error=>errors.push(error.message))
    await page.exposeFunction('allocateTestDay',(cells,existing)=>module.exports.allocateBtrMatrixDay(cells,existing).rows)
    await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div>'}))
    await page.goto('http://btr.test')
    await page.evaluate(()=>{
      const employees=Array.from({length:6},(_,i)=>({EmployeeID:i+1,EmployeeName:'Employee '+(i+1),EmployeeNumber:'TEST-'+(i+1)}))
      const attendance=['Present','Rest Day','Absent','On-Leave','Present','Late'].map((AttendanceStatus,index)=>({EmployeeID:index+1,AttendanceDate:'2026-08-16',AttendanceStatus,HasWork:[0,5].includes(index)}))
      attendance.push(...['Suspended','Sick Leave','Vacation Leave','Reliever','Holiday','Half-Day'].map((AttendanceStatus,index)=>({EmployeeID:index+1,AttendanceDate:'2026-08-17',AttendanceStatus,HasWork:index===5})))
      window.btrFixture={batch:{BatchID:5,AgencyName:'Test agency',ClientName:'Test client',SiteName:'Test site',Status:'Draft',PeriodStart:'2026-08-16',PeriodEnd:'2026-08-30'},employees,attendance,entries:[]}
      window.btrWrites=[];window.btrReads=0;window.nextEntry=1;window.failSave=false
      window.$fetch=async(_url,options)=>{
        if(!options){window.btrReads++;return JSON.parse(JSON.stringify(window.btrFixture))}
        if(window.failSave)throw new Error('BTR changed on 2026-08-16. Reopen the sheet before saving your changes.')
        window.btrWrites.push(options)
        for(const day of options.body.SheetDays){
          const old=window.btrFixture.entries.filter(row=>row.AttendanceDate===day.AttendanceDate)
          const rows=await window.allocateTestDay(day.Cells,old)
          window.btrFixture.entries=window.btrFixture.entries.filter(row=>row.AttendanceDate!==day.AttendanceDate).concat(rows.map(row=>({...row,BTRID:window.nextEntry++,Revision:1,AttendanceDate:day.AttendanceDate,ReplacedEmployeeName:'Employee '+row.ReplacedEmployeeID,RelieverEmployeeName:'Employee '+row.RelieverEmployeeID})))
        }
        return {success:true}
      }
    })
    await page.addStyleTag({content:built.css});await page.addScriptTag({content:built.js})
    const sheet=page.getByRole('region',{name:'BTR hours sheet'}),save=page.getByRole('button',{name:'Save BTR',exact:true}),date='2026-08-16'
    const input=id=>page.getByRole('spinbutton',{name:'Hours Employee '+id+' on '+date,exact:true})
    const check=id=>page.getByRole('checkbox',{name:'Mark BTR Employee '+id+' on '+date,exact:true})
    const difference=()=>page.getByLabel('Difference on '+date,{exact:true}).innerText()
    await input(1).waitFor()
    assert.equal(await page.getByLabel('DTR attendance Employee 2 on '+date+': Day off',{exact:true}).innerText(),'Day off')
    assert.equal(await page.getByLabel('DTR attendance Employee 3 on '+date+': Absent',{exact:true}).innerText(),'Absent')
    assert.equal(await page.getByLabel('DTR attendance Employee 4 on '+date+': On leave',{exact:true}).innerText(),'On leave')
    assert.equal(await page.getByLabel('DTR attendance Employee 5 on '+date+': No work',{exact:true}).innerText(),'No work')
    assert.equal(await page.getByLabel('DTR attendance Employee 1 on 2026-08-18: No entry',{exact:true}).innerText(),'No entry')
    assert.equal(await page.locator('.attendance-review').count(),0,'Statuses are visible before encoding, without warning on untouched cells')
    assert.equal(await page.locator('dialog').count(),1,'No per-day modal')
    assert.equal(await page.getByRole('checkbox',{name:/Outside/}).count(),0)
    await check(1).check();assert.equal(await save.isDisabled(),true)
    await input(1).fill('3');assert.equal(await difference(),'+3.00')
    for(const id of [3,4,5])await input(id).fill('1')
    assert.equal(await difference(),'0.00')
    await check(2).check();await input(2).fill('1');await input(6).fill('2')
    await page.locator('.attendance-review').getByText('Employee 2 · Aug 16 · BTR · Day off',{exact:true}).waitFor()
    await page.locator('.attendance-review').getByText('Employee 3 · Aug 16 · REST · Absent',{exact:true}).waitFor()
    assert.equal(await difference(),'-1.00');assert.equal(await save.isDisabled(),true)
    await input(6).fill('1');assert.equal(await difference(),'0.00');assert.equal(await save.isEnabled(),true)
    await input(1).press('Enter');assert.equal(await input(2).evaluate(el=>el===document.activeElement),true)
    await page.getByRole('searchbox',{name:'Find employee'}).fill('Employee 1')
    assert.equal(await difference(),'0.00','Search does not change the global balance')
    await page.getByRole('searchbox',{name:'Find employee'}).fill('')
    assert.equal(await page.evaluate(()=>window.btrWrites.length),0)
    assert.equal(await page.evaluate(()=>window.btrReads),1,'Typing and checking do not queue database reads')
    for(const width of [320,390,768,1440])for(const theme of ['light','dark']){
      await page.setViewportSize({width,height:1000});await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme)
      const bounds=await page.locator('.btr-dialog').boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width+1)
      assert.equal(await sheet.evaluate(el=>el.scrollWidth>el.clientWidth+1),false,'No outer overflow at '+width+' '+theme)
      if(width===1440&&theme==='light')await page.screenshot({path:path.join(output,'desktop.png')})
      if(width===390&&theme==='dark')await page.screenshot({path:path.join(output,'mobile-dark.png')})
    }
    await save.click();await page.getByText('1 BTR day(s) saved. Regular / OT attendance totals are unchanged.',{exact:true}).waitFor()
    const saved=await page.evaluate(()=>({writes:window.btrWrites,entries:window.btrFixture.entries}))
    assert.equal(saved.writes.length,1);assert.equal(saved.writes[0].body.SheetDays[0].Cells.length,6)
    assert.equal(saved.entries.filter(row=>row.ReplacedEmployeeID===1||row.ReplacedEmployeeID===2).length,0,'BTR hours never become REST deductions')
    assert.equal(saved.entries.filter(row=>row.RelieverEmployeeID===1).reduce((sum,row)=>sum+row.Hours,0),3)
    assert.equal(saved.entries.filter(row=>row.RelieverEmployeeID===2).reduce((sum,row)=>sum+row.Hours,0),1)
    // Invalid input and stale-save rejection keep the edit available to correct.
    await input(1).fill('25');assert.equal(await save.isDisabled(),true);await input(1).fill('3')
    await page.evaluate(()=>window.failSave=true);await save.click();await page.getByRole('alert').filter({hasText:/BTR changed/}).waitFor()
    assert.equal(await input(1).inputValue(),'3');assert.equal(await page.evaluate(()=>window.btrWrites.length),1)
    await page.evaluate(()=>window.failSave=false)
    // Clear one full day; expected revisions accompany the atomic soft removal.
    for(const id of [1,2])await check(id).uncheck()
    for(const id of [1,2,3,4,5,6])await input(id).fill('')
    assert.equal(await difference(),'0.00');await save.click()
    await page.waitForFunction(()=>window.btrWrites.length===2)
    assert.equal(await page.evaluate(()=>window.btrWrites[1].body.SheetDays[0].Cells.length),0)
    assert.equal(await page.evaluate(()=>window.btrWrites[1].body.SheetDays[0].ExpectedEntries.length),4)
    await page.getByText('1 BTR day(s) saved. Regular / OT attendance totals are unchanged.',{exact:true}).waitFor()
    assert.equal(await page.evaluate(()=>window.btrFixture.entries.length),0)
    assert.deepEqual(errors,[])
  }finally{await browser.close()}
})

