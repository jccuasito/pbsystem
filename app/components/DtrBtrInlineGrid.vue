<script setup lang="ts">
import type { BtrEntry, BtrEmployee, BtrAttendanceDay } from '~~/shared/utils/dtrBtr'
import { btrAttendanceIndicator } from '~~/shared/utils/dtrBtr'
import { matrixFromEntries, matrixDayTotals, matrixKey } from '~~/shared/utils/dtrBtrMatrix'
import type { BtrMatrixCell } from '~~/shared/utils/dtrBtrMatrix'

const props = defineProps<{ employees:BtrEmployee[]; entries:BtrEntry[]; dates:string[]; attendance:BtrAttendanceDay[]; disabled:boolean; editable:boolean }>()
const emit = defineEmits<{ change:[value:{ days:{AttendanceDate:string;Cells:BtrMatrixCell[];ExpectedEntries:{BTRID:number;Revision:number}[]}[]; valid:boolean }] }>()
const search = ref(''), overrides = ref<Record<string,BtrMatrixCell>>({}), marks = ref<Record<string,boolean>>({}), dirtyDates = ref<string[]>([])
const base = computed(() => matrixFromEntries(props.entries))
const people = computed(() => {
  const list = new Map(props.employees.map(person => [Number(person.EmployeeID),person]))
  for (const row of props.entries) {
    if (!list.has(Number(row.RelieverEmployeeID))) list.set(Number(row.RelieverEmployeeID),{EmployeeID:Number(row.RelieverEmployeeID),EmployeeName:row.RelieverEmployeeName,EmployeeNumber:row.RelieverEmployeeNumber||null})
    if (!list.has(Number(row.ReplacedEmployeeID))) list.set(Number(row.ReplacedEmployeeID),{EmployeeID:Number(row.ReplacedEmployeeID),EmployeeName:row.ReplacedEmployeeName,EmployeeNumber:row.ReplacedEmployeeNumber||null})
  }
  return [...list.values()].sort((a,b)=>a.EmployeeName.localeCompare(b.EmployeeName))
})
const visiblePeople = computed(() => people.value.filter(person => (person.EmployeeName+' EMP-'+String(person.EmployeeID).padStart(4,'0')+' '+(person.EmployeeNumber||'')).toLowerCase().includes(search.value.trim().toLowerCase())))
const enrolled = computed(() => new Set(props.employees.map(person=>Number(person.EmployeeID))))
const cells = computed(() => ({...base.value,...overrides.value}))
const cell = (id:number,date:string):BtrMatrixCell => cells.value[matrixKey(id,date)] || {EmployeeID:id,BtrHours:0,RestHours:0}
const isBtr = (id:number,date:string) => marks.value[matrixKey(id,date)] ?? Number(cell(id,date).BtrHours)>0
const dayCells = computed(() => {
  const result = new Map<string,BtrMatrixCell[]>(props.dates.map(date=>[date,[]]))
  for (const [key,value] of Object.entries(cells.value)) {
    const date=key.slice(key.indexOf(':')+1)
    result.get(date)?.push(value)
  }
  return result
})
const totals = computed(() => new Map(props.dates.map(date => [date,matrixDayTotals(dayCells.value.get(date)||[])])))
const cutoffTotals = computed(() => [...totals.value.values()].reduce((sum,day)=>({btr:sum.btr+Math.round(day.btr*100),rest:sum.rest+Math.round(day.rest*100)}),{btr:0,rest:0}))
const dirty = (date:string) => dirtyDates.value.includes(date)
const display = (value:number|string) => Number(value||0).toFixed(2)
const signed = (value:number) => (value>0?'+':'')+value.toFixed(2)
const label = (date:string) => new Date(date+'T00:00:00').toLocaleDateString('en-PH',{month:'short',day:'numeric'})
const name = (person:BtrEmployee,date:string) => person.EmployeeName+' on '+date
const missingAttendance = btrAttendanceIndicator()
const attendanceIndex = computed(() => new Map(props.attendance.map(day=>[matrixKey(Number(day.EmployeeID),day.AttendanceDate),btrAttendanceIndicator(day)])))
const attendanceState = (id:number,date:string) => attendanceIndex.value.get(matrixKey(id,date))||missingAttendance
const warning = (id:number,date:string) => (Number(cell(id,date).RestHours)>0||Number(cell(id,date).BtrHours)>0||isBtr(id,date))&&!attendanceState(id,date).hasWork ? attendanceState(id,date).description : ''
const attendanceWarnings = computed(() => people.value.flatMap(person=>props.dates.filter(date=>!!warning(person.EmployeeID,date)).map(date=>({key:matrixKey(person.EmployeeID,date),text:person.EmployeeName+' · '+label(date)+' · '+(isBtr(person.EmployeeID,date)?'BTR':'REST')+' · '+attendanceState(person.EmployeeID,date).label}))))
const rowTotal = (id:number,field:'BtrHours'|'RestHours') => props.dates.reduce((sum,date)=>sum+Math.round(Number(cell(id,date)[field]||0)*100),0)/100
const zeroMarks = computed(() => Object.entries(marks.value).filter(([key,checked]) => checked && Number(cells.value[key]?.BtrHours||0)===0))
const sheetErrors = computed(() => dirtyDates.value.flatMap(date => {
  const day=totals.value.get(date)!
  return [...day.errors.map(error=>label(date)+': '+error),...(day.difference!==0?[label(date)+': '+signed(day.difference)+' h difference. Match BTR and REST hours.']:[])]
}).concat(zeroMarks.value.length?['Enter BTR hours for each checked cell, or uncheck it.']:[]))
function notify() {
  emit('change',{days:dirtyDates.value.map(date=>({AttendanceDate:date,Cells:(dayCells.value.get(date)||[]).filter(value=>Number(value.BtrHours)!==0||Number(value.RestHours)!==0),ExpectedEntries:props.entries.filter(row=>row.AttendanceDate===date).map(({BTRID,Revision})=>({BTRID,Revision}))})),valid:!sheetErrors.value.length})
}
function update(id:number,date:string,field:'BtrHours'|'RestHours',value:string|number) {
  if (props.disabled||!props.editable||!enrolled.value.has(id)) return
  const key=matrixKey(id,date)
  overrides.value[key]={...cell(id,date),[field]:value}
  if (!dirty(date)) dirtyDates.value.push(date)
  notify()
}
function toggle(id:number,date:string,checked:boolean) {
  if (props.disabled||!props.editable||!enrolled.value.has(id)) return
  const value=cell(id,date),key=matrixKey(id,date)
  marks.value[key]=checked
  overrides.value[key]={EmployeeID:id,BtrHours:checked?Number(value.RestHours||0):0,RestHours:checked?0:Number(value.RestHours||0)+Number(value.BtrHours||0)}
  if (!dirty(date)) dirtyDates.value.push(date)
  notify()
}
function move(event:KeyboardEvent,id:number,date:string) {
  const index=visiblePeople.value.findIndex(person=>person.EmployeeID===id)+(event.shiftKey?-1:1)
  const next=visiblePeople.value[index]
  if (next) { event.preventDefault(); (event.currentTarget as HTMLElement).closest('table')?.querySelector<HTMLInputElement>('[data-hours="'+next.EmployeeID+':'+date+'"]')?.focus() }
}
function reset() { overrides.value={};marks.value={};dirtyDates.value=[];notify() }
watch(()=>props.entries,reset)
defineExpose({ reset })
</script>

