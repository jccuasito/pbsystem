<script setup lang="ts">
import { useServerList } from '~~/app/composables/useServerList'
import ListProgress from '~~/app/components/ListProgress.vue'
import { requestErrorMessage } from '~~/shared/utils/requestError'

import { useRealtimeRefresh } from '~/composables/useRealtimeRefresh'
import DtrAttendanceWorkspace from '~/components/DtrAttendanceWorkspace.vue'
import DtrBtrModal from '~/components/DtrBtrModal.vue'
import DtrCompactPrintView from '~/components/DtrCompactPrintView.vue'
import DtrEmployeeAttendanceDetailsModal from '~/components/DtrEmployeeAttendanceDetailsModal.vue'
import PayrollAdjustmentsPanel from '~/components/PayrollAdjustmentsPanel.vue'
import { dtrActionMenuPosition } from '~~/shared/utils/dtrActionMenu'
type Agency={AgencyID:number,AgencyName:string}; type Client={AgencyID:number,ClientID:number,ClientName:string}; type Site={SiteID:number,AgencyID:number,ClientID:number,SiteName:string}; type Dtr={BatchID:number,AgencyID:number,AgencyName:string,AgencyHasLogo?:number,ClientID:number,ClientName:string,SiteID:number,SiteName:string,SiteHasLogo?:number,PeriodStart:string,PeriodEnd:string,Status:string,CreatedAt:string,PeopleCount:number}
const failedLogos=ref(new Set<string>())
const btrWorkspace=ref<Dtr|null>(null)
const adjustmentDtr=ref<Dtr|null>(null)
const computeConfirmation=ref<{item:Dtr,target:'payroll'|'billing'}|null>(null)
const computeDialog=ref<HTMLElement|null>(null)
function logoKey(resource:'agency'|'site',id:number){return resource+'-'+id}
function logoInitials(name:string){return name.trim().split(/\s+/).slice(0,2).map(word=>word[0]).join('').toUpperCase()||'—'}
const now=new Date(), selectedYear=ref(String(now.getFullYear())), selectedCutoff=ref(''), search=ref(''), agencyId=ref(''), clientId=ref(''), siteId=ref(''), agencies=ref<Agency[]>([]), clients=ref<Client[]>([]), sites=ref<Site[]>([]), saving=ref(false), computingKey=ref(''), detailsLoadingId=ref<number|null>(null), error=ref(''), formOpen=ref(false), editing=ref<Dtr|null>(null), workspace=ref<Dtr|null>(null), detailsData=ref<any>(null), summaryOpen=ref(false), compactOpen=ref(false), summary=ref<any>(null)
const form=reactive({AgencyID:'',ClientID:'',SiteID:'',PeriodStart:'',PeriodEnd:''})
function cutoffOptions(year:number){return Array.from({length:12},(_,m)=>{const name=new Date(year,m).toLocaleString('en-PH',{month:'long'}), last=new Date(year,m+1,0).getDate(),p=`${year}-${String(m+1).padStart(2,'0')}`;return[{value:`${p}-01:${p}-15`,label:`${name} 1–15, ${year}`},{value:`${p}-16:${p}-${last}`,label:`${name} 16–${last}, ${year}`}]}).flat()}
const yearOptions=computed(()=>Array.from({length:5},(_,i)=>String(now.getFullYear()-2+i))), cutoffs=computed(()=>cutoffOptions(Number(selectedYear.value))), cutoffLabel=computed(()=>cutoffs.value.find(c=>c.value===selectedCutoff.value)?.label||'Choose a cutoff'), period=computed(()=>selectedCutoff.value.split(':'))
const availableClients=computed(()=>clients.value.filter(c=>!agencyId.value||String(c.AgencyID)===agencyId.value)), availableSites=computed(()=>sites.value.filter(s=>(!clientId.value||String(s.ClientID)===clientId.value)&&(!agencyId.value||String(s.AgencyID)===agencyId.value))), formClients=computed(()=>clients.value.filter(c=>String(c.AgencyID)===form.AgencyID)), formSites=computed(()=>sites.value.filter(s=>String(s.ClientID)===form.ClientID&&String(s.AgencyID)===form.AgencyID))
function currentCutoff(){const y=now.getFullYear(),m=now.getMonth()+1,start=now.getDate()<=15?1:16,end=start===1?15:new Date(y,m,0).getDate(),p=`${y}-${String(m).padStart(2,'0')}`;return `${p}-${String(start).padStart(2,'0')}:${p}-${end}`}
const directory=useServerList<Dtr>({
 query:()=>({search:search.value,agencyId:agencyId.value,clientId:clientId.value,siteId:siteId.value,periodStart:period.value[0],periodEnd:period.value[1]}),
 key:item=>item.BatchID,
 fetchPage:(page,query,signal)=>$fetch('/api/attendance/dtr',{query:{...query,page,pageSize:25,includeLookups:page===1?'1':'0'},signal}),
 onLoaded:r=>{if(r.agencies)agencies.value=r.agencies;if(r.clients)clients.value=r.clients;if(r.sites)sites.value=r.sites},
 paused:()=>saving.value||!!workspace.value||formOpen.value||!!btrWorkspace.value||!!detailsData.value||!!computeConfirmation.value||!!adjustmentDtr.value||summaryOpen.value,
})
const {items,loading,progress:listProgress,loadMore:loadMoreItems}=directory
const displayedItems=items
watch(directory.error,value=>{error.value=value})
async function load(){await directory.refresh()}

