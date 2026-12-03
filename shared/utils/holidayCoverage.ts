export type HolidayCoverage = { RegionID?: number | string | null; RegionName?: string | null; CityMunicipality?: string | null }

export function normalizeLocality(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ')
}

export function holidayCoverageLabel(coverage: HolidayCoverage): string {
  if (!coverage.RegionID) return 'Manual site selection'
  return [normalizeLocality(coverage.CityMunicipality), coverage.RegionName || 'Selected region'].filter(Boolean).join(' · ')
}

// Shared location match: Draft synchronization persists positive site selections.
// Never infer a municipality from a street address or client/head-office location.
export function holidaySuggestedForSite(coverage: HolidayCoverage, site: HolidayCoverage): boolean {
  if (!coverage.RegionID || Number(coverage.RegionID) !== Number(site.RegionID)) return false
  const city = normalizeLocality(coverage.CityMunicipality).toLocaleLowerCase('en-PH')
  return !city || city === normalizeLocality(site.CityMunicipality).toLocaleLowerCase('en-PH')
}

export function specialHolidayDefaultSelection(saved: unknown, matches: boolean, optedOut: unknown) {
  const savedSelection = Number(saved) === 1
  const autoSelected = !savedSelection && matches && Number(optedOut) !== 1
  return { Enabled: savedSelection || autoSelected ? 1 : 0, AutoSelected: autoSelected }
}
