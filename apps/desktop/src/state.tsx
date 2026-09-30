import type { WorkspaceSummaryDto } from '@aera/contracts'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

export const PERIOD_OPTIONS = [7, 14, 30, 90] as const
export type PeriodDays = (typeof PERIOD_OPTIONS)[number]

type WorkspaceState = {
  workspace: WorkspaceSummaryDto
  workspaces: WorkspaceSummaryDto[]
  selectWorkspace: (id: string) => void
  updateWorkspaceSummary: (workspace: WorkspaceSummaryDto) => void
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
  const [workspaceList, setWorkspaceList] = useState(workspaces)
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      workspaces.find((workspace) => workspace.id === initialWorkspaceId)?.id ??
      defaultWorkspace(workspaces).id,
  )
  const [days, setDays] = useState<PeriodDays>(30)
  useEffect(() => setWorkspaceList(workspaces), [workspaces])
  const workspace =
    workspaceList.find((item) => item.id === selectedId) ?? defaultWorkspace(workspaceList)
  const updateWorkspaceSummary = (next: WorkspaceSummaryDto) =>
    setWorkspaceList((current) =>
      current.map((item) => (item.id === next.id ? next : item)),
    )
  const value = useMemo(
    () => ({
      workspace,
      workspaces: workspaceList,
      selectWorkspace: setSelectedId,
      updateWorkspaceSummary,
      days,
      setDays,
    }),
    [workspace, workspaceList, days],
  )
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}

export function useWorkspace(): WorkspaceState {
  const ctx = useContext(WorkspaceContext)
  if (!ctx) throw new Error('useWorkspace outside WorkspaceProvider')
  return ctx
}