function openCreate(){editing.value=null;Object.assign(form,{AgencyID:agencyId.value,ClientID:clientId.value,SiteID:siteId.value,PeriodStart:period.value[0]||'',PeriodEnd:period.value[1]||''});error.value='';formOpen.value=true}function openEdit(i:Dtr){workspace.value=i}
async function save(){saving.value=true;error.value='';try{const body={AgencyID:Number(form.AgencyID),ClientID:Number(form.ClientID),SiteID:Number(form.SiteID),PeriodStart:form.PeriodStart,PeriodEnd:form.PeriodEnd};if(editing.value)await $fetch(`/api/attendance/dtr/${editing.value.BatchID}`,{method:'PUT',body});else await $fetch('/api/attendance/dtr',{method:'POST',body});formOpen.value=false;await load()}catch(e:any){error.value=requestErrorMessage(e, 'Unable to save DTR.')}finally{saving.value=false}}
async function remove(i:Dtr){if(!confirm(`Delete DTR-${i.BatchID}? This cannot be undone.`))return;try{await $fetch(`/api/attendance/dtr/${i.BatchID}`,{method:'DELETE',body:{}});await load()}catch(e:any){error.value=requestErrorMessage(e, 'Unable to delete DTR.')}}
function isComputedFor(i:Dtr,target:'payroll'|'billing'){
  return i.Status==='Computed to Both'||i.Status===(target==='payroll'?'Computed to Payroll':'Computed to Billing')
}
function canCompute(i:Dtr,target:'payroll'|'billing'){
  return !['Approved','Locked'].includes(i.Status)&&!isComputedFor(i,target)
}
function computeNextStatus(i:Dtr,target:'payroll'|'billing'){
  return i.Status.startsWith('Computed')?'Computed to Both':target==='payroll'?'Computed to Payroll':'Computed to Billing'
}
async function openComputeConfirmation(i:Dtr,target:'payroll'|'billing'){
  if(!canCompute(i,target)||computingKey.value)return
  computeConfirmation.value={item:i,target}
  await nextTick()
  computeDialog.value?.focus()
}
function closeComputeConfirmation(){if(!computingKey.value)computeConfirmation.value=null}
async function compute(){
  const pending=computeConfirmation.value
  if(!pending||!canCompute(pending.item,pending.target)||computingKey.value)return
  const {item,target}=pending
  computingKey.value=`${item.BatchID}-${target}`
  error.value=''
  try{
    await $fetch(`/api/attendance/dtr/${item.BatchID}/compute`,{method:'POST',body:{target}})
    computeConfirmation.value=null
    await load()
  }catch(e:any){computeConfirmation.value=null;error.value=requestErrorMessage(e, 'Unable to compute DTR.')}
  finally{computingKey.value=''}
}
async function viewSummary(i:Dtr){try{summary.value={item:i,...(await $fetch<any>(`/api/attendance/dtr/${i.BatchID}/summary`))};compactOpen.value=false;summaryOpen.value=true}catch(e:any){error.value=requestErrorMessage(e, 'Unable to load DTR summary.')}}
async function viewDetails(i:Dtr){
  detailsLoadingId.value=i.BatchID
  error.value=''
  try{detailsData.value={item:i,...(await $fetch<any>(`/api/attendance/dtr/${i.BatchID}/summary`))}}
  catch(e:any){error.value=requestErrorMessage(e, 'Unable to load employee attendance details.')}
  finally{detailsLoadingId.value=null}
}
function formatDate(v:string){return new Date(v).toLocaleDateString('en-PH',{month:'short',day:'numeric',year:'numeric'})}function canEdit(i:Dtr){return !['Approved','Locked'].includes(i.Status)&&!i.Status.startsWith('Computed')}
watch(selectedYear,()=>{selectedCutoff.value=selectedYear.value===String(now.getFullYear())?currentCutoff():cutoffs.value[0]?.value||''});watch(agencyId,()=>{clientId.value='';siteId.value=''});watch(clientId,()=>siteId.value='');selectedCutoff.value=currentCutoff();useRealtimeRefresh(directory.poll,{intervalMs:30000,shouldRefresh:()=>!loading.value&&!directory.loadingMore.value&&directory.pagination.value.page<=1&&!workspace.value&&!formOpen.value&&!saving.value&&!btrWorkspace.value&&!detailsData.value&&!computeConfirmation.value&&!adjustmentDtr.value&&!summaryOpen.value})
function formatPeriod(start:string,end:string){
  const first=new Date(start),last=new Date(end)
  return first.getFullYear()===last.getFullYear()&&first.getMonth()===last.getMonth()
    ?first.toLocaleDateString('en-PH',{month:'short'})+' '+first.getDate()+'–'+last.getDate()+', '+last.getFullYear()
    :formatDate(start)+' – '+formatDate(end)
}
function closeActions(event:Event,restoreFocus=false){
  const menu=(event.target as HTMLElement).closest('details')
  menu?.removeAttribute('open')
  if(restoreFocus)menu?.querySelector('summary')?.focus()
}
function closeAllActions(){
  document.querySelectorAll<HTMLDetailsElement>('.dtr-action-menu[open]').forEach(menu=>menu.open=false)
}
function toggleActions(event:MouseEvent){
  const menu=(event.currentTarget as HTMLElement).closest('details') as HTMLDetailsElement|null
  const panel=menu?.querySelector<HTMLElement>('.dtr-action-options')
  if(!menu||!panel)return
  if(menu.open){menu.open=false;return}
  closeAllActions()
  const anchor=menu.getBoundingClientRect()
  const viewport={width:document.documentElement.clientWidth,height:window.innerHeight}
  // Measure while bounded, then choose a side before the browser paints.
  panel.style.maxHeight=Math.max(0,viewport.height-16)+'px'
  menu.open=true
  const position=dtrActionMenuPosition(anchor,viewport,panel.scrollHeight+2)
  panel.style.width=position.width+'px'
  panel.style.left=position.left+'px'
  panel.style.right='auto'
  panel.style.top=position.opensUp?'auto':'calc(100% + 6px)'
  panel.style.bottom=position.opensUp?'calc(100% + 6px)':'auto'
  panel.style.maxHeight=position.maxHeight+'px'
}
function dismissActions(event:Event){
  const target=event.target
  if(target instanceof Element&&target.closest(event.type==='scroll'?'.dtr-action-options':'.dtr-action-menu'))return
  closeAllActions()
}
onMounted(()=>{
  document.addEventListener('pointerdown',dismissActions)
  document.addEventListener('scroll',dismissActions,true)
  window.addEventListener('resize',closeAllActions)
})
onBeforeUnmount(()=>{
  document.removeEventListener('pointerdown',dismissActions)
  document.removeEventListener('scroll',dismissActions,true)
  window.removeEventListener('resize',closeAllActions)
})
function blurActions(event:FocusEvent){
  if(!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node|null))closeActions(event)
}


