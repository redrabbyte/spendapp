import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';

/** Active-membership check — the authorization gate for everything group-scoped. */
export async function isMember(userId: string, groupId: string): Promise<boolean> {
  const rows = await db
    .select({ groupId: schema.groupMembers.groupId })
    .from(schema.groupMembers)
    .where(
      and(
        eq(schema.groupMembers.groupId, groupId),
        eq(schema.groupMembers.userId, userId),
        isNull(schema.groupMembers.leftAt),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Admin check — the gate for approving joins and changing roles. */
export async function isAdmin(userId: string, groupId: string): Promise<boolean> {
  const rows = await db
    .select({ userId: schema.groupMembers.userId })
    .from(schema.groupMembers)
    .where(
      and(
        eq(schema.groupMembers.groupId, groupId),
        eq(schema.groupMembers.userId, userId),
        isNull(schema.groupMembers.leftAt),
        eq(schema.groupMembers.role, 'admin'),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Who a pending join request has to reach. */
export async function activeAdminIds(groupId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: schema.groupMembers.userId })
    .from(schema.groupMembers)
    .where(
      and(
        eq(schema.groupMembers.groupId, groupId),
        isNull(schema.groupMembers.leftAt),
        eq(schema.groupMembers.role, 'admin'),
      ),
    );
  return rows.map((r) => r.userId);
}

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Bump the group's change counter inside a transaction and return the new
 * version. Locks the group row, serializing concurrent writers per group.
 */
export async function bumpGroupVersion(tx: Tx, groupId: string): Promise<number> {
  const rows = await tx
    .select({ lastVersion: schema.groups.lastVersion, deletedAt: schema.groups.deletedAt })
    .from(schema.groups)
    .where(eq(schema.groups.id, groupId))
    .for('update');
  const row = rows[0];
  if (!row || row.deletedAt) throw Object.assign(new Error('group not found'), { statusCode: 404 });
  const next = row.lastVersion + 1;
  await tx.update(schema.groups).set({ lastVersion: next }).where(eq(schema.groups.id, groupId));
  return next;
}

/**
 * Record a write that arrived after the delete it should have come before.
 *
 * An edit made offline, or a photo added, reaches the server only after
 * somebody else deleted the entry. Refusing it threw the write away for good:
 * nobody who deleted the entry ever saw it, and undoing the delete brought back
 * the version from before it. So it is written into the history *ahead* of the
 * delete instead — the outcome is what it would have been had it arrived in
 * time: the entry still deleted, and an undelete that brings this version back.
 *
 * `write` gets the version and timestamp to record the late write at. The
 * delete's log row is then moved to a fresh version after it, which is what
 * orders the two and what makes every member pull both again, the one who
 * deleted included. Returns that version, for the caller's entity row.
 */
export async function recordBeforeDelete(
  tx: Tx,
  groupId: string,
  entityType: 'expense' | 'payment',
  entityId: string,
  write: (at: { version: number; createdAt: Date }) => Promise<void>,
): Promise<number> {
  const [deletion] = await tx
    .select({ id: schema.activity.id, createdAt: schema.activity.createdAt })
    .from(schema.activity)
    .where(
      and(
        eq(schema.activity.groupId, groupId),
        eq(schema.activity.entityId, entityId),
        eq(schema.activity.type, `${entityType}.deleted`),
      ),
    )
    .orderBy(desc(schema.activity.version))
    .limit(1);
  // A millisecond before the delete: the feed orders by version, but anything
  // reading the timestamps should see the same order.
  const createdAt = deletion ? new Date(deletion.createdAt.getTime() - 1) : new Date();
  await write({ version: await bumpGroupVersion(tx, groupId), createdAt });
  const after = await bumpGroupVersion(tx, groupId);
  if (deletion) await tx.update(schema.activity).set({ version: after }).where(eq(schema.activity.id, deletion.id));
  return after;
}

export async function logActivity(
  tx: Tx,
  entry: {
    groupId: string;
    version: number;
    actorId: string;
    type: string;
    entityType: string;
    entityId: string;
    payload: unknown;
    /**
     * Client-minted, when the row carries a sealed snapshot: its AAD binds to
     * this id, so the server cannot be the one to choose it.
     */
    id?: string;
    /** Only for a write being recorded ahead of a delete; otherwise now. */
    createdAt?: Date;
  },
): Promise<void> {
  await tx.insert(schema.activity).values({
    ...entry,
    id: entry.id ?? crypto.randomUUID(),
    payload: entry.payload as object,
    createdAt: entry.createdAt ?? new Date(),
  });
}

export const nowSql = sql`CURRENT_TIMESTAMP(3)`;
