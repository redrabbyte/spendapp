import path from 'node:path';
import { and, count, eq, isNull } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import type { ApplyResult } from './expenses.js';
import { bumpGroupVersion, isMember, logActivity, recordBeforeDelete } from './groups.js';

export const MAX_ATTACHMENTS_PER_EXPENSE = 10;

export const attachmentPath = (id: string): string => path.join(config.receiptsDir, `${id}.img`);

export async function applyAttachmentUpsert(
  userId: string,
  input: { id: string; expenseId: string; groupId: string; keyEpoch: number },
  mutationId?: string,
  opts: { revive?: boolean } = {},
): Promise<ApplyResult> {
  if (!(await isMember(userId, input.groupId))) return { ok: false, status: 404, reason: 'not found' };

  const expenseRows = await db
    .select({ groupId: schema.expenses.groupId, deletedAt: schema.expenses.deletedAt })
    .from(schema.expenses)
    .where(eq(schema.expenses.id, input.expenseId))
    .limit(1);
  const expense = expenseRows[0];
  // A photo for an expense somebody has since deleted is still kept — see
  // below. Bringing a photo *back* onto a deleted expense is not: undelete the
  // expense first.
  if (!expense || expense.groupId !== input.groupId || (expense.deletedAt && opts.revive)) {
    return { ok: false, status: 400, reason: 'expense not found in this group' };
  }

  const [liveCount] = await db
    .select({ n: count() })
    .from(schema.attachments)
    .where(and(eq(schema.attachments.expenseId, input.expenseId), isNull(schema.attachments.deletedAt)));
  if ((liveCount?.n ?? 0) >= MAX_ATTACHMENTS_PER_EXPENSE) {
    return { ok: false, status: 400, reason: `max ${MAX_ATTACHMENTS_PER_EXPENSE} photos per expense` };
  }

  const now = new Date();
  let failure: ApplyResult | null = null;
  await db.transaction(async (tx) => {
    const existingRows = await tx
      .select({ groupId: schema.attachments.groupId, deletedAt: schema.attachments.deletedAt })
      .from(schema.attachments)
      .where(eq(schema.attachments.id, input.id))
      .for('update');
    const existing = existingRows[0];
    if (existing && existing.groupId !== input.groupId) {
      failure = { ok: false, status: 409, reason: 'id belongs to another group' };
      return;
    }
    if (existing?.deletedAt && !opts.revive) {
      failure = { ok: false, status: 409, reason: 'attachment was deleted' };
      return;
    }

    const added = async (at: { version: number; createdAt?: Date }) => {
      await tx.insert(schema.attachments).values({
        id: input.id,
        expenseId: input.expenseId,
        groupId: input.groupId,
        keyEpoch: input.keyEpoch,
        createdBy: userId,
        createdAt: now,
        version: at.version,
      });
      await logActivity(tx, {
        groupId: input.groupId,
        ...at,
        actorId: userId,
        type: 'attachment.added',
        entityType: 'attachment',
        entityId: input.id,
        payload: { expenseId: input.expenseId },
      });
    };

    if (!existing && expense.deletedAt) {
      // Added offline to an expense that was deleted before it arrived. It goes
      // into the history ahead of the delete, so the expense is still deleted
      // and undeleting it brings the photo back with it — the bytes upload
      // as usual, because the attachment itself is live.
      await recordBeforeDelete(tx, input.groupId, 'expense', input.expenseId, added);
      if (mutationId) {
        await tx.insert(schema.processedMutations).values({ mutationId, userId, createdAt: now });
      }
      return;
    }

    const version = await bumpGroupVersion(tx, input.groupId);
    if (existing?.deletedAt && opts.revive) {
      // The file was never removed on a soft delete, so clearing the tombstone
      // brings the image itself back rather than an empty frame.
      await tx
        .update(schema.attachments)
        .set({ deletedAt: null, version })
        .where(eq(schema.attachments.id, input.id));
      await logActivity(tx, {
        groupId: input.groupId,
        version,
        actorId: userId,
        type: 'attachment.restored',
        entityType: 'attachment',
        entityId: input.id,
        payload: { expenseId: input.expenseId },
      });
    } else if (!existing) {
      await added({ version });
    }
    if (mutationId) {
      await tx.insert(schema.processedMutations).values({ mutationId, userId, createdAt: now });
    }
  });
  return failure ?? { ok: true };
}

export async function applyAttachmentDelete(
  userId: string,
  attachmentId: string,
  mutationId?: string,
): Promise<ApplyResult> {
  const rows = await db
    .select({ groupId: schema.attachments.groupId, deletedAt: schema.attachments.deletedAt })
    .from(schema.attachments)
    .where(eq(schema.attachments.id, attachmentId))
    .limit(1);
  const attachment = rows[0];
  if (!attachment || !(await isMember(userId, attachment.groupId))) {
    return { ok: false, status: 404, reason: 'not found' };
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    const version = await bumpGroupVersion(tx, attachment.groupId);
    if (!attachment.deletedAt) {
      await tx
        .update(schema.attachments)
        .set({ deletedAt: now, version })
        .where(eq(schema.attachments.id, attachmentId));
      await logActivity(tx, {
        groupId: attachment.groupId,
        version,
        actorId: userId,
        type: 'attachment.removed',
        entityType: 'attachment',
        entityId: attachmentId,
        payload: {},
      });
    }
    if (mutationId) {
      await tx.insert(schema.processedMutations).values({ mutationId, userId, createdAt: now });
    }
  });
  // The file stays. A delete here is a tombstone, and undelete has to bring
  // the image back and not an empty frame — purging the group is what actually
  // removes the bytes.
  return { ok: true };
}
