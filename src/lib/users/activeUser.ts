import { isNull } from "drizzle-orm";

import { userTable } from "lib/db/schema";

import type { dbPool } from "lib/db";
import type { SelectUser } from "lib/db/schema";

type Db = Pick<typeof dbPool, "insert">;

/**
 * Upsert a user by IDP id, refreshing the profile fields given.
 *
 * Never touches a deleted account: the conflict update only applies while
 * `deleted_at` is null, so for a tombstoned row nothing is written and no row
 * comes back. The check and the write are one statement, so an account
 * deleted concurrently can never get its name or email re-saved.
 *
 * @returns The active user, or null when the account has been deleted
 */
export const upsertActiveUser = async (
  db: Db,
  values: { identityProviderId: string; email?: string; name?: string },
): Promise<SelectUser | null> => {
  const { identityProviderId: _id, ...profile } = values;

  const [user] = await db
    .insert(userTable)
    .values(values)
    .onConflictDoUpdate({
      target: userTable.identityProviderId,
      set: { ...profile, updatedAt: new Date().toISOString() },
      setWhere: isNull(userTable.deletedAt),
    })
    .returning();

  return user ?? null;
};
