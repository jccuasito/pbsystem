<script setup lang="ts">
import { requestErrorMessage } from '~~/shared/utils/requestError'

import { automaticDtrAttendanceStatus } from '~~/shared/utils/dtrAttendanceStatus'
import { attendanceStatuses } from '~~/shared/utils/attendanceStatuses'
import { attendanceControlledFields, attendanceFieldList, attendanceOverrideMap, permittedAttendanceOverrides, previewAttendanceFieldEdit, attendanceTimeConflict, reconcileAttendanceAllocations, type AttendanceControlledField } from '~~/shared/utils/attendanceFieldControls'
import SystemAlert from '../../components/alertmessage/SystemAlert.vue'
import DtrImportResultModal from './DtrImportResultModal.vue'
import SpecialHolidayChoices, { type SpecialHolidayChoice } from './SpecialHolidayChoices.vue'
import type { DtrImportReviewRow } from '~~/shared/utils/dtrImportReview'
import { alertMessages, DTR_EMPLOYEE_ALREADY_ADDED, type AlertMessage } from '../../components/alertmessage/messages'
type Dtr={BatchID:number,AgencyID?:number,AgencyName:string,ClientName:string,SiteName:string,PeriodStart:string,PeriodEnd:string,Status?:string}
type Row={EmployeeID:number,EmployeeNumber:string|null,EmployeeName:string,DeploymentType:'Regular'|'Reliever',IsPermanentSite?:number|boolean,DefaultShiftCodeID?:number|null,Days:number,PositionName?:string,[key:string]:any}
type Shift={ShiftCodeID:number,ShiftCode:string,ShiftName:string,ShiftType:'DS'|'NS'|'MS'|'SS'|'Flexible',TimeIn:string,TimeOut:string,RegularHours:number,RegularOTCap:number,WorkdayCount?:number,NDEnabled?:number|boolean,NDStartTime?:string|null,NDEndTime?:string|null}
type SitePolicy={AttendanceEditableFields?:string[],DayShiftNDEnabled:number|boolean,AutoBreakEnabled:number|boolean,DefaultBreakMinutes:number,RelieverPositionOverrideEnabled:number|boolean,AutoWDOEnabled:number|boolean,SundayWDOOTEnabled:number|boolean}
type SpecialHolidayOption=SpecialHolidayChoice
const props=defineProps<{dtr:Dtr}>()
const emit=defineEmits<{close:[],changed:[]}>()
const hourFields=[['RegularHours','Regular hours'],['OTHours','Regular OT'],['OTExtHours','OT extension'],['NightDiffHours','Night differential'],['RestDayHours','Rest day hours'],['RestDayOTHours','Rest day OT'],['LegalHolidayHours','Legal holiday hours'],['LegalHolidayOTHours','Legal holiday OT'],['RestDayLegalHolidayHours','Rest day legal holiday'],['RestDayLegalHolidayOTHours','Rest day legal holiday OT'],['SpecialHolidayHours','Special holiday hours'],['SpecialHolidayOTHours','Special holiday OT'],['RestDaySpecialHolidayHours','Rest day special holiday'],['RestDaySpecialHolidayOTHours','Rest day special holiday OT'],['BreakHours','Break hours']] as const
const noWorkAttendanceStatuses=new Set(['Absent','Rest Day','On-Leave','Vacation Leave','Reliever','Sick Leave','Suspended'])
const calculatedHolidayHourFields=new Set(['LegalHolidayHours','LegalHolidayOTHours','RestDayLegalHolidayHours','RestDayLegalHolidayOTHours','SpecialHolidayHours','SpecialHolidayOTHours','RestDaySpecialHolidayHours','RestDaySpecialHolidayOTHours'])
function normalizeAttendanceStatus(value:unknown){const status=String(value??'').trim();return (attendanceStatuses as readonly string[]).includes(status)?status:'Present'}
// Summary columns follow the company DTR labels. Each maps directly to an attendance table column.
const summaryFields=[
  ['RegularHours','Regular hours'],
  ['OTHours','Regular OT'],
  ['OTExtHours','OT ext'],
  ['NightDiffHours','Night diff'],
  ['WDODays','WDO'],
  ['RestDayOTHours','WDO OT'],
  ['LateHours','Late'],
  ['UndertimeHours','Undertime'],
  ['LegalHolidayHours','LH'],
  ['LegalHolidayOTHours','LHOT'],
  ['RestDayLegalHolidayHours','WDO LH'],
  ['RestDayLegalHolidayOTHours','WDO LHOT'],
  ['SpecialHolidayHours','SH'],
  ['SpecialHolidayOTHours','SHOT'],
  ['RestDaySpecialHolidayHours','WDO SH'],
  ['RestDaySpecialHolidayOTHours','WDO SHOT'],
  ['BreakHours','Break']
] as const
const pinnedSummaryWidths:Record<string,number>={UndertimeHours:65,LateHours:50,RestDayOTHours:55,NightDiffHours:55,OTExtHours:55,OTHours:65,RegularHours:70}
const pinnedSummaryKeys=new Set(['RegularHours','OTHours','OTExtHours','NightDiffHours','RestDayOTHours','LateHours','UndertimeHours'])
const defaultSitePolicy=():SitePolicy=>({AttendanceEditableFields:[],DayShiftNDEnabled:0,AutoBreakEnabled:0,DefaultBreakMinutes:0,RelieverPositionOverrideEnabled:0,AutoWDOEnabled:1,SundayWDOOTEnabled:0})
const rows=ref<Row[]>([]),attendanceRows=ref<any[]>([]),relieverElsewhereRows=ref<any[]>([]),holidays=ref<any[]>([]),shifts=ref<Shift[]>([]),workPositions=ref<any[]>([]),sitePolicy=ref<SitePolicy>(defaultSitePolicy()),siteSpecialHolidays=ref<SpecialHolidayOption[]>([]),search=ref(''),applied=ref(''),picker=ref(false),detailsOpen=ref(false),detailsError=ref(''),batchStatus=ref(props.dtr.Status||'Draft'),policyOpen=ref(false),policySaving=ref(false),employeeSearch=ref(''),employees=ref<any[]>([]),pickerFixed=ref<Record<number,boolean>>({}),saving=ref(false),typeSaving=ref<number|null>(null),error=ref(''),notice=ref('')
const loading=ref(false),loaded=ref(false),loadError=ref('')
let loadVersion=0,loadController:AbortController|undefined,disposed=false
onBeforeUnmount(()=>{disposed=true;loadVersion++;loadController?.abort()})
const policyTab=ref<'policy'|'fields'>('policy'),editableFieldDraft=ref<string[]>([])
const fieldControlGroups=[...new Set(attendanceControlledFields.map(field=>field.group))]
function toggleAttendanceField(key:string){if(!editableRoster.value||policySaving.value)return;editableFieldDraft.value=editableFieldDraft.value.includes(key)?editableFieldDraft.value.filter(field=>field!==key):[...editableFieldDraft.value,key]}
const dayTimeConflict=ref('')
const editableAttendanceFields=computed(()=>new Set(attendanceFieldList(sitePolicy.value.AttendanceEditableFields)))
function canEditAttendanceField(key:string){return editableRoster.value&&editableAttendanceFields.value.has(key as AttendanceControlledField)&&!noWorkAttendanceStatuses.has(normalizeAttendanceStatus(dayForm.value?.AttendanceStatus))}
function hasManualField(key:string){return Object.prototype.hasOwnProperty.call(attendanceOverrideMap(dayForm.value?.ManualFieldOverrides),key)}
function dayHourRecord(){const form=dayForm.value;return form?{...form,LateHours:Number(form.LateMinutes||0)/60,UndertimeHours:Number(form.UndertimeMinutes||0)/60}:null}
function applyDayManualValues(){
  const form=dayForm.value;if(!form)return
  const manual=permittedAttendanceOverrides(form.ManualFieldOverrides,sitePolicy.value.AttendanceEditableFields)
  form.ManualFieldOverrides=manual
  const next=reconcileAttendanceAllocations(dayHourRecord(),manual,sitePolicy.value)
  for(const field of attendanceControlledFields)if(field.key!=='LateHours'&&field.key!=='UndertimeHours')form[field.key]=Number(next[field.key]||0)
  form.LateMinutes=Math.round(Number(next.LateHours||0)*60);form.UndertimeMinutes=Math.round(Number(next.UndertimeHours||0)*60)
}
function checkDayTimeConflict(){const form=dayHourRecord();if(!form)return;const shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form.ShiftCodeID));dayTimeConflict.value=attendanceTimeConflict(form,form.ManualFieldOverrides,shift,sitePolicy.value)}
function editControlledField(key:AttendanceControlledField){
  const form=dayForm.value;if(!form||!canEditAttendanceField(key))return
  const value=key==='LateHours'?Number(form.LateMinutes)/60:key==='UndertimeHours'?Number(form.UndertimeMinutes)/60:Number(form[key])
  const raw=key==='LateHours'?form.LateMinutes:key==='UndertimeHours'?form.UndertimeMinutes:form[key]
  if(raw===''||raw===null||!Number.isFinite(value)||value<0||value>24){dayTimeConflict.value='Enter a valid nonnegative value, up to 24 hours.';return}
  const grossBefore=(key==='LateHours'||key==='UndertimeHours')?Object.fromEntries(['RegularHours','OTHours','OTExtHours','BreakHours'].map(field=>[field,Number(form[field]||0)])):null
  form.ManualFieldOverrides={...attendanceOverrideMap(form.ManualFieldOverrides),[key]:value}
  const shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form.ShiftCodeID))
  const preview=previewAttendanceFieldEdit({...dayHourRecord(),[key]:value},key,shift,sitePolicy.value)
  dayTimeConflict.value=preview.conflict
  if(preview.conflict)return
  if(preview.timeIn)form.TimeIn=preview.timeIn
  form.TimeOut=preview.timeOut
  recalculateHoursFromTimes()
  // A minute deduction must not silently reset an editable gross allocation.
  if(grossBefore){
    const manual={...attendanceOverrideMap(form.ManualFieldOverrides)}
    for(const [field,amount] of Object.entries(grossBefore))if(canEditAttendanceField(field)&&Number(form[field])!==amount)manual[field as AttendanceControlledField]=amount
    form.ManualFieldOverrides=manual;applyDayManualValues();syncHolidayHours();checkDayTimeConflict()
  }
}
function resetControlledField(key:AttendanceControlledField){
  const form=dayForm.value;if(!form)return
  const next={...attendanceOverrideMap(form.ManualFieldOverrides)};delete next[key];form.ManualFieldOverrides=next
  recalculateHoursFromTimes();checkDayTimeConflict()
}
async function saveFieldControls(){
  if(policySaving.value)return;policySaving.value=true;error.value=''
  try{const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/site-policy',{method:'PUT',body:{FieldControlsOnly:true,AttendanceEditableFields:editableFieldDraft.value}});sitePolicy.value={...defaultSitePolicy(),...(result.policy||{})};policyOpen.value=false;await load();emit('changed')}
  catch(e:any){error.value=requestErrorMessage(e, 'Unable to save attendance field controls.')}finally{policySaving.value=false}
}
const dayOpen=ref(false),dayForm=ref<any>(null),selectedRow=ref<Row|null>(null),dayShiftSearch=ref(''),dayShiftSuggestionsOpen=ref(false),shiftCreateOpen=ref(false),shiftCreateSaving=ref(false),shiftCreateForm=ref<any>({}),batchOpen=ref(false),batchEmployee=ref<Row|null>(null),batchShift=ref(''),batchShiftSearch=ref(''),batchSuggestionsOpen=ref(false),batchResetting=ref(false),removeOpen=ref(false),removingEmployee=ref<number|null>(null),relieverOpen=ref(false),relieverSettingsOpen=ref(false),relieverEmployee=ref<Row|null>(null),relieverSaving=ref(false),relieverForm=ref<any>({WorkAgencyPositionID:'',StartDate:'',EndDate:''})
const relieverSettingDraft=ref<number|boolean>(0)
const importOpen=ref(false),importing=ref(false),exporting=ref(false),importDragging=ref(false),importFileName=ref(''),importSheetName=ref(''),importRows=ref<any[]>([]),importResult=ref<any>(null),importReportOpen=ref(false)
const importTrigger=ref<HTMLButtonElement|null>(null)
const dayDialog=ref<HTMLDialogElement|null>(null),shiftDialog=ref<HTMLDialogElement|null>(null)
const importReviewRow=ref<DtrImportReviewRow|null>(null)
const dayDialogTitle=useId(),shiftDialogTitle=useId(),importDialogTitle=useId()
watch([dayOpen,dayDialog],([open,element])=>{
  if(!element)return
  if(open&&!element.open)element.showModal()
  if(!open&&element.open)element.close()
},{flush:'post'})
watch([shiftCreateOpen,shiftDialog],([open,element])=>{
  if(!element)return
  if(open&&!element.open)element.showModal()
  if(!open&&element.open)element.close()
},{flush:'post'})
function closeDay(){if(saving.value||shiftCreateOpen.value)return;dayOpen.value=false}
function closeShiftCreate(){if(!shiftCreateSaving.value)shiftCreateOpen.value=false}
function sourcePunch(value:string|null){return value?value.replace('T',' ').slice(0,16):'Not recorded'}

const visibleRows=computed(()=>{const q=applied.value.toLowerCase();return !q?rows.value:rows.value.filter(r=>(String(r.EmployeeID)+' '+(r.EmployeeNumber||'')+' '+r.EmployeeName).toLowerCase().includes(q))})
const editableRoster=computed(()=>!loading.value&&!loadError.value&&!String(batchStatus.value).startsWith('Computed')&&!['Locked','Approved'].includes(String(batchStatus.value)))
const attendanceMap=computed(()=>new Map(attendanceRows.value.map(item=>[String(item.EmployeeID)+':'+dateOnly(item.AttendanceDate),item])))
const relieverElsewhereMap=computed(()=>{const map=new Map<string,any[]>();for(const item of relieverElsewhereRows.value){const key=String(item.EmployeeID)+':'+dateOnly(item.AttendanceDate);map.set(key,[...(map.get(key)||[]),item])}return map})
const holidayMap=computed(()=>new Map(holidays.value.map(item=>[dateOnly(item.AttendanceDate),item])))
const previewAttendance=computed(()=>{const form=dayOpen.value&&dayForm.value&&selectedRow.value?dayForm.value:null;if(!form)return null;return {...form,LateHours:Number(form.LateMinutes||0)/60,UndertimeHours:Number(form.UndertimeMinutes||0)/60,EmployeeID:selectedRow.value!.EmployeeID,AttendanceDate:dateOnly(form.AttendanceDate)}})
const effectiveAttendanceRows=computed(()=>{const preview=previewAttendance.value;if(!preview)return attendanceRows.value;const key=String(preview.EmployeeID)+':'+preview.AttendanceDate,existingIndex=attendanceRows.value.findIndex(item=>String(item.EmployeeID)+':'+dateOnly(item.AttendanceDate)===key);if(existingIndex<0)return [...attendanceRows.value,preview];const next=[...attendanceRows.value];next[existingIndex]={...next[existingIndex],...preview};return next})
const totals=computed(()=>Object.fromEntries(summaryFields.map(([key])=>[key,key==='WDODays'?rows.value.reduce((sum,row)=>sum+wdoDays(row),0):effectiveAttendanceRows.value.reduce((sum,row)=>sum+Number(row[key]||0),0)])))
const visibleBatchShifts=computed(()=>{const query=batchShiftSearch.value.trim().toLowerCase();return !query?shifts.value:shifts.value.filter(shift=>(shift.ShiftCode+' '+shift.ShiftName+' '+shift.ShiftType).toLowerCase().includes(query))})
const selectedBatchShift=computed(()=>shifts.value.find(shift=>String(shift.ShiftCodeID)===String(batchShift.value))||null)
const batchNoShiftSelected=computed(()=>batchShift.value==='manual')
const visibleDayShifts=computed(()=>{const query=dayShiftSearch.value.trim().toLowerCase();return !query?shifts.value:shifts.value.filter(shift=>(shift.ShiftCode+' '+shift.ShiftName+' '+shift.ShiftType).toLowerCase().includes(query))})
const canCreateDayShift=computed(()=>Boolean(dayShiftSearch.value.trim())&&!visibleDayShifts.value.length)
const relieverDateOptions=computed(()=>{const row=relieverEmployee.value;return row?dates().map(date=>{const record=entry(row,date);return {date,worked:isWorkedDay(record),workPositionId:record?.WorkAgencyPositionID?String(record.WorkAgencyPositionID):'',workPositionName:record?.WorkPositionName||''}}):[]})
function dateOnly(value:unknown){const match=String(value||'').match(/\d{4}-\d{2}-\d{2}/);return match?.[0]||''}
function dayOfMonth(value:string){return Number(dateOnly(value).slice(-2))}
function sameEmployee(left:unknown,right:unknown){return String(left)===String(right)}
function dayLabel(value:string){return new Date(dateOnly(value)+'T00:00:00').toLocaleDateString('en-PH',{month:'short',day:'numeric',year:'numeric'})}
function previewDateTime(value:unknown){
  const parts=String(value||'').replace('T',' ').match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/)
  if(!parts)return 'Not set'
  // Format the recorded wall-clock value without a browser timezone conversion.
  const timestamp=new Date(parts[1]+'T'+parts[2]+':00Z')
  if(Number.isNaN(timestamp.getTime()))return 'Not set'
  const date=timestamp.toLocaleDateString('en-US',{month:'long',day:'numeric',year:'numeric',timeZone:'UTC'})
  const time=timestamp.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',hour12:true,timeZone:'UTC'})
  return date+' \u00b7 '+time
}

