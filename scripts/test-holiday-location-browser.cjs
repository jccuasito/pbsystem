// Synthetic API responses only; never connects to payroll/MySQL or uploads data.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),sfc=require('@vue/compiler-sfc'),esbuild=require('esbuild')
const root=path.resolve(__dirname,'..')
async function fixture(){
 const styles=[]
 const parent=sfc.parse(fs.readFileSync('app/components/DtrAttendanceWorkspace.vue','utf8')).descriptor
 for(const style of parent.styles)styles.push(sfc.compileStyle({source:style.content,filename:'DtrAttendanceWorkspace.vue',id:'parent',scoped:style.scoped}).code)
 const result=await esbuild.build({stdin:{contents:`import {createApp,h,ref} from 'vue';import Holidays from './app/pages/attendance/holiday-manager/index.vue';import Choices from './app/components/SpecialHolidayChoices.vue';createApp({setup(){const choices=ref(window.sampleChoices),disabled=ref(false);window.choices=choices;window.setReadOnly=value=>disabled.value=value;return()=>h('div',[h(Holidays),h('section',{id:'review',class:'dtr-attendance-layer',style:'max-width:650px;margin:20px auto;padding:20px;background:var(--theme-surface,#fff)'},[h('div',{class:'site-policy-modal'},[h('h2','Special Holidays in this cutoff'),h(Choices,{modelValue:choices.value,disabled:disabled.value,'onUpdate:modelValue':value=>choices.value=value})])])])}}).mount('#app')`,resolveDir:root},bundle:true,write:false,format:'iife',platform:'browser',define:{__VUE_OPTIONS_API__:'true',__VUE_PROD_DEVTOOLS__:'false',__VUE_PROD_HYDRATION_MISMATCH_DETAILS__:'false'},plugins:[{name:'holiday-fixture',setup(build){
  build.onResolve({filter:/useRealtimeRefresh$/},()=>({path:'realtime',namespace:'fixture'}))
  build.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export function useRealtimeRefresh(){}'}))
  build.onResolve({filter:/^(~~\/|~\/)/},args=>{const file=path.resolve(root,args.path.startsWith('~~/')?args.path.slice(3):'app/'+args.path.slice(2));return{path:path.extname(file)?file:file+'.ts'}})
  build.onLoad({filter:/\.vue$/},args=>{
   const {descriptor,errors}=sfc.parse(fs.readFileSync(args.path,'utf8'),{filename:args.path});assert.deepEqual(errors,[])
   const id='data-v-'+path.basename(args.path).replace(/[^a-z]/gi,''),script=sfc.compileScript(descriptor,{id,inlineTemplate:true,genDefaultAs:'__component'})
   for(const style of descriptor.styles){const css=sfc.compileStyle({source:style.content,filename:args.path,id,scoped:style.scoped});assert.deepEqual(css.errors,[]);styles.push(css.code)}
   return{contents:script.content+`;__component.__scopeId=${JSON.stringify(id)};export default __component;`,loader:'ts',resolveDir:path.dirname(args.path)}
  })
 }}]})
 return{script:result.outputFiles[0].text,css:fs.readFileSync('assets/css/theme.css','utf8').replace(/^@import[^\r\n]+/,'')+'\n'+styles.join('\n')}
}
test('location matches start checked, manual holidays stay optional, and controls fit desktop/mobile',{skip:process.env.HOLIDAY_LOCATION_BROWSER!=='1'},async()=>{
 const{chromium}=require('playwright'),ui=await fixture(),browser=await chromium.launch({executablePath:process.env.PORTAL_BROWSER_PATH||undefined,headless:true})
 const output=path.join(root,'.data/holiday-location/ui');fs.mkdirSync(output,{recursive:true})
 try{
  const page=await browser.newPage({viewport:{width:1280,height:950}}),errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box}body{margin:0;background:var(--theme-paper,#f7f9fc);font-family:Arial}</style><div id="app"></div>')
  await page.addStyleTag({content:ui.css})
  await page.evaluate(()=>{
   const base={AttendanceDate:'2026-12-04',Enabled:false}
   window.sampleChoices=[{...base,HolidayID:1,HolidayName:'Pasay local day',RegionID:1,Suggested:true,Enabled:true,SavedEnabled:0,AutoSelected:true,CoverageLabel:'Pasay City · NCR'},{...base,HolidayID:2,HolidayName:'Regional example',RegionID:1,Suggested:true,Enabled:true,SavedEnabled:0,AutoSelected:true,CoverageLabel:'NCR'},{...base,HolidayID:3,HolidayName:'Existing manual holiday',RegionID:null},{...base,HolidayID:4,HolidayName:'Saved exception',RegionID:2,Enabled:true,CoverageLabel:'Other region'},{...base,HolidayID:5,HolidayName:'Manila local day',RegionID:1,CoverageLabel:'Manila · NCR'},{...base,HolidayID:6,HolidayName:'Other city day',RegionID:2,CoverageLabel:'Other city'}]
   window.writes=[]
   window.$fetch=async(url,options={})=>{
    if(url!=='/api/attendance/holidays')throw Error('Unexpected fixture request '+url)
    if(options.method){window.writes.push({method:options.method,body:JSON.parse(JSON.stringify(options.body))});return{success:true,id:11}}
    return{items:[{HolidayID:11,HolidayName:'Synthetic Pasay holiday',HolidayDate:'2026-12-04',HolidayType:'Special',Recurring:0,Status:'Active',RegionID:1,RegionName:'NCR',CityMunicipality:'Pasay City'}],regions:[{RegionID:1,RegionName:'NCR',Status:'Active'},{RegionID:2,RegionName:'Other region',Status:'Active'}]}
   }
  })
  await page.addScriptTag({content:ui.script})
  await page.getByRole('button',{name:'Edit Synthetic Pasay holiday',exact:true}).waitFor()
  const review=page.locator('#review')
  await review.getByText(/saved and applied automatically when this Draft DTR loads/).waitFor()
  assert.equal(await review.getByText(/not applied until saved/).count(),0)
  const checkbox=await review.locator('input[type=checkbox]').first().boundingBox();assert.ok(checkbox.width<=20 && checkbox.height<=20,'DTR modal checkbox must stay compact')
  assert.equal(await review.locator('input:checked').count(),3,'Matching coverage starts checked; existing saved exception remains checked')
  assert.equal(await review.getByLabel(/Pasay local day/).isChecked(),true)
  assert.equal(await review.getByLabel(/Existing manual holiday/).isChecked(),false)
  await review.getByLabel(/Pasay local day/).uncheck()
  assert.equal(await review.getByText('Manila local day',{exact:true}).count(),0)
  await review.getByLabel(/Saved exception/).uncheck();await review.getByLabel(/Saved exception/).check()
  await review.getByRole('button',{name:/Show all holidays/}).click()
  await review.getByLabel(/Manila local day/).check()
  await review.getByRole('button',{name:'Hide other locations'}).click()
  assert.equal(await review.getByLabel(/Manila local day/).isChecked(),true,'New manual exceptions stay visible when other locations are hidden')
  assert.equal(await review.getByLabel(/Pasay local day/).isChecked(),false)
  await page.evaluate(()=>window.setReadOnly(true));assert.equal(await review.getByLabel(/Pasay local day/).isDisabled(),true)
  await page.evaluate(()=>window.setReadOnly(false))
  await page.getByRole('button',{name:'+ Add holiday',exact:true}).click()
  const dialog=page.getByRole('dialog')
  assert.equal(await dialog.locator('details').count(),0,'Legal holidays keep existing calendar behavior')
  await dialog.getByLabel('Holiday type',{exact:true}).selectOption('Special')
  assert.equal(await dialog.locator('details').getAttribute('open'),null)
  await dialog.locator('summary').click();assert.equal(await dialog.getByLabel('Coverage region').inputValue(),'')
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
  await page.getByRole('button',{name:'Edit Synthetic Pasay holiday',exact:true}).click()
  assert.notEqual(await dialog.locator('details').getAttribute('open'),null)
  assert.equal(await dialog.getByLabel('Coverage city or municipality').inputValue(),'Pasay City')
  for(const width of[1280,375])for(const theme of['light','dark']){
   await page.setViewportSize({width,height:950});await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme)
   const box=await dialog.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1);assert.ok(box.y>=0&&box.y+box.height<=951)
   assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true)
   await page.screenshot({path:path.join(output,`coverage-${width}-${theme}.png`),animations:'disabled'})
  }
  await dialog.getByLabel('Coverage region').selectOption('2')
  assert.equal(await dialog.getByLabel('Coverage city or municipality').inputValue(),'','Changing region resets the city')
  await dialog.getByLabel('Coverage region').selectOption('1');await dialog.getByLabel('Coverage city or municipality').fill('Pasay City')
  await dialog.getByRole('button',{name:'Save holiday',exact:true}).click();await dialog.waitFor({state:'detached'})
  const writes=await page.evaluate(()=>window.writes);assert.equal(writes.length,1);assert.equal(writes[0].method,'PUT');assert.equal(Number(writes[0].body.RegionID),1);assert.equal(writes[0].body.CityMunicipality,'Pasay City')
  await review.scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'manual-choices-mobile.png'),animations:'disabled'})
  assert.deepEqual(errors,[])
 }finally{await browser.close()}
})
