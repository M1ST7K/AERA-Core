import { eq } from 'drizzle-orm'
import type { AeraDatabase } from './index'
import { sellerProfiles } from './seller-schema'

export type SellerProfile = {
  legalName: string
  taxId: string | null
  kpp: string | null
  ogrn: string | null
  address: string | null
  bankName: string | null
  bik: string | null
  account: string | null
  correspondentAccount: string | null
  signer: string | null
  vatNote: string | null
  updatedAt: string
}

export interface SellerProfileStore {
  get(workspaceId: string): Promise<SellerProfile | null>
  put(workspaceId: string, profile: SellerProfile): Promise<void>
}

export class MemorySellerProfileStore implements SellerProfileStore {
  private readonly rows = new Map<string, SellerProfile>()
  async get(workspaceId: string) {
    const row = this.rows.get(workspaceId)
    return row ? { ...row } : null
  }
  async put(workspaceId: string, profile: SellerProfile) {
    this.rows.set(workspaceId, { ...profile })
  }
}

export class DrizzleSellerProfileStore implements SellerProfileStore {
  constructor(private readonly db: AeraDatabase) {}

  async get(workspaceId: string): Promise<SellerProfile | null> {
    const [row] = await this.db
      .select()
      .from(sellerProfiles)
      .where(eq(sellerProfiles.workspaceId, workspaceId))
      .limit(1)
    if (!row) return null
    const { workspaceId: _id, ...profile } = row
    return { ...profile, updatedAt: new Date(profile.updatedAt).toISOString() }
  }

  async put(workspaceId: string, profile: SellerProfile): Promise<void> {
    await this.db
      .insert(sellerProfiles)
      .values({ workspaceId, ...profile })
      .onConflictDoUpdate({ target: sellerProfiles.workspaceId, set: profile })
  }
}
