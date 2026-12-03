<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ListProgress from './ListProgress.vue'
import { backupCalendar, backupWeekLabel, backupLabel, formatBackupDate, formatBackupSize, sortBackups, type SavedBackup } from '../utils/backupHistory'
import { lockBodyScroll } from '../utils/bodyScrollLock'

const props = defineProps<{ backups: SavedBackup[] }>()
const emit = defineEmits<{ close: []; download: [name: string]; restore: [backup: SavedBackup] }>()
const year = ref(''), month = ref(''), week = ref(''), limit = ref(25)
const panel = ref<HTMLElement>(), scroll = ref<HTMLElement>()
const calendarRows = computed(() => sortBackups(props.backups).map(backup => ({ backup, ...backupCalendar(backup.createdAt) })))
const years = computed(() => [...new Set(calendarRows.value.map(row => row.year))].sort().reverse())
const months = Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1).padStart(2, '0'), label: new Intl.DateTimeFormat('en-PH', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, i, 1))) }))
const monthRows = computed(() => calendarRows.value.filter(row => (!year.value || row.year === year.value) && (!month.value || row.month === month.value)))
const weeks = computed(() => [...new Set(monthRows.value.map(row => row.week))].sort().reverse())
const matches = computed(() => monthRows.value.filter(row => !week.value || row.week === week.value))
const visible = computed(() => matches.value.slice(0, limit.value))
watch([year, month], () => { week.value = '' }, { flush: 'sync' })
watch([year, month, week], () => { limit.value = 25; scroll.value?.scrollTo(0, 0) })
function clearFilters() { year.value = ''; month.value = ''; week.value = '' }
function keyboard(event: KeyboardEvent) {
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); emit('close'); return }
  if (event.key !== 'Tab') return
  const nodes = [...(panel.value?.querySelectorAll<HTMLElement>('button:not(:disabled),select,[href]') || [])]
  const first = nodes[0], last = nodes.at(-1)
  if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.value)) { event.preventDefault(); last?.focus() }
  else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.value)) { event.preventDefault(); first?.focus() }
}
let unlock: (() => void) | undefined, opener: HTMLElement | null = null
onMounted(async () => { opener = document.activeElement as HTMLElement; unlock = lockBodyScroll(); await nextTick(); panel.value?.focus() })
onBeforeUnmount(() => { unlock?.(); if (opener?.isConnected) opener.focus() })
</script>

