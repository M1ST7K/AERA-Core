from pathlib import Path


def replace_once(path: str, old: str, new: str):
    p = Path(path)
    text = p.read_text()
    if old not in text:
        raise SystemExit(f"{path}: anchor missing")
    p.write_text(text.replace(old, new, 1))


replace_once(
    "apps/api/src/sources.ts",
    """    const scopeEntry = connectionAudit
      .filter(
        (entry) =>
          (entry.action === 'connection_created' || entry.action === 'credential_changed') &&
          typeof entry.details['grantedScopes'] === 'string',
      )
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))[0]
    const recent = [...jobs]
""",
    """    const scopeEntry = connectionAudit
      .filter(
        (entry) =>
          (entry.action === 'connection_created' || entry.action === 'credential_changed') &&
          typeof entry.details['grantedScopes'] === 'string',
      )
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))[0]
    const source = sourceDescription(connection)
    const recent = [...jobs]
""",
)
replace_once(
    "apps/api/src/sources.ts",
    """      owner: created ? { id: created.actorId } : null,
      grantedScopes: grantedScopesFromAudit(scopeEntry?.details['grantedScopes']),
      source: sourceDescription(connection),
""",
    """      owner: created ? { id: created.actorId } : null,
      grantedScopes:
        source?.authKind === 'oauth2'
          ? grantedScopesFromAudit(scopeEntry?.details['grantedScopes'])
          : [],
      source,
""",
)

replace_once(
    "apps/api/src/source-owner-scopes.test.ts",
    """  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-11-01T09:00:00.000Z',
}
""",
    """  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-11-01T09:00:00.000Z',
  config: {
    baseUrl: 'https://api.example.com',
    auth: { kind: 'oauth2' },
    resources: [],
  },
}
""",
)
replace_once(
    "apps/api/src/source-owner-scopes.test.ts",
    """function detailApp(entries: AuditEntry[]) {
  const permissions: WorkspacePermission[] = []
  const repo = {
    getConnection: async () => connection,
""",
    """function detailApp(entries: AuditEntry[], currentConnection: Connection = connection) {
  const permissions: WorkspacePermission[] = []
  const repo = {
    getConnection: async () => currentConnection,
""",
)
replace_once(
    "apps/api/src/source-owner-scopes.test.ts",
    """    expect(permissions).toEqual(['integrations.read'])
  })
})
""",
    """    expect(permissions).toEqual(['integrations.read'])
  })

  it('does not surface historical OAuth scopes when the current source auth is non-OAuth', async () => {
    const nonOAuth: Connection = {
      ...connection,
      config: {
        baseUrl: 'https://api.example.com',
        auth: { kind: 'bearer' },
        resources: [],
      },
    }
    const { app } = detailApp(
      [
        audit('created', 'user_creator', 'connection_created', '2026-11-01T09:00:00.000Z', {
          grantedScopes: 'crm.read crm.write',
        }),
      ],
      nonOAuth,
    )
    const response = await app.request('/workspaces/ws_1/connections/conn_1')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { grantedScopes: string[] }
    expect(body.grantedScopes).toEqual([])
  })
})
""",
)
