import {
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * User table.
 */
export const userTable = pgTable(
  "user",
  {
    id: generateDefaultId(),
    // external ID used by identity provider
    identityProviderId: uuid().notNull().unique(),
    email: text(),
    name: text(),
    avatarUrl: text(),
    plan: text().notNull().default("free"),
    /**
     * When the account was deleted at the IDP. A deleted account's row is kept
     * as a tombstone with its personal data cleared, so a still-valid token
     * for it is refused instead of re-creating or re-filling the row
     */
    deletedAt: timestamp({ precision: 6, mode: "string", withTimezone: true }),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex().on(table.identityProviderId),
  ],
);

export type InsertUser = InferInsertModel<typeof userTable>;
export type SelectUser = InferSelectModel<typeof userTable>;
