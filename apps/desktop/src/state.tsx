import type { WorkspaceSummaryDto } from '@aera/contracts'
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'

export const PERIOD_OPTIONS = [7, 14, 30, 90] as const
export type PeriodDays = (typeof PERIOD_OPTIONS)[number]

type WorkspaceState = {
  workspace: WorkspaceSummaryDto
  workspaces: WorkspaceSummaryDto[]
  selectWorkspace: (id: string) => void
  days: PeriodDays
  setDays: (days: PeriodDays) => void
}

const WorkspaceContext = createContext<WorkspaceState | null>(null)

/** Real workspaces first; the demo is only picked when it is the only one. */
export function defaultWorkspace(list: WorkspaceSummaryDto[]): WorkspaceSummaryDto {
  return list.find((w) => !w.isDemo) ?? list[0]!
}

export function WorkspaceProvider({
  workspaces,
  initialWorkspaceId,
  children,
}: {
  workspaces: WorkspaceSummaryDto[]
  initialWorkspaceId?: string
  children: ReactNode
}) {
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      workspaces.find((workspace) => workspace.id === initialWorkspaceId)?.id ??
      defaultWorkspace(workspaces).id,
  )
  const [days, setDays] = useState<PeriodDays>(30)
  const workspace = workspaces.find((w) => w.id === selectedId) ?? defaultWorkspace(workspaces)
  const value = useMemo(
    () => ({ workspace, workspaces, selectWorkspace: setSelectedId, days, setDays }),
    [workspace, workspaces, days],
  )
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}

export function useWorkspace(): WorkspaceState {
  const ctx = useContext(WorkspaceContext)
  if (!ctx) throw new Error('useWorkspace outside WorkspaceProvider')
  return ctx
}
