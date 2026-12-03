// Synthetic browser fixture; no real employee data, cookies or database writes.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),sfc=require('@vue/compiler-sfc'),esbuild=require('esbuild')
const root=path.resolve(__dirname,'..'),output=path.join(root,'.data/backup-history-ui')
async function fixture(){
 const styles=[]
 const result=await esbuild.build({stdin:{contents:`import {createApp,h} from 'vue';import Settings from './app/pages/settings/index.vue';createApp({render:()=>h(Settings,{initialSection:'backups',initialSectionRequest:1})}).mount('#app');`,resolveDir:root,loader:'js'},bundle:true,write:false,format:'iife',platform:'browser',define:{__VUE_OPTIONS_API__:'true',__VUE_PROD_DEVTOOLS__:'false',__VUE_PROD_HYDRATION_MISMATCH_DETAILS__:'false'},plugins:[{name:'history-fixture',setup(build){
  build.onResolve({filter:/^(~~\/|~\/)/},args=>{const file=path.resolve(root,args.path.startsWith('~~/')?args.path.slice(3):'app/'+args.path.slice(2));return{path:path.extname(file)?file:file+'.ts'}})
  build.onLoad({filter:/\.vue$/},args=>{
   if(/(?:modals[\\/]editprofile|WorkspaceLoading)\.vue$/.test(args.path))return{contents:'export default {render:()=>null}',loader:'js'}
   const {descriptor,errors}=sfc.parse(fs.readFileSync(args.path,'utf8'),{filename:args.path});assert.deepEqual(errors,[])
   const id='data-v-'+path.basename(args.path).replace(/[^a-z]/gi,''),script=sfc.compileScript(descriptor,{id,inlineTemplate:true,genDefaultAs:'__component'})
   for(const style of descriptor.styles){const css=sfc.compileStyle({source:style.content,filename:args.path,id,scoped:style.scoped});assert.deepEqual(css.errors,[]);styles.push(css.code)}
   return{contents:script.content+`;__component.__scopeId=${JSON.stringify(id)};export default __component;`,loader:'ts',resolveDir:path.dirname(args.path)}
  })
 }}]})
 return{script:result.outputFiles[0].text,css:fs.readFileSync('assets/css/theme.css','utf8').replace(/^@import[^\r\n]+/,'')+'\n'+styles.join('\n')}
}


