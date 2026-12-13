import type { BtrEntry } from './dtrBtr'

export type BtrMatrixCell = { EmployeeID: number; BtrHours: number|string; RestHours: number|string }
export const matrixKey = (employeeId: number, date: string) => employeeId+':'+date
export function matrixFromEntries(entries: BtrEntry[]) {
  const cells: Record<string, BtrMatrixCell> = {}
  for (const row of entries) {
    for (const [id, field] of [[row.RelieverEmployeeID,'BtrHours'],[row.ReplacedEmployeeID,'RestHours']] as const) {
      const key = matrixKey(Number(id),row.AttendanceDate)
      const cell = cells[key] ||= { EmployeeID: Number(id), BtrHours: 0, RestHours: 0 }
      cell[field] = (Math.round(Number(cell[field])*100)+Math.round(Number(row.Hours)*100))/100
    }
  }
  return cells
}
export function matrixDayTotals(cells: BtrMatrixCell[]) {
  let btr = 0, rest = 0
  const errors: string[] = [], seen = new Set<number>()
  for (const cell of cells) {
    if (!Number.isSafeInteger(cell.EmployeeID) || cell.EmployeeID <= 0 || seen.has(cell.EmployeeID)) errors.push('Each employee must appear once per date.')
    seen.add(cell.EmployeeID)
    if (Number(cell.BtrHours)>0 && Number(cell.RestHours)>0) errors.push('A BTR employee cannot also have REST deductions on the same day. Clear their REST hours or uncheck BTR.')
    for (const field of ['BtrHours','RestHours'] as const) {
      const raw = cell[field], value = Number(raw)
      if (!['string','number'].includes(typeof raw) || !Number.isFinite(value) || value < 0 || value > 24 || Math.abs(value*100-Math.round(value*100)) > 0.000001) errors.push('Hours must be 0–24, with up to two decimal places.')
      else if (field === 'BtrHours') btr += Math.round(value*100)
      else rest += Math.round(value*100)
    }
  }
  return { btr: btr/100, rest: rest/100, difference: (btr-rest)/100, errors: [...new Set(errors)] }
}

// Pairing is bookkeeping: encoded REST and BTR totals are authoritative for each
// employee. Preserve existing links where possible, then fill in stable ID order.
export function allocateBtrMatrixDay(cells: BtrMatrixCell[], existing: BtrEntry[] = []) {
  const totals=matrixDayTotals(cells), errors=[...totals.errors]
  if (totals.difference!==0) errors.push('BTR and REST hours must match for this date.')
  const rows:{ReplacedEmployeeID:number;RelieverEmployeeID:number;Hours:number}[]=[]
  if (errors.length) return {rows,errors,totals}
  const btr=new Map(cells.filter(cell=>Number(cell.BtrHours)>0).sort((a,b)=>a.EmployeeID-b.EmployeeID).map(cell=>[cell.EmployeeID,Math.round(Number(cell.BtrHours)*100)]))
  const rest=new Map(cells.filter(cell=>Number(cell.RestHours)>0).sort((a,b)=>a.EmployeeID-b.EmployeeID).map(cell=>[cell.EmployeeID,Math.round(Number(cell.RestHours)*100)]))
  const pairs=new Map<string,{ReplacedEmployeeID:number;RelieverEmployeeID:number;units:number}>()
  function assign(restId:number,btrId:number,maximum:number) {
    const units=Math.min(rest.get(restId)||0,btr.get(btrId)||0,maximum)
    if (units<=0) return
    const key=restId+':'+btrId, row=pairs.get(key)||{ReplacedEmployeeID:restId,RelieverEmployeeID:btrId,units:0}
    row.units+=units;pairs.set(key,row);rest.set(restId,rest.get(restId)!-units);btr.set(btrId,btr.get(btrId)!-units)
  }
  for (const entry of [...existing].sort((a,b)=>a.BTRID-b.BTRID)) assign(Number(entry.ReplacedEmployeeID),Number(entry.RelieverEmployeeID),Math.round(Number(entry.Hours)*100))
  // Exclusive daily roles mean these sets are disjoint; no self-transfer is possible.
  const restIds=[...rest.keys()];let index=0
  for (const btrId of btr.keys()) while ((btr.get(btrId)||0)>0 && index<restIds.length) {
    const restId=restIds[index]!
    assign(restId,btrId,2400)
    if (!rest.get(restId)) index++
  }
  for (const {units,...pair} of pairs.values()) rows.push({...pair,Hours:units/100})
  return {rows,errors,totals}
}
