<script setup lang="ts">
import { computed, ref } from 'vue'

export type SpecialHolidayChoice = { HolidayID: number; HolidayName: string; AttendanceDate: string; Enabled: number | boolean; SavedEnabled?: number; AutoSelected?: boolean; RegionID?: number | null; CoverageLabel?: string; Suggested?: boolean }
const props = defineProps<{ modelValue: SpecialHolidayChoice[]; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: SpecialHolidayChoice[]] }>()
const showAll = ref(false)
const key = (item: SpecialHolidayChoice) => `${item.HolidayID}-${item.AttendanceDate}`
// Keep previously selected exceptions visible even after the user unchecks them.
const initiallySelected = new Set(props.modelValue.filter(item => item.SavedEnabled === undefined ? Boolean(item.Enabled) : Boolean(item.SavedEnabled)).map(key))
const suggested = computed(() => props.modelValue.filter(item => item.Suggested))
const available = computed(() => props.modelValue.filter(item => !item.Suggested && (!item.RegionID || Boolean(item.Enabled) || initiallySelected.has(key(item)))))
const otherLocations = computed(() => props.modelValue.filter(item => !item.Suggested && item.RegionID && !Boolean(item.Enabled) && !initiallySelected.has(key(item))))
const groups = computed(() => [
  { title: 'Matching this site', items: suggested.value },
  { title: suggested.value.length ? 'Other available holidays' : 'Available holidays', items: available.value },
  ...(showAll.value ? [{ title: 'Other locations', items: otherLocations.value }] : []),
].filter(group => group.items.length))
function toggle(item: SpecialHolidayChoice, event: Event) {
  if (props.disabled) return
  const checked = (event.target as HTMLInputElement).checked
  emit('update:modelValue', props.modelValue.map(option => option.HolidayID === item.HolidayID ? { ...option, Enabled: checked, AutoSelected: false } : option))
}
const dateLabel = (date: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(date + 'T00:00:00Z'))
</script>

<template>
  <div class="holiday-choices">
    <p class="choice-help">Matching location coverage is saved and applied automatically when this Draft DTR loads. Holidays without coverage stay unchecked unless previously selected. Use Save policy to keep manual changes.</p>
    <p v-if="!modelValue.length" class="choice-empty">No active Special Holiday falls within this cutoff.</p>
    <p v-else-if="!groups.length" class="choice-empty">No location matches yet. Show all holidays to choose manually.</p>
    <fieldset v-for="group in groups" :key="group.title" :disabled="disabled" class="choice-group">
      <legend>{{ group.title }}</legend>
      <label v-for="holiday in group.items" :key="key(holiday)" class="holiday-choice special-holiday-option">
        <input type="checkbox" :checked="Boolean(holiday.Enabled)" @change="toggle(holiday, $event)">
        <span><strong>{{ holiday.HolidayName }}</strong><small>{{ dateLabel(holiday.AttendanceDate) }} · {{ holiday.CoverageLabel || 'Manual site selection' }}</small><small v-if="holiday.AutoSelected" class="kept-selection">Location match · applies automatically when the DTR refreshes</small><small v-else-if="!holiday.Suggested && holiday.RegionID && (holiday.Enabled || initiallySelected.has(key(holiday)))" class="kept-selection">{{ initiallySelected.has(key(holiday)) ? 'Previously selected for this site' : 'Selected manually' }}</small></span>
      </label>
    </fieldset>
    <button v-if="otherLocations.length" type="button" class="show-holidays" :aria-expanded="showAll" @click="showAll = !showAll">{{ showAll ? 'Hide other locations' : `Show all holidays (${otherLocations.length} more)` }}</button>
  </div>
</template>

<style scoped>
.holiday-choices { min-width:0; }
.choice-help,.choice-empty { color:var(--theme-muted,#64748b); font-size:12px; line-height:1.6; margin:8px 0 12px; }
.choice-group { margin:14px 0 0; padding:0; min-width:0; border:0; }
.choice-group legend { padding:0 0 4px; color:var(--theme-ink,#243f67); font-size:12px; font-weight:750; }
.holiday-choice { display:grid; grid-template-columns:18px minmax(0,1fr); gap:10px; padding:10px 0; cursor:pointer; }
.holiday-choice input { width:16px; height:16px; margin:2px 0 0; accent-color:var(--theme-accent,#2867d8); }
.holiday-choice input:focus-visible { outline:2px solid var(--theme-accent,#2867d8); outline-offset:3px; }
.holiday-choice strong,.holiday-choice small { display:block; overflow-wrap:anywhere; }
.holiday-choice strong { color:var(--theme-ink,#243f67); font-size:13px; }
.holiday-choice small { margin-top:4px; color:var(--theme-muted,#64748b); font-size:11px; line-height:1.5; }
.holiday-choice .kept-selection { color:var(--theme-accent,#2867d8); }
.show-holidays { display:inline-flex; align-items:center; min-height:40px; margin-top:8px; padding:8px 10px; border:1px solid var(--theme-line,#dce4ef); border-radius:8px; background:var(--theme-surface,#fff); color:var(--theme-accent,#2867d8); font:inherit; font-size:12px; cursor:pointer; transition:background-color .15s; }
@media(hover:hover) { .show-holidays:hover,.holiday-choice:hover { background:var(--theme-soft,#f3f6fc); } }
.show-holidays:focus-visible { outline:2px solid var(--theme-accent,#2867d8); outline-offset:2px; }
.show-holidays:active { background:var(--theme-soft,#f3f6fc); }
.choice-group:disabled .holiday-choice { cursor:default; opacity:.7; }
@media(prefers-reduced-motion:reduce) { .show-holidays { transition:none; } }
</style>