</script>
<template><section class="dtr-page"><div class="dtr-heading"><div><p class="eyebrow">ATTENDANCE</p><h1>Daily Time Records</h1><p>Review and prepare employee attendance per payroll cutoff.</p></div><button class="primary" @click="openCreate">+ Create DTR</button></div><form class="filters" @submit.prevent="directory.reset"><input aria-label="Search DTRs" v-model.trim="search" type="search" placeholder="Search client, site, or DTR ID"><select aria-label="Agency" v-model="agencyId"><option value="">All agencies</option><option v-for="a in agencies" :key="a.AgencyID" :value="String(a.AgencyID)">{{a.AgencyName}}</option></select><select aria-label="Client" v-model="clientId"><option value="">All clients</option><option v-for="c in availableClients" :key="`${c.AgencyID}-${c.ClientID}`" :value="String(c.ClientID)">{{c.ClientName}}</option></select><select aria-label="Year" class="year-filter" v-model="selectedYear"><option v-for="y in yearOptions" :key="y">{{y}}</option></select><select aria-label="Cutoff" class="cutoff-filter" v-model="selectedCutoff"><option v-for="c in cutoffs" :key="c.value" :value="c.value">{{c.label}}</option></select><button class="primary">Search</button></form><p class="period">Selected cutoff: <strong>{{cutoffLabel}}</strong></p><p v-if="error" class="error">{{error}}</p>
<div class="dtr-list-panel" :aria-busy="loading">
  <table class="dtr-list-table">
    <colgroup><col class="identity-col"><col class="site-col"><col class="period-col"><col class="status-col"><col class="action-col"></colgroup>
    <thead><tr><th scope="col">DTR / Agency</th><th scope="col">Client / Site</th><th scope="col">Cutoff</th><th scope="col">People / Status</th><th scope="col" class="action-heading">Actions</th></tr></thead>
    <tbody>
      <tr v-for="i in displayedItems" :key="i.BatchID" class="dtr-list-row">
        <td data-label="DTR / Agency">
          <div class="dtr-brand-cell">
            <span class="dtr-logo">
              <img v-if="Number(i.AgencyHasLogo)===1&&!failedLogos.has(logoKey('agency',i.AgencyID))" :src="'/api/organization/logo?resource=agency&id='+i.AgencyID" :alt="i.AgencyName+' logo'" width="40" height="40" loading="lazy" decoding="async" @error="failedLogos.add(logoKey('agency',i.AgencyID))">
              <span v-else aria-hidden="true">{{logoInitials(i.AgencyName)}}</span>
            </span>
            <div class="dtr-brand-details"><strong class="cell-title">DTR-{{String(i.BatchID).padStart(4,'0')}}</strong><span class="cell-detail">{{i.AgencyName}}</span></div>
          </div>
        </td>
        <td data-label="Client / Site">
          <div class="dtr-brand-cell">
            <span class="dtr-logo">
              <img v-if="Number(i.SiteHasLogo)===1&&!failedLogos.has(logoKey('site',i.SiteID))" :src="'/api/organization/logo?resource=site&id='+i.SiteID" :alt="i.SiteName+' logo'" width="40" height="40" loading="lazy" decoding="async" @error="failedLogos.add(logoKey('site',i.SiteID))">
              <span v-else aria-hidden="true">{{logoInitials(i.SiteName)}}</span>
            </span>
            <div class="dtr-brand-details"><strong class="cell-title">{{i.ClientName}}</strong><span class="cell-detail">{{i.SiteName}}</span></div>
          </div>
        </td>
        <td data-label="Cutoff"><strong class="cell-title">{{formatPeriod(i.PeriodStart,i.PeriodEnd)}}</strong><span class="cell-detail">Created {{formatDate(i.CreatedAt)}}</span></td>
        <td data-label="People / Status"><span class="people-count">{{i.PeopleCount}} {{Number(i.PeopleCount)===1?'person':'people'}}</span><span class="status">{{i.Status}}</span></td>
        <td class="dtr-action-cell">
          <div class="dtr-row-actions">
            <button class="secondary" :disabled="!canEdit(i)" :aria-label="'Edit DTR-'+String(i.BatchID).padStart(4,'0')" @click="openEdit(i)">Edit</button>
            <details class="dtr-action-menu" @keydown.esc.prevent="closeActions($event,true)" @focusout="blurActions">
              <summary class="secondary" :aria-label="'More actions for DTR-'+String(i.BatchID).padStart(4,'0')" @click.prevent="toggleActions">More <span aria-hidden="true">⌄</span></summary>
              <div class="dtr-action-options" @click="closeActions($event)">
                <button type="button" :disabled="detailsLoadingId===i.BatchID" @click="viewDetails(i)">{{detailsLoadingId===i.BatchID?'Loading…':'View Details'}}</button>
                <button type="button" title="Break Time Reliever" @click="btrWorkspace=i">Add BTR</button>
                <button type="button" @click="viewSummary(i)">View Summary DTR</button>
                <button type="button" @click="adjustmentDtr=i">Payroll adjustments</button>
                <button type="button" :disabled="!canCompute(i,'payroll')||!!computingKey" @click="openComputeConfirmation(i,'payroll')">Compute to payroll</button>
                <button type="button" class="delete-action" :disabled="!canEdit(i)" @click="remove(i)">Delete DTR</button>
              </div>
            </details>
          </div>
        </td>
      </tr>
      <tr v-if="!loading&&!items.length"><td colspan="5" class="empty">No Daily Time Records for this search and cutoff.</td></tr>
      <tr v-if="loading"><td colspan="5" class="empty">Loading Daily Time Records…</td></tr>
    </tbody>
  </table>
