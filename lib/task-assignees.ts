export function normalizeAssignees(ids: string[]) {
  return [...new Set(ids)].sort()
}

export function sameAssignees(a: string[], b: string[]) {
  return JSON.stringify(normalizeAssignees(a)) === JSON.stringify(normalizeAssignees(b))
}
