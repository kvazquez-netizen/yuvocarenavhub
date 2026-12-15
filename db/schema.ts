import { pgTable, text, jsonb, integer, timestamp } from "drizzle-orm/pg-core";

// One row per shared workspace. The whole Command Center state is stored as JSON,
// and `version` increases on every save so clients can detect concurrent edits.
export const workspaces = pgTable("workspaces", {
  id: text().primaryKey(),
  state: jsonb().notNull(),
  version: integer().notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
