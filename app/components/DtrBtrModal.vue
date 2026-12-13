<script setup lang="ts">
import DtrBtrInlineGrid from './DtrBtrInlineGrid.vue'
import { requestErrorMessage } from '~~/shared/utils/requestError'
import { btrDate, resolveBtrEmployee } from '~~/shared/utils/dtrBtr'
import type { BtrAttendanceDay, BtrEmployee, BtrEntry } from '~~/shared/utils/dtrBtr'
import type { BtrMatrixCell } from '~~/shared/utils/dtrBtrMatrix'
import { btrSheetHeaders, parseBtrSheet } from '~~/shared/utils/dtrBtrSheet'
import type { BtrSheetRow } from '~~/shared/utils/dtrBtrSheet'

type Dtr={BatchID:number;AgencyName:string;ClientName:string;SiteName:string;PeriodStart:string;PeriodEnd:string}
type Response={batch:{Status:string;PeriodStart:string;PeriodEnd:string};employees:BtrEmployee[];entries:BtrEntry[];attendance:BtrAttendanceDay[]}
type SheetChange={days:{AttendanceDate:string;Cells:BtrMatrixCell[];ExpectedEntries:{BTRID:number;Revision:number}[]}[];valid:boolean}
const props=defineProps<{dtr:Dtr}>(),emit=defineEmits<{close:[];changed:[]}>()
const dialog=ref<HTMLDialogElement|null>(null),fileInput=ref<HTMLInputElement|null>(null),grid=ref<{reset:()=>void}|null>(null)
const data=ref<Response|null>(null),loading=ref(true),saving=ref(false),reading=ref(false),needsReload=ref(false),error=ref(''),notice=ref('')
const changes=ref<SheetChange>({days:[],valid:true}),imported=ref<BtrSheetRow[]>([])
const editable=computed(()=>data.value?.batch.Status==='Draft')
const entries=computed(()=>data.value?.entries||[]),employees=computed(()=>data.value?.employees||[])
const start=computed(()=>btrDate(data.value?.batch.PeriodStart||props.dtr.PeriodStart)),end=computed(()=>btrDate(data.value?.batch.PeriodEnd||props.dtr.PeriodEnd))
const cutoffDays=computed(()=>{
  const days:string[]=[],date=new Date(start.value+'T00:00:00')
  while(Number.isFinite(date.getTime())&&btrDate(date)<=end.value&&days.length<366){days.push(btrDate(date));date.setDate(date.getDate()+1)}
  return days
})
const canonicalId=(id:number)=>'EMP-'+String(id).padStart(4,'0')
const dateLabel=(date:string)=>new Date(date+'T00:00:00').toLocaleDateString('en-PH',{month:'short',day:'numeric',year:'numeric'})
const hours=(value:number|string)=>Number(value||0).toFixed(2)
const resolve=(row:BtrSheetRow,role:'btr'|'rest')=>resolveBtrEmployee(role==='btr'?row.RelieverEmployeeID:row.ReplacedEmployeeID,employees.value)
function rowError(row:BtrSheetRow){
  const btr=resolve(row,'btr'),rest=resolve(row,'rest'),date=new Date(row.AttendanceDate+'T00:00:00Z'),value=Number(row.Hours)
  if(!btr||!rest)return 'Both employees must be enrolled in this DTR. Add a missing employee to this DTR first.'
  if(Number(btr.EmployeeID)===Number(rest.EmployeeID))return 'BTR and REST employees must be different.'
  if(!cutoffDays.value.includes(row.AttendanceDate)||Number.isNaN(date.getTime())||date.toISOString().slice(0,10)!==row.AttendanceDate)return 'Choose a valid date within this cutoff.'
  if(!Number.isFinite(value)||value<=0||value>24||Math.abs(value*100-Math.round(value*100))>0.000001)return 'Hours must be 0.01-24, with up to two decimal places.'
  return ''
}
const ready=computed(()=>editable.value&&!loading.value&&!saving.value&&!reading.value&&!needsReload.value&&(changes.value.days.length?changes.value.valid:imported.value.length>0&&imported.value.every(row=>!rowError(row))))
async function load(){
  loading.value=true;error.value=''
  try{data.value=await $fetch<Response>('/api/attendance/dtr/'+props.dtr.BatchID+'/btr');needsReload.value=false}
  catch(e){error.value=requestErrorMessage(e,'Unable to load BTR.')}
  finally{loading.value=false}
}
async function save(){
  if(!ready.value)return
  saving.value=true;error.value='';notice.value=''
  const dayCount=changes.value.days.length
  try{
    await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/btr',{method:'POST',body:dayCount?{SheetDays:changes.value.days}:{Rows:imported.value}})
    changes.value={days:[],valid:true};imported.value=[];grid.value?.reset();needsReload.value=true
    notice.value=dayCount+' BTR day(s) saved. Regular / OT attendance totals are unchanged.'
    if(!dayCount)notice.value='Imported BTR rows saved. Regular / OT attendance totals are unchanged.'
    emit('changed');await load()
  }catch(e){error.value=requestErrorMessage(e,'Unable to save BTR.')}
  finally{saving.value=false}
}
async function readFile(file?:File){
  if(!file||!editable.value||saving.value||reading.value||needsReload.value)return
  if(changes.value.days.length){error.value='Save or discard your sheet changes before importing Excel.';if(fileInput.value)fileInput.value.value='';return}
  reading.value=true;error.value='';notice.value=''
  try{
    const XLSX=await import('xlsx'),workbook=XLSX.read(await file.arrayBuffer(),{type:'array',cellDates:false}),sheet=workbook.Sheets[workbook.SheetNames[0]||'']
    if(!sheet)throw new Error('The file has no worksheet.')
    const rows=parseBtrSheet(XLSX.utils.sheet_to_json<unknown[]>(sheet,{header:1,defval:'',raw:true}),(serial)=>{
      const date=XLSX.SSF.parse_date_code(serial,{date1904:!!workbook.Workbook?.WBProps?.date1904})
      return date?String(date.y).padStart(4,'0')+'-'+String(date.m).padStart(2,'0')+'-'+String(date.d).padStart(2,'0'):''
    })
    if(imported.value.length+rows.length>1000)throw new Error('Save up to 1,000 imported rows at a time.')
    imported.value.push(...rows);notice.value='Review imported pairs below, then Save BTR. Discard the import to return to direct grid editing.'
  }catch(e){error.value=requestErrorMessage(e,'Unable to read this workbook.')}
  finally{reading.value=false;if(fileInput.value)fileInput.value.value=''}
}
async function download(template=false){
  error.value=''
  try{
    const XLSX=await import('xlsx'),rows=template?[]:entries.value.map(row=>[canonicalId(row.RelieverEmployeeID),row.RelieverEmployeeName,new Date(row.AttendanceDate+'T00:00:00'),Number(row.Hours),canonicalId(row.ReplacedEmployeeID),row.ReplacedEmployeeName])
    const sheet=XLSX.utils.aoa_to_sheet([btrSheetHeaders,...rows]);sheet['!cols']=[{wch:20},{wch:32},{wch:16},{wch:10},{wch:20},{wch:32}]
    for(let r=1;r<=rows.length;r++){const cell=sheet[XLSX.utils.encode_cell({r,c:2})];if(cell)cell.z='d-mmm-yy'}
    const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,sheet,'BTR');XLSX.writeFile(workbook,template?'BTR_TEMPLATE.xlsx':'BTR_'+start.value+'_to_'+end.value+'.xlsx')
  }catch(e){error.value=requestErrorMessage(e,'Unable to export BTR.')}
}
function close(){if(saving.value||reading.value)return;if((changes.value.days.length||imported.value.length)&&!confirm('Close without saving the pending BTR changes?'))return;dialog.value?.close();emit('close')}
onMounted(()=>{dialog.value?.showModal();void load()})
</script>