<template>
  <section class="inline-btr" aria-label="BTR hours sheet">
    <div class="sheet-toolbar"><div><h3>Check the BTR. Enter the hours.</h3><p>Checked = BTR hours earned. Unchecked = REST hours covered. Press Enter to move down.</p></div><label>Find employee<input v-model="search" type="search" placeholder="Name, employee ID or number"></label></div>
    <div class="sheet-legend"><span><i class="legend-btr"></i> BTR ✓</span><span>REST = unchecked</span><span><i class="legend-pending"></i> Unsaved day</span><span>DTR attendance is shown in each cell. No entry = not yet encoded, not automatically Absent.</span></div>
    <div class="sheet-scroll" tabindex="0" aria-label="Scrollable BTR spreadsheet">
      <table class="hours-sheet"><colgroup><col class="person-column"><col v-for="date in dates" :key="date" class="day-column"><col class="total-column"><col class="total-column"></colgroup>
        <thead><tr><th rowspan="2" class="person-cell">Name of personnel / E-ID</th><th v-for="date in dates" :key="date" :class="{'dirty-day':dirty(date)}" :title="label(date)">{{Number(date.slice(8))}} <span v-if="dirty(date)" aria-label="Unsaved day">●</span></th><th rowspan="2">BTR<br>hours</th><th rowspan="2">REST<br>hours</th></tr><tr><th v-for="date in dates" :key="date">HRS</th></tr></thead>
        <tbody><tr v-for="person in visiblePeople" :key="person.EmployeeID"><th scope="row" class="person-cell"><strong>{{person.EmployeeName}}</strong><small>EMP-{{String(person.EmployeeID).padStart(4,'0')}}<template v-if="person.EmployeeNumber"> / {{person.EmployeeNumber}}</template></small><small v-if="!enrolled.has(person.EmployeeID)">Saved history · not enrolled</small></th>
          <td v-for="date in dates" :key="date" class="entry-cell" :aria-label="person.EmployeeName+' on '+date+': '+attendanceState(person.EmployeeID,date).label" :class="{'is-btr':isBtr(person.EmployeeID,date),'is-dirty':dirty(date),'has-warning':!!warning(person.EmployeeID,date),'has-no-work':!attendanceState(person.EmployeeID,date).hasWork}" :title="attendanceState(person.EmployeeID,date).description">
            <label class="btr-mark"><input type="checkbox" :checked="isBtr(person.EmployeeID,date)" :disabled="disabled||!editable||!enrolled.has(person.EmployeeID)" :aria-label="'Mark BTR '+name(person,date)" @change="toggle(person.EmployeeID,date,($event.target as HTMLInputElement).checked)"><span>{{isBtr(person.EmployeeID,date)?'BTR':'REST'}}</span></label>
            <input type="number" inputmode="decimal" min="0" max="24" step="0.01" placeholder="–" :value="cell(person.EmployeeID,date)[isBtr(person.EmployeeID,date)?'BtrHours':'RestHours']||''" :data-hours="person.EmployeeID+':'+date" :aria-label="'Hours '+name(person,date)" :disabled="disabled||!editable||!enrolled.has(person.EmployeeID)" @input="update(person.EmployeeID,date,isBtr(person.EmployeeID,date)?'BtrHours':'RestHours',($event.target as HTMLInputElement).value)" @keydown.enter="move($event,person.EmployeeID,date)">
            <span class="attendance-badge" :class="'attendance-'+attendanceState(person.EmployeeID,date).tone" :data-attendance="person.EmployeeID+':'+date" :aria-label="'DTR attendance '+name(person,date)+': '+attendanceState(person.EmployeeID,date).label">{{attendanceState(person.EmployeeID,date).label}}</span>
            <label v-if="isBtr(person.EmployeeID,date)&&Number(cell(person.EmployeeID,date).RestHours)>0" class="own-rest">Own REST<input type="number" min="0" max="24" step="0.01" :value="cell(person.EmployeeID,date).RestHours" :aria-label="'Own REST hours '+name(person,date)" :disabled="disabled||!editable||!enrolled.has(person.EmployeeID)" @input="update(person.EmployeeID,date,'RestHours',($event.target as HTMLInputElement).value)"></label>
          </td><td class="person-total">{{display(rowTotal(person.EmployeeID,'BtrHours'))}}</td><td class="person-total">{{display(rowTotal(person.EmployeeID,'RestHours'))}}</td>
        </tr><tr v-if="!visiblePeople.length"><td :colspan="dates.length+3">No matching employees in this DTR.</td></tr></tbody>
        <tfoot><tr><th class="person-cell">BTR TOTAL</th><td v-for="date in dates" :key="date">{{display(totals.get(date)!.btr)}}</td><td>{{display(cutoffTotals.btr/100)}}</td><td>—</td></tr><tr><th class="person-cell">REST TOTAL</th><td v-for="date in dates" :key="date">{{display(totals.get(date)!.rest)}}</td><td>—</td><td>{{display(cutoffTotals.rest/100)}}</td></tr><tr class="difference-row"><th class="person-cell">DIFFERENCE · BTR − REST</th><td v-for="date in dates" :key="date" :class="{'not-balanced':totals.get(date)!.difference!==0,'balanced':totals.get(date)!.difference===0}" :aria-label="'Difference on '+date">{{signed(totals.get(date)!.difference)}}</td><td colspan="2">{{signed((cutoffTotals.btr-cutoffTotals.rest)/100)}}</td></tr></tfoot>
      </table>
    </div>
    <p class="balance-hint">0.00 = matched · positive = extra BTR hours · negative = extra REST hours. Each day must match before saving.</p>
    <p class="balance-hint">Totals include all employees, even when a search hides some rows.</p>
    <div v-if="attendanceWarnings.length" class="attendance-review" role="status"><strong>Review attendance · {{attendanceWarnings.length}} cell(s)</strong><p>BTR / REST hours were entered or BTR was checked without worked DTR attendance. Check these dates before saving:</p><ul><li v-for="item in attendanceWarnings.slice(0,5)" :key="item.key">{{item.text}}</li></ul><p v-if="attendanceWarnings.length>5">{{attendanceWarnings.length-5}} more cell(s) need review.</p></div>
    <div v-if="sheetErrors.length" class="sheet-errors" role="status"><p v-for="message in sheetErrors.slice(0,5)" :key="message">{{message}}</p><p v-if="sheetErrors.length>5">And {{sheetErrors.length-5}} more days to review.</p></div>
    <div v-if="dirtyDates.length" class="sheet-actions"><span>{{dirtyDates.length}} unsaved day(s)</span><button type="button" :disabled="disabled" @click="reset">Discard sheet changes</button></div>
  </section>