<template>
  <Teleport to="body">
    <div class="backup-history-backdrop" @click.self="emit('close')" @keydown="keyboard">
      <section ref="panel" class="backup-history-dialog" role="dialog" aria-modal="true" aria-labelledby="backup-history-title" tabindex="-1">
        <header><div><span class="kicker">SAVED COPIES</span><h2 id="backup-history-title">Backup history</h2><p>Browse {{ backups.length }} saved copies by date. Times shown in Asia/Singapore.</p></div><button class="icon-button" type="button" aria-label="Close backup history" @click="emit('close')">&times;</button></header>
        <div class="history-filters">
          <label>Year<select v-model="year" aria-label="Backup year"><option value="">All years</option><option v-for="value in years" :key="value" :value="value">{{ value }}</option></select></label>
          <label>Month<select v-model="month" aria-label="Backup month"><option value="">All months</option><option v-for="value in months" :key="value.value" :value="value.value">{{ value.label }}</option></select></label>
          <label class="week-filter">Week (Mon–Sun)<select v-model="week" aria-label="Backup week"><option value="">All weeks</option><option v-for="value in weeks" :key="value" :value="value">{{ backupWeekLabel(value) }}</option></select></label>
          <button class="secondary" type="button" :disabled="!year && !month && !week" @click="clearFilters">Clear</button>
        </div>
        <div ref="scroll" class="history-body">
          <p v-if="!matches.length" class="empty" role="status">No backups match these dates.</p>
          <div v-else class="history-table-wrap"><table><thead><tr><th>Date saved</th><th>Backup type</th><th>Size</th><th>Actions</th></tr></thead><tbody><tr v-for="{ backup } in visible" :key="backup.name"><td data-label="Date saved"><strong>{{ formatBackupDate(backup.createdAt) }}</strong></td><td data-label="Backup type">{{ backupLabel(backup.kind) }}</td><td data-label="Size">{{ formatBackupSize(backup.size) }}</td><td data-label="Actions"><div class="history-row-actions"><button class="secondary" type="button" @click="emit('download', backup.name)">Download</button><button class="restore-link" type="button" @click="emit('restore', backup)">Restore</button></div></td></tr></tbody></table></div>
          <ListProgress v-if="matches.length" :shown="visible.length" :total="matches.length" :has-more="visible.length < matches.length" unit="backups" @load-more="limit += 25" />
        </div>
        <footer><span>Restoring a copy still requires confirmation.</span><button class="primary" type="button" @click="emit('close')">Done</button></footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.backup-history-backdrop{position:fixed;inset:0;z-index:4500;display:flex;align-items:center;justify-content:center;padding:20px;background:#09162c85;backdrop-filter:blur(4px);font-family:Inter,sans-serif;color:var(--ink)}.backup-history-dialog{width:min(940px,100%);max-height:calc(100dvh - 40px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--line);border-radius:20px;background:var(--surface);box-shadow:0 25px 80px #04112440;outline:none}.backup-history-dialog *{box-sizing:border-box}.backup-history-dialog button,.backup-history-dialog select{font:inherit}.backup-history-dialog button{cursor:pointer;transition:background .15s,border-color .15s}.backup-history-dialog button:disabled{opacity:.5;cursor:default}.backup-history-dialog button:focus-visible,.backup-history-dialog select:focus-visible{outline:2px solid var(--accent,#2862e9);outline-offset:3px}header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:24px;border-bottom:1px solid var(--line)}.kicker{font-size:10px;color:var(--accent,#2862e9);font-weight:700;letter-spacing:.12em}h2{margin:8px 0;font-size:24px;line-height:1.3}header p{margin:0;color:var(--muted);font-size:12px;line-height:1.7}.icon-button{width:38px;height:38px;flex:none;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--muted);font-size:24px!important}.history-filters{display:flex;align-items:flex-end;gap:12px;padding:18px 24px;background:var(--paper);border-bottom:1px solid var(--line)}.history-filters label{display:grid;gap:7px;flex:1;min-width:0;font-size:11px;color:var(--muted);font-weight:600}.history-filters .week-filter{flex:1.8}.history-filters select{width:100%;height:42px;min-width:0;padding:0 9px;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--ink);font-size:12px}.secondary,.primary{min-height:40px;border:1px solid var(--line);border-radius:9px;padding:8px 13px;background:var(--surface);color:var(--accent,#2862e9);font-size:12px!important}.secondary:enabled:hover,.icon-button:hover{background:var(--soft)}.history-body{min-height:160px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--line) transparent;padding:8px 24px 20px}.history-table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:12px;text-align:left}th{color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.04em;padding:14px 10px;border-bottom:1px solid var(--line)}td{padding:14px 10px;border-bottom:1px solid var(--line)}td:first-child{min-width:175px}td strong{font-weight:600}.history-row-actions{display:flex;align-items:center;gap:10px}.restore-link{border:0;background:none;color:var(--accent,#2862e9);font-size:12px!important;padding:10px}.restore-link:hover{background:var(--soft);border-radius:8px}.empty{text-align:center;color:var(--muted);padding:40px 10px;font-size:13px}footer{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px 24px;border-top:1px solid var(--line)}footer span{font-size:11px;color:var(--muted);line-height:1.6}.primary{background:var(--action-bg,#2363d6);color:#fff;border-color:transparent;min-width:85px}.primary:hover{background:#1c53ba}
@media(max-width:600px){.backup-history-backdrop{padding:12px}.backup-history-dialog{max-height:calc(100dvh - 24px);border-radius:16px}header{padding:18px}h2{font-size:21px}.history-filters{padding:14px 18px;flex-wrap:wrap;gap:10px}.history-filters label{flex-basis:calc(50% - 5px)}.history-filters .week-filter{flex-basis:calc(100% - 75px)}.history-body{padding:4px 18px 16px}footer{padding:14px 18px}.history-table-wrap{overflow:visible}thead{display:none}tbody{display:grid;gap:12px;padding:12px 0}tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;border:1px solid var(--line);border-radius:12px;padding:14px;background:var(--paper)}td{border:0;padding:0;min-width:0}td:first-child{grid-column:1/-1;min-width:0}td:before{content:attr(data-label);display:block;color:var(--muted);font-size:10px;margin-bottom:5px}td:last-child{grid-column:1/-1;border-top:1px solid var(--line);padding-top:10px}td:last-child:before{display:none}.history-row-actions{justify-content:flex-end}.history-row-actions button{min-height:44px}}
@media(prefers-reduced-motion:reduce){.backup-history-dialog button{transition:none}}
</style>