<template>
  <Teleport to="body"><dialog ref="dialog" class="btr-dialog" aria-labelledby="btr-title" @cancel.prevent="close" @click="($event.target===dialog)&&close()">
    <header class="btr-header"><div><p class="btr-eyebrow">DTR-{{String(dtr.BatchID).padStart(4,'0')}} &middot; BREAK TIME RELIEVER</p><h2 id="btr-title">BTR sheet</h2><p>{{dtr.ClientName}} &middot; {{dtr.SiteName}} &middot; {{dateLabel(start)}} &middot; {{dateLabel(end)}}</p></div><button type="button" class="btr-close" :disabled="saving||reading" aria-label="Close BTR" @click="close">&times;</button></header>
    <div class="btr-body">
      <div class="btr-toolbar"><p>Check who worked as BTR each day, then type the hours directly in the sheet. No check = REST hours.</p><div><button type="button" :disabled="saving||reading" @click="download(true)">Template</button><button type="button" :disabled="!entries.length||saving||reading" @click="download(false)">Export</button><button v-if="editable" type="button" :disabled="loading||saving||reading||needsReload||!!changes.days.length" @click="fileInput?.click()">{{reading?'Reading...':'Import Excel'}}</button><input ref="fileInput" class="btr-file" type="file" accept=".xlsx,.xls,.xlsm,.xlsb,.csv" @change="readFile(($event.target as HTMLInputElement).files?.[0])"></div></div>
      <p v-if="error" class="btr-error" role="alert">{{error}}</p><p v-if="notice" class="btr-success" role="status">{{notice}}</p>
      <button v-if="needsReload&&!loading" type="button" @click="load">Reload saved BTR</button>
      <p v-if="loading" role="status">Loading BTR records...</p>
      <template v-if="data">
        <p v-if="!editable" class="btr-note">This DTR is {{data.batch.Status}}. Saved BTR is view-only.</p>
        <DtrBtrInlineGrid ref="grid" :employees="employees" :entries="entries" :dates="cutoffDays" :attendance="data.attendance" :editable="editable" :disabled="loading||saving||reading||needsReload||!!imported.length" @change="changes=$event" />
        <p class="btr-note">Checked BTR hours are earned hours, not REST deductions. REST hours are matched automatically to the marked BTR employees. Source regular / OT attendance stays unchanged.</p>
        <section v-if="imported.length" class="btr-details" aria-label="Imported BTR review"><h3>Review imported pairs &middot; {{imported.length}} rows</h3><p>Both employees must be in this DTR. Excel retains its explicit employee pairs.</p><div class="btr-table-wrap"><table><thead><tr><th>BTR employee</th><th>REST employee</th><th>Date</th><th>Hours</th><th></th></tr></thead><tbody><template v-for="(row,index) in imported" :key="index"><tr><td>{{resolve(row,'btr')?.EmployeeName||row.RelieverEmployeeID}}</td><td>{{resolve(row,'rest')?.EmployeeName||row.ReplacedEmployeeID}}</td><td>{{row.AttendanceDate}}</td><td><input v-model="row.Hours" type="number" min="0.01" max="24" step="0.01" :disabled="saving" :aria-label="'Imported hours row '+(index+1)"></td><td><button type="button" :disabled="saving" @click="imported.splice(index,1)">Remove</button></td></tr><tr v-if="rowError(row)"><td colspan="5" class="btr-error">Row {{index+1}}: {{rowError(row)}}</td></tr></template></tbody></table></div><button type="button" :disabled="saving" @click="imported=[]">Discard import</button></section>
        <details class="btr-details"><summary>Saved assignment details &middot; {{entries.length}} rows</summary><p>These links preserve the named payroll allocation. Direct grid edits keep existing links where possible and match remaining hours automatically.</p><div class="btr-table-wrap"><table><thead><tr><th>BTR employee</th><th>REST employee</th><th>Date</th><th>Hours</th></tr></thead><tbody><tr v-for="entry in entries" :key="entry.BTRID"><td>{{entry.RelieverEmployeeName}}</td><td>{{entry.ReplacedEmployeeName}}</td><td>{{dateLabel(entry.AttendanceDate)}}</td><td>{{hours(entry.Hours)}}</td></tr></tbody></table></div></details>
      </template>
    </div>
    <footer class="btr-footer"><span>{{changes.days.length?changes.days.length+' unsaved day(s). Match each day total, then Save BTR.':imported.length?imported.length+' imported row(s) awaiting save.':'Hours are saved only when you click Save BTR.'}}</span><div><button type="button" :disabled="saving||reading" @click="close">Close</button><button v-if="editable" type="button" class="btr-primary" :disabled="!ready" @click="save">{{saving?'Saving...':'Save BTR'}}</button></div></footer>
  </dialog></Teleport>