</div>
    <ListProgress v-bind="listProgress" unit="DTRs" :paused="loading || saving || !!workspace || formOpen || !!btrWorkspace || !!detailsData || !!computeConfirmation" @load-more="loadMoreItems" />

<div v-if="formOpen" class="overlay" @click.self="formOpen=false"><form class="modal" @submit.prevent="save"><button class="close" type="button" @click="formOpen=false">×</button><h2>Create DTR</h2><p>Create one DTR batch per agency, site, and payroll cutoff.</p><div class="grid"><label>Agency<select v-model="form.AgencyID" required @change="form.ClientID='';form.SiteID=''"><option disabled value="">Select agency</option><option v-for="a in agencies" :key="a.AgencyID" :value="String(a.AgencyID)">{{a.AgencyName}}</option></select></label><label>Client<select v-model="form.ClientID" required :disabled="!form.AgencyID" @change="form.SiteID=''"><option disabled value="">Select client</option><option v-for="c in formClients" :key="`${c.AgencyID}-${c.ClientID}`" :value="String(c.ClientID)">{{c.ClientName}}</option></select></label><label>Site<select v-model="form.SiteID" required :disabled="!form.ClientID"><option disabled value="">Select site</option><option v-for="s in formSites" :key="s.SiteID" :value="String(s.SiteID)">{{s.SiteName}}</option></select></label><label>Period start<input v-model="form.PeriodStart" type="date" required></label><label>Period end<input v-model="form.PeriodEnd" type="date" required></label></div><p v-if="error" class="error">{{error}}</p><div class="modal-actions"><button class="secondary" type="button" @click="formOpen=false">Cancel</button><button class="primary" :disabled="saving">{{saving?'Saving…':'Save DTR'}}</button></div></form></div>
<div v-if="computeConfirmation" class="overlay" @click.self="closeComputeConfirmation">
  <section ref="computeDialog" class="modal compute-modal" role="dialog" aria-modal="true" aria-labelledby="compute-confirm-title" tabindex="-1" @keydown.esc.stop.prevent="closeComputeConfirmation">
    <button class="close" type="button" aria-label="Close confirmation" :disabled="!!computingKey" @click="closeComputeConfirmation">×</button>
    <p class="eyebrow">CONFIRM DTR COMPUTATION</p>
    <h2 id="compute-confirm-title">Compute DTR-{{String(computeConfirmation.item.BatchID).padStart(4,'0')}} to {{computeConfirmation.target}}?</h2>
    <p>This will mark the DTR as <strong>{{computeNextStatus(computeConfirmation.item,computeConfirmation.target)}}</strong> and make attendance read-only. Finalize payroll in Payroll Processing before preparing client billing.</p>
    <div class="modal-actions"><button class="secondary" type="button" :disabled="!!computingKey" @click="closeComputeConfirmation">Cancel</button><button class="primary" type="button" :disabled="!!computingKey" @click="compute">{{computingKey?'Computing…':`Compute to ${computeConfirmation.target}`}}</button></div>
  </section>
