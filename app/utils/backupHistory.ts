export type SavedBackup = { name: string; kind: string; createdAt: string; size: number }

export function sortBackups(backups: readonly SavedBackup[]) {
  return [...backups].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.name.localeCompare(b.name))
}
export function formatBackupDate(value: string) {
  return new Date(value).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Singapore' })
}
export function formatBackupSize(value: number) {
  return value < 1024 * 1024 ? `${Math.max(1, Math.round(value / 1024))} KB` : `${(value / (1024 * 1024)).toFixed(1)} MB`
}
export function backupLabel(kind: string) {
  return kind === 'daily' ? 'Automatic' : kind === 'manual' ? 'Created manually' : kind === 'before-restore' ? 'Safety copy' : 'Uploaded'
}
const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit' })
export function backupCalendar(value: string) {
  const parts = Object.fromEntries(calendar.formatToParts(new Date(value)).map(part => [part.type, part.value]))
  const day = `${parts.year}-${parts.month}-${parts.day}`
  // Work on calendar days after applying the office timezone, including dates
  // near midnight and Monday weeks that cross a month/year boundary.
  const monday = new Date(day + 'T00:00:00Z')
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7)
  return { year: parts.year!, month: parts.month!, day, week: monday.toISOString().slice(0, 10) }
}
export function backupWeekLabel(week: string) {
  const start = new Date(week + 'T00:00:00Z'), end = new Date(+start + 6 * 86400000)
  const formatter = new Intl.DateTimeFormat('en-PH', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' })
  return `${formatter.format(start)} – ${formatter.format(end)}`
}