</template>

<style scoped>
.inline-btr{--sheet-head:#fff700;--sheet-head-ink:#13212d;--sheet-total:#d0e3bf;--sheet-btr:#eaf2ff;color:var(--theme-ink,#19365e)}
:global(html[data-theme=dark] .inline-btr){--sheet-head:#203656;--sheet-head-ink:#e5efff;--sheet-total:#244538;--sheet-btr:#173d64}
.sheet-toolbar{display:flex;align-items:center;justify-content:space-between;gap:18px;margin:12px 0}.sheet-toolbar h3{font-size:15px;margin:0}.sheet-toolbar p,.balance-hint{font-size:12px;color:var(--theme-muted,#63738d);line-height:1.6;margin:5px 0}.sheet-toolbar label{font-size:12px;display:grid;gap:5px;min-width:220px}.sheet-toolbar input{padding:9px;border:1px solid var(--theme-line,#c9d7e8);border-radius:7px;background:var(--theme-surface,#fff);color:inherit;font:inherit}
.sheet-legend{display:flex;flex-wrap:wrap;gap:14px;font-size:11px;color:var(--theme-muted,#63738d);margin:12px 0}.sheet-legend i{display:inline-block;width:14px;height:10px;border:1px solid var(--theme-line,#c9d7e8)}.legend-btr{background:var(--sheet-btr)}.legend-pending{background:#fff0bb}
.sheet-scroll{max-height:58vh;overflow:auto;border:1px solid var(--theme-line,#b9c0c7);border-radius:9px;background:var(--theme-surface,#fff)}.hours-sheet{width:100%;min-width:1080px;table-layout:fixed;border-collapse:separate;border-spacing:0;font-size:12px}.person-column{width:225px}.day-column{width:66px}.total-column{width:75px}.hours-sheet :is(th,td){padding:6px 4px;border-right:1px solid var(--theme-line,#b9c0c7);border-bottom:1px solid var(--theme-line,#b9c0c7);text-align:center}.hours-sheet thead th{position:sticky;top:0;z-index:3;height:28px;background:var(--sheet-head);color:var(--sheet-head-ink);font-size:11px}.hours-sheet thead tr:nth-child(2) th{top:28px;height:24px;font-size:10px}.hours-sheet .person-cell{position:sticky;left:0;text-align:left;padding:10px;z-index:2;background:var(--theme-surface,#fff);white-space:normal}.person-cell strong{display:block;font-size:12px}.person-cell small{display:block;color:var(--theme-muted,#63738d);font-size:10px;margin-top:5px;font-weight:400}.hours-sheet thead .person-cell{z-index:4;background:var(--sheet-head);color:var(--sheet-head-ink)}
.entry-cell{vertical-align:top}.entry-cell.is-btr{background:var(--sheet-btr)}.btr-mark{display:flex;align-items:center;justify-content:center;gap:4px;cursor:pointer;font-size:9px;padding:1px 0 5px;color:var(--theme-muted,#63738d)}.btr-mark input{width:14px;height:14px;margin:0;accent-color:#e11d48}.is-btr .btr-mark{color:var(--theme-ink,#19365e);font-weight:700}.entry-cell>input,.own-rest input{width:100%;min-width:0;min-height:30px;padding:4px 1px;text-align:center;font:inherit;border:1px solid transparent;border-radius:4px;color:inherit;background:transparent;-moz-appearance:textfield}.entry-cell input::-webkit-inner-spin-button,.entry-cell input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}.entry-cell>input:hover{border-color:var(--theme-line,#c9d7e8)}.entry-cell>input:focus{background:var(--theme-surface,#fff);border-color:#2867d8}.entry-cell.has-warning{border-bottom:3px solid #f97316}.own-rest{display:block;font-size:9px;color:var(--theme-muted,#63738d)}.own-rest input{background:var(--theme-soft,#f5f7fa);min-height:26px}.person-total{font-weight:700;background:var(--theme-soft,#f4f8ee)}
.hours-sheet tfoot :is(th,td){position:sticky;background:var(--sheet-total);font-weight:700;height:34px;z-index:3}.hours-sheet tfoot tr:nth-child(1)>*{bottom:68px}.hours-sheet tfoot tr:nth-child(2)>*{bottom:34px}.hours-sheet tfoot tr:nth-child(3)>*{bottom:0}.hours-sheet tfoot .person-cell{z-index:4;background:var(--sheet-total);font-size:10px}.hours-sheet .difference-row .not-balanced{background:var(--theme-surface,#fff);color:var(--theme-danger,#b42318);border-bottom:3px solid #e14b55}.hours-sheet .difference-row .balanced{color:var(--theme-ink,#1c5c35)}.dirty-day span{font-size:8px;color:#a66800}
.sheet-errors{font-size:12px;border-left:3px solid #e14b55;padding:5px 12px;background:var(--theme-surface,#fff)}.sheet-errors p{margin:5px 0}.sheet-actions{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:12px 0;font-size:12px}.sheet-actions button{font:inherit;padding:8px 12px;border:1px solid var(--theme-line,#c9d7e8);border-radius:7px;background:var(--theme-surface,#fff);color:var(--theme-accent,#2054bc);cursor:pointer}.sheet-actions button:hover{background:var(--theme-soft,#edf4ff)}.inline-btr :focus-visible{outline:2px solid #2867d8;outline-offset:1px}.inline-btr :disabled{cursor:not-allowed;opacity:.65}
.entry-cell.has-no-work:not(.is-btr){background:var(--theme-soft,#f5f7fa)}.attendance-badge{display:flex;align-items:center;justify-content:center;min-height:19px;padding:3px 2px;margin-top:3px;border-radius:4px;font-size:9px;font-weight:600;line-height:1.2;overflow-wrap:anywhere;background:#edf1f5;color:#526174}.attendance-worked{background:#e3f5eb;color:#22603d}.attendance-absent{background:#fde7e9;color:#a02738}.attendance-off{background:#e2f2ff;color:#205c85}.attendance-leave{background:#f1e8ff;color:#704498}.attendance-no-work{background:#fff0dc;color:#855013}.attendance-review{border-left:3px solid #f97316;padding:10px 12px;margin:10px 0;background:var(--theme-surface,#fff);font-size:12px;line-height:1.6}.attendance-review p{margin:4px 0}.attendance-review ul{padding-left:18px;margin:6px 0}
:global(html[data-theme=dark] .inline-btr .attendance-badge){background:#303d52;color:#d7e0ed}:global(html[data-theme=dark] .inline-btr .attendance-worked){background:#203f35;color:#a9e2bf}:global(html[data-theme=dark] .inline-btr .attendance-absent){background:#542c37;color:#ffc4ca}:global(html[data-theme=dark] .inline-btr .attendance-off){background:#213e59;color:#b9dcff}:global(html[data-theme=dark] .inline-btr .attendance-leave){background:#403454;color:#ddc6ff}:global(html[data-theme=dark] .inline-btr .attendance-no-work){background:#493923;color:#ffdaa8}
@media(max-width:650px){.sheet-toolbar{align-items:stretch;flex-direction:column}.sheet-toolbar label{min-width:0}.person-column{width:170px}.sheet-scroll{max-height:55vh}}
</style>