</template>

<style scoped>
.btr-dialog{box-sizing:border-box;width:min(1700px,calc(100vw - 32px));max-height:92vh;padding:0;border:1px solid var(--theme-line,#dbe5f3);border-radius:14px;background:var(--theme-soft,#f8faff);color:var(--theme-ink,#19365e);overflow:hidden;font-family:'Segoe UI',Arial,sans-serif;font-size:14px}.btr-dialog[open]{display:flex;flex-direction:column}.btr-dialog::backdrop{background:rgba(14,28,55,.3)}.btr-dialog *{box-sizing:border-box}.btr-header{display:flex;justify-content:space-between;gap:16px;padding:18px 22px;border-bottom:1px solid var(--theme-line,#dfe7f2);background:var(--theme-surface,#fff);flex-shrink:0}.btr-header h2{font-size:23px;margin:0}.btr-header p{margin:6px 0 0;font-size:13px;color:var(--theme-muted,#60718d)}.btr-header .btr-eyebrow{font-size:11px;color:var(--theme-accent,#4778bf);font-weight:800;margin:0 0 6px}.btr-dialog .btr-close{align-self:flex-start;border:0;font-size:26px;background:transparent}.btr-body{overflow-y:auto;min-height:0;padding:18px 22px}.btr-toolbar{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:18px}.btr-toolbar p,.btr-note{font-size:12px;line-height:1.6;color:var(--theme-muted,#60718d)}.btr-toolbar>div,.btr-footer>div{display:flex;gap:8px}.btr-dialog .btr-file{display:none}.btr-dialog button{border:1px solid var(--theme-line,#cfdbec);border-radius:7px;min-height:36px;padding:8px 12px;font:inherit;font-size:13px;font-weight:600;background:var(--theme-surface,#fff);color:var(--theme-accent,#2054bc);cursor:pointer}.btr-dialog button:not(:disabled):hover{background:var(--theme-soft,#edf4ff)}.btr-dialog button:not(:disabled):active{filter:brightness(.95)}.btr-dialog :disabled{opacity:.5;cursor:not-allowed}.btr-dialog :focus-visible{outline:2px solid #2867d8;outline-offset:2px}.btr-dialog .btr-primary{background:#2867d8;color:#fff;border-color:#2867d8}.btr-dialog .btr-primary:not(:disabled):hover{background:#2055b5}.btr-error{color:var(--theme-danger,#b42318);font-size:13px}.btr-success{color:var(--theme-ink,#176843);font-size:13px}.btr-footer{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 22px;border-top:1px solid var(--theme-line,#dfe7f2);background:var(--theme-surface,#fff);flex-shrink:0}.btr-footer span{font-size:12px;color:var(--theme-muted,#667894)}.btr-details{margin-top:18px;border:1px solid var(--theme-line,#dce5f2);border-radius:9px;padding:12px;background:var(--theme-surface,#fff)}.btr-details summary{cursor:pointer}.btr-details p{font-size:12px;color:var(--theme-muted,#60718d)}.btr-details h3{font-size:14px}.btr-table-wrap{overflow:auto;max-height:280px;margin:12px 0}.btr-table-wrap table{width:100%;min-width:650px;border-collapse:collapse;font-size:12px}.btr-table-wrap :is(th,td){text-align:left;padding:9px;border-bottom:1px solid var(--theme-line,#dce5f2)}.btr-table-wrap input{width:70px;padding:7px;border:1px solid var(--theme-line,#cfdbec);border-radius:5px;font:inherit;color:inherit;background:var(--theme-surface,#fff)}
@media(max-width:650px){.btr-toolbar,.btr-footer{align-items:stretch;flex-direction:column}.btr-toolbar>div{flex-wrap:wrap}.btr-header{padding:16px}.btr-body{padding:12px}.btr-footer{padding:12px}.btr-footer>div{justify-content:flex-end}}
</style>
