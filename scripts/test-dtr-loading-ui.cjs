const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const sfc=require('@vue/compiler-sfc'),{build}=require('esbuild');
const root=path.resolve(__dirname,'..');
async function fixture(file){
 const css=['base','theme','components','dashboard','payroll-processing','interactions'].map(name=>fs.readFileSync(path.join(root,'assets/css/'+name+'.css'),'utf8'))
 const result=await build({stdin:{resolveDir:root,contents:`import{createApp,h,reactive,ref,KeepAlive}from'vue';import Screen from'./${file}';const props=reactive(window.fixtureProps||{}),active=ref(true);window.screenProps=props;window.screenActive=active;const app=createApp({setup(){return()=>h('div',{class:'page dash-page','data-theme':document.documentElement.dataset.theme||'light'},[h(KeepAlive,null,()=>active.value?h(Screen,props):null)])}});app.component('NuxtLink',{setup(props,{slots}){return()=>h('a',slots.default?.())}});app.mount('#app');window.screenApp=app`,loader:'ts'},bundle:true,write:false,format:'iife',platform:'browser',alias:{'~~':root,'~':path.join(root,'app')},define:{'process.env.NODE_ENV':'"production"','import.meta.client':'true'},plugins:[{name:'vue-fixture',setup(build){
  build.onResolve({filter:/^#imports$/},()=>({path:'nuxt-imports',namespace:'qa'}))
  build.onLoad({filter:/.*/,namespace:'qa'},()=>({contents:'export const useHead=()=>{},onBeforeRouteLeave=()=>{},useRoute=()=>({query:{}}),useRouter=()=>({push(){},replace(){}});',loader:'js'}))
  build.onLoad({filter:/\.css$/},args=>{css.push(fs.readFileSync(args.path,'utf8'));return{contents:'',loader:'js'}})
  build.onLoad({filter:/\.vue$/},args=>{
   let source=fs.readFileSync(args.path,'utf8'),descriptor=sfc.parse(source,{filename:args.path}).descriptor
   const original=sfc.compileScript(descriptor,{id:'bindings'})
   const missing=['ref','reactive','computed','watch','watchEffect','onMounted','onBeforeUnmount','onActivated','onDeactivated','onUnmounted','nextTick','shallowRef','useId'].filter(name=>!original.bindings[name]&&new RegExp('\\b'+name+'\\b').test(source.slice(0,source.indexOf('</script>'))))
   if(missing.length){source=source.replace(/(<script setup[^>]*>)/,'$1\nimport {'+missing.join(',')+'} from "vue";');descriptor=sfc.parse(source,{filename:args.path}).descriptor}
   const id='data-v-'+crypto.createHash('sha1').update(args.path).digest('hex').slice(0,8),script=sfc.compileScript(descriptor,{id,inlineTemplate:true,genDefaultAs:'Component'})
   for(const style of descriptor.styles){const compiled=sfc.compileStyle({source:style.content,filename:args.path,id,scoped:style.scoped});assert.deepEqual(compiled.errors,[]);css.push(compiled.code)}
   return{contents:script.content+`;Component.__scopeId='${id}';export default Component`,loader:'ts',resolveDir:path.dirname(args.path)}
  })
 }}]})
 return{script:result.outputFiles[0].text,css:css.join('\n')}
}
test('87 employees load without false empty states, shift hours refresh, failed loads retry and closing aborts', {skip:process.env.DTR_LOADING_BROWSER_TEST!=='1'},async()=>{
 const {chromium}=require('playwright'),built=await fixture('app/components/DtrAttendanceWorkspace.vue');
 const browser=await chromium.launch({headless:true,executablePath:process.env.PORTAL_BROWSER_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
 try{
  const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>route.abort());
  await page.setContent('<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="app"></div></body></html>');
  await page.evaluate(()=>{
   window.fixtureProps={dtr:{BatchID:99,AgencyID:1,AgencyName:'Synthetic agency',ClientName:'Synthetic client',SiteName:'Synthetic site',Status:'Draft',PeriodStart:'2026-11-16',PeriodEnd:'2026-11-30'}};
   const records=Array.from({length:87},(_,i)=>({EmployeeID:i+1,EmployeeName:'SYNTHETIC EMPLOYEE '+String(i+1).padStart(3,'0'),EmployeeNumber:'QA-'+(i+1),PositionName:'Security Guard',DeploymentType:'Regular'}));
   const attendanceRows=records.flatMap(row=>Array.from({length:15},(_,i)=>({EmployeeID:row.EmployeeID,AttendanceDate:'2026-11-'+(i+16),AttendanceStatus:'Present',RegularHours:8,OTHours:4,ShiftCodeID:1,ShiftType:'DS'})));
   window.dtrData={batch:window.fixtureProps.dtr,records,attendanceRows,shifts:[{ShiftCodeID:1,AgencyID:1,ShiftCode:'DS0700-1900',ShiftName:'Synthetic shift',ShiftType:'DS',RegularHours:8,RegularOTCap:4,TimeIn:'07:00',TimeOut:'19:00'}]};
   window.failRead=false;window.deferRead=true;window.writes=[];window.aborted=false;
   window.$fetch=async(url,options)=>{
    if(options?.method==='POST'){window.writes.push(options.body);for(const row of window.dtrData.attendanceRows)if(row.EmployeeID===options.body.EmployeeID)row.RegularHours=7;return{success:true,changed:15}}
    if(options?.query?.includeDuties!=='0')throw Error('Export-only data was requested by the matrix');
    if(window.failRead)throw Error('Synthetic connection failure');
    if(window.deferRead)await new Promise(resolve=>{window.finishRead=()=>{window.deferRead=false;resolve()};options.signal.addEventListener('abort',()=>{window.aborted=true;resolve()})});
    return JSON.parse(JSON.stringify(window.dtrData));
   };
  });
  await page.addStyleTag({content:built.css});await page.addScriptTag({content:built.script});
  await page.getByText('Loading employees and attendance…',{exact:true}).first().waitFor();
  assert.equal(await page.getByText('No employee has been added to this DTR yet.',{exact:true}).count(),0);
  const start=performance.now();await page.evaluate(()=>window.finishRead());await page.waitForFunction(()=>document.querySelectorAll('.cutoff-table tbody tr').length===87);const renderMs=Math.round(performance.now()-start);
  assert.equal(await page.locator('.cutoff-table tbody tr').first().locator('.summary-RegularHours').innerText(),'120.00');
  await page.locator('.batch-plus').first().click();await page.getByPlaceholder('Search a shift or choose No shift / manual').click();await page.locator('.batch-modal .shift-suggestions button').filter({hasText:'DS0700-1900'}).click();await page.getByRole('button',{name:'Apply shift to all available days',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.cutoff-table tbody tr .summary-RegularHours')?.textContent==='105.00');
  assert.equal(await page.evaluate(()=>window.writes.length),1);assert.equal(await page.locator('.cutoff-table tbody tr').nth(1).locator('.summary-RegularHours').innerText(),'120.00');
  await page.evaluate(()=>{window.failRead=true;window.screenApp.unmount()});await page.addScriptTag({content:built.script});
  await page.getByRole('button',{name:'Reload attendance',exact:true}).waitFor();
  assert.equal(await page.getByText('No employee has been added to this DTR yet.',{exact:true}).count(),0);
  await page.evaluate(()=>window.failRead=false);await page.getByRole('button',{name:'Reload attendance',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.cutoff-table tbody tr').length===87);
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:'.data/live-performance-20261214/dtr-mobile-synthetic.png'});
  await page.evaluate(()=>{window.screenApp.unmount();window.deferRead=true});await page.addScriptTag({content:built.script});
  await page.getByText('Loading employees and attendance…',{exact:true}).first().waitFor();
  await page.evaluate(()=>window.screenApp.unmount());assert.equal(await page.evaluate(()=>window.aborted),true);
  assert.deepEqual(errors,[]);console.log(JSON.stringify({syntheticEmployees:87,renderMs,shiftSaveCount:1,failedLoadRetry:true,errors}));
 }finally{await browser.close()}
});