</div>
<div v-if="summaryOpen&&summary" class="overlay" @click.self="summaryOpen=false"><section class="modal"><button class="close" @click="summaryOpen=false">×</button><h2>DTR Summary</h2><p><strong>{{summary.item.ClientName}}</strong> · {{summary.item.SiteName}}<br>{{formatDate(summary.item.PeriodStart)}}–{{formatDate(summary.item.PeriodEnd)}}</p><dl><div><dt>Employees</dt><dd>{{summary.summary.PeopleCount}}</dd></div><div><dt>Attendance entries</dt><dd>{{summary.summary.AttendanceCount}}</dd></div><div><dt>Regular hours</dt><dd>{{summary.summary.RegularHours}}</dd></div><div><dt>OT hours</dt><dd>{{summary.summary.OTHours}}</dd></div><div><dt>Late hours</dt><dd>{{summary.summary.LateHours}}</dd></div><div><dt>Undertime hours</dt><dd>{{summary.summary.UndertimeHours}}</dd></div><div class="summary-night-diff"><dt>Night diff hours</dt><dd>{{summary.summary.NightDiffHours}}</dd></div></dl><div class="modal-actions"><button class="secondary" type="button" @click="summaryOpen=false">Close</button><button class="primary" type="button" @click="compactOpen=true">View compact DTR</button></div></section></div>
<DtrCompactPrintView v-if="compactOpen&&summary" :data="summary" @close="compactOpen=false" />
<DtrEmployeeAttendanceDetailsModal v-if="detailsData" :data="detailsData" @close="detailsData=null" />
<DtrBtrModal v-if="btrWorkspace" :key="btrWorkspace.BatchID" :dtr="btrWorkspace" @close="btrWorkspace=null" @changed="load" /><DtrAttendanceWorkspace v-if="workspace" :dtr="workspace" @close="workspace=null" @changed="load" /><PayrollAdjustmentsPanel v-if="adjustmentDtr" :key="adjustmentDtr.BatchID" :target-dtr="adjustmentDtr" modal @close="adjustmentDtr=null" @changed="load" /></section></template>
<style>
.dtr-page { width: 100%; min-width: 0; max-width: 1420px; margin: 0 auto; container-type: inline-size; }
.dtr-heading { display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; margin-bottom: 24px; }
.dtr-page .eyebrow { margin: 0 0 7px; color:var(--theme-accent,#4f79bd); font-weight: 800; font-size: 12px; letter-spacing: .09em; }
.dtr-page h1, .dtr-page h2 { margin: 0; color:var(--theme-ink,#122c57); }.dtr-page h1 { font-size: 30px; }
.dtr-heading p:not(.eyebrow), .dtr-page .modal > p { margin: 7px 0 0; color:var(--theme-muted,#60718f); }
.dtr-page .primary, .dtr-page .secondary, .dtr-page .danger { border:1px solid var(--theme-line,#d2ddef); border-radius: 8px; padding: 10px 14px; font: inherit; font-weight: 700; cursor: pointer; background:var(--theme-surface,#fff); color:var(--theme-accent,#1947cd); }
.dtr-page .primary { background: #2867d8; color: #fff; border-color: #2867d8; }.dtr-page .danger { color: #b42318; }
.dtr-page .primary:disabled, .dtr-page .secondary:disabled, .dtr-page .danger:disabled { opacity: .45; cursor: not-allowed; }
.dtr-page .filters { display: grid; grid-template-columns: minmax(180px,1.4fr) repeat(2,minmax(130px,1fr)) 90px minmax(205px,1.1fr) auto; gap: 10px; }
.dtr-page .filters > * { min-width: 0; }
.dtr-page .filters input, .dtr-page .filters select, .dtr-page .modal input, .dtr-page .modal select { box-sizing: border-box; width: 100%; min-height: 43px; border:1px solid var(--theme-line,#cfd9e9); border-radius: 8px; background:var(--theme-surface,#fff); color:var(--theme-ink,#223a60); font: inherit; padding: 0 12px; }
.dtr-page .period { margin: 15px 0; color:var(--theme-muted,#5d6d88); }.dtr-page .error { color: #b42318; }
.dtr-page .dtr-list-panel { border:1px solid var(--theme-line,#dce5f1); border-radius: 12px; background:var(--theme-surface,#fff); }
.dtr-page .dtr-list-table { width: 100%; min-width: 0; table-layout: fixed; border-collapse: separate; border-spacing: 0; font-size: 14px; }
.dtr-page .identity-col, .dtr-page .site-col { width: auto; }.dtr-page .period-col { width: 200px; }.dtr-page .status-col { width: 140px; }.dtr-page .action-col { width: 158px; }
.dtr-page .dtr-list-table th, .dtr-page .dtr-list-table td { padding: 14px 16px; text-align: left; vertical-align: middle; border-bottom:1px solid var(--theme-line,#e6edf7); white-space: normal; overflow-wrap: anywhere; }
.dtr-page .dtr-list-table th { color:var(--theme-muted,#536987); font-size: 12px; font-weight: 700; background:var(--theme-soft,#f7f9fd); }
.dtr-page .dtr-list-table th:first-child { border-radius: 12px 0 0 0; }.dtr-page .dtr-list-table th:last-child { border-radius: 0 12px 0 0; }
.dtr-page .dtr-list-table tr:last-child td { border-bottom: 0; }
.dtr-page .cell-title { display: block; color:var(--theme-ink,#18365f); font-size: 14px; font-weight: 700; line-height: 1.5; }
.dtr-page .cell-detail { display: block; margin-top: 3px; color:var(--theme-muted,#64738d); font-size: 12px; line-height: 1.5; }
.dtr-page .dtr-brand-cell { display: flex; align-items: center; gap: 10px; min-width: 0; }
.dtr-page .dtr-brand-details { min-width: 0; }
.dtr-page .dtr-logo { display: grid; place-items: center; flex: 0 0 40px; width: 40px; height: 40px; overflow: hidden; border:1px solid var(--theme-line,#e1e8f2); border-radius: 9px; background: #f5f8fd; color:var(--theme-muted,#536987); font-size: 12px; font-weight: 800; }
.dtr-page .dtr-logo img { display: block; box-sizing: border-box; width: 100%; height: 100%; padding: 3px; object-fit: contain; background: #fff; }
.dtr-page .people-count { display: block; margin-bottom: 6px; color:var(--theme-ink,#28446e); }
.dtr-page .dtr-list-table .empty { text-align: center; color:var(--theme-muted,#64738d); padding: 36px 16px; }
.dtr-page .status { display: inline-block; padding: 4px 9px; border-radius: 999px; background:var(--theme-soft,#e8efff); color:var(--theme-accent,#2548c8); font-size: 12px; font-weight: 800; }
.dtr-page .dtr-list-table .action-heading { text-align: right; }
.dtr-page .dtr-row-actions { display: flex; justify-content: flex-end; align-items: center; gap: 6px; }
.dtr-page .dtr-row-actions .secondary { box-sizing: border-box; display: flex; align-items: center; justify-content: center; gap: 5px; min-height: 38px; padding: 7px 10px; font-size: 13px; white-space: nowrap; }
.dtr-page .dtr-action-menu { position: relative; }
.dtr-page .dtr-action-menu summary { list-style: none; }.dtr-page .dtr-action-menu summary::-webkit-details-marker { display: none; }
.dtr-page .dtr-action-menu[open] summary { background:var(--theme-soft,#eef4ff); border-color: #9ebbee; }
.dtr-page .dtr-action-options { position: absolute; z-index: 5; top: calc(100% + 6px); right: 0; box-sizing: border-box; width: 217px; max-height: calc(100dvh - 16px); overflow-y: auto; overscroll-behavior: contain; padding: 5px; background:var(--theme-surface,#fff); border:1px solid var(--theme-line,#cfd9e9); border-radius: 10px; box-shadow: 0 9px 24px rgba(22,42,75,.16); }
.dtr-page .dtr-action-options button { display: block; box-sizing: border-box; width: 100%; min-height: 40px; padding: 10px; border: 0; border-radius: 5px; background:var(--theme-surface,#fff); color:var(--theme-ink,#24416b); text-align: left; font: inherit; font-size: 13px; cursor: pointer; }
.dtr-page .dtr-action-options button:hover, .dtr-page .dtr-action-options button:focus-visible { background:var(--theme-soft,#f1f5ff); }
.dtr-page .dtr-action-options .delete-action { margin-top: 4px; border-top:1px solid var(--theme-line,#e6edf7); border-radius: 0 0 5px 5px; color: #b42318; }
.dtr-page .dtr-action-options button:disabled { opacity: .45; cursor: not-allowed; }
.dtr-page .dtr-row-actions :focus-visible { outline: 2px solid #2867d8; outline-offset: 2px; }
.dtr-page .overlay { position: fixed; z-index: 30; inset: 0; display: grid; place-items: center; padding: 20px; background: rgba(15,27,52,.30); }.dtr-page .modal { position: relative; width: min(650px,100%); box-sizing: border-box; padding: 28px; border-radius: 15px; background:var(--theme-surface,#fff); }.dtr-page .close { position: absolute; right: 18px; top: 12px; border: 0; background: none; font-size: 25px; cursor: pointer; }.dtr-page .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-top: 20px; }.dtr-page .grid label { color:var(--theme-muted,#3f5271); font-size: 13px; font-weight: 700; }.dtr-page .grid input, .dtr-page .grid select { margin-top: 6px; }.dtr-page .modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 24px; }.dtr-page dl { display: grid; grid-template-columns: repeat(2,1fr); gap: 10px; margin: 22px 0; }.dtr-page dl div { padding: 12px; border:1px solid var(--theme-line,#dae4f3); border-radius: 8px; }.dtr-page dt { color:var(--theme-muted,#667793); font-size: 12px; }.dtr-page dd { margin: 6px 0 0; color:var(--theme-accent,#183965); font-weight: 800; }
.dtr-page .compute-modal { width: min(560px,100%); box-shadow: 0 20px 60px rgba(15,27,52,.18); }
.dtr-page .compute-modal .eyebrow { margin: 0 0 8px; color:var(--theme-accent,#4f79bd); }
.dtr-page .compute-modal > p:not(.eyebrow) { margin-top: 12px; line-height: 1.5; }
.dtr-page .summary-night-diff { grid-column: 1 / -1; }
@container (max-width: 1100px) {
  .dtr-page .filters { grid-template-columns: repeat(4,minmax(0,1fr)); }
  .dtr-page .filters input { grid-column: span 2; }
  .dtr-page .filters .cutoff-filter { grid-column: span 2; }
}
@container (max-width: 850px) {
  .dtr-page .dtr-list-panel { border: 0; background: transparent; }
  .dtr-page .dtr-list-table, .dtr-page .dtr-list-table tbody { display: block; }
  .dtr-page .dtr-list-table colgroup { display: none; }
  .dtr-page .dtr-list-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .dtr-page .dtr-list-row { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); margin-bottom: 12px; padding: 8px; border:1px solid var(--theme-line,#dce5f1); border-radius: 12px; background:var(--theme-surface,#fff); }
  .dtr-page .dtr-list-table td { display: block; min-width: 0; border: 0; padding: 10px; }
  .dtr-page .dtr-list-table td[data-label]::before { content: attr(data-label); display: block; margin-bottom: 5px; color:var(--theme-muted,#64738d); font-size: 11px; font-weight: 700; }
  .dtr-page .dtr-list-table .dtr-action-cell { grid-column: 1 / -1; border-top:1px solid var(--theme-line,#e6edf7); margin-top: 5px; }
  .dtr-page .dtr-row-actions .secondary { min-height: 42px; padding-inline: 16px; }
}
@container (max-width: 550px) {
  .dtr-page .dtr-heading { flex-wrap: wrap; gap: 14px; }
  .dtr-page .dtr-heading h1 { font-size: 25px; }
  .dtr-page .filters { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .dtr-page .filters input, .dtr-page .filters .cutoff-filter { grid-column: 1 / -1; }
  .dtr-page .filters .year-filter { grid-row: 4; grid-column: 1; }
}
@media (max-width:650px) { .dtr-page .grid { grid-template-columns: 1fr; } }
</style>