const cutoffDates=computed(()=>{const result:string[]=[];for(let d=new Date(dateOnly(props.dtr.PeriodStart)+'T00:00:00');d<=new Date(dateOnly(props.dtr.PeriodEnd)+'T00:00:00');d.setDate(d.getDate()+1))result.push(d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'));return result})
function dates(){return cutoffDates.value}
const cutoffDayCount=computed(()=>dates().length)
function entry(row:Row,date:string){return attendanceMap.value.get(String(row.EmployeeID)+':'+date)}
function elsewhere(row:Row,date:string){return relieverElsewhereMap.value.get(String(row.EmployeeID)+':'+date)||[]}
function elsewhereLabel(row:Row,date:string){return elsewhere(row,date).map(item=>{const type=String(item.ShiftType||'').toUpperCase(),shift=type==='DS'?'Day shift':type==='NS'?'Night shift':type==='MS'?'Mid shift':type==='SS'?'Straight shift':item.ShiftCode||'Shift';return `Reliever at ${item.SiteName} (${shift}${item.ShiftCode?' / '+item.ShiftCode:''}): ${String(item.TimeIn||'time unavailable').slice(0,16)} to ${String(item.TimeOut||'time unavailable').slice(0,16)}`}).join('; ')}
function dateWithinDeployment(row:Row,date:string){const within=(startValue:any,endValue:any)=>{const start=dateOnly(startValue),end=dateOnly(endValue);return (!start||date>=start)&&(!end||date<=end)};return Array.isArray(row.DeploymentRanges)&&row.DeploymentRanges.length?row.DeploymentRanges.some((range:any)=>within(range.StartDate,range.EndDate)):within(row.DeploymentStartDate,row.DeploymentEndDate)}
function displayedEntry(row:Row,date:string){const preview=previewAttendance.value;if(preview&&sameEmployee(preview.EmployeeID,row.EmployeeID)&&preview.AttendanceDate===date)return preview;return entry(row,date)||(elsewhere(row,date).length?{AttendanceStatus:'Reliever',IsElsewhere:true}:null)}
function holidayAt(date:string){return holidayMap.value.get(date)}
function holidayTag(holiday:any){return holiday?.HolidayType==='Legal'?'LH':holiday?.HolidayType==='Special'?'SH':''}
function syncHolidayHours(form:any=dayForm.value){
  if(!form)return
  const holiday=holidayAt(dateOnly(form.AttendanceDate)),status=normalizeAttendanceStatus(form.AttendanceStatus)
  const paidUnworkedLegal=holiday?.HolidayType==='Legal'&&noWorkAttendanceStatuses.has(status)&&Number(form.LegalHolidayHours||0)>0
  for(const field of calculatedHolidayHourFields)form[field]=0
  if(paidUnworkedLegal){form.LegalHolidayHours=8;return}
  if(!holiday||noWorkAttendanceStatuses.has(status)){Object.assign(form,permittedAttendanceOverrides(form.ManualFieldOverrides,sitePolicy.value.AttendanceEditableFields));return}
  const regularHours=Math.min(8,Math.max(0,Number(form.RegularHours)||0))
  const regularOT=Math.min(4,Math.max(0,Number(form.OTHours)||0))
  const sundayWdoOtApplies=Number(sitePolicy.value.SundayWDOOTEnabled)===1&&new Date(dateOnly(form.AttendanceDate)+'T00:00:00Z').getUTCDay()===0
  if(holiday.HolidayType==='Legal'){
    form.LegalHolidayHours=regularHours
    form.LegalHolidayOTHours=regularOT
  }else if(holiday.HolidayType==='Special'){
    const hoursColumn=sundayWdoOtApplies?'RestDaySpecialHolidayHours':'SpecialHolidayHours'
    const overtimeColumn=sundayWdoOtApplies?'RestDaySpecialHolidayOTHours':'SpecialHolidayOTHours'
    form[hoursColumn]=regularHours
    form[overtimeColumn]=regularOT
  }
  Object.assign(form,permittedAttendanceOverrides(form.ManualFieldOverrides,sitePolicy.value.AttendanceEditableFields))
}
function formatNumber(value:any){return Number(value||0).toFixed(2)}
function summaryStickyStyle(key:string){if(!pinnedSummaryKeys.has(key))return {};let right=150;for(const [field,width] of Object.entries(pinnedSummaryWidths)){if(field===key)break;right+=width}return {right:right+'px',minWidth:pinnedSummaryWidths[key]+'px',width:pinnedSummaryWidths[key]+'px'}}
function isWorkedDay(record:any){if(!record||noWorkAttendanceStatuses.has(normalizeAttendanceStatus(record.AttendanceStatus)))return false;const hasPaidTime=hourFields.filter(([key])=>!['LateHours','UndertimeHours','BreakHours'].includes(key)).some(([key])=>Number(record[key]||0)>0);return hasPaidTime||Boolean(record.TimeIn||record.TimeOut)}
const employeeSummary=computed(()=>{const grouped=new Map<number,Record<string,number>>();for(const item of effectiveAttendanceRows.value){const id=Number(item.EmployeeID);let summary=grouped.get(id);if(!summary){summary={Days:0,WDODays:0};grouped.set(id,summary)}if(isWorkedDay(item)){summary.Days+=Math.max(1,Number(item.WorkdayCount||1));if(Number(item.IsWDO||0)===1)summary.WDODays++}for(const [key]of summaryFields)if(key!=='WDODays')summary[key]=(summary[key]||0)+Number(item[key]||0)}return grouped})
function totalDays(row:Row){return employeeSummary.value.get(Number(row.EmployeeID))?.Days||0}
// WDO is saved per attendance day by the backend, so the matrix always shows
// the same payroll marker that downstream payroll and billing will consume.
function wdoDays(row:Row){return employeeSummary.value.get(Number(row.EmployeeID))?.WDODays||0}
function summaryValue(row:Row,key:string){return employeeSummary.value.get(Number(row.EmployeeID))?.[key]||0}
function formatSummary(value:any,key:string){return key==='WDODays'?String(Math.round(Number(value||0))):formatNumber(value)}
const savedEmployeeAttendance=computed(()=>{const grouped=new Map<number,any[]>();for(const item of attendanceRows.value){const id=Number(item.EmployeeID);let group=grouped.get(id);if(!group){group=[];grouped.set(id,group)}group.push(item)}return grouped})
function shiftTag(row:Row){const labels:{[key:string]:string}={Day:'DS',Night:'NS',Split:'SS',DS:'DS',NS:'NS',MS:'MS',SS:'SS',Flexible:'FX'};const tags=[...new Set((savedEmployeeAttendance.value.get(Number(row.EmployeeID))||[]).map(item=>Number(item.IsStraightDuty)===1?'SS':(item.ShiftType?(labels[item.ShiftType]||item.ShiftType):'')).filter(Boolean))];return tags.length?tags.join('/'):'-'}
function shiftTagLines(row:Row){const tags=shiftTag(row).split('/');const lines:string[]=[];for(let index=0;index<tags.length;index+=2)lines.push(tags.slice(index,index+2).join('/'));return lines}
function dayCellClass(row:Row,record:any){if(isPaidUnworkedLh(record))return '';if(!record||normalizeAttendanceStatus(record.AttendanceStatus)==='Rest Day')return '';if(Number(record.IsStraightDuty)===1)return 'shift-ss';if(row.DefaultShiftCodeID&&String(record.ShiftCodeID)===String(row.DefaultShiftCodeID))return '';const shiftType=String(record.ShiftType||'').toUpperCase();return shiftType==='DS'?'shift-ds':shiftType==='NS'?'shift-ns':shiftType==='SS'?'shift-ss':''}
function isPaidUnworkedLh(record:any){return !!record&&noWorkAttendanceStatuses.has(normalizeAttendanceStatus(record.AttendanceStatus))&&Number(record.LegalHolidayHours||0)>0}
function cellText(record:any){if(!record)return '-';if(isPaidUnworkedLh(record))return '';const status=normalizeAttendanceStatus(record.AttendanceStatus),labels:Record<string,string>={Absent:'A','On-Leave':'OL','Vacation Leave':'VL','Rest Day':'RD',Reliever:'REL','Sick Leave':'SL',Suspended:'SUS'};if(noWorkAttendanceStatuses.has(status))return labels[status]||status;const regular=Number(record.RegularHours||0),rest=Number(record.RestDayHours||0),holiday=Number(record.LegalHolidayHours||0)+Number(record.SpecialHolidayHours||0);if(status==='Holiday'&&!regular&&!rest&&!holiday)return 'H';return regular||rest||holiday?formatNumber(regular||rest||holiday):''}
function cellSub(record:any){if(!record)return '';if(isPaidUnworkedLh(record))return '';const status=normalizeAttendanceStatus(record.AttendanceStatus);if(noWorkAttendanceStatuses.has(status))return '';const ot=Number(record.OTHours||0)+Number(record.OTExtHours||0);return ot?formatNumber(ot):(status!=='Present'?status:'')}
function blankDay(row:Row,date:string){const item:any={EmployeeID:row.EmployeeID,AttendanceDate:date,ShiftCodeID:'',WorkAgencyPositionID:'',WorkPositionApplyThrough:'',AttendanceStatus:'Present',AttendanceType:row.DeploymentType||'Regular',TimeIn:'',TimeOut:'',Remarks:'',LateHours:0,UndertimeHours:0,LateMinutes:0,UndertimeMinutes:0};hourFields.forEach(([key])=>item[key]=0);return item}
function autoBreakHours(){return Number(sitePolicy.value.AutoBreakEnabled)===1?Math.round(Math.max(0,Number(sitePolicy.value.DefaultBreakMinutes||0))/60*100)/100:0}
function applyPolicyBreak(form:any){const breakHours=autoBreakHours();form.BreakHours=breakHours;if(!breakHours)return;let remaining=breakHours;for(const key of ['OTHours','RegularHours','OTExtHours']){const deduction=Math.min(Math.max(0,Number(form[key]||0)),remaining);form[key]=Math.round((Number(form[key]||0)-deduction)*100)/100;remaining=Math.round((remaining-deduction)*100)/100;if(!remaining)break}}
function nightDiffHours(timeIn:any,timeOut:any,shift:Shift){const dayShift=['DS','DAY'].includes(String(shift.ShiftType).toUpperCase()),enabled=dayShift?Number(sitePolicy.value.DayShiftNDEnabled)===1:Boolean(shift.NDEnabled),startTime=dayShift?'22:00':shift.NDStartTime,endTime=dayShift?'06:00':shift.NDEndTime;if(!enabled||!startTime||!endTime||!timeIn||!timeOut)return 0;const workStart=new Date(String(timeIn).replace(' ','T')),workEnd=new Date(String(timeOut).replace(' ','T'));if(Number.isNaN(workStart.getTime())||Number.isNaN(workEnd.getTime())||workEnd<=workStart)return 0;const startClock=String(startTime).slice(0,5),endClock=String(endTime).slice(0,5),cursor=new Date(workStart);cursor.setHours(0,0,0,0);cursor.setDate(cursor.getDate()-1);let milliseconds=0;while(cursor<=workEnd){const dateValue=cursor.getFullYear()+'-'+String(cursor.getMonth()+1).padStart(2,'0')+'-'+String(cursor.getDate()).padStart(2,'0'),windowStart=new Date(dateValue+'T'+startClock),windowEnd=new Date(dateValue+'T'+endClock);if(endClock<=startClock)windowEnd.setDate(windowEnd.getDate()+1);const from=Math.max(workStart.getTime(),windowStart.getTime()),to=Math.min(workEnd.getTime(),windowEnd.getTime());if(to>from)milliseconds+=to-from;cursor.setDate(cursor.getDate()+1)}return Math.round(milliseconds/3600000*100)/100}
function toInputDateTime(value:any){return value?String(value).replace('T',' ').slice(0,16):''}
async function load(){const version=++loadVersion;loadController?.abort();const controller=new AbortController();loadController=controller;loading.value=true;loadError.value='';try{const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/records',{query:{includeDuties:'0'},signal:controller.signal,timeout:30000});if(disposed||version!==loadVersion)return false;if(!Array.isArray(result.records)||!Array.isArray(result.attendanceRows))throw new Error('The server returned an incomplete DTR. Please reload.');batchStatus.value=result.batch?.Status||props.dtr.Status||'Draft';sitePolicy.value={...defaultSitePolicy(),...(result.policy||{})};rows.value=(result.records||[]).map((item:any)=>({...item,EmployeeID:Number(item.EmployeeID)}));attendanceRows.value=(result.attendanceRows||[]).map((item:any)=>({...item,EmployeeID:Number(item.EmployeeID),AttendanceDate:dateOnly(item.AttendanceDate),AttendanceStatus:normalizeAttendanceStatus(item.AttendanceStatus),ShiftCodeID:item.ShiftCodeID?String(item.ShiftCodeID):'',WorkAgencyPositionID:item.WorkAgencyPositionID?String(item.WorkAgencyPositionID):''}));relieverElsewhereRows.value=result.relieverElsewhereRows||[];holidays.value=result.holidays||[];shifts.value=result.shifts||[];workPositions.value=result.workPositions||[];if(!shifts.value.length){const fallback=await $fetch<any>('/api/organization/shift-code');const agencyId=Number(result.batch?.AgencyID||props.dtr.AgencyID||0);shifts.value=(fallback.items||[]).filter((shift:any)=>shift.Status==='Active'&&Number(shift.AgencyID)===agencyId)}if(!shifts.value.length)error.value='No active shift code is available for this DTR agency. Add or activate one under Shift Codes.';loaded.value=true;return true}catch(e:any){if(disposed||version!==loadVersion)return false;loadError.value=requestErrorMessage(e, 'Unable to load DTR attendance.');return false}finally{if(version===loadVersion)loading.value=false}}
async function findEmployees(){try{const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/employees',{query:employeeSearch.value?{search:employeeSearch.value}:undefined});employees.value=result.employees||[]}catch(e:any){error.value=requestErrorMessage(e, 'Unable to load employees.')}}
const employeeAlert=ref<AlertMessage|null>(null)
function employeeAlreadyAdded(employee:any){return Number(employee.IsAdded)===1||rows.value.some(row=>sameEmployee(row.EmployeeID,employee.EmployeeID))}
function openEmployeePicker(){pickerFixed.value={};picker.value=true;findEmployees()}
function isPickerFixed(employee:any){const enrolled=rows.value.find(row=>sameEmployee(row.EmployeeID,employee.EmployeeID));if(enrolled)return Number(enrolled.IsPermanentSite)===1;if(Number(employee.IsAdded)===1)return Number(employee.IsPermanentSite)===1;const id=Number(employee.EmployeeID);return Object.prototype.hasOwnProperty.call(pickerFixed.value,id)?pickerFixed.value[id]:Number(employee.IsPermanentSite)===1}
function setPickerFixed(employee:any,event:Event){if(employeeAlreadyAdded(employee))return;pickerFixed.value={...pickerFixed.value,[Number(employee.EmployeeID)]:(event.target as HTMLInputElement).checked}}
async function addEmployee(employee:any){
  if(saving.value)return
  error.value=''
  if(employeeAlreadyAdded(employee)){employeeAlert.value=alertMessages.dtrEmployeeAlreadyAdded(employee.EmployeeName);return}
  saving.value=true
  try{
    const fixed=isPickerFixed(employee)
    await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/employees',{method:'POST',body:{EmployeeID:employee.EmployeeID,DeploymentType:fixed?'Regular':'Reliever',IsPermanentSite:fixed}})
    employee.IsAdded=1
    employee.IsPermanentSite=fixed?1:0
    picker.value=false
    await load();emit('changed')
    employeeAlert.value=alertMessages.dtrEmployeeAdded(employee.EmployeeName)
  }catch(e:any){
    if(e?.data?.data?.code===DTR_EMPLOYEE_ALREADY_ADDED){
      employee.IsAdded=1
      employeeAlert.value=alertMessages.dtrEmployeeAlreadyAdded(employee.EmployeeName)
      await load();emit('changed')
    }else{
      employeeAlert.value=alertMessages.dtrEmployeeAddFailed(e?.data?.statusMessage)
    }
  }finally{saving.value=false}
}
async function removeDtrEmployee(row:Row){if(removingEmployee.value!==null||!confirm('Remove '+row.EmployeeName+' from this DTR? Their worked attendance for this cutoff will be deleted. Saved HR leave/suspension statuses and other cutoffs are kept. Their fixed deployment will not change.'))return;removingEmployee.value=row.EmployeeID;error.value='';try{await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/employees',{method:'DELETE',body:{EmployeeID:row.EmployeeID}});await load();if(!rows.value.length)removeOpen.value=false;emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to remove employee from this DTR.')}finally{removingEmployee.value=null}}
async function updateType(row:Row,event:Event){const deploymentType=(event.target as HTMLSelectElement).value==='Reliever'?'Reliever':'Regular';typeSaving.value=row.EmployeeID;error.value='';try{await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/employees',{method:'PUT',body:{EmployeeID:row.EmployeeID,DeploymentType:deploymentType,IsPermanentSite:deploymentType==='Regular'}});await load();emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to update attendance type.');await load()}finally{typeSaving.value=null}}
async function updatePermanentSite(row:Row,event:Event){
  const input=event.target as HTMLInputElement,fixed=input.checked,previousType=row.DeploymentType,previousPermanent=row.IsPermanentSite
  if(typeSaving.value!==null||!editableRoster.value){input.checked=Number(previousPermanent)===1;return}
  typeSaving.value=row.EmployeeID;detailsError.value=''
  row.DeploymentType=fixed?'Regular':'Reliever';row.IsPermanentSite=fixed?1:0
  try{
    await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/employees',{method:'PUT',body:{EmployeeID:row.EmployeeID,DeploymentType:row.DeploymentType,IsPermanentSite:fixed}})
    await load();emit('changed')
  }catch(e:any){
    row.DeploymentType=previousType;row.IsPermanentSite=previousPermanent;input.checked=Number(previousPermanent)===1
    detailsError.value=requestErrorMessage(e, 'Unable to update employee site assignment.')
    await load()
  }finally{typeSaving.value=null}
}
async function openSitePolicy(){error.value='';try{await load();const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/site-policy');sitePolicy.value={...defaultSitePolicy(),...(result.policy||{})};siteSpecialHolidays.value=(result.specialHolidays||[]).map((holiday:any)=>({...holiday,HolidayID:Number(holiday.HolidayID),Enabled:Number(holiday.Enabled)===1}));editableFieldDraft.value=attendanceFieldList(sitePolicy.value.AttendanceEditableFields);policyTab.value='policy';policyOpen.value=true}catch(e:any){error.value=requestErrorMessage(e, 'Unable to load the site policy.')}}
async function saveSitePolicy(){if(policySaving.value)return;policySaving.value=true;error.value='';try{const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/site-policy',{method:'PUT',body:{DayShiftNDEnabled:Number(sitePolicy.value.DayShiftNDEnabled)===1,AutoBreakEnabled:Number(sitePolicy.value.AutoBreakEnabled)===1,DefaultBreakMinutes:Number(sitePolicy.value.DefaultBreakMinutes||0),RelieverPositionOverrideEnabled:Number(sitePolicy.value.RelieverPositionOverrideEnabled)===1,AutoWDOEnabled:Number(sitePolicy.value.AutoWDOEnabled)===1,SundayWDOOTEnabled:Number(sitePolicy.value.SundayWDOOTEnabled)===1,SpecialHolidayIDs:siteSpecialHolidays.value.filter(holiday=>Number(holiday.Enabled)===1).map(holiday=>holiday.HolidayID)}});sitePolicy.value={...defaultSitePolicy(),...(result.policy||{})};siteSpecialHolidays.value=(result.specialHolidays||[]).map((holiday:any)=>({...holiday,HolidayID:Number(holiday.HolidayID),Enabled:Number(holiday.Enabled)===1}));policyOpen.value=false;await load();emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to save the site policy.')}finally{policySaving.value=false}}
async function openRelieverSettings(){error.value='';try{const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/site-policy');sitePolicy.value={...defaultSitePolicy(),...(result.policy||{})};relieverSettingDraft.value=sitePolicy.value.RelieverPositionOverrideEnabled;relieverSettingsOpen.value=true}catch(e:any){error.value=requestErrorMessage(e, 'Unable to load reliever settings.')}}
async function saveRelieverSettings(){if(policySaving.value)return;policySaving.value=true;error.value='';try{const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/site-policy',{method:'PUT',body:{DayShiftNDEnabled:Number(sitePolicy.value.DayShiftNDEnabled)===1,AutoBreakEnabled:Number(sitePolicy.value.AutoBreakEnabled)===1,DefaultBreakMinutes:Number(sitePolicy.value.DefaultBreakMinutes||0),RelieverPositionOverrideEnabled:Number(relieverSettingDraft.value)===1,AutoWDOEnabled:Number(sitePolicy.value.AutoWDOEnabled)===1,SundayWDOOTEnabled:Number(sitePolicy.value.SundayWDOOTEnabled)===1}});sitePolicy.value={...defaultSitePolicy(),...(result.policy||{})};relieverSettingsOpen.value=false;await load();emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to save reliever settings.')}finally{policySaving.value=false}}
function openRelieverPosition(row:Row){relieverEmployee.value=row;relieverForm.value={WorkAgencyPositionID:'',AttendanceDates:[]};relieverOpen.value=true;error.value=''}
function onRelieverPositionChange(){const positionId=String(relieverForm.value.WorkAgencyPositionID||'');relieverForm.value.AttendanceDates=positionId?relieverDateOptions.value.filter(item=>item.worked&&item.workPositionId===positionId).map(item=>item.date):[]}
async function saveRelieverPosition(){const row=relieverEmployee.value;if(!row||relieverSaving.value)return;relieverSaving.value=true;error.value='';try{await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/records',{method:'POST',body:{ApplyWorkPosition:true,EmployeeID:row.EmployeeID,WorkAgencyPositionID:relieverForm.value.WorkAgencyPositionID,AttendanceDates:relieverForm.value.AttendanceDates}});relieverOpen.value=false;await load();emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to apply the reliever position.')}finally{relieverSaving.value=false}}
function openBatch(row:Row){batchEmployee.value=row;batchShift.value='';batchShiftSearch.value='';batchSuggestionsOpen.value=false;error.value='';batchOpen.value=true}
function selectBatchShift(shift:Shift){batchShift.value=String(shift.ShiftCodeID);batchShiftSearch.value=shift.ShiftCode+' - '+shift.ShiftName;batchSuggestionsOpen.value=false}
function selectBatchNoShift(){batchShift.value='manual';batchShiftSearch.value='No shift / manual';batchSuggestionsOpen.value=false}
async function applyBatch(){if(batchNoShiftSelected.value){await resetBatch();return}const row=batchEmployee.value,shift=selectedBatchShift.value;if(!row||!shift||saving.value)return;saving.value=true;error.value='';notice.value='';try{const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/records',{method:'POST',body:{ApplyBatch:true,EmployeeID:row.EmployeeID,ShiftCodeID:shift.ShiftCodeID,OnlyEmpty:false},timeout:20000});await load();batchOpen.value=false;const skipped:string[]=result.skippedElsewhereDates||[];if(skipped.length)notice.value=`Saved ${result.changed} day${result.changed===1?'':'s'} for ${row.EmployeeName}. Skipped ${skipped.map(dayLabel).join(', ')} because they overlap another site shift or have an incomplete time range there. The original entries were not changed.`;emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to replace the cutoff attendance. Please try again.')}finally{saving.value=false}}
async function resetBatch(){const row=batchEmployee.value;if(!row||saving.value||batchResetting.value||!confirm('Set No shift / manual for all cutoff days of '+row.EmployeeName+'? This clears ordinary DTR attendance for this cutoff. HR-approved status dates will remain.'))return;saving.value=true;batchResetting.value=true;error.value='';try{await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/records',{method:'POST',body:{ResetBatch:true,EmployeeID:row.EmployeeID},timeout:20000});await load();batchOpen.value=false;emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to set No shift / manual for the cutoff. Please try again.')}finally{batchResetting.value=false;saving.value=false}}
function shiftLabel(shift:Shift){return shift.ShiftCode+' - '+shift.ShiftName+' ('+shift.ShiftType+')'}
function openDay(row:Row,date:string,review:DtrImportReviewRow|null=null){if(!dateWithinDeployment(row,date))return;importReviewRow.value=review;error.value='';dayTimeConflict.value='';selectedRow.value=row;const current=entry(row,date)||{};dayForm.value={...blankDay(row,date),...current,ApplySitePolicy:false,AttendanceDate:date,AttendanceStatus:normalizeAttendanceStatus(current.AttendanceStatus),ShiftCodeID:current.ShiftCodeID?String(current.ShiftCodeID):'',TimeIn:toInputDateTime(current.TimeIn),TimeOut:toInputDateTime(current.TimeOut),LateMinutes:Math.round(Number(current.LateHours||0)*60),UndertimeMinutes:Math.round(Number(current.UndertimeHours||0)*60)};const shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(dayForm.value.ShiftCodeID));dayShiftSearch.value=shift?shift.ShiftCode:'';dayShiftSuggestionsOpen.value=false;dayForm.value.ManualFieldOverrides=permittedAttendanceOverrides(current.ManualFieldOverrides,sitePolicy.value.AttendanceEditableFields);refreshNightDiff();applyDayManualValues();dayOpen.value=true}
function onDayShiftSearch(){if(!dayForm.value)return;dayForm.value.ShiftCodeID='';dayShiftSuggestionsOpen.value=true;refreshNightDiff()}
function selectDayShift(shift:Shift){if(!dayForm.value)return;dayForm.value.ShiftCodeID=String(shift.ShiftCodeID);dayShiftSearch.value=shift.ShiftCode;dayShiftSuggestionsOpen.value=false;applyShift()}
async function selectManualDayShift(){const form=dayForm.value,row=selectedRow.value;if(!form||!row)return;const current=entry(row,form.AttendanceDate);if(!current){dayOpen.value=false;return}if(!confirm('Clear this attendance entry and leave the DTR cell empty?'))return;saving.value=true;error.value='';try{await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/records',{method:'POST',body:{ClearAttendance:true,EmployeeID:row.EmployeeID,AttendanceDate:form.AttendanceDate}});dayOpen.value=false;await load();emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to clear attendance.')}finally{saving.value=false}}
function openShiftCreate(){const code=dayShiftSearch.value.trim().toUpperCase(),type=/^(DS|NS|MS|SS)/.exec(code)?.[1]||'DS';shiftCreateForm.value={AgencyID:String(props.dtr.AgencyID||''),ShiftCode:code,ShiftName:code,ShiftType:type,TimeIn:'08:00',TimeOut:'17:00',RegularHours:'8',RegularOTCap:'4',WorkdayCount:type==='SS'?'2':'1',NDEnabled:'0',NDStartTime:'',NDEndTime:'',Status:'Active'};error.value='';shiftCreateOpen.value=true}
function onCreatedShiftTypeChange(){if(shiftCreateForm.value.ShiftType==='Flexible'){shiftCreateForm.value.TimeIn='';shiftCreateForm.value.TimeOut='';return}if(!shiftCreateForm.value.TimeIn)shiftCreateForm.value.TimeIn='08:00';if(!shiftCreateForm.value.TimeOut)shiftCreateForm.value.TimeOut='17:00'}
async function createDayShift(){if(shiftCreateSaving.value)return;shiftCreateSaving.value=true;error.value='';try{const created=await $fetch<any>('/api/organization/shift-code',{method:'POST',body:shiftCreateForm.value});await load();const shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(created.id));if(!shift)throw new Error('Shift code was created but is not active for this DTR agency.');shiftCreateOpen.value=false;selectDayShift(shift)}catch(e:any){error.value=requestErrorMessage(e, 'Unable to create shift code.')}finally{shiftCreateSaving.value=false}}
function refreshNightDiff(){const form=dayForm.value;if(!form)return;syncHolidayHours(form);// Imported augmentation/straight-duty rows summarize multiple duties and intentionally have no single ShiftCodeID. Keep their saved aggregate ND instead of recalculating it as manual/zero.
if(Number(form.IsStraightDuty)===1&&!form.ShiftCodeID)return;const shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form.ShiftCodeID));form.NightDiffHours=hasManualField('NightDiffHours')?Number(attendanceOverrideMap(form.ManualFieldOverrides).NightDiffHours):shift?nightDiffHours(form.TimeIn,form.TimeOut,shift):0}
function roundedHours(value:number){return Math.round(Math.max(0,value)*100)/100}
// Keep scheduled allocations before late/undertime deductions; actual times drive metrics and ND.
function recalculateAutomaticHoursFromTimes(){const form=dayForm.value,shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form?.ShiftCodeID));if(!form||!shift||noWorkAttendanceStatuses.has(normalizeAttendanceStatus(form.AttendanceStatus)))return refreshNightDiff();const actualIn=new Date(String(form.TimeIn||'').replace(' ','T')),actualOut=new Date(String(form.TimeOut||'').replace(' ','T'));if(Number.isNaN(actualIn.getTime())||Number.isNaN(actualOut.getTime())||actualOut<=actualIn)return refreshNightDiff();const regularLimit=Number(shift.RegularHours||0),otLimit=Number(shift.RegularOTCap||0);if(String(shift.ShiftType)==='Flexible'){const duration=roundedHours((actualOut.getTime()-actualIn.getTime())/3600000),regular=duration>=regularLimit&&regularLimit>0?regularLimit:0,overtime=roundedHours(duration-regular);form.RegularHours=regular;form.OTHours=Math.min(overtime,otLimit);form.OTExtHours=roundedHours(overtime-otLimit);form.LateMinutes=0;form.UndertimeMinutes=0;form.BreakHours=0;applyPolicyBreak(form);form.AutoBreakPreviewApplied=true;return refreshNightDiff()}if(!shift.TimeIn||!shift.TimeOut){return refreshNightDiff()}const dateValue=dateOnly(form.AttendanceDate),startClock=String(shift.TimeIn).slice(0,5),endClock=String(shift.TimeOut).slice(0,5),scheduledStart=new Date(dateValue+'T'+startClock),scheduledEnd=new Date(dateValue+'T'+endClock);if(endClock<=startClock)scheduledEnd.setDate(scheduledEnd.getDate()+1);form.RegularHours=regularLimit;form.OTHours=otLimit;form.OTExtHours=roundedHours((actualOut.getTime()-scheduledEnd.getTime())/3600000);form.LateMinutes=Math.round(roundedHours((actualIn.getTime()-scheduledStart.getTime())/3600000)*60);form.UndertimeMinutes=Math.round(roundedHours((scheduledEnd.getTime()-actualOut.getTime())/3600000)*60);form.BreakHours=0;applyPolicyBreak(form);form.AutoBreakPreviewApplied=true;refreshNightDiff()}
function recalculateHoursFromTimes(){recalculateAutomaticHoursFromTimes();applyDayManualValues();syncHolidayHours();checkDayTimeConflict()}
function refreshAttendanceMinutes(){
  const form=dayForm.value,shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form?.ShiftCodeID))
  if(!form||!shift||shift.ShiftType==='Flexible'||!shift.TimeIn||!shift.TimeOut)return
  const startClock=String(shift.TimeIn).slice(0,5),endClock=String(shift.TimeOut).slice(0,5)
  const start=new Date(dateOnly(form.AttendanceDate)+'T'+startClock),end=new Date(dateOnly(form.AttendanceDate)+'T'+endClock)
  if(endClock<=startClock)end.setDate(end.getDate()+1)
  const actualIn=new Date(String(form.TimeIn||'').replace(' ','T')),actualOut=new Date(String(form.TimeOut||'').replace(' ','T'))
  if(!Number.isNaN(actualIn.getTime()))form.LateMinutes=Math.max(0,Math.round((actualIn.getTime()-start.getTime())/60000))
  if(!Number.isNaN(actualOut.getTime()))form.UndertimeMinutes=Math.max(0,Math.round((end.getTime()-actualOut.getTime())/60000))
}
function onMinuteInput(field:'LateMinutes'|'UndertimeMinutes'){
  const key=field==='LateMinutes'?'LateHours':'UndertimeHours';if(canEditAttendanceField(key)){editControlledField(key);return}
  const form=dayForm.value,shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form?.ShiftCodeID))
  if(!form||!shift||shift.ShiftType==='Flexible'||!shift.TimeIn||!shift.TimeOut||noWorkAttendanceStatuses.has(normalizeAttendanceStatus(form.AttendanceStatus)))return
  const minutes=Number(form[field])
  if(form[field]===''||!Number.isInteger(minutes)||minutes<0||minutes>1440)return
  const startClock=String(shift.TimeIn).slice(0,5),endClock=String(shift.TimeOut).slice(0,5)
  const anchor=new Date(dateOnly(form.AttendanceDate)+'T'+(field==='LateMinutes'?startClock:endClock))
  if(field==='UndertimeMinutes'&&endClock<=startClock)anchor.setDate(anchor.getDate()+1)
  anchor.setMinutes(anchor.getMinutes()+(field==='LateMinutes'?minutes:-minutes))
  if(Number.isNaN(anchor.getTime()))return
  const value=anchor.getFullYear()+'-'+String(anchor.getMonth()+1).padStart(2,'0')+'-'+String(anchor.getDate()).padStart(2,'0')+' '+String(anchor.getHours()).padStart(2,'0')+':'+String(anchor.getMinutes()).padStart(2,'0')
  if(field==='LateMinutes')form.TimeIn=value;else form.TimeOut=value
  recalculateHoursFromTimes()
}
function importedStraightDutyRecord(){const form=dayForm.value,row=selectedRow.value;return form&&row&&Number(form.IsStraightDuty)===1&&!form.ShiftCodeID&&!noWorkAttendanceStatuses.has(normalizeAttendanceStatus(form.AttendanceStatus))?entry(row,form.AttendanceDate):null}
function onHourInput(field:string){
  if(canEditAttendanceField(field)){editControlledField(field as AttendanceControlledField);return}
  const form=dayForm.value,shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form?.ShiftCodeID))
  if(form&&['RegularHours','OTHours'].includes(field))syncHolidayHours(form)
  // Only a user's duration edit may rebuild the preview. Loading a saved row
  // must never infer new biometric times from its payroll-hour allocations.
  if(form&&shift&&form.TimeIn&&!noWorkAttendanceStatuses.has(normalizeAttendanceStatus(form.AttendanceStatus))&&['RegularHours','OTHours','OTExtHours','BreakHours'].includes(field)){
    const values=[form.RegularHours,form.OTHours,form.OTExtHours,form.BreakHours]
    if(values.some(value=>value===''||value===null||value===undefined||!Number.isFinite(Number(value))||Number(value)<0))return
    // Scheduled regular/OT hours are measured from the schedule, with late
    // recorded separately. Using a late actual time-in would add late again.
    const start=String(shift.ShiftType)==='Flexible'||!shift.TimeIn
      ?new Date(String(form.TimeIn).replace(' ','T'))
      :new Date(dateOnly(form.AttendanceDate)+'T'+String(shift.TimeIn).slice(0,5))
    const total=values.reduce((sum,value)=>sum+Number(value),0)
    const end=new Date(start.getTime()+Math.round(total*60)*60000)
    if(shift.ShiftType!=='Flexible'&&shift.TimeIn&&shift.TimeOut){
      const scheduledEnd=new Date(dateOnly(form.AttendanceDate)+'T'+String(shift.TimeOut).slice(0,5))
      if(String(shift.TimeOut).slice(0,5)<=String(shift.TimeIn).slice(0,5))scheduledEnd.setDate(scheduledEnd.getDate()+1)
      // Re-entering the gross schedule must retain the separately recorded UT.
      // A different explicit duration still previews its own end and metrics.
      if(end.getTime()===scheduledEnd.getTime())end.setMinutes(end.getMinutes()-Math.max(0,Number(form.UndertimeMinutes)||0))
    }
    if(!Number.isNaN(end.getTime())){form.TimeOut=end.getFullYear()+'-'+String(end.getMonth()+1).padStart(2,'0')+'-'+String(end.getDate()).padStart(2,'0')+' '+String(end.getHours()).padStart(2,'0')+':'+String(end.getMinutes()).padStart(2,'0');refreshAttendanceMinutes()}
  }
  // ND overlaps worked hours; it does not add another duration to time-out.
  refreshNightDiff()
}
function applyShift(){const form=dayForm.value;if(!form)return;form.ManualFieldOverrides={};dayTimeConflict.value='';const shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form.ShiftCodeID));if(!shift)return;form.LateMinutes=0;form.UndertimeMinutes=0;form.LateHours=0;form.UndertimeHours=0;if(shift.ShiftType==='Flexible'&&(!shift.TimeIn||!shift.TimeOut)){form.RegularHours=0;form.OTHours=0;form.OTExtHours=0;form.BreakHours=0;form.ApplySitePolicy=true;form.AutoBreakPreviewApplied=true;form.TimeIn='';form.TimeOut='';form.NightDiffHours=0;syncHolidayHours(form);return}form.RegularHours=Number(shift.RegularHours||0);form.OTHours=Number(shift.RegularOTCap||0);form.OTExtHours=0;form.BreakHours=0;applyPolicyBreak(form);form.ApplySitePolicy=true;form.AutoBreakPreviewApplied=true;const inTime=String(shift.TimeIn).slice(0,5),outTime=String(shift.TimeOut).slice(0,5);form.TimeIn=form.AttendanceDate+'T'+inTime;const outDate=new Date(form.AttendanceDate+'T'+outTime);if(outTime<=inTime)outDate.setDate(outDate.getDate()+1);form.TimeOut=outDate.getFullYear()+'-'+String(outDate.getMonth()+1).padStart(2,'0')+'-'+String(outDate.getDate()).padStart(2,'0')+'T'+outTime;refreshNightDiff()}
function clearNonWorkAttendance(){const form=dayForm.value;if(!form)return;form.AttendanceStatus=normalizeAttendanceStatus(form.AttendanceStatus);if(!noWorkAttendanceStatuses.has(form.AttendanceStatus))return;form.ShiftCodeID='';form.TimeIn='';form.TimeOut='';dayForm.value.ManualFieldOverrides={};dayTimeConflict.value='';hourFields.forEach(([key])=>form[key]=0);form.LateHours=0;form.UndertimeHours=0;form.LateMinutes=0;form.UndertimeMinutes=0}
function onAttendanceStatusChange(event:Event){if(!dayForm.value)return;dayForm.value.AttendanceStatus=normalizeAttendanceStatus((event.target as HTMLSelectElement).value);clearNonWorkAttendance();syncHolidayHours()}
function automaticFormStatus(){const form=dayForm.value;if(!form)return null;const shift=shifts.value.find(item=>String(item.ShiftCodeID)===String(form.ShiftCodeID));return automaticDtrAttendanceStatus({...form,LateHours:Number(form.LateMinutes||0)/60,UndertimeHours:Number(form.UndertimeMinutes||0)/60},shift?.RegularHours??form.ShiftRegularHours)}
watch(automaticFormStatus,status=>{if(status&&dayForm.value)dayForm.value.AttendanceStatus=status},{flush:'sync'})
function statusCellClass(record:any){if(!record)return '';const status=normalizeAttendanceStatus(record.AttendanceStatus);if(status==='Late'||Number(record.UndertimeHours||0)>0)return 'status-late';return status==='Present'?'':`status-${status.toLowerCase().replace(/[^a-z]+/g,'-')}`}
watch(()=>sitePolicy.value.DayShiftNDEnabled,()=>refreshNightDiff())
async function saveDay(){if(!dayForm.value)return;checkDayTimeConflict();if(dayTimeConflict.value)return;dayForm.value.AttendanceStatus=normalizeAttendanceStatus(dayForm.value.AttendanceStatus);clearNonWorkAttendance();const imported=importedStraightDutyRecord();if(imported&&!hasManualField('NightDiffHours'))dayForm.value.NightDiffHours=Number(imported.NightDiffHours||0);saving.value=true;error.value='';try{const body={...dayForm.value,ManualFieldOverrides:permittedAttendanceOverrides(dayForm.value.ManualFieldOverrides,sitePolicy.value.AttendanceEditableFields),LateHours:Number(dayForm.value.LateMinutes||0)/60,UndertimeHours:Number(dayForm.value.UndertimeMinutes||0)/60};delete body.LateMinutes;delete body.UndertimeMinutes;await $fetch('/api/attendance/dtr/'+props.dtr.BatchID+'/records',{method:'POST',body});dayOpen.value=false;await load();emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to save attendance.')}finally{saving.value=false}}
function importHeader(value:unknown){return String(value??'').trim().toLowerCase().replace(/[^a-z0-9]/g,'')}
function importValue(row:Record<string,unknown>,names:string[]){const wanted=new Set(names.map(importHeader));return Object.entries(row).find(([key])=>wanted.has(importHeader(key)))?.[1]??''}
function importDate(value:unknown){const raw=String(value??'').trim();if(!raw)return '';if(/^\d{4}-\d{2}-\d{2}$/.test(raw))return raw;const parsed=new Date(raw);if(Number.isNaN(parsed.getTime()))return raw;return parsed.getFullYear()+'-'+String(parsed.getMonth()+1).padStart(2,'0')+'-'+String(parsed.getDate()).padStart(2,'0')}
function importTime(value:unknown){const raw=String(value??'').trim();if(!raw)return '';const match=raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);if(!match)return raw;let hour=Number(match[1]);if(match[3]){if(hour===12)hour=0;if(match[3].toUpperCase()==='PM')hour+=12}return String(hour).padStart(2,'0')+':'+match[2]}
async function closeImportResult(){if(dayOpen.value)return;importReportOpen.value=false;await nextTick();importTrigger.value?.focus()}
async function finishImportReview(){if(dayOpen.value)return;await closeImportResult();importResult.value=null}
function openImport(){importReportOpen.value=false;importOpen.value=true;importDragging.value=false;importFileName.value='';importSheetName.value='';importRows.value=[];importResult.value=null;error.value=''}
async function readDtrImportFile(file?:File){importRows.value=[];importResult.value=null;if(!file)return;importFileName.value=file.name;error.value='';try{const XLSX=await import('xlsx');const workbook=XLSX.read(await file.arrayBuffer(),{type:'array',cellDates:false});const firstSheet=workbook.Sheets[workbook.SheetNames[0]];importSheetName.value=workbook.SheetNames[0]||'';if(!firstSheet)throw new Error('The Excel file has no worksheet.');const sourceRows=XLSX.utils.sheet_to_json<Record<string,unknown>>(firstSheet,{defval:'',raw:false,dateNF:'yyyy-mm-dd'});if(!sourceRows.length)throw new Error('The first worksheet has no data rows.');const headers=Object.keys(sourceRows[0]||{}).map(importHeader);if(!headers.some(header=>['employeeid','employeeno','employeenumber'].includes(header))||!headers.includes('date'))throw new Error('Required columns: Employee ID or Employee No, and Date.');importRows.value=sourceRows.map((row,index)=>({RowNumber:Number.isInteger(row.__rowNum__)?Number(row.__rowNum__)+1:index+2,EmployeeID:importValue(row,['Employee ID']),EmployeeNumber:importValue(row,['Employee No','Employee Number']),AttendanceDate:importDate(importValue(row,['Date','Attendance Date'])),ShiftCode:importValue(row,['Shift Code','Shift']),DateIn:importDate(importValue(row,['Date In'])),TimeIn:importTime(importValue(row,['Time In'])),DateOut:importDate(importValue(row,['Date Out'])),TimeOut:importTime(importValue(row,['Time Out'])),AttendanceStatus:importValue(row,['Status','Attendance Status'])}));}catch(e:any){importFileName.value='';error.value=requestErrorMessage(e, 'Unable to read this Excel file.')}}
async function reviewImportedDay(item:DtrImportReviewRow){const employee=rows.value.find(row=>Number(row.EmployeeID)===item.employeeId);if(!item.canReview||!employee||!dates().includes(item.attendanceDate)||!dateWithinDeployment(employee,item.attendanceDate))return;importReportOpen.value=true;openDay(employee,item.attendanceDate,item)}
async function readDtrImport(event:Event){const input=event.target as HTMLInputElement;await readDtrImportFile(input.files?.[0]);input.value=''}
async function dropDtrImport(event:DragEvent){importDragging.value=false;await readDtrImportFile(event.dataTransfer?.files?.[0])}
async function submitDtrImport(){if(!importRows.value.length||importing.value)return;importing.value=true;error.value='';try{importResult.value=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/records',{method:'POST',body:{ImportRows:true,Rows:importRows.value},timeout:60000});importReportOpen.value=true;importOpen.value=false;await load();emit('changed')}catch(e:any){error.value=requestErrorMessage(e, 'Unable to import the Excel attendance.')}finally{importing.value=false}}
function exportTime(value:unknown){const match=String(value||'').match(/[T\s](\d{2}:\d{2})/);return match?.[1]||''}
function exportDate(value:unknown){const raw=dateOnly(value);return raw?new Date(raw+'T00:00:00'):''}
function exportExcelTime(value:unknown){const match=exportTime(value).match(/^(\d{2}):(\d{2})$/);return match?(Number(match[1])*60+Number(match[2]))/(24*60):''}
async function exportDtr(){if(exporting.value)return;exporting.value=true;error.value='';try{const result=await $fetch<any>('/api/attendance/dtr/'+props.dtr.BatchID+'/records'),XLSX=await import('xlsx'),headers=['Employee ID','Employee Name','Date','Shift Code','Date In','Time In','Date Out','Time Out'],dutiesByDay=new Map<string,any[]>(),shiftCodeById=new Map((result.shifts||[]).map((item:any)=>[String(item.ShiftCodeID),item.ShiftCode]));for(const duty of result.dutyRows||[]){const key=String(duty.EmployeeID)+':'+dateOnly(duty.AttendanceDate),items=dutiesByDay.get(key)||[];items.push(duty);dutiesByDay.set(key,items)}const exportRows=(result.records||[]).flatMap((employee:any)=>dates().flatMap(date=>{const duties=dutiesByDay.get(String(employee.EmployeeID)+':'+date)||[];if(duties.length)return duties.map(item=>[item.EmployeeNumber||'EMP-'+String(item.EmployeeID).padStart(4,'0'),item.EmployeeName||employee.EmployeeName||'',exportDate(date),item.ShiftCode||'',exportDate(item.TimeIn),exportExcelTime(item.TimeIn),exportDate(item.TimeOut),exportExcelTime(item.TimeOut)]);return [[employee.EmployeeNumber||'EMP-'+String(employee.EmployeeID).padStart(4,'0'),employee.EmployeeName||'',exportDate(date),shiftCodeById.get(String(employee.DefaultShiftCodeID||''))||'','','','','']]}));const worksheet=XLSX.utils.aoa_to_sheet([headers,...exportRows]);for(let row=1;row<=exportRows.length;row++){for(const column of [2,4,6]){const cell=worksheet[XLSX.utils.encode_cell({r:row,c:column})];if(cell)cell.z='d-mmm-yy'}for(const column of [5,7]){const cell=worksheet[XLSX.utils.encode_cell({r:row,c:column})];if(cell)cell.z='h:mm'}}worksheet['!cols']=[{wch:16},{wch:30},{wch:14},{wch:20},{wch:14},{wch:12},{wch:14},{wch:12}];const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,worksheet,'DTR');XLSX.writeFile(workbook,'DTR_'+dateOnly(props.dtr.PeriodStart)+'_to_'+dateOnly(props.dtr.PeriodEnd)+'.xlsx',{compression:true})}catch(e:any){error.value=requestErrorMessage(e, 'Unable to export the DTR Excel file.')}finally{exporting.value=false}}
onMounted(load)
</script>

<template>
  <div class="dtr-attendance-layer">
    <section class="workspace">
      <button class="close" @click="emit('close')">x</button>
      <header><p>SUMMARY DAILY TIME RECORD</p><h2>{{ dtr.ClientName }} - {{ dtr.SiteName }}</h2><span>Payroll period: {{ dayLabel(dtr.PeriodStart) }} to {{ dayLabel(dtr.PeriodEnd) }}</span></header>
      <div class="toolbar dtr-toolbar">
        <form class="dtr-toolbar-search" role="search" aria-label="Search DTR employees" @submit.prevent="applied=search">
          <input v-model.trim="search" aria-label="Search DTR employees" placeholder="Search employee ID, number, or name">
          <button class="secondary" type="submit">Search</button>
        </form>
        <div class="dtr-toolbar-actions" role="group" aria-label="DTR actions"><button class="primary" @click="openEmployeePicker">+ Add employee</button><button class="secondary" :disabled="!rows.length" @click="removeOpen=true">Remove people</button><button ref="importTrigger" class="secondary" type="button" @click="openImport">Import</button><button class="secondary" type="button" :disabled="!importResult" :title="importResult?'View the latest import report':'Available after importing an Excel file in this DTR session'" @click="importReportOpen=true">Import report</button><button class="secondary" type="button" :disabled="exporting" @click="exportDtr">{{exporting?'Exporting...':'Export'}}</button><button class="secondary details-icon" type="button" title="Site policy settings" aria-label="Site policy settings" @click="openSitePolicy"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.25A3.25 3.25 0 1 0 12 8.75a3.25 3.25 0 0 0 0 6.5Z"/><path d="M19.1 13.5a7.7 7.7 0 0 0 .05-3l2-1.55-2-3.45-2.45 1a7.8 7.8 0 0 0-2.6-1.5L13.75 2h-4l-.4 3a7.8 7.8 0 0 0-2.55 1.5l-2.45-1-2 3.45 2 1.55a7.7 7.7 0 0 0 0 3l-2 1.55 2 3.45 2.45-1a7.8 7.8 0 0 0 2.55 1.5l.4 3h4l.35-3a7.8 7.8 0 0 0 2.6-1.5l2.45 1 2-3.45-2.05-1.55Z"/></svg></button><button class="secondary details-icon reliever-settings-icon" type="button" title="Reliever position settings" aria-label="Reliever position settings" @click="openRelieverSettings"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h14m0 0-3-3m3 3-3 3M20 17H6m0 0 3 3m-3-3 3-3"/></svg></button><button class="secondary details-icon" type="button" :disabled="!rows.length" title="Employee site deployment details" aria-label="Employee site deployment details" @click="detailsError='';detailsOpen=true"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10h.01"/></svg></button></div>
      </div>
      <div class="reliever-settings-row"><button class="secondary" type="button" @click="openRelieverSettings">Reliever position settings</button><small>Enable position/rate overrides for this site, then use the transfer icon per employee to assign a position for selected dates.</small></div>
      <p class="hint">Click any day cell to add or update that employee's attendance for that date.</p><p v-if="notice" role="status" class="hint">{{notice}}</p><p v-if="error" class="error">{{error}}</p><p v-if="loadError" class="error" role="alert">{{loadError}} <button type="button" class="secondary" :disabled="loading" @click="load">Reload attendance</button></p><p v-if="loading" role="status" class="hint">{{loaded?'Refreshing saved attendance…':'Loading employees and attendance…'}}</p>
      <p class="attendance-status-legend"><span v-for="status in attendanceStatuses.filter(item=>item!=='Present')" :key="status"><i :class="`legend-${status.toLowerCase().replace(/[^a-z]+/g,'-')}`"></i>{{status}}</span></p>
      <div class="table-wrap" :aria-busy="loading"><table class="cutoff-table"><thead><tr><th v-if="Number(sitePolicy.RelieverPositionOverrideEnabled)===1" class="reliever-action" rowspan="2" title="Reliever Position">RP</th><th class="row-number" rowspan="2">No.</th><th class="person" rowspan="2">Name of personnel</th><th class="position-column" rowspan="2">Position</th><th class="type-column" rowspan="2">Type</th><th class="shift-column" rowspan="2">Shift</th><th v-for="date in dates()" :key="date" :class="['day-head',{'holiday-day-head':holidayAt(date)}]" :title="holidayAt(date)?.HolidayName">{{dayOfMonth(date)}}<small v-if="holidayAt(date)">{{holidayTag(holidayAt(date))}}</small></th><th class="pinned-total-days" rowspan="2">Total days</th><th v-for="field in summaryFields" :key="field[0]" :class="['summary-cell','summary-'+field[0],{'pinned-summary':pinnedSummaryKeys.has(field[0])}]" :style="summaryStickyStyle(field[0])" rowspan="2">{{field[1]}}</th><th class="signature pinned-signature" rowspan="2">Signature</th></tr><tr><th v-for="date in dates()" :key="date+'-hours'" class="day-hours">HRS</th></tr></thead>
<tbody><tr v-for="(row,index) in visibleRows" :key="row.EmployeeID"><td v-if="Number(sitePolicy.RelieverPositionOverrideEnabled)===1" class="reliever-action"><button class="reliever-button" type="button" title="Assign Reliever Position" aria-label="Assign Reliever Position" @click="openRelieverPosition(row)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h14m0 0-3-3m3 3-3 3M20 17H6m0 0 3 3m-3-3 3-3"/></svg></button></td><td>{{index+1}}</td><td class="person"><strong>{{row.EmployeeName}}</strong><small>EMP-{{String(row.EmployeeID).padStart(4,'0')}} / {{row.EmployeeNumber||'No employee no.'}}</small></td><td class="position-column">{{row.PositionName||'-'}}</td><td class="type-column"><select class="type-select" :value="row.DeploymentType" :disabled="!editableRoster||typeSaving===row.EmployeeID" @change="updateType(row,$event)"><option>Regular</option><option>Reliever</option></select></td><td class="shift-tag shift-column"><span class="shift-values" :title="shiftTag(row)"><span v-for="(line,lineIndex) in shiftTagLines(row)" :key="lineIndex">{{line}}</span></span><button class="batch-plus" :disabled="!editableRoster" title="Apply one shift to all cutoff days" @click="openBatch(row)">+</button></td><td v-for="date in dates()" :key="date" class="day-cell"><button :disabled="!editableRoster||!dateWithinDeployment(row,date)" :class="[dayCellClass(row,displayedEntry(row,date)),statusCellClass(displayedEntry(row,date)),{'outside-deployment':!dateWithinDeployment(row,date)}]" :aria-label="!dateWithinDeployment(row,date)?'Not assigned':(displayedEntry(row,date)?'Edit':'Add')+' attendance for '+row.EmployeeName+' on '+dayLabel(date)" :title="!dateWithinDeployment(row,date)?'Employee was not assigned to this site on this date':!displayedEntry(row,date)?'Add attendance':[displayedEntry(row,date)?.AttendanceStatus,elsewhereLabel(row,date),Number(displayedEntry(row,date)?.UndertimeHours||0)>0?'Undertime: '+Math.round(Number(displayedEntry(row,date)?.UndertimeHours)*60)+' min':'',displayedEntry(row,date)?.HolidayName||holidayAt(date)?.HolidayName].filter(Boolean).join(' - ')" @click="openDay(row,date)"><strong>{{dateWithinDeployment(row,date)?cellText(displayedEntry(row,date)):' - '}}</strong><small>{{dateWithinDeployment(row,date)?cellSub(displayedEntry(row,date)):'Not assigned'}}</small><small v-if="entry(row,date)&&elsewhere(row,date).length" class="elsewhere-badge">REL</small></button></td><td class="pinned-total-days">{{totalDays(row)}}</td><td v-for="field in summaryFields" :key="field[0]" :class="['summary-cell','summary-'+field[0],{'pinned-summary':pinnedSummaryKeys.has(field[0])}]" :style="summaryStickyStyle(field[0])">{{formatSummary(summaryValue(row,field[0]),field[0])}}</td><td class="signature-cell pinned-signature"></td></tr><tr v-if="!rows.length"><td :colspan="7+dates().length+summaryFields.length+(Number(sitePolicy.RelieverPositionOverrideEnabled)===1?1:0)" class="empty">{{loading||!loaded&&!loadError?'Loading employees and attendance…':loadError?'Attendance could not load. Use Reload attendance to try again.':'No employee has been added to this DTR yet.'}}</td></tr></tbody>
        <tfoot v-if="rows.length"><tr><th :colspan="5+dates().length+(Number(sitePolicy.RelieverPositionOverrideEnabled)===1?1:0)">TOTAL</th><th class="pinned-total-days">{{visibleRows.reduce((sum,row)=>sum+totalDays(row),0)}}</th><th v-for="field in summaryFields" :key="field[0]" :class="['summary-cell','summary-'+field[0],{'pinned-summary':pinnedSummaryKeys.has(field[0])}]" :style="summaryStickyStyle(field[0])">{{formatSummary(field[0]==='WDODays'?visibleRows.reduce((sum,row)=>sum+wdoDays(row),0):totals[field[0]],field[0])}}</th><th class="pinned-signature"></th></tr></tfoot>
      </table></div>
    </section>
    <div v-if="importOpen" class="layer" @click.self="importOpen=false">
      <section class="modal import-modal dtr-import-dialog" role="dialog" aria-modal="true" :aria-labelledby="importDialogTitle">
        <header class="import-dialog-header"><button class="close" type="button" aria-label="Close Excel import" @click="importOpen=false">x</button><h3 :id="importDialogTitle">Import DTR from Excel</h3></header>
        <div class="import-dialog-body" role="region" aria-label="Excel import content" tabindex="0">
          <p class="import-required">Required columns: <strong>Employee ID or Employee No</strong>, and <strong>Date</strong>.</p>
          <div class="file-drop" :class="{dragging:importDragging}" @dragenter.prevent="importDragging=true" @dragover.prevent="importDragging=true" @dragleave.prevent="importDragging=false" @drop.prevent="dropDtrImport"><label for="dtr-import-file"><strong>Drag and drop your Excel file here</strong><span>or click to choose a file</span><small>.xlsx, .xls, .xlsm, .xlsb or .csv</small></label><input id="dtr-import-file" type="file" accept=".xlsx,.xls,.xlsm,.xlsb,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" @change="readDtrImport"></div>
          <p class="import-blank-note">Missing punches stay blank for review. They are never filled automatically.</p>
          <details class="import-help"><summary>File format and import rules</summary><ul>
            <li>Employee ID accepts a system code (EMP-0011) or employee number (DJA-0001). Employee ID is matched first; Employee No is the fallback.</li>
            <li>Shift codes must be active under the same DTR agency.</li>
            <li>Complete biometric rows are imported normally. Missing Time In or Time Out requires manual review in the DTR.</li>
            <li>HR-approved On-Leave, Vacation Leave, Sick Leave, and Suspended dates are preserved.</li>
          </ul></details>
          <p v-if="importFileName" class="import-file"><strong>{{importFileName}}</strong> - {{importRows.length}} row{{importRows.length===1?'':'s'}} ready to import.</p><div v-if="importRows.length" class="import-preview"><strong>Preview (first 6 rows)</strong><table><thead><tr><th>Row</th><th>Employee ID / No.</th><th>Date</th><th>Shift</th><th>Time in to out</th></tr></thead><tbody><tr v-for="row in importRows.slice(0,6)" :key="row.RowNumber"><td>{{row.RowNumber}}</td><td>{{row.EmployeeID||row.EmployeeNumber||'-'}}</td><td>{{row.AttendanceDate||'-'}}</td><td>{{row.ShiftCode||'-'}}</td><td>{{row.TimeIn||'-'}} to {{row.TimeOut||'-'}}</td></tr></tbody></table></div><p v-if="error" class="error">{{error}}</p>
        </div>
        <footer><button class="secondary" type="button" @click="importOpen=false">Close</button><button class="primary" type="button" :disabled="!importRows.length||importing" @click="submitDtrImport">{{importing?'Importing...':'Import attendance'}}</button></footer>
      </section>
    </div>
    <div v-if="removeOpen" class="layer" @click.self="removeOpen=false"><section class="modal remove-people-modal"><button class="close" @click="removeOpen=false">x</button><h3>Remove people from this DTR</h3><p>Removes this employee and their worked attendance from this cutoff only. Saved HR leave/suspension statuses, fixed deployment, rates, and other cutoffs are kept. To record a new fixed posting, add the employee as Regular / Fixed in the new site DTR.</p><div class="remove-list"><div v-for="row in rows" :key="row.EmployeeID" class="remove-person"><div><strong>EMP-{{String(row.EmployeeID).padStart(4,'0')}} - {{row.EmployeeName}}</strong><span>{{row.EmployeeNumber||'No employee no.'}} / {{row.PositionName||'-'}} / {{row.DeploymentType}}</span></div><button class="secondary" :disabled="removingEmployee===row.EmployeeID" @click="removeDtrEmployee(row)">{{removingEmployee===row.EmployeeID?'Removing...':'Remove'}}</button></div><p v-if="!rows.length">No employee is currently assigned to this DTR.</p></div><p v-if="error" class="error">{{error}}</p></section></div>
    <div v-if="picker" class="layer" @click.self="picker=false"><section class="modal employee-modal"><button class="close" @click="picker=false">x</button><h3>Add employee to this DTR</h3><p>Only employees under the DTR agency with an active rate for this site are shown.</p><div class="picker-tools"><input v-model.trim="employeeSearch" placeholder="Search employee ID, number, or name" @keyup.enter="findEmployees"><button class="secondary" @click="findEmployees">Search</button></div><p class="permanent-hint">Regular / Fixed records a fixed posting from this cutoff's start date and includes the employee in future Draft DTRs at this site. If they have an earlier fixed post in the same agency, it ends the day before. Reliever / Cutoff-only does not change their fixed posting.</p><div class="employee-list"><article v-for="employee in employees" :key="employee.EmployeeID" class="employee-option"><div class="employee-info"><strong>EMP-{{String(employee.EmployeeID).padStart(4,'0')}} - {{employee.EmployeeName}}</strong><span>{{employee.EmployeeNumber||'No employee no.'}} / {{employee.PositionName}} / {{employeeAlreadyAdded(employee)?'Already in this DTR':(isPickerFixed(employee)?'add as Regular':'add as Reliever')}}</span></div><div class="employee-option-actions"><label class="permanent-switch" @click.stop><input type="checkbox" :checked="isPickerFixed(employee)" :disabled="saving||employeeAlreadyAdded(employee)" :aria-label="employee.EmployeeName+' assignment: '+(isPickerFixed(employee)?'Regular, Fixed':'Reliever, Cutoff-only')" @change="setPickerFixed(employee,$event)"><span></span><em>{{isPickerFixed(employee)?'Regular / Fixed':'Reliever / Cutoff-only'}}</em></label><button class="primary employee-add" type="button" :disabled="saving" :class="{'employee-added':employeeAlreadyAdded(employee)}" :aria-label="employeeAlreadyAdded(employee)?employee.EmployeeName+' is already in this DTR. Show details':'Add '+employee.EmployeeName+' to this DTR'" @click="addEmployee(employee)">{{employeeAlreadyAdded(employee)?'Added':saving?'Adding...':'Add'}}</button></div></article><p v-if="!employees.length">No eligible employee found for this client/site DTR.</p></div><p v-if="error" class="error" role="alert">{{error}}</p></section></div>
    <div v-if="detailsOpen" class="layer" @click.self="typeSaving===null&&(detailsOpen=false)"><section class="modal employee-details-modal"><button class="close" type="button" :disabled="typeSaving!==null" @click="detailsOpen=false">x</button><h3>Employee site details</h3><p>Review {{dtr.ClientName}} - {{dtr.SiteName}}. Switch on for Regular / Fixed or off for Reliever / Cutoff-only; changes save immediately.</p><p v-if="!editableRoster" class="hint">This DTR is no longer editable.</p><div class="employee-details-list"><article v-for="row in rows" :key="row.EmployeeID"><div><strong>{{row.EmployeeName}}</strong><span>EMP-{{String(row.EmployeeID).padStart(4,'0')}}  /  {{row.EmployeeNumber||'No employee no.'}}  /  {{row.PositionName||'-'}}</span></div><span class="detail-type" :class="`detail-type--${String(row.DeploymentType).toLowerCase()}`">{{row.DeploymentType}}</span><label class="permanent-switch" @click.stop><input type="checkbox" :checked="Number(row.IsPermanentSite)===1" :disabled="typeSaving!==null||!editableRoster" :aria-label="row.EmployeeName+' assignment: '+(Number(row.IsPermanentSite)===1?'Regular, Fixed':'Reliever, Cutoff-only')" @change="updatePermanentSite(row,$event)"><span></span><em>{{typeSaving===row.EmployeeID?'Saving...':Number(row.IsPermanentSite)===1?'Fixed':'Cutoff-only'}}</em></label></article></div><p v-if="detailsError" class="error" role="alert">{{detailsError}}</p><footer><button class="secondary" type="button" :disabled="typeSaving!==null" @click="detailsOpen=false">Close</button></footer></section></div>
    <div v-if="batchOpen&&batchEmployee" class="layer" @click.self="batchOpen=false">
      <form class="modal batch-modal" @submit.prevent="applyBatch">
        <button class="close" type="button" @click="batchOpen=false">x</button>
        <h3>Apply to cutoff</h3>
        <p><strong>{{batchEmployee.EmployeeName}}</strong><br>Choose one shift for {{dayLabel(dtr.PeriodStart)}} to {{dayLabel(dtr.PeriodEnd)}}, or set all available days to No shift / manual.</p>
        <label>Shift or attendance setup
          <div class="shift-combobox">
            <input v-model.trim="batchShiftSearch" type="search" autocomplete="off" placeholder="Search a shift or choose No shift / manual" @focus="batchSuggestionsOpen=true" @input="batchShift='';batchSuggestionsOpen=true">
            <div v-if="batchSuggestionsOpen" class="shift-suggestions">
              <button class="manual-shift-option" type="button" @mousedown.prevent="selectBatchNoShift">
                <strong>No shift / manual for all days</strong>
                <span>For employees without a fixed schedule or working only as a reliever.</span>
              </button>
              <button v-for="shift in visibleBatchShifts" :key="shift.ShiftCodeID" type="button" @mousedown.prevent="selectBatchShift(shift)">
                <strong>{{shift.ShiftCode}}</strong>
                <span>{{shift.ShiftName}} / {{shift.ShiftType}} / {{formatNumber(shift.RegularHours)}} regular / {{formatNumber(shift.RegularOTCap)}} OT</span>
              </button>
              <p v-if="!visibleBatchShifts.length">No matching active shift code for {{dtr.AgencyName}}. You can still choose No shift / manual above.</p>
            </div>
          </div>
        </label>
        <p v-if="selectedBatchShift" class="selected-shift">Selected: <strong>{{selectedBatchShift.ShiftCode}}</strong> - {{formatNumber(selectedBatchShift.RegularHours)}} regular / {{formatNumber(selectedBatchShift.RegularOTCap)}} OT for all available cutoff days.</p>
        <p v-else-if="batchNoShiftSelected" class="selected-shift manual-selection">Selected: <strong>No shift / manual</strong> - ordinary attendance entries will be cleared for all cutoff days.</p>
        <p class="hint">HR-approved On-Leave, Vacation Leave, Sick Leave, and Suspended dates are always preserved. Applying a shift replaces the other cutoff days; No shift / manual clears their ordinary DTR attendance so each worked day can be entered later.</p>
        <p v-if="error" class="error">{{error}}</p>
        <footer>
          <button class="secondary" type="button" @click="batchOpen=false">Cancel</button>
          <button class="primary" type="submit" :class="{'manual-primary':batchNoShiftSelected}" :disabled="saving||batchResetting||!batchShift">{{batchResetting?'Setting no shift...':saving?'Applying...':batchNoShiftSelected?'Set no shift for all days':'Apply shift to all available days'}}</button>
        </footer>
      </form>
    </div>
    <dialog ref="dayDialog" class="dtr-day-dialog" :aria-labelledby="dayDialogTitle" @cancel.prevent="closeDay">
      <form v-if="dayOpen&&dayForm&&selectedRow" class="modal attendance-modal" @submit.prevent="saveDay">
        <header class="day-dialog-header"><button class="close" type="button" :disabled="saving" aria-label="Close attendance editor" autofocus @click="closeDay">&times;</button><span v-if="importReviewRow" class="day-dialog-eyebrow">IMPORT REVIEW &middot; Excel row {{importReviewRow.row}}</span><h3 :id="dayDialogTitle">{{importReviewRow?'Review imported attendance':'Attendance input'}}</h3></header>
        <div class="day-dialog-body"><p><strong>EMP-{{String(selectedRow.EmployeeID).padStart(4,'0')}} - {{selectedRow.EmployeeName}}</strong><br>{{dayLabel(dayForm.AttendanceDate)}} / {{dtr.ClientName}} - {{dtr.SiteName}}</p><aside v-if="importReviewRow" class="import-source-context" aria-label="Original Excel row">
          <strong>Original Excel row {{importReviewRow.row}} &middot; {{importReviewRow.shiftCode||'No shift code'}}</strong>
          <dl><div><dt>Time in</dt><dd>{{sourcePunch(importReviewRow.timeIn)}}</dd></div><div><dt>Time out</dt><dd>{{sourcePunch(importReviewRow.timeOut)}}</dd></div></dl>
          <p>{{importReviewRow.reason}}</p><small>Edit the current DTR below. Missing punches are not automatically filled. The import report stays as the original upload snapshot.</small>
        </aside><p v-if="selectedRow&&elsewhere(selectedRow,dayForm.AttendanceDate).length" class="reliever-elsewhere-note">{{elsewhereLabel(selectedRow,dayForm.AttendanceDate)}}. You can record another shift here only when its time does not overlap.</p><p v-if="isPaidUnworkedLh(dayForm)" class="paid-lh-note">Paid unworked LH: {{formatNumber(dayForm.LegalHolidayHours)}} hours, based on attendance on the previous calendar day. No holiday OT or worked day is added.</p><div class="day-grid"><label>Shift code<div class="shift-combobox"><input v-model.trim="dayShiftSearch" type="search" autocomplete="off" placeholder="Type shift code or name" @focus="dayShiftSuggestionsOpen=true" @input="onDayShiftSearch"><div v-if="dayShiftSuggestionsOpen" class="shift-suggestions"><button type="button" @mousedown.prevent="selectManualDayShift"><strong>No shift / manual</strong></button><button v-for="shift in visibleDayShifts" :key="shift.ShiftCodeID" type="button" @mousedown.prevent="selectDayShift(shift)"><strong>{{shift.ShiftCode}}</strong><span>{{shift.ShiftName}} - {{shift.ShiftType}} - {{formatNumber(shift.RegularHours)}} / {{formatNumber(shift.RegularOTCap)}}</span></button><button v-if="canCreateDayShift" class="create-shift-option" type="button" @mousedown.prevent="openShiftCreate"><strong>+ Create shift code "{{dayShiftSearch.trim()}}"</strong><span>For {{dtr.AgencyName}}</span></button><p v-if="!visibleDayShifts.length&&!canCreateDayShift">No active shift code for {{dtr.AgencyName}}.</p></div></div></label><label>Status<select aria-label="Status" v-model="dayForm.AttendanceStatus" @change="onAttendanceStatusChange"><option v-for="status in attendanceStatuses" :key="status">{{status}}</option></select></label><label>Time in<input v-model.trim="dayForm.TimeIn" type="text" inputmode="numeric" placeholder="YYYY-MM-DD HH:mm" @input="recalculateHoursFromTimes"></label><label>Time out<input v-model.trim="dayForm.TimeOut" type="text" inputmode="numeric" placeholder="YYYY-MM-DD HH:mm" @input="recalculateHoursFromTimes"></label><label v-for="field in hourFields" :key="field[0]" class="controlled-attendance-field"><span>{{field[1]}} <small :class="{manual:hasManualField(field[0])}">{{hasManualField(field[0])?'Manual':canEditAttendanceField(field[0])?'Editable':'Auto'}}</small></span><input v-model.number="dayForm[field[0]]" type="number" min="0" max="24" step="0.01" :readonly="!canEditAttendanceField(field[0])" :aria-label="field[1]" @input="onHourInput(field[0])" @change="onHourInput(field[0])"><button v-if="hasManualField(field[0])" class="reset-field" type="button" @click="resetControlledField(field[0])">Use automatic</button></label><label class="controlled-attendance-field"><span>Late (minutes) <small :class="{manual:hasManualField('LateHours')}">{{hasManualField('LateHours')?'Manual':canEditAttendanceField('LateHours')?'Editable':'Auto'}}</small></span><input :readonly="!canEditAttendanceField('LateHours')" aria-label="Late (minutes)" v-model.number="dayForm.LateMinutes" @input="onMinuteInput('LateMinutes')" type="number" min="0" max="1440" step="1" placeholder="e.g. 15"><button v-if="hasManualField('LateHours')" class="reset-field" type="button" @click="resetControlledField('LateHours')">Use automatic</button></label><label class="controlled-attendance-field"><span>Undertime (minutes) <small :class="{manual:hasManualField('UndertimeHours')}">{{hasManualField('UndertimeHours')?'Manual':canEditAttendanceField('UndertimeHours')?'Editable':'Auto'}}</small></span><input :readonly="!canEditAttendanceField('UndertimeHours')" aria-label="Undertime (minutes)" v-model.number="dayForm.UndertimeMinutes" @input="onMinuteInput('UndertimeMinutes')" type="number" min="0" max="1440" step="1" placeholder="e.g. 30"><button v-if="hasManualField('UndertimeHours')" class="reset-field" type="button" @click="resetControlledField('UndertimeHours')">Use automatic</button></label><label class="remarks">Remarks<textarea v-model.trim="dayForm.Remarks" maxlength="255"></textarea></label></div><p v-if="error" class="error" role="alert">{{error}}</p></div><footer><div v-if="Object.keys(attendanceOverrideMap(dayForm.ManualFieldOverrides)).length||dayTimeConflict" class="attendance-time-preview" role="status"><strong>{{dayTimeConflict?'Check attendance values':'Time preview'}}</strong><p>Time in: {{previewDateTime(dayForm.TimeIn)}}<br>Time out: {{previewDateTime(dayForm.TimeOut)}}</p><p v-if="dayTimeConflict" class="error" role="alert">{{dayTimeConflict}}</p></div><button class="secondary" type="button" :disabled="saving" @click="closeDay">{{importReviewRow?'Back to report':'Cancel'}}</button><button class="primary" :disabled="saving||Boolean(dayTimeConflict)">{{saving?'Saving...':importReviewRow?'Save and return to report':'Save attendance'}}</button></footer></form></dialog>
    <dialog ref="shiftDialog" class="dtr-shift-dialog" :aria-labelledby="shiftDialogTitle" @cancel.prevent="closeShiftCreate"><form v-if="shiftCreateOpen" class="modal shift-create-modal" @submit.prevent="createDayShift"><button class="close" type="button" :disabled="shiftCreateSaving" @click="shiftCreateOpen=false">x</button><h3 :id="shiftDialogTitle">Create shift code</h3><p>This new shift code will be active under <strong>{{dtr.AgencyName}}</strong> and selected for this attendance entry.</p><div class="day-grid"><label>Shift code<input v-model.trim="shiftCreateForm.ShiftCode" maxlength="20" required placeholder="e.g. DS0700-1900"></label><label>Shift name<input v-model.trim="shiftCreateForm.ShiftName" maxlength="100" required placeholder="e.g. Day duty 7 AM-7 PM"></label><label>Shift type<select v-model="shiftCreateForm.ShiftType" required @change="onCreatedShiftTypeChange"><option value="DS">DS - Day Shift</option><option value="NS">NS - Night Shift</option><option value="MS">MS - Mid Shift</option><option value="SS">SS - Straight Shift</option><option value="Flexible">Flexible</option></select></label><label>Status<select v-model="shiftCreateForm.Status" required><option value="Active">Active</option><option value="Inactive">Inactive</option></select></label><label>{{shiftCreateForm.ShiftType==='Flexible'?'Default time in (optional)':'Time in'}}<input v-model="shiftCreateForm.TimeIn" type="time" :required="shiftCreateForm.ShiftType!=='Flexible'"></label><label>{{shiftCreateForm.ShiftType==='Flexible'?'Default time out (optional)':'Time out'}}<input v-model="shiftCreateForm.TimeOut" type="time" :required="shiftCreateForm.ShiftType!=='Flexible'"></label><label>Regular hours<input v-model="shiftCreateForm.RegularHours" type="number" min="0" max="24" step="0.25" required></label><label>Regular OT cap<input v-model="shiftCreateForm.RegularOTCap" type="number" min="0" max="24" step="0.25" required></label><label>Payable DTR days<input v-model="shiftCreateForm.WorkdayCount" type="number" min="1" max="31" step="1" required></label><label>Night Differential<select v-model="shiftCreateForm.NDEnabled"><option value="0">Disabled</option><option value="1">Enabled for this shift code</option></select></label><label v-if="shiftCreateForm.NDEnabled==='1'">ND start time<input v-model="shiftCreateForm.NDStartTime" type="time" required></label><label v-if="shiftCreateForm.NDEnabled==='1'">ND end time<input v-model="shiftCreateForm.NDEndTime" type="time" required></label></div><p v-if="error" class="error">{{error}}</p><footer><button class="secondary" type="button" :disabled="shiftCreateSaving" @click="shiftCreateOpen=false">Cancel</button><button class="primary" :disabled="shiftCreateSaving">{{shiftCreateSaving?'Creating...':'Create and select shift'}}</button></footer></form></dialog>
    <div v-if="policyOpen" class="layer" @click.self="policyOpen=false">
      <form class="modal site-policy-modal attendance-settings-dialog" role="dialog" aria-modal="true" aria-label="Site attendance settings" @submit.prevent="policyTab==='fields'?saveFieldControls():saveSitePolicy()">
        <button class="close" type="button" @click="policyOpen=false">x</button>
        <div class="attendance-settings-header">
          <h3>Site attendance settings</h3>
          <p class="attendance-settings-context"><strong>{{dtr.ClientName}} - {{dtr.SiteName}}</strong><span>{{dayLabel(dtr.PeriodStart)}} to {{dayLabel(dtr.PeriodEnd)}}</span></p>
          <nav class="attendance-policy-tabs" role="tablist" aria-label="Attendance settings"><button type="button" role="tab" :aria-selected="policyTab==='policy'" @click="policyTab='policy'">Site policy</button><button type="button" role="tab" :aria-selected="policyTab==='fields'" @click="policyTab='fields'">Field controls</button></nav>
        </div>
        <div class="attendance-settings-body">
        <template v-if="policyTab==='policy'">
        <section class="policy-section">
          <h4>Work Day Off</h4>
          <label class="policy-switch"><input v-model="sitePolicy.AutoWDOEnabled" type="checkbox" :true-value="1" :false-value="0"><span></span><div><strong>Automatic WDO count</strong><small>When on: {{ cutoffDayCount }} worked calendar dates = 2 WDO, {{ cutoffDayCount - 1 }} = 1 WDO, and fewer = 0. Each automatic WDO posts 8 Rest day hours and 0 Rest day OT.</small></div></label>
          <label class="policy-switch"><input v-model="sitePolicy.SundayWDOOTEnabled" type="checkbox" :true-value="1" :false-value="0"><span></span><div><strong>Sunday WDO OT</strong><small>Each worked Sunday is 1 WDO. Rest day hours follow regular hours; Rest day OT includes regular OT and OT extension. A Special Holiday on a worked Sunday uses the Rest day special holiday fields; a Legal Holiday uses the Legal holiday fields.</small></div></label>
        </section>
        <section class="policy-section">
          <h4>Special Holidays in this cutoff</h4>
          <p class="policy-section-note">Choose which Special Holidays apply to this site. Legal Holidays always follow the Holiday Calendar.</p>
          <SpecialHolidayChoices v-model="siteSpecialHolidays" :disabled="policySaving || !editableRoster" />
        </section>
        <section class="policy-section">
          <h4>Time and attendance</h4>
          <label class="policy-switch"><input v-model="sitePolicy.DayShiftNDEnabled" type="checkbox" :true-value="1" :false-value="0"><span></span><div><strong>Allow Night Differential for Day Shift</strong><small>When on, DS shifts use the standard 10:00 PM-6:00 AM ND window. NS, MS, SS, and Flexible stay based on their shift-code ND settings.</small></div></label>
          <label class="policy-switch"><input v-model="sitePolicy.AutoBreakEnabled" type="checkbox" :true-value="1" :false-value="0"><span></span><div><strong>Automatic break deduction</strong><small>Subtract the break from paid DTR hours once per worked day, including straight duty with augmentation. Payroll will not deduct the break amount again while this is on.</small></div></label>
          <label class="break-minutes">Break minutes per worked day<input v-model.number="sitePolicy.DefaultBreakMinutes" type="number" min="0" max="240" step="1" :disabled="Number(sitePolicy.AutoBreakEnabled)!==1"></label>
        </section>
        <p class="policy-note">Saving recalculates WDO, Sunday WDO OT, selected Special Holidays, and Day Shift ND for existing attendance in this Draft cutoff.</p>
        </template>
        <section v-else class="attendance-field-controls">
          <div class="field-control-intro"><div><h4>Choose editable fields</h4><p>Turn on a field to allow manual entries. Other fields stay automatic.</p></div><button class="field-control-reset" type="button" :disabled="!editableRoster||policySaving||!editableFieldDraft.length" @click="editableFieldDraft=[]">Reset to automatic</button></div>
          <div class="field-control-summary"><span class="field-control-count">{{editableFieldDraft.length}} of {{attendanceControlledFields.length}} editable</span><span>Changes apply to this site</span></div>
          <div class="field-control-groups">
            <fieldset v-for="group in fieldControlGroups" :key="group" class="field-control-group" :disabled="!editableRoster||policySaving"><legend>{{group}}</legend><button v-for="field in attendanceControlledFields.filter(field=>field.group===group)" :key="field.key" type="button" role="switch" :aria-label="field.label" :aria-checked="editableFieldDraft.includes(field.key)" :disabled="!editableRoster||policySaving" class="attendance-field-row" @click="toggleAttendanceField(field.key)"><span class="attendance-field-name">{{field.label}}</span><span class="attendance-field-state">{{editableFieldDraft.includes(field.key)?'Editable':'Automatic'}}</span><span class="attendance-field-toggle" aria-hidden="true"></span></button></fieldset>
          </div>
          <p class="field-control-help">Turning a field off returns it to automatic calculation. Saved payroll records stay protected.</p>
        </section>
        <p v-if="error" class="error">{{error}}</p>
        </div>
        <footer><button class="secondary" type="button" @click="policyOpen=false">Cancel</button><button class="primary" :disabled="policySaving||!editableRoster">{{policySaving?'Saving...':policyTab==='fields'?'Save field controls':'Save policy'}}</button></footer>
      </form>
    </div>
  </div>
  <div v-if="relieverSettingsOpen" class="dtr-attendance-layer reliever-modal-layer"><div class="layer" @click.self="!policySaving&&(relieverSettingsOpen=false)"><form class="modal reliever-settings-modal" @submit.prevent="saveRelieverSettings"><button class="close" type="button" :disabled="policySaving" @click="relieverSettingsOpen=false">x</button><h3>Reliever position settings</h3><p>{{dtr.ClientName}} - {{dtr.SiteName}}</p><label class="policy-switch"><input v-model="relieverSettingDraft" type="checkbox" :true-value="1" :false-value="0"><span></span><div><strong>Allow reliever position and rate override</strong><small>Use the transfer icon button beside an employee to assign their actual work position and matching rates for selected worked dates.</small></div></label><p v-if="error" class="error">{{error}}</p><footer><button class="secondary" type="button" :disabled="policySaving" @click="relieverSettingsOpen=false">Cancel</button><button class="primary" :disabled="policySaving||!editableRoster">{{policySaving?'Saving...':'Save settings'}}</button></footer></form></div></div>
  <div v-if="relieverOpen&&relieverEmployee" class="dtr-attendance-layer reliever-modal-layer"><div class="layer" @click.self="!relieverSaving&&(relieverOpen=false)"><form class="modal reliever-batch-modal" @submit.prevent="saveRelieverPosition"><button class="close" type="button" :disabled="relieverSaving" @click="relieverOpen=false">x</button><h3>Assign reliever position</h3><p><strong>{{relieverEmployee.EmployeeName}}</strong><br>Piliin ang actual position at eksaktong worked dates. Makikita rin sa bawat date ang kasalukuyang naka-save na reliever position.</p><p v-if="Number(sitePolicy.RelieverPositionOverrideEnabled)!==1" class="error">Enable Reliever position settings first.</p><div class="day-grid"><label class="remarks">Actual work position<select v-model="relieverForm.WorkAgencyPositionID" :disabled="Number(sitePolicy.RelieverPositionOverrideEnabled)!==1" required @change="onRelieverPositionChange"><option value="">Select position to view or assign</option><option v-for="position in workPositions" :key="position.SiteRateID" :value="String(position.AgencyPositionID)">{{position.PositionName}} - Payroll PHP {{formatNumber(position.PayrollRegularRate)}} / Billing PHP {{formatNumber(position.BillingRegularRate)}}</option></select></label></div><fieldset class="reliever-date-list"><legend>Worked dates to assign</legend><label v-for="item in relieverDateOptions" :key="item.date" :class="{disabled:!item.worked,assigned:Boolean(item.workPositionName)}"><input v-model="relieverForm.AttendanceDates" type="checkbox" :value="item.date" :disabled="!item.worked"> <span>{{dayLabel(item.date)}}</span><small v-if="item.workPositionName">Saved: {{item.workPositionName}}</small><small v-else>{{item.worked?'No reliever position':'No saved work'}}</small></label></fieldset><p class="hint">When you choose a position, its already-saved dates are automatically checked. Check additional dates only when needed.</p><p v-if="error" class="error">{{error}}</p><footer><button class="secondary" type="button" @click="relieverOpen=false">Cancel</button><button class="primary" :disabled="relieverSaving||Number(sitePolicy.RelieverPositionOverrideEnabled)!==1||!relieverForm.WorkAgencyPositionID||!relieverForm.AttendanceDates?.length">{{relieverSaving?'Applying...':'Apply position'}}</button></footer></form></div></div>
  <DtrImportResultModal :result="importResult" :file-name="importFileName" :sheet-name="importSheetName" :visible="importReportOpen" @close="closeImportResult" @done="finishImportReview" @review="reviewImportedDay" />
  <SystemAlert v-model="employeeAlert" />
</template>

<style>
.dtr-attendance-layer .reliever-settings-row{display:none!important}
.dtr-attendance-layer .reliever-settings-row{display:flex;align-items:center;gap:10px;margin:0 0 12px}.dtr-attendance-layer .reliever-settings-row small{color:var(--theme-muted,#62738d)}.dtr-attendance-layer .reliever-action{min-width:54px}.dtr-attendance-layer .reliever-button{border:1px solid var(--theme-line,#b9ccef);border-radius:7px;background:var(--theme-soft,#eef4ff);color:var(--theme-accent,#1d4bcb);padding:6px 8px;font-weight:800;cursor:pointer}.dtr-attendance-layer .reliever-button:hover{background:var(--theme-soft,#dce9ff)}.dtr-attendance-layer .reliever-settings-modal,.dtr-attendance-layer .reliever-batch-modal{width:min(680px,100%)}
.dtr-attendance-layer .reliever-date-list{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:16px 0 0;padding:12px;border:1px solid var(--theme-line,#dce5f1);border-radius:9px}.dtr-attendance-layer .reliever-date-list legend{padding:0 5px;color:var(--theme-muted,#415372);font-size:12px;font-weight:800}.dtr-attendance-layer .reliever-date-list label{display:grid;grid-template-columns:auto 1fr;gap:4px;align-items:center;padding:8px;border-radius:7px;background:var(--theme-soft,#f6f9ff);color:var(--theme-accent,#294f8c);font-size:12px;font-weight:700;cursor:pointer}.dtr-attendance-layer .reliever-date-list label.disabled{opacity:.45;cursor:not-allowed}.dtr-attendance-layer .reliever-date-list small{grid-column:2;color:var(--theme-muted,#718099);font-size:10px;font-weight:400}@media(max-width:650px){.dtr-attendance-layer .reliever-date-list{grid-template-columns:repeat(2,minmax(0,1fr))}}
.paid-lh-note{padding:12px;background:#fff4ce;color:#714b00;border-radius:8px;font-size:13px}
.dtr-attendance-layer .employee-modal{min-width:0;overflow-x:hidden}
.dtr-attendance-layer .employee-modal .picker-tools{display:grid;grid-template-columns:minmax(0,1fr) auto}
.dtr-attendance-layer .employee-modal .picker-tools input{width:100%;min-width:0}
.dtr-attendance-layer .employee-modal .employee-option{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;padding:14px}
.dtr-attendance-layer .employee-modal .employee-info{min-width:0;overflow-wrap:anywhere}
.dtr-attendance-layer .employee-modal .employee-info strong{display:block;color:var(--theme-ink,#142f58)}
.dtr-attendance-layer .employee-modal .employee-option-actions{display:grid;grid-template-columns:170px 88px;align-items:center;gap:12px}
.dtr-attendance-layer .employee-modal .employee-option .permanent-switch{position:relative;display:inline-flex;align-items:center;justify-self:start;padding:0;margin:0;min-height:42px}
.dtr-attendance-layer .employee-modal .permanent-switch input{inset:0;width:1px;height:1px;min-height:0;margin:0;padding:0;border:0;clip-path:inset(50%)}
.dtr-attendance-layer .employee-modal .permanent-switch span{flex:none;margin:0}
.dtr-attendance-layer .employee-modal .permanent-switch input:focus-visible+span{outline:2px solid #2867d8;outline-offset:3px}
.dtr-attendance-layer .employee-modal .employee-option .employee-add{box-sizing:border-box;display:inline-flex;justify-content:center;align-items:center;width:88px;min-width:0;height:42px;margin:0;border:1px solid #2867d8;background:#2867d8;color:#fff;text-align:center;white-space:nowrap;padding:8px 10px}
.dtr-attendance-layer .employee-modal .employee-option .employee-add:hover{background:#1d4fba}
.dtr-attendance-layer .employee-modal .employee-option .employee-add.employee-added{background:var(--theme-soft,#f3f6fb);color:var(--theme-muted,#526683);border-color:var(--theme-line,#d4deed)}
.dtr-attendance-layer .employee-modal .employee-option .employee-add.employee-added:hover{background:var(--theme-soft,#e8eef7)}
.dtr-attendance-layer .employee-modal .employee-option .employee-add:disabled{opacity:.55;cursor:wait}
@media(max-width:600px){
  .dtr-attendance-layer .employee-modal .picker-tools{grid-template-columns:minmax(0,1fr) auto}
  .dtr-attendance-layer .employee-modal .employee-option{grid-template-columns:minmax(0,1fr);gap:10px}
  .dtr-attendance-layer .employee-modal .employee-option-actions{grid-template-columns:minmax(0,1fr) 88px}
}
.day-cell button.status-suspended{background:var(--theme-soft,#fae8ff);color:var(--theme-muted,#86198f)}.legend-suspended{background:#a21caf}

.controlled-attendance-field>span{display:flex;align-items:center;justify-content:space-between;gap:5px}.controlled-attendance-field small{font-size:.58rem;font-weight:600;color:var(--theme-muted,#8494aa)}.controlled-attendance-field small.manual{color:#a56d19}.controlled-attendance-field input[readonly]{background:var(--theme-soft,#f1f5fa);color:var(--theme-muted,#6b819f)}.controlled-attendance-field .reset-field{border:0;background:transparent;padding:0;color:var(--theme-accent,#2563eb);text-align:left;font-size:.65rem;cursor:pointer}.attendance-time-preview{margin-top:18px;padding:13px 15px;border:1px solid var(--theme-line,#c9dafa);background:var(--theme-soft,#f0f6ff);border-radius:9px;font-size:.78rem}.attendance-time-preview p{font-size:.78rem;line-height:1.6;margin:7px 0}.attendance-time-preview small{color:var(--theme-muted,#627b9d);font-size:.69rem}
</style>
<style scoped>
.day-cell button.status-late{background:#fff0db;color:#9a4b00;box-shadow:inset 0 -3px 0 #f97316}
.day-cell button.status-half-day{background:var(--theme-soft,#e8edf5);color:var(--theme-ink,#233044);box-shadow:inset 0 -3px 0 #475569}
.day-cell button.status-absent{background:#fee2e2;color:#991b1b}.day-cell button.status-on-leave{background:var(--theme-soft,#ede9fe);color:var(--theme-accent,#5b21b6)}.day-cell button.status-vacation-leave{background:#fef3c7;color:#854d0e}.day-cell button.status-holiday{background:#fef3c7;color:#92400e}.day-cell button.status-rest-day{background:var(--theme-soft,#e0f2fe);color:var(--theme-accent,#075985)}.day-cell button.status-reliever{background:#d1fae5;color:#065f46}.day-cell button.status-sick-leave{background:#ffe4e6;color:#9f1239}
.day-cell button.outside-deployment{background:var(--theme-soft,#f1f5f9)!important;color:var(--theme-muted,#94a3b8)!important;cursor:not-allowed}.day-cell button.outside-deployment small{color:var(--theme-muted,#94a3b8)!important}
.attendance-status-legend{display:flex;flex-wrap:wrap;gap:8px 14px;margin:0 0 10px;font-size:11px;color:var(--theme-muted,#526b91)}
.attendance-status-legend span{display:inline-flex;align-items:center;gap:5px}
.attendance-status-legend i{display:inline-block;width:12px;height:12px;border-radius:3px}
.legend-absent{background:#ef4444}.legend-late{background:#f97316}.legend-half-day{background:#64748b}.legend-on-leave{background:#8b5cf6}.legend-vacation-leave{background:#eab308}.legend-holiday{background:#f59e0b}.legend-rest-day{background:#0ea5e9}.legend-reliever{background:#10b981}.legend-sick-leave{background:#e11d48}
.details-icon{display:inline-flex;align-items:center;justify-content:center;width:46px;min-width:46px;height:42px;padding:0!important}
.details-icon svg,.reliever-button svg{display:block;width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.reliever-button{display:inline-flex;align-items:center;justify-content:center}
</style>
<style>
.dtr-attendance-layer{position:fixed;z-index:60;inset:0;background:rgba(14,28,55,.30);padding:18px;font-family:'Plus Jakarta Sans','Inter',system-ui,-apple-system,'Segoe UI',sans-serif}.dtr-attendance-layer .workspace{position:relative;height:100%;box-sizing:border-box;padding:28px;background:var(--theme-soft,#f8faff);border-radius:16px;overflow:auto}.dtr-attendance-layer .close{position:absolute;right:20px;top:13px;border:0;background:transparent;font-family:inherit;font-size:26px;cursor:pointer;color:var(--theme-ink,#12345d)}.dtr-attendance-layer header p{margin:0 0 7px;color:var(--theme-accent,#4975bd);font-size:12px;font-weight:800;letter-spacing:.08em}.dtr-attendance-layer h2,.dtr-attendance-layer h3{margin:0;color:var(--theme-ink,#112f5c)}.dtr-attendance-layer header span,.dtr-attendance-layer .modal>p{display:block;margin-top:7px;color:var(--theme-muted,#64738d)}.dtr-attendance-layer .toolbar,.dtr-attendance-layer .picker-tools{display:flex;gap:10px;margin:24px 0 12px}.dtr-attendance-layer .toolbar input,.dtr-attendance-layer .picker-tools input{width:min(560px,100%)}.dtr-attendance-layer input,.dtr-attendance-layer select,.dtr-attendance-layer textarea{box-sizing:border-box;min-height:42px;border:1px solid var(--theme-line,#cfdaeb);border-radius:8px;background:var(--theme-surface,#fff);color:var(--theme-ink,#1f3b66);font:inherit;padding:0 12px}.dtr-attendance-layer textarea{min-height:74px;padding:10px}.dtr-attendance-layer .primary,.dtr-attendance-layer .secondary{border:1px solid var(--theme-line,#d4deed);border-radius:8px;padding:10px 14px;background:var(--theme-surface,#fff);color:var(--theme-accent,#1d4bcb);font:inherit;font-weight:700;cursor:pointer}.dtr-attendance-layer .primary{background:#2867d8;border-color:#2867d8;color:#fff}.dtr-attendance-layer .hint{margin:0 0 14px;color:var(--theme-muted,#60718f)}.dtr-attendance-layer .error{color:#b42318}.dtr-attendance-layer .table-wrap{overflow:auto;border:1px solid var(--theme-line,#dce5f1);border-radius:12px;background:var(--theme-surface,#fff)}.dtr-attendance-layer .cutoff-table{border-collapse:collapse;min-width:2350px;width:max-content}.dtr-attendance-layer .cutoff-table th,.dtr-attendance-layer .cutoff-table td{border:1px solid var(--theme-line,#b9c0c7);padding:9px 11px;text-align:center;white-space:nowrap}.dtr-attendance-layer .cutoff-table thead th{background:#fff700;color:var(--theme-ink,#101820);font-size:12px;text-transform:uppercase}.dtr-attendance-layer .cutoff-table th small,.dtr-attendance-layer .cutoff-table td small{display:block;margin-top:4px;font-size:11px}.dtr-attendance-layer .cutoff-table .row-number{min-width:34px}.dtr-attendance-layer .cutoff-table .person{min-width:240px;text-align:left}.dtr-attendance-layer .cutoff-table .person small{color:var(--theme-muted,#536987)}.dtr-attendance-layer .cutoff-table .day-head{min-width:54px}.dtr-attendance-layer .cutoff-table .day-cell{padding:0;min-width:78px}.dtr-attendance-layer .day-cell button{display:block;box-sizing:border-box;width:100%;min-height:67px;border:0;background:var(--theme-surface,#fff);color:var(--theme-ink,#142f58);padding:7px;cursor:pointer}.dtr-attendance-layer .day-cell button:hover{background:var(--theme-soft,#edf4ff)}.dtr-attendance-layer .day-cell small{color:var(--theme-muted,#526b91);white-space:normal}.dtr-attendance-layer .shift-tag{font-weight:800;color:var(--theme-accent,#1947cb)}.dtr-attendance-layer tfoot th{background:#c6dfb5;color:#132919}.dtr-attendance-layer .empty{padding:40px!important;color:var(--theme-muted,#6b7b92)}.dtr-attendance-layer .layer{position:fixed;z-index:70;inset:0;display:grid;place-items:center;padding:20px;background:rgba(14,28,55,.38)}.dtr-attendance-layer .modal{position:relative;box-sizing:border-box;width:min(820px,100%);max-height:90vh;overflow:auto;padding:28px;background:var(--theme-surface,#fff);border-radius:15px}.dtr-attendance-layer .employee-list{border:1px solid var(--theme-line,#dce5f1);border-radius:9px;overflow:auto;max-height:420px}.dtr-attendance-layer .employee-list button{display:block;width:100%;border:0;border-bottom:1px solid var(--theme-line,#e4ebf5);background:var(--theme-surface,#fff);padding:14px;text-align:left;cursor:pointer}.dtr-attendance-layer .employee-list button:hover{background:var(--theme-soft,#f1f5ff)}.dtr-attendance-layer .employee-list span{display:block;margin-top:5px;color:var(--theme-muted,#63738d);font-size:13px}.dtr-attendance-layer .employee-list p{padding:12px;color:var(--theme-muted,#718099)}.dtr-attendance-layer .attendance-modal{width:min(1080px,100%)}.dtr-attendance-layer .day-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:18px}.dtr-attendance-layer .day-grid label{color:var(--theme-muted,#415372);font-size:12px;font-weight:800}.dtr-attendance-layer .day-grid input,.dtr-attendance-layer .day-grid select,.dtr-attendance-layer .day-grid textarea{width:100%;margin-top:5px}.dtr-attendance-layer .remarks{grid-column:span 3}.dtr-attendance-layer footer{display:flex;justify-content:flex-end;gap:10px;margin-top:22px}@media(max-width:760px){.dtr-attendance-layer{padding:0}.dtr-attendance-layer .workspace{border-radius:0;padding:20px}.dtr-attendance-layer .toolbar,.dtr-attendance-layer .picker-tools{flex-wrap:wrap}.dtr-attendance-layer .day-grid{grid-template-columns:1fr}.dtr-attendance-layer .remarks{grid-column:auto}}
</style>
<style>
.dtr-attendance-layer .site-policy-modal{width:min(760px,100%)}
.dtr-attendance-layer .policy-section{margin-top:18px;padding:17px 18px;border:1px solid var(--theme-line,#dce5f1);border-radius:12px;background:var(--theme-soft,#f8faff)}
.dtr-attendance-layer .policy-section h4{margin:0;color:var(--theme-ink,#173762);font-size:15px}
.dtr-attendance-layer .policy-section-note{margin:5px 0 0!important;color:var(--theme-muted,#62738d)!important;font-size:12px;line-height:1.45}
.dtr-attendance-layer .policy-switch{display:grid;grid-template-columns:34px minmax(0,1fr);gap:12px;align-items:start;margin-top:16px;cursor:pointer;color:var(--theme-ink,#284664)}
.dtr-attendance-layer .policy-switch input{position:absolute;opacity:0;pointer-events:none}
.dtr-attendance-layer .policy-switch>span{position:relative;display:block;width:32px;min-height:18px;margin-top:3px;padding:0;border:0;border-radius:999px;background:#b9c5d7;transition:.15s}
.dtr-attendance-layer .policy-switch>span::after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--theme-surface,#fff);transition:.15s}
.dtr-attendance-layer .policy-switch input:checked+span{background:#24844e}.dtr-attendance-layer .policy-switch input:checked+span::after{transform:translateX(14px)}
.dtr-attendance-layer .policy-switch strong,.dtr-attendance-layer .policy-switch small{display:block}.dtr-attendance-layer .policy-switch small{margin-top:4px;color:var(--theme-muted,#62738d);line-height:1.45}
.dtr-attendance-layer .special-holiday-list{display:grid;gap:8px;margin-top:13px}.dtr-attendance-layer .special-holiday-option{display:flex;align-items:flex-start;gap:10px;padding:11px 12px;border:1px solid var(--theme-line,#d9e4f4);border-radius:9px;background:var(--theme-surface,#fff);cursor:pointer}.dtr-attendance-layer .special-holiday-option input{width:16px;height:16px;min-height:16px;margin:3px 0 0;padding:0;border-radius:4px;accent-color:#2867d8}.dtr-attendance-layer .special-holiday-option strong,.dtr-attendance-layer .special-holiday-option small{display:block}.dtr-attendance-layer .special-holiday-option strong{color:var(--theme-ink,#243f67);font-size:13px}.dtr-attendance-layer .special-holiday-option small{margin-top:3px;color:var(--theme-muted,#6c7d95);font-size:11px}.dtr-attendance-layer .policy-empty{margin:13px 0 0!important;padding:11px 12px;border-radius:8px;background:var(--theme-surface,#fff);color:var(--theme-muted,#728198)!important;font-size:12px}
.dtr-attendance-layer .break-minutes{display:block;margin-top:16px;color:var(--theme-muted,#415372);font-size:12px;font-weight:800}.dtr-attendance-layer .break-minutes input{display:block;width:170px;margin-top:6px}.dtr-attendance-layer .policy-note{margin:20px 0 0!important;padding:12px;border-radius:8px;background:var(--theme-soft,#eef5ff);color:var(--theme-muted,#405d82)!important;font-size:12px;line-height:1.45}
</style>
<style>
.dtr-attendance-layer .day-cell button.shift-ds{background:#e0ad16;color:var(--theme-ink,#172033)}
.dtr-attendance-layer .day-cell button.status-reliever{background:#e7f7f1;color:#08765e}
.dtr-attendance-layer .day-cell .elsewhere-badge{display:block;color:#08765e;font-size:8px;font-weight:800}
.dtr-attendance-layer .reliever-elsewhere-note{padding:10px 12px;border:1px solid #a7ddca;border-radius:8px;background:#eefaf5;color:#17614c;font-size:13px}
.dtr-attendance-layer .day-cell button.shift-ns{background:#356aa8;color:#fff}
.dtr-attendance-layer .day-cell button.shift-ss{background:#2f7a52;color:#fff}
.dtr-attendance-layer .day-cell button.shift-ds small{color:var(--theme-ink,#27364e)}
.dtr-attendance-layer .day-cell button.shift-ns small,.dtr-attendance-layer .day-cell button.shift-ss small{color:#f4f8ff}
.dtr-attendance-layer .day-cell button.shift-ds:hover,.dtr-attendance-layer .day-cell button.shift-ns:hover,.dtr-attendance-layer .day-cell button.shift-ss:hover{filter:brightness(1.08)}
.dtr-attendance-layer .cutoff-table thead .holiday-day-head{box-shadow:inset 0 -4px 0 #b45309}.dtr-attendance-layer .cutoff-table thead .holiday-day-head small{color:#92400e;font-weight:900;margin-top:2px}
</style>
<style>
.dtr-attendance-layer .remove-list{border:1px solid var(--theme-line,#dce5f1);border-radius:9px;overflow:auto;max-height:420px}.dtr-attendance-layer .remove-person{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px;border-bottom:1px solid var(--theme-line,#e4ebf5)}.dtr-attendance-layer .remove-person:last-child{border-bottom:0}.dtr-attendance-layer .remove-person strong,.dtr-attendance-layer .remove-person span{display:block}.dtr-attendance-layer .remove-person span{margin-top:5px;color:var(--theme-muted,#63738d);font-size:13px}.dtr-attendance-layer .remove-person button{color:#b42318;border-color:#efc5c0;white-space:nowrap}.dtr-attendance-layer .remove-person button:disabled{cursor:wait;opacity:.65}@media(max-width:600px){.dtr-attendance-layer .remove-person{align-items:flex-start;flex-direction:column;gap:10px}}
</style>
<style>
.dtr-attendance-layer .permanent-switch{display:inline-flex;align-items:center;gap:6px;color:#52705d;font-size:11px;font-style:normal;font-weight:800;cursor:pointer}.dtr-attendance-layer .permanent-switch input{position:absolute;opacity:0;pointer-events:none}.dtr-attendance-layer .permanent-switch span{position:relative;display:inline-block;width:30px;min-height:16px;padding:0;border:0;border-radius:999px;background:#b9c5d7;transition:.15s}.dtr-attendance-layer .permanent-switch span::after{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:var(--theme-surface,#fff);transition:.15s}.dtr-attendance-layer .permanent-switch input:checked+span{background:#24844e}.dtr-attendance-layer .permanent-switch input:checked+span::after{transform:translateX(14px)}.dtr-attendance-layer .permanent-switch input:disabled+span{opacity:.55}.dtr-attendance-layer .permanent-switch em{font-style:normal}.dtr-attendance-layer .permanent-hint{margin:-3px 0 12px!important;font-size:12px;color:#52705d!important}.dtr-attendance-layer .employee-option{display:flex;align-items:center;border-bottom:1px solid var(--theme-line,#e4ebf5)}.dtr-attendance-layer .employee-option:last-of-type{border-bottom:0}.dtr-attendance-layer .employee-option button{flex:1;border-bottom:0}.dtr-attendance-layer .employee-option .permanent-switch{padding:14px 16px;white-space:nowrap}.dtr-attendance-layer .employee-details-modal{width:min(760px,100%)}.dtr-attendance-layer .employee-details-list{border:1px solid var(--theme-line,#dce5f1);border-radius:9px;overflow:auto;max-height:440px}.dtr-attendance-layer .employee-details-list article{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:14px;padding:14px;border-bottom:1px solid var(--theme-line,#e4ebf5)}.dtr-attendance-layer .employee-details-list article:last-child{border-bottom:0}.dtr-attendance-layer .employee-details-list strong,.dtr-attendance-layer .employee-details-list span{display:block}.dtr-attendance-layer .employee-details-list article>div>span{margin-top:5px;color:var(--theme-muted,#63738d);font-size:12px}.dtr-attendance-layer .detail-type{padding:4px 8px;border-radius:999px;background:var(--theme-soft,#e0e7ff);color:var(--theme-accent,#3730a3);font-size:11px;font-weight:800}.dtr-attendance-layer .detail-type--reliever{background:#fef3c7;color:#92400e}.dtr-attendance-layer .details-icon{white-space:nowrap}@media(max-width:600px){.dtr-attendance-layer .employee-details-list article{grid-template-columns:1fr;gap:8px;align-items:flex-start}}
.dtr-attendance-layer .employee-details-modal .permanent-switch{position:relative;white-space:nowrap}
.dtr-attendance-layer .employee-details-modal .permanent-switch input:focus-visible+span{outline:2px solid #2867d8;outline-offset:3px}
.dtr-attendance-layer .employee-details-modal .permanent-switch:has(input:disabled){cursor:not-allowed}
/* Compact printable DTR layout; all columns stay in the natural scroll flow. */
.dtr-attendance-layer .cutoff-table{min-width:1500px!important;font-size:10px}
.dtr-attendance-layer .cutoff-table .person{min-width:160px!important;width:160px;max-width:160px;white-space:normal!important}
.dtr-attendance-layer .cutoff-table .day-head{min-width:42px!important;width:42px}
.dtr-attendance-layer .cutoff-table .day-cell{min-width:42px!important;width:42px}
.dtr-attendance-layer .day-cell button{min-height:54px;padding:5px 2px;font-size:10px}
.dtr-attendance-layer .cutoff-table td:nth-child(3){min-width:76px;width:76px;white-space:normal!important}
.dtr-attendance-layer .cutoff-table th,.dtr-attendance-layer .cutoff-table td{padding:7px 5px}
.dtr-attendance-layer .cutoff-table .type-select{width:78px!important;font-size:10px}
.dtr-attendance-layer .shift-tag{min-width:56px!important}
.dtr-attendance-layer .cutoff-table thead .pinned-summary,.dtr-attendance-layer .cutoff-table thead .pinned-total-days{font-size:10px;white-space:normal;line-height:1.15}
.dtr-attendance-layer .signature,.dtr-attendance-layer .signature-cell{min-width:80px!important;width:80px}
.dtr-attendance-layer .pinned-total-days{right:543px!important;min-width:60px!important;width:60px!important}
.dtr-attendance-layer .pinned-signature,.dtr-attendance-layer .pinned-summary,.dtr-attendance-layer .pinned-total-days{position:static!important;right:auto!important;z-index:auto!important}
.dtr-attendance-layer .cutoff-table thead th{font-size:10px;line-height:1.1}
</style>
<style>
.dtr-attendance-layer .shift-combobox{position:relative}.dtr-attendance-layer .shift-suggestions{position:absolute;z-index:2;top:calc(100% + 4px);left:0;right:0;max-height:210px;overflow:auto;border:1px solid var(--theme-line,#dce5f1);border-radius:8px;background:var(--theme-surface,#fff);box-shadow:0 8px 20px rgba(27,52,92,.16)}.dtr-attendance-layer .shift-suggestions button{display:block;width:100%;border:0;border-bottom:1px solid var(--theme-line,#e5ebf4);background:var(--theme-surface,#fff);padding:11px 12px;text-align:left;color:var(--theme-ink,#19375f);cursor:pointer}.dtr-attendance-layer .shift-suggestions button:hover{background:var(--theme-soft,#eaf1ff)}.dtr-attendance-layer .shift-suggestions span{display:block;margin-top:3px;color:var(--theme-muted,#61738f);font-size:12px}.dtr-attendance-layer .shift-suggestions p{padding:0 12px;color:var(--theme-muted,#64738d)}
.dtr-attendance-layer .shift-suggestions .create-shift-option{background:var(--theme-soft,#eef5ff);color:var(--theme-accent,#1d4bcb)}.dtr-attendance-layer .shift-suggestions .create-shift-option:hover{background:var(--theme-soft,#dfeaff)}.dtr-attendance-layer .shift-create-modal{width:min(900px,100%)}
.dtr-attendance-layer .shift-suggestions .manual-shift-option{background:var(--theme-soft,#f7f9fc);border-bottom:1px solid var(--theme-line,#cfdced);color:var(--theme-accent,#183e78)}.dtr-attendance-layer .shift-suggestions .manual-shift-option:hover{background:var(--theme-soft,#eaf2ff)}.dtr-attendance-layer .shift-suggestions .manual-shift-option strong{display:flex;align-items:center;gap:7px}.dtr-attendance-layer .shift-suggestions .manual-shift-option strong:before{content:'—';display:grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--theme-soft,#dce8fb);color:var(--theme-accent,#245bb7);font-weight:900}.dtr-attendance-layer .selected-shift.manual-selection{background:var(--theme-soft,#f1f5f9);color:var(--theme-muted,#334c6d)!important}.dtr-attendance-layer .primary.manual-primary{background:#24559f;border-color:#24559f}
</style>
<style>
.dtr-attendance-layer .cutoff-table .day-hours{background:#fff700;color:var(--theme-ink,#101820);font-size:11px}.dtr-attendance-layer .cutoff-table .type-select{min-height:32px;width:96px;padding:0 7px;border-radius:999px;background:var(--theme-soft,#e7edff);color:var(--theme-accent,#2d4ac6);font-size:11px;font-weight:800}.dtr-attendance-layer .shift-tag{min-width:78px}.dtr-attendance-layer .signature{min-width:150px}.dtr-attendance-layer .signature-cell{min-width:150px;height:62px}.dtr-attendance-layer .pinned-signature,.dtr-attendance-layer .pinned-summary,.dtr-attendance-layer .pinned-total-days{position:sticky;background:var(--theme-surface,#fff);z-index:3}.dtr-attendance-layer .pinned-signature{right:0}.dtr-attendance-layer .pinned-total-days{right:768px;min-width:78px}.dtr-attendance-layer thead .pinned-signature,.dtr-attendance-layer thead .pinned-summary,.dtr-attendance-layer thead .pinned-total-days{background:#fff700;z-index:5}.dtr-attendance-layer tfoot .pinned-signature,.dtr-attendance-layer tfoot .pinned-summary,.dtr-attendance-layer tfoot .pinned-total-days{background:#c6dfb5;z-index:4}.dtr-attendance-layer .batch-plus{margin-left:7px;border:0;border-radius:50%;width:23px;height:23px;background:#2867d8;color:#fff;font-size:18px;line-height:20px;font-weight:800;cursor:pointer}.dtr-attendance-layer .batch-plus:hover{background:#174cb7}.dtr-attendance-layer .batch-modal label{display:block;margin-top:20px;color:var(--theme-muted,#415372);font-size:12px;font-weight:800}.dtr-attendance-layer .batch-modal input{display:block;width:100%;margin-top:6px}.dtr-attendance-layer .batch-modal .only-empty{display:flex;align-items:center;gap:8px;font-size:14px}.dtr-attendance-layer .batch-modal .only-empty input{width:16px;min-height:16px;margin:0}.dtr-attendance-layer .shift-results{max-height:220px;overflow:auto;border:1px solid var(--theme-line,#dce5f1);border-radius:8px;margin-top:8px}.dtr-attendance-layer .shift-results button{display:block;width:100%;border:0;border-bottom:1px solid var(--theme-line,#e5ebf4);background:var(--theme-surface,#fff);padding:11px 12px;text-align:left;color:var(--theme-ink,#19375f);cursor:pointer}.dtr-attendance-layer .shift-results button:hover,.dtr-attendance-layer .shift-results button.selected{background:var(--theme-soft,#eaf1ff)}.dtr-attendance-layer .shift-results span{display:block;margin-top:3px;color:var(--theme-muted,#61738f);font-size:12px}.dtr-attendance-layer .shift-results p{padding:0 12px;color:var(--theme-muted,#64738d)}.dtr-attendance-layer .selected-shift{padding:10px 12px;border-radius:8px;background:var(--theme-soft,#eaf1ff);color:var(--theme-accent,#1f4aa2)!important}
</style>
<style>
/* Keep the common DTR view visible through WDO before horizontal scrolling. */
.dtr-attendance-layer .cutoff-table{min-width:0!important;font-size:9px}
.dtr-attendance-layer .cutoff-table th,.dtr-attendance-layer .cutoff-table td{padding:5px 3px}
.dtr-attendance-layer .cutoff-table .row-number{min-width:28px;width:28px}
.dtr-attendance-layer .cutoff-table .person{min-width:132px!important;width:132px;max-width:132px}
.dtr-attendance-layer .cutoff-table td:nth-child(3){min-width:56px;width:56px}
.dtr-attendance-layer .cutoff-table .type-select{width:64px!important;min-height:28px;padding:0 4px;font-size:9px}
.dtr-attendance-layer .cutoff-table .shift-tag{min-width:45px!important;width:45px;font-size:9px}
.dtr-attendance-layer .batch-plus{width:20px;height:20px;margin-left:3px;font-size:15px;line-height:18px}
.dtr-attendance-layer .cutoff-table .day-head,.dtr-attendance-layer .cutoff-table .day-cell{min-width:36px!important;width:36px}
.dtr-attendance-layer .day-cell button{min-height:48px;padding:4px 1px;font-size:9px}
.dtr-attendance-layer .day-cell small{font-size:8px}
/* Columns after the 16 date cells: Total Days, Regular, OT, OT Ext, Night Diff, WDO. */
.dtr-attendance-layer .cutoff-table th:nth-child(22),.dtr-attendance-layer .cutoff-table td:nth-child(22){min-width:48px;width:48px}
.dtr-attendance-layer .cutoff-table th:nth-child(23),.dtr-attendance-layer .cutoff-table td:nth-child(23){min-width:54px;width:54px}
.dtr-attendance-layer .cutoff-table th:nth-child(24),.dtr-attendance-layer .cutoff-table td:nth-child(24){min-width:50px;width:50px}
.dtr-attendance-layer .cutoff-table th:nth-child(25),.dtr-attendance-layer .cutoff-table td:nth-child(25),.dtr-attendance-layer .cutoff-table th:nth-child(26),.dtr-attendance-layer .cutoff-table td:nth-child(26){min-width:46px;width:46px}
.dtr-attendance-layer .cutoff-table th:nth-child(27),.dtr-attendance-layer .cutoff-table td:nth-child(27){min-width:38px;width:38px}
</style>
<style>
.dtr-attendance-layer .import-modal{width:min(860px,100%)}
.dtr-attendance-layer .file-picker{display:block;margin-top:18px;color:var(--theme-muted,#415372);font-size:12px;font-weight:800}
.dtr-attendance-layer .file-picker input{display:block;width:100%;margin-top:7px;padding:9px}
.dtr-attendance-layer .file-drop{position:relative;margin-top:18px;border:2px dashed #aabddd;border-radius:10px;background:var(--theme-soft,#f8fbff);transition:.16s ease}
.dtr-attendance-layer .file-drop:hover,.dtr-attendance-layer .file-drop.dragging{border-color:#2867d8;background:var(--theme-soft,#eaf2ff)}
.dtr-attendance-layer .file-drop label{display:flex;min-height:116px;box-sizing:border-box;align-items:center;justify-content:center;flex-direction:column;gap:6px;padding:18px;cursor:pointer;color:var(--theme-accent,#1d4b9a);text-align:center}
.dtr-attendance-layer .file-drop label strong{font-size:15px}.dtr-attendance-layer .file-drop label span{color:var(--theme-muted,#64738d);font-size:13px}
.dtr-attendance-layer .file-drop input{position:absolute;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none}
.dtr-attendance-layer .import-file{padding:10px 12px;border-radius:8px;background:var(--theme-soft,#edf4ff);color:var(--theme-accent,#294f8c)!important}
.dtr-attendance-layer .import-preview{margin-top:14px;border:1px solid var(--theme-line,#dce5f1);border-radius:8px;overflow:auto}
.dtr-attendance-layer .import-preview>strong{display:block;padding:9px 11px;background:var(--theme-soft,#f5f8fd);color:var(--theme-muted,#415372);font-size:12px}
.dtr-attendance-layer .import-preview table{width:100%;border-collapse:collapse;font-size:12px}
.dtr-attendance-layer .import-preview th,.dtr-attendance-layer .import-preview td{padding:8px 10px;border-top:1px solid var(--theme-line,#e2e8f2);text-align:left;white-space:nowrap}
</style>

<style>
/* Employee List modal pattern: dim overlay, neutral panel, white content cards. */
.dtr-attendance-layer .layer{padding:16px;background:rgba(15,23,42,.58)}
.dtr-attendance-layer .modal{
  display:grid;
  width:min(100%,760px);
  max-height:90vh;
  gap:16px;
  padding:30px;
  overflow-x:hidden;
  overflow-y:auto;
  border:0;
  border-radius:16px;
  background:var(--theme-soft,#f7f9fc);
  box-shadow:0 24px 60px rgba(15,23,42,.24);
  animation:none;
}
.dtr-attendance-layer .modal::before{display:none}
.dtr-attendance-layer .modal h3{margin:0 0 4px;padding-right:42px;color:var(--theme-ink,#14233c);font-size:1.55rem;line-height:1.2;letter-spacing:0}
.dtr-attendance-layer .modal>p{margin:-8px 0 0;color:var(--theme-muted,#64748b);font-size:.86rem;line-height:1.5}
.dtr-attendance-layer .modal .close{
  top:12px;
  right:12px;
  display:grid;
  width:36px;
  height:36px;
  place-items:center;
  padding:0;
  border:0;
  border-radius:9px;
  background:transparent;
  color:var(--theme-muted,#53657d);
  font-size:0;
  transform:none;
}
.dtr-attendance-layer .modal .close::before{content:'\00d7';font-size:1.35rem;font-weight:500}
.dtr-attendance-layer .modal .close:hover{background:var(--theme-soft,#edf3fa);color:var(--theme-ink,#17375f);transform:none}
.dtr-attendance-layer .modal .close:focus-visible{border:0;outline:3px solid rgba(46,99,212,.2);outline-offset:2px}
.dtr-attendance-layer .modal input,.dtr-attendance-layer .modal select,.dtr-attendance-layer .modal textarea{
  box-sizing:border-box;
  width:100%;
  max-width:100%;
  min-height:44px;
  border:1px solid var(--theme-line,#cfd8e6);
  border-radius:8px;
  background:var(--theme-surface,#fff);
  color:var(--theme-ink,#172033);
}
.dtr-attendance-layer .modal input:focus,.dtr-attendance-layer .modal select:focus,.dtr-attendance-layer .modal textarea:focus{border-color:#7798d0;box-shadow:0 0 0 3px rgba(35,73,230,.1);outline:0}
.dtr-attendance-layer .modal footer{
  position:sticky;
  z-index:3;
  bottom:-30px;
  margin:0 -30px -30px;
  padding:15px 30px;
  border-top:1px solid var(--theme-line,#dce4ef);
  background:var(--theme-surface,#fff);
  box-shadow:0 -8px 20px rgba(30,54,85,.07);
}
.dtr-attendance-layer .modal footer .primary,.dtr-attendance-layer .modal footer .secondary{min-height:42px;padding:9px 17px;border-radius:9px;font-weight:800;box-shadow:none}
.dtr-attendance-layer .modal footer .secondary{border-color:var(--theme-line,#c5d0df);background:var(--theme-soft,#f8fafc);color:var(--theme-muted,#334e6f)}
.dtr-attendance-layer .modal footer .secondary:hover{border-color:#94a8c2;background:var(--theme-soft,#eef3f8)}

.dtr-attendance-layer .site-policy-modal,.dtr-attendance-layer .attendance-modal,.dtr-attendance-layer .employee-modal,.dtr-attendance-layer .remove-people-modal,.dtr-attendance-layer .import-modal,.dtr-attendance-layer .shift-create-modal{width:min(100%,980px)}
.dtr-attendance-layer .batch-modal,.dtr-attendance-layer .reliever-batch-modal{width:min(100%,760px)}
.dtr-attendance-layer .employee-details-modal{width:min(100%,780px)}
.dtr-attendance-layer .reliever-settings-modal{width:min(100%,650px)}
.dtr-attendance-layer .site-policy-modal .policy-section,
.dtr-attendance-layer .attendance-modal .day-grid,
.dtr-attendance-layer .reliever-settings-modal>.policy-switch,
.dtr-attendance-layer .batch-modal>label{
  margin-top:0;
  padding:18px;
  border:1px solid var(--theme-line,#dce4ef);
  border-radius:14px;
  background:var(--theme-surface,#fff);
  box-shadow:0 4px 14px rgba(30,54,85,.035);
}
.dtr-attendance-layer .site-policy-modal .policy-switch{padding:12px;border:1px solid var(--theme-line,#edf1f6);border-radius:10px;background:var(--theme-soft,#f8fafc);box-shadow:none}
.dtr-attendance-layer .site-policy-modal .policy-switch:hover{border-color:var(--theme-line,#cbd8e9);background:var(--theme-soft,#f8fbff);box-shadow:none}
.dtr-attendance-layer .employee-list,.dtr-attendance-layer .remove-list,.dtr-attendance-layer .employee-details-list,.dtr-attendance-layer .reliever-date-list{margin-top:0;border:1px solid var(--theme-line,#dce4ef);border-radius:14px;background:var(--theme-surface,#fff);box-shadow:0 4px 14px rgba(30,54,85,.035)}
.dtr-attendance-layer .employee-details-list{gap:0;padding:0}
.dtr-attendance-layer .employee-details-list article{border:0!important;border-bottom:1px solid var(--theme-line,#edf1f6)!important;border-radius:0;background:var(--theme-surface,#fff);box-shadow:none}
.dtr-attendance-layer .employee-details-list article:last-child{border-bottom:0!important}
.dtr-attendance-layer .file-drop{margin-top:0;background:var(--theme-surface,#fff)}
.dtr-attendance-layer .batch-modal .shift-suggestions{position:static;max-height:270px;box-shadow:none}
.dtr-attendance-layer .batch-modal .selected-shift,.dtr-attendance-layer .batch-modal .hint{margin:0}

/* Equal header geometry and compact columns through Late and Undertime. */
.dtr-attendance-layer .cutoff-table{table-layout:fixed;width:max-content!important}
.dtr-attendance-layer .cutoff-table th,.dtr-attendance-layer .cutoff-table td{box-sizing:border-box;vertical-align:middle}
.dtr-attendance-layer .cutoff-table thead tr:first-child{height:28px}
.dtr-attendance-layer .cutoff-table thead tr:last-child{height:22px}
.dtr-attendance-layer .cutoff-table thead th{
  height:auto;
  padding:4px 2px!important;
  vertical-align:middle!important;
  font-size:9px!important;
  font-weight:800;
  line-height:1.05!important;
  text-align:center!important;
  white-space:normal!important;
}
.dtr-attendance-layer .cutoff-table thead th[rowspan="2"]{height:50px}
.dtr-attendance-layer .cutoff-table .day-head{height:28px;min-width:36px!important;width:36px!important;max-width:36px!important}
.dtr-attendance-layer .cutoff-table .day-hours{height:22px;padding:2px!important;font-size:8px!important}
.dtr-attendance-layer .cutoff-table .day-cell{min-width:36px!important;width:36px!important;max-width:36px!important}
.dtr-attendance-layer .cutoff-table .row-number{min-width:28px!important;width:28px!important;max-width:28px!important}
.dtr-attendance-layer .cutoff-table .person{min-width:145px!important;width:145px!important;max-width:145px!important}
.dtr-attendance-layer .cutoff-table .position-column{min-width:62px!important;width:62px!important;max-width:62px!important;white-space:normal!important}
.dtr-attendance-layer .cutoff-table .type-column{min-width:88px!important;width:88px!important;max-width:88px!important}
.dtr-attendance-layer .cutoff-table td.type-column{padding:5px 7px!important;overflow:hidden}
.dtr-attendance-layer .cutoff-table .type-select{display:block;box-sizing:border-box;width:100%!important;max-width:100%!important;min-width:0!important;margin:0;padding:0 7px!important}
.dtr-attendance-layer .cutoff-table .shift-column{min-width:48px!important;width:48px!important;max-width:48px!important}
.dtr-attendance-layer .cutoff-table .pinned-total-days{min-width:46px!important;width:46px!important;max-width:46px!important}
.dtr-attendance-layer .cutoff-table .summary-cell{min-width:44px!important;width:44px!important;max-width:44px!important;white-space:normal!important;line-height:1.05!important}
.dtr-attendance-layer .cutoff-table .summary-RegularHours{min-width:54px!important;width:54px!important;max-width:54px!important}
.dtr-attendance-layer .cutoff-table .summary-OTHours{min-width:50px!important;width:50px!important;max-width:50px!important}
.dtr-attendance-layer .cutoff-table .summary-OTExtHours,.dtr-attendance-layer .cutoff-table .summary-NightDiffHours,.dtr-attendance-layer .cutoff-table .summary-RestDayOTHours{min-width:45px!important;width:45px!important;max-width:45px!important}
.dtr-attendance-layer .cutoff-table .summary-WDODays{min-width:36px!important;width:36px!important;max-width:36px!important}
.dtr-attendance-layer .cutoff-table .summary-LateHours{min-width:40px!important;width:40px!important;max-width:40px!important}
.dtr-attendance-layer .cutoff-table .summary-UndertimeHours{min-width:54px!important;width:54px!important;max-width:54px!important}
.dtr-attendance-layer .cutoff-table tbody td,.dtr-attendance-layer .cutoff-table tfoot th{line-height:1.15;text-align:center;vertical-align:middle}
/* Checkboxes must remain controls, not inherit the full-width text-input rule. */
.dtr-attendance-layer .site-policy-modal .special-holiday-option{display:grid;grid-template-columns:18px minmax(0,1fr);align-items:start;gap:10px}
.dtr-attendance-layer .site-policy-modal .special-holiday-option input[type="checkbox"]{
  width:17px!important;
  height:17px!important;
  min-height:17px!important;
  margin:2px 0 0!important;
  padding:0!important;
  border-radius:4px;
  box-shadow:none;
  accent-color:#2867d8;
}

@media(max-width:760px){
  .dtr-attendance-layer .layer{padding:10px}
  .dtr-attendance-layer .modal{width:100%;max-height:calc(100dvh - 20px);padding:22px 14px;border-radius:16px}
  .dtr-attendance-layer .modal footer{bottom:-22px;margin:0 -14px -22px;padding:13px 14px}
}
</style>
<style>
/* Keep shift labels and the apply button inside the compact Shift column. */
.dtr-attendance-layer .cutoff-table td.shift-column{overflow:hidden;padding:4px 2px!important;white-space:normal!important}
.dtr-attendance-layer .cutoff-table .shift-values{display:block;width:100%;font-size:9px;line-height:1.1}
.dtr-attendance-layer .cutoff-table .shift-values span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dtr-attendance-layer .cutoff-table td.shift-column .batch-plus{display:block;margin:4px auto 0}

/* Use the same simple field layout throughout the DTR forms. */
.dtr-attendance-layer .attendance-modal .day-grid{padding:0;border:0;border-radius:0;background:transparent;box-shadow:none}
.dtr-attendance-layer .site-policy-modal .policy-section{margin-top:20px;padding:18px 0 0;border:0;border-top:1px solid var(--theme-line,#e3eaf3);border-radius:0;background:transparent;box-shadow:none}
.dtr-attendance-layer .site-policy-modal .policy-section:first-of-type{padding-top:0;border-top:0}
.dtr-attendance-layer .site-policy-modal .policy-switch,.dtr-attendance-layer .site-policy-modal .policy-switch:hover{padding:10px 0;border:0;border-radius:0;background:transparent;box-shadow:none}
.dtr-attendance-layer .site-policy-modal .special-holiday-option{padding:10px 0;border:0;border-radius:0;background:transparent}
.dtr-attendance-layer .site-policy-modal .policy-empty,.dtr-attendance-layer .site-policy-modal .policy-note{padding:0;border:0;background:transparent}
.dtr-attendance-layer .paid-lh-note{padding:0;background:transparent;border-radius:0;color:var(--theme-muted,#60718f)}

.dtr-attendance-layer .attendance-modal footer{flex-wrap:wrap}
.dtr-attendance-layer .attendance-modal footer .attendance-time-preview{flex-basis:100%;margin:0;padding:9px 12px}
.dtr-attendance-layer .attendance-modal footer .attendance-time-preview p{margin:3px 0;font-size:12px;line-height:1.4}
.dtr-attendance-layer .attendance-modal footer .attendance-time-preview .error{color:#b42318}
.dtr-attendance-layer .attendance-modal .controlled-attendance-field input[readonly]{background:var(--theme-soft,#eef3f8);color:var(--theme-muted,#62748d);cursor:default}
.dtr-attendance-layer .attendance-modal .controlled-attendance-field .reset-field{min-height:24px;border:0;background:transparent;box-shadow:none;font:inherit;font-size:11px;color:var(--theme-accent,#245fce);text-decoration:none;padding:3px 0;text-align:left;cursor:pointer}

/* Keep settings geometry independent from the shared form/input rules. */
.dtr-attendance-layer .modal.attendance-settings-dialog{display:flex;flex-direction:column;gap:0;width:min(850px,100%);max-height:calc(100dvh - 40px);padding:0;overflow:hidden;background:var(--theme-surface,#fff);border:1px solid var(--theme-line,#e0e7f0);border-radius:16px}
.dtr-attendance-layer .attendance-settings-dialog .attendance-settings-header{flex:none;padding:24px 28px 0;border-bottom:1px solid var(--theme-line,#e5eaf1);background:var(--theme-surface,#fff)}
.dtr-attendance-layer .attendance-settings-dialog h3{margin:0;font-size:23px;font-weight:700;line-height:1.3;letter-spacing:-.025em}
.dtr-attendance-layer .attendance-settings-dialog .attendance-settings-context{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;margin:7px 0 0;color:var(--theme-muted,#718096);font-size:12px;line-height:1.6}
.dtr-attendance-layer .attendance-settings-dialog .attendance-settings-context strong{font-weight:500;color:var(--theme-muted,#526780)}
.dtr-attendance-layer .attendance-settings-dialog .attendance-policy-tabs{display:flex;gap:24px;margin:18px 0 0;padding:0;border:0}
.dtr-attendance-layer .attendance-settings-dialog .attendance-policy-tabs button{flex:none;min-height:41px;margin:0;padding:0 0 12px;border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;box-shadow:none;color:var(--theme-muted,#718096);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.dtr-attendance-layer .attendance-settings-dialog .attendance-policy-tabs button[aria-selected=true]{color:var(--theme-accent,#245fd0);border-bottom-color:#2563eb}
.dtr-attendance-layer .attendance-settings-dialog .attendance-policy-tabs button:focus-visible{outline:2px solid #8caef3;outline-offset:3px}
.dtr-attendance-layer .attendance-settings-dialog .attendance-settings-body{flex:1;min-height:0;overflow-y:auto;padding:22px 28px;overscroll-behavior:contain;scrollbar-gutter:stable}
.dtr-attendance-layer .attendance-settings-dialog .field-control-intro{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
.dtr-attendance-layer .attendance-settings-dialog .field-control-intro h4{margin:0;color:var(--theme-ink,#193554);font-size:15px;font-weight:650;line-height:1.4}
.dtr-attendance-layer .attendance-settings-dialog .field-control-intro p{max-width:430px;margin:5px 0 0;color:var(--theme-muted,#708198);font-size:12px;line-height:1.6}
.dtr-attendance-layer .attendance-settings-dialog .field-control-reset{flex:none;min-height:32px;margin:0;padding:6px 9px;border:1px solid var(--theme-line,#dce4ef);border-radius:6px;background:var(--theme-surface,#fff);color:var(--theme-muted,#466488);font:inherit;font-size:11px;font-weight:600;box-shadow:none;cursor:pointer}
.dtr-attendance-layer .attendance-settings-dialog .field-control-reset:hover:enabled{border-color:#a9bfe2;background:var(--theme-soft,#f7faff)}
.dtr-attendance-layer .attendance-settings-dialog button:disabled{cursor:default;opacity:.5}
.dtr-attendance-layer .attendance-settings-dialog .field-control-summary{display:flex;align-items:center;gap:10px;margin:16px 0;color:var(--theme-muted,#8190a3);font-size:11px}
.dtr-attendance-layer .attendance-settings-dialog .field-control-count{padding:4px 8px;border-radius:5px;background:var(--theme-soft,#edf3fe);color:var(--theme-accent,#3b67aa);font-weight:600}
.dtr-attendance-layer .attendance-settings-dialog .field-control-groups{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;align-items:start}
.dtr-attendance-layer .attendance-settings-dialog .field-control-group{min-width:0;margin:0;padding:0 12px 4px;border:1px solid var(--theme-line,#e1e7ef);border-radius:10px;background:var(--theme-surface,#fff)}
.dtr-attendance-layer .attendance-settings-dialog .field-control-group:nth-child(2){grid-column:2;grid-row:1 / span 2}
.dtr-attendance-layer .attendance-settings-dialog .field-control-group legend{float:none;width:auto;max-width:100%;margin:0 0 3px;padding:0 6px;color:var(--theme-muted,#65778d);font-size:11px;font-weight:650;line-height:1.5;letter-spacing:.015em}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-row{display:grid;grid-template-columns:minmax(0,1fr) 56px 32px;align-items:center;gap:9px;position:relative;width:100%;min-height:45px;margin:0;padding:10px 2px;border:0;border-radius:0;background:transparent;color:var(--theme-ink,#28425f);box-shadow:none;text-align:left;font:inherit;font-size:12px;font-weight:500;line-height:1.4;cursor:pointer}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-row+.attendance-field-row{border-top:1px solid var(--theme-line,#edf0f5)}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-row:hover:enabled{background:var(--theme-soft,#f8faff)}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-row:focus-visible{outline:2px solid #83a6eb;outline-offset:2px;border-radius:5px}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-name{min-width:0;overflow-wrap:break-word}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-state{color:var(--theme-muted,#98a2b2);font-size:10px;font-weight:400;text-align:right}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-row[aria-checked=true] .attendance-field-state{color:var(--theme-accent,#2d6ac3)}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-toggle{display:block;position:relative;box-sizing:border-box;width:32px;height:18px;min-height:0;margin:0;padding:0;border:1px solid var(--theme-line,#cbd5e1);border-radius:20px;background:var(--theme-soft,#dce3ec);transition:background .15s,border-color .15s}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-toggle::after{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:var(--theme-surface,#fff);box-shadow:0 1px 2px #0002;transition:transform .15s}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-row[aria-checked=true] .attendance-field-toggle{border-color:#2563eb;background:#2563eb}
.dtr-attendance-layer .attendance-settings-dialog .attendance-field-row[aria-checked=true] .attendance-field-toggle::after{transform:translateX(14px)}
.dtr-attendance-layer .attendance-settings-dialog .field-control-help{margin:16px 0 0;color:var(--theme-muted,#8996a8);font-size:11px;line-height:1.6}
.dtr-attendance-layer .modal.attendance-settings-dialog footer{position:static;flex:none;bottom:auto;margin:0;padding:14px 28px;border-top:1px solid var(--theme-line,#e5eaf1);background:var(--theme-surface,#fff);box-shadow:none}
.dtr-attendance-layer .attendance-settings-dialog .policy-section:first-child{margin-top:0}
@media(max-width:650px){
  .dtr-attendance-layer .modal.attendance-settings-dialog{max-height:calc(100dvh - 24px);border-radius:12px}
  .dtr-attendance-layer .attendance-settings-dialog .attendance-settings-header{padding:20px 18px 0}
  .dtr-attendance-layer .attendance-settings-dialog h3{font-size:20px}
  .dtr-attendance-layer .attendance-settings-dialog .attendance-settings-context{display:grid;gap:0;font-size:11px}
  .dtr-attendance-layer .attendance-settings-dialog .attendance-settings-body{padding:18px;scrollbar-gutter:auto}
  .dtr-attendance-layer .attendance-settings-dialog .field-control-intro{display:block}
  .dtr-attendance-layer .attendance-settings-dialog .field-control-reset{margin-top:10px}
  .dtr-attendance-layer .attendance-settings-dialog .field-control-groups{grid-template-columns:minmax(0,1fr);gap:16px}
  .dtr-attendance-layer .attendance-settings-dialog .field-control-group:nth-child(2){grid-column:auto;grid-row:auto}
  .dtr-attendance-layer .modal.attendance-settings-dialog footer{padding:12px 18px}
}
html[data-theme=dark] .dtr-attendance-layer .attendance-settings-dialog :is(.attendance-settings-header,.attendance-settings-body,footer,.field-control-group){background:#172338;border-color:#344157}
html[data-theme=dark] .dtr-attendance-layer .attendance-settings-dialog :is(h3,.field-control-intro h4,.attendance-field-row){color:#d8e4f5}
html[data-theme=dark] .dtr-attendance-layer .attendance-settings-dialog .attendance-field-row:hover:enabled{background:#1f2e46}
html[data-theme=dark] .dtr-attendance-layer .attendance-settings-dialog .attendance-field-row+.attendance-field-row{border-color:#2a3850}
html[data-theme=dark] .dtr-attendance-layer .attendance-settings-dialog .field-control-reset{background:#1f2e46;border-color:#3a4b66;color:#bacce8}
</style>

<style>
/* Native top-layer dialogs keep import review separate from the DTR workspace. */
.dtr-attendance-layer :is(.dtr-day-dialog,.dtr-shift-dialog){box-sizing:border-box;width:min(920px,calc(100vw - 32px));max-width:none;max-height:calc(100dvh - 32px);margin:auto;padding:0;overflow:hidden;border:1px solid var(--theme-line,#dce5f1);border-radius:16px;background:var(--theme-surface,#fff);color:var(--theme-ink,#142f58);box-shadow:0 24px 70px #101b3440}
.dtr-attendance-layer :is(.dtr-day-dialog,.dtr-shift-dialog)::backdrop{background:#0e1e3b60}
.dtr-attendance-layer .dtr-day-dialog .modal.attendance-modal{display:flex;flex-direction:column;width:100%;max-height:calc(100dvh - 34px);margin:0;padding:0;overflow:hidden;border:0;border-radius:0}
.dtr-attendance-layer .day-dialog-header{position:relative;flex:none;padding:24px 28px 18px;border-bottom:1px solid var(--theme-line,#dce5f1)}
.dtr-attendance-layer .day-dialog-header h3{margin:0 38px 0 0;font-size:23px;line-height:1.35}
.dtr-attendance-layer .day-dialog-header .close{top:16px;right:16px;width:36px;height:36px;min-height:36px;padding:0;font-size:24px}
.dtr-attendance-layer .day-dialog-header .close::before{display:none}
.dtr-attendance-layer .day-dialog-eyebrow{display:block;margin-bottom:7px;color:var(--theme-muted,#64748b);font-size:11px;font-weight:800;letter-spacing:.05em}
.dtr-attendance-layer .day-dialog-body{min-height:0;padding:18px 28px 24px;overflow:auto;overscroll-behavior:contain}
.dtr-attendance-layer .day-dialog-body>p:first-child{margin-top:0;line-height:1.6}
.dtr-attendance-layer .dtr-day-dialog .attendance-modal footer{position:static;flex:none;gap:10px;margin:0;padding:16px 28px;border-top:1px solid var(--theme-line,#dce5f1);background:var(--theme-surface,#fff)}
.dtr-attendance-layer .import-source-context{margin:16px 0 20px;padding:14px 16px;border:1px solid var(--theme-line,#dce5f1);border-radius:10px;background:var(--theme-soft,#f3f7fd);font-size:13px;line-height:1.5}
.dtr-attendance-layer .import-source-context dl{display:flex;flex-wrap:wrap;gap:8px 24px;margin:10px 0}
.dtr-attendance-layer .import-source-context dt{color:var(--theme-muted,#64748b);font-size:11px}
.dtr-attendance-layer .import-source-context dd{margin:2px 0 0}
.dtr-attendance-layer .import-source-context p{margin:8px 0;font-size:12px}
.dtr-attendance-layer .import-source-context small{display:block;color:var(--theme-muted,#64748b);font-size:11px}
.dtr-attendance-layer .dtr-shift-dialog{overflow:auto}
.dtr-attendance-layer .dtr-shift-dialog .modal.shift-create-modal{width:100%;max-height:none;margin:0;border:0;border-radius:0}
@media(max-width:760px){
.dtr-attendance-layer :is(.dtr-day-dialog,.dtr-shift-dialog){width:calc(100vw - 20px);max-height:calc(100dvh - 20px)}
.dtr-attendance-layer .dtr-day-dialog .modal.attendance-modal{max-height:calc(100dvh - 22px)}
.dtr-attendance-layer .day-dialog-header{padding:20px 18px 16px}
.dtr-attendance-layer .day-dialog-header h3{font-size:20px}
.dtr-attendance-layer .day-dialog-body{padding:16px 18px 20px}
.dtr-attendance-layer .dtr-day-dialog .attendance-modal footer{padding:14px 18px;display:grid;grid-template-columns:1fr}
.dtr-attendance-layer .dtr-day-dialog .attendance-modal footer>button{width:100%;min-height:44px;white-space:normal}
}
</style>

<style>
.dtr-attendance-layer .workspace>.toolbar.dtr-toolbar{display:grid;grid-template-columns:minmax(240px,1fr) auto;align-items:start;gap:12px;margin:24px 0 14px}
.dtr-attendance-layer .dtr-toolbar-search{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;min-width:0;margin:0}
.dtr-attendance-layer .dtr-toolbar .dtr-toolbar-search input{width:100%;min-width:0;height:44px;margin:0}
.dtr-attendance-layer .dtr-toolbar-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.dtr-attendance-layer .dtr-toolbar button{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;justify-content:center;min-height:44px;height:44px;margin:0;padding:9px 12px;white-space:nowrap;line-height:1.25}
.dtr-attendance-layer .dtr-toolbar .details-icon{width:44px;min-width:44px}
.dtr-attendance-layer .dtr-toolbar button:disabled{opacity:.5;cursor:not-allowed}
@media(max-width:1400px){.dtr-attendance-layer .workspace>.toolbar.dtr-toolbar{grid-template-columns:minmax(0,1fr)}}
@media(max-width:600px){.dtr-attendance-layer .dtr-toolbar .dtr-toolbar-search input{font-size:16px}.dtr-attendance-layer .dtr-toolbar-actions{gap:8px}.dtr-attendance-layer .dtr-toolbar button{font-size:13px}}
</style>

<style>
/* Keep the upload shell steady; only long instructions and previews scroll. */
.dtr-attendance-layer .modal.import-modal.dtr-import-dialog{display:flex;flex-direction:column;gap:0;width:min(720px,100%);max-height:calc(100dvh - 32px);padding:0;overflow:hidden;background:var(--theme-surface,#fff)}
.dtr-attendance-layer .import-dialog-header{position:relative;flex:none;padding:24px 28px 18px;border-bottom:1px solid var(--theme-line,#e3eaf4)}
.dtr-attendance-layer .import-dialog-header h3{margin:0;padding-right:36px;font-size:23px;line-height:1.35}
.dtr-attendance-layer .import-dialog-header .close{top:16px;right:16px}
.dtr-attendance-layer .import-dialog-body{min-height:0;padding:18px 28px 24px;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain}
.dtr-attendance-layer .import-dialog-body:focus-visible{outline:2px solid var(--theme-line,#c9d8ed);outline-offset:-2px}
.dtr-attendance-layer .import-dialog-body .import-required{margin:0;color:var(--theme-muted,#64748b);font-size:13px;line-height:1.6}
.dtr-attendance-layer .import-dialog-body .file-drop{margin-top:16px}
.dtr-attendance-layer .import-dialog-body .file-drop label{min-height:136px;gap:7px}
.dtr-attendance-layer .import-dialog-body .file-drop label small{margin-top:4px;color:var(--theme-muted,#64748b);font-size:11px;font-weight:400}
.dtr-attendance-layer .import-blank-note{margin:14px 0 8px;color:var(--theme-muted,#64748b);font-size:12px;line-height:1.6}
.dtr-attendance-layer .import-help{font-size:12px;color:var(--theme-muted,#64748b);line-height:1.6}
.dtr-attendance-layer .import-help summary{width:fit-content;max-width:100%;min-height:36px;align-content:center;color:var(--theme-accent,#245abd);font-weight:650;cursor:pointer}
.dtr-attendance-layer .import-help ul{margin:8px 0 0;padding-left:18px}.dtr-attendance-layer .import-help li+li{margin-top:8px}
.dtr-attendance-layer .dtr-import-dialog .import-file{overflow-wrap:anywhere;font-size:13px;line-height:1.5}
.dtr-attendance-layer .modal.dtr-import-dialog footer{position:static;flex:none;gap:10px;margin:0;padding:16px 28px;border-top:1px solid var(--theme-line,#e3eaf4);background:var(--theme-surface,#fff);box-shadow:none}
.dtr-attendance-layer .dtr-import-dialog footer button:disabled{opacity:.5;cursor:not-allowed}
.dtr-attendance-layer .dtr-import-dialog :is(.import-dialog-body,.import-preview){scrollbar-width:thin;scrollbar-color:var(--theme-line,#d5dce7) transparent}
.dtr-attendance-layer .dtr-import-dialog :is(.import-dialog-body,.import-preview):hover{scrollbar-color:var(--theme-muted,#94a3b8) transparent}
.dtr-attendance-layer .dtr-import-dialog :is(.import-dialog-body,.import-preview)::-webkit-scrollbar{width:6px;height:6px}
.dtr-attendance-layer .dtr-import-dialog :is(.import-dialog-body,.import-preview)::-webkit-scrollbar-track{background:transparent}
.dtr-attendance-layer .dtr-import-dialog :is(.import-dialog-body,.import-preview)::-webkit-scrollbar-thumb{border-radius:999px;background:var(--theme-line,#d5dce7)}
.dtr-attendance-layer .dtr-import-dialog :is(.import-dialog-body,.import-preview)::-webkit-scrollbar-button{display:none;width:0;height:0}
@media(max-width:600px){
.dtr-attendance-layer .import-dialog-header{padding:20px 18px 16px}.dtr-attendance-layer .import-dialog-header h3{font-size:20px}
.dtr-attendance-layer .import-dialog-body{padding:16px 18px 20px}
.dtr-attendance-layer .import-dialog-body .file-drop label{padding:14px;min-height:132px}
.dtr-attendance-layer .modal.dtr-import-dialog footer{display:grid;grid-template-columns:1fr 1fr;padding:14px 18px}
.dtr-attendance-layer .modal.dtr-import-dialog footer>button{min-height:44px;padding:9px;font-size:13px;white-space:normal}
}
@media(forced-colors:active){.dtr-attendance-layer .dtr-import-dialog :is(.import-dialog-body,.import-preview){scrollbar-color:auto}}
</style>
