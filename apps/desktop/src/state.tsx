import type { WorkspaceSummaryDto } from '@aera/contracts'
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'

export const PERIOD_OPTIONS = [7, 14, 30, 90] as const
export type PeriodDays = (typeof PERIOD_OPTIONS)[number]

type WorkspaceState = {
  workspace: WorkspaceSummaryDto
  days: PeriodDays
  setDays: (days: PeriodDays) => void
}

const WorkspaceContext = createContext<WorkspaceState | null>(null)

export function WorkspaceProvider({
  workspace,
  children,
}: {
  workspace: WorkspaceSummaryDto
  children: ReactNode
}) {
  const [days, setDays] = useState<PeriodDays>(30)
  const value = useMemo(() => ({ workspace, days, setDays }), [workspace, days])
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}

export function useWorkspace(): WorkspaceState {
  const ctx = useContext(WorkspaceContext)
  if (!ctx) throw new Error('useWorkspace outside WorkspaceProvider')
  return ctx
}