test('saved backups stay hidden, preview five rows, and full history filters dates without restoring data',{skip:process.env.BACKUP_BROWSER_TEST!=='1'},async()=>{
 const {chromium}=require('playwright'),ui=await fixture(),browser=await chromium.launch({executablePath:process.env.PORTAL_BROWSER_PATH||undefined,headless:true})
 fs.mkdirSync(output,{recursive:true})
 try{
  const page=await browser.newPage({viewport:{width:1280,height:950}}),errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--paper)}</style><div id="app"></div>')
  await page.addStyleTag({content:ui.css})
  await page.evaluate(()=>{
   window.calls=[]
   window.sampleBackups=Array.from({length:97},(_,i)=>({name:'synthetic-backup-'+i+'.sql',createdAt:new Date(Date.parse('2026-12-03T16:30:00.000Z')-i*7*86400000).toISOString(),kind:i%3?'daily':'manual',size:2200000}))
   window.$fetch=async(url,options={})=>{
    window.calls.push({url,method:options.method||'GET'})
    if(options.method&&options.method!=='GET')throw Error('Browser fixture must not perform writes')
    if(url==='/api/auth/me')return{user:{id:1,firstName:'Synthetic',lastName:'Admin',userType:'Admin'}}
    if(url==='/api/settings/access')return{isAdmin:true,modules:[],access:{}}
    if(url==='/api/settings/users')return{users:[],departments:[]}
    if(url==='/api/settings/backups')return{backups:[...window.sampleBackups].reverse(),automatic:true}
    throw Error('Unexpected read '+url)
   }
  })
  await page.addScriptTag({content:ui.script})
  const view=page.getByRole('button',{name:'View saved backups',exact:true})
  await view.waitFor()
  assert.equal(await page.locator('#saved-backup-preview').count(),0)
  await page.getByRole('button',{name:'Upload backup',exact:true}).click()
  await page.getByLabel('Choose saved backup file').waitFor()
  assert.equal(await page.getByRole('button',{name:'Add backup',exact:true}).isDisabled(),true)
  await view.click()
  assert.equal(await page.locator('#saved-backup-preview tbody tr').count(),5)
  assert.match(await page.locator('#saved-backup-preview tbody tr').first().innerText(),/Dec 4, 2026/)
  await page.waitForTimeout(250)
  assert.equal(await page.locator('#saved-backup-preview tbody tr').count(),5,'Preview must not auto-expand')
  await page.getByRole('button',{name:'Hide saved backups',exact:true}).click()
  await view.click();assert.equal(await page.locator('#saved-backup-preview tbody tr').count(),5)
  const all=page.getByRole('button',{name:'View all history',exact:true})
  await all.click()
  const dialog=page.getByRole('dialog',{name:'Backup history',exact:true})
  await dialog.waitFor();assert.equal(await page.evaluate(()=>document.body.style.overflow),'hidden')
  await page.getByLabel('Backup year').selectOption('2026')
  await page.getByLabel('Backup month').selectOption('11')
  assert.equal(await dialog.locator('tbody tr').count(),4)
  await page.getByLabel('Backup week').selectOption('2026-11-23')
  assert.equal(await dialog.locator('tbody tr').count(),1)
  assert.match(await dialog.locator('tbody tr').innerText(),/Nov 27, 2026/)
  await page.getByLabel('Backup year').selectOption('2025')
  assert.equal(await page.getByLabel('Backup week').inputValue(),'')
  assert.ok(await dialog.locator('tbody tr').count()>0)
  await page.getByLabel('Backup year').selectOption('2026')
  await page.getByLabel('Backup month').selectOption('12')
  assert.equal(await dialog.locator('tbody tr').count(),1)
  for(const width of[1280,375])for(const theme of['light','dark']){
   await page.setViewportSize({width,height:900});await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme)
   const box=await dialog.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1);assert.ok(box.y>=0&&box.y+box.height<=900)
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
   await page.screenshot({path:path.join(output,`backups-${width}-${theme}.png`),animations:'disabled'})
  }
  await dialog.getByRole('button',{name:'Done',exact:true}).focus();await page.keyboard.press('Tab')
  assert.equal(await dialog.getByRole('button',{name:'Close backup history',exact:true}).evaluate(el=>el===document.activeElement),true)
  await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'})
  assert.equal(await all.evaluate(el=>el===document.activeElement),true)
  assert.equal(await page.evaluate(()=>document.body.style.overflow),'')
  await all.click();await dialog.waitFor()
  await dialog.getByRole('button',{name:'Restore',exact:true}).first().click()
  await page.getByRole('alertdialog',{name:'Restore this saved copy?'}).waitFor()
  assert.equal(await page.getByRole('button',{name:'Restore this backup',exact:true}).isDisabled(),true)
  await page.getByRole('button',{name:'Cancel',exact:true}).click()
  await page.getByRole('button',{name:'My account',exact:true}).click()
  await page.getByRole('button',{name:'Backups',exact:true}).click()
  assert.equal(await page.locator('#saved-backup-preview').count(),0)
  assert.equal(await page.evaluate(()=>window.calls.some(call=>call.method!=='GET')),false)
  assert.deepEqual(errors,[])
 }finally{await browser.close()}
})


test('backup dates use office calendar days and Monday weeks across year boundaries',()=>{
 const built=esbuild.buildSync({entryPoints:['app/utils/backupHistory.ts'],bundle:true,write:false,format:'cjs',platform:'node'}).outputFiles[0].text
 const module={exports:{}};new Function('module','exports',built)(module,module.exports)
 const {backupCalendar,sortBackups}=module.exports
 assert.deepEqual(backupCalendar('2026-12-03T16:30:00Z'),{year:'2026',month:'12',day:'2026-12-04',week:'2026-11-30'})
 assert.equal(backupCalendar('2026-12-06T16:30:00Z').week,'2026-12-07')
 assert.equal(backupCalendar('2026-12-31T16:30:00Z').year,'2027')
 assert.equal(backupCalendar('2026-12-31T16:30:00Z').week,'2026-12-28')
 const input=[{name:'old',createdAt:'2025-01-01'},{name:'new',createdAt:'2026-12-04'}]
 assert.equal(sortBackups(input)[0].name,'new');assert.equal(input[0].name,'old')
})
