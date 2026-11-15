import { createHash, randomBytes, randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MUTATION_SCHEMA_VERSION, SYNC_PROTOCOL, type GroupChanges, type Mutation } from '@spendapp/shared';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';

/**
 * A write that arrives after the delete it should have come before.
 *
 * Ada edits an expense, or adds a photo to it, offline. Grace deletes it
 * meanwhile. Deletes win — the entry stays deleted — but Ada's write used to be
 * refused and gone for good: Grace never saw it, and undoing the delete brought
 * back the version from before it. It is now written into the history ahead of
 * the delete, so the outcome is what it would have been had it arrived in time.
 *
 * Skipped unless DATABASE_URL points somewhere — CI has no server.
 */
const RUN = !!process.env.DATABASE_URL;
const d = RUN ? describe : describe.skip;

const ADA = '11111111-1111-4111-8111-111111111111';
const GRACE = '22222222-2222-4222-8222-222222222222';
const GROUP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ARGON = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const b64 = (n: number) => randomBytes(n).toString('base64url');

const app = RUN ? await buildApp() : null;

async function reset() {
  await db.delete(schema.processedMutations);
  await db.delete(schema.attachments);
  await db.delete(schema.expenses);
  await db.delete(schema.payments);
  await db.delete(schema.activity);
  await db.delete(schema.sessions);
  await db.delete(schema.groupMembers);
  await db.delete(schema.groups);
  await db.delete(schema.users);
  const passwordHash = await argon2.hash(b64(32), ARGON);
  for (const [id, name] of [
    [ADA, 'Ada'],
    [GRACE, 'Grace'],
  ] as const) {
    await db.insert(schema.users).values({
      id,
      username: name.toLowerCase(),
      passwordHash,
      kdfSalt: b64(16),
      kdfParams: { memoryKiB: 19456, iterations: 2, parallelism: 1 },
      publicKey: b64(32),
      wrappedPrivateKey: '{"iv":"aXY","ct":"Y3Q"}',
      displayName: name,
      createdAt: new Date(),
      privacyAcceptedAt: new Date(),
      privacyVersion: '1',
    });
  }
  await db.insert(schema.groups).values({
    id: GROUP,
    nameEpoch: 0,
    nameIv: 'aXY',
    nameCt: 'Y3Q',
    defaultCurrency: 'EUR',
    createdBy: ADA,
    createdAt: new Date(),
    lastVersion: 1,
  });
  await db.insert(schema.groupMembers).values([
    { groupId: GROUP, userId: ADA, role: 'admin', joinedAt: new Date() },
    { groupId: GROUP, userId: GRACE, role: 'member', joinedAt: new Date() },
  ]);
}

async function session(userId: string): Promise<string> {
  const raw = randomBytes(32).toString('hex');
  await db.insert(schema.sessions).values({
    idHash: sha256(raw),
    userId,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return raw;
}

type Body = Mutation extends infer M ? (M extends Mutation ? Omit<M, 'id' | 'v' | 'clientTs'> : never) : never;

/** One sync as `as`, sending `mutations` and pulling from `cursor`. */
async function sync(as: string, mutations: Body[], cursor = 0) {
  const res = await app!.inject({
    method: 'POST',
    url: '/api/sync',
    headers: { cookie: `sid=${await session(as)}`, 'x-requested-with': 'spendapp' },
    payload: {
      protocolVersion: SYNC_PROTOCOL.current,
      cursors: { [GROUP]: cursor },
      mutations: mutations.map((m) => ({
        ...m,
        id: randomUUID(),
        v: MUTATION_SCHEMA_VERSION,
        clientTs: new Date().toISOString(),
      })),
    },
  });
  const body = res.json() as { results: { status: string; reason?: string }[]; changes: Record<string, GroupChanges> };
  return { results: body.results, changes: body.changes[GROUP]! };
}

/** A sealed version of an entry, with the snapshot every client write carries. */
const version = (id: string) => ({
  id,
  groupId: GROUP,
  keyEpoch: 0,
  iv: b64(12),
  ct: b64(48),
  keyIv: b64(12),
  keyCt: b64(48),
  snapshot: { activityId: randomUUID(), iv: b64(12), ct: b64(48) },
});

const logFor = async (entityId: string) =>
  db.select().from(schema.activity).where(eq(schema.activity.entityId, entityId)).orderBy(schema.activity.version);

afterAll(async () => {
  await app?.close();
});

d('an edit that arrives after the delete', () => {
  beforeEach(reset);

  it('is kept, and goes into the history ahead of the delete', async () => {
    const id = randomUUID();
    await sync(ADA, [{ type: 'expense.upsert', groupId: GROUP, data: version(id) }]);
    const { changes: seen } = await sync(GRACE, [{ type: 'expense.delete', groupId: GROUP, data: { expenseId: id } }]);
    const graceCursor = seen.nextCursor;

    // Ada's offline edit, arriving now.
    const edit = version(id);
    const { results } = await sync(ADA, [{ type: 'expense.upsert', groupId: GROUP, data: edit }]);
    expect(results[0]).toMatchObject({ status: 'applied' });

    // Still deleted — deletes win — but holding the edit, so an undelete is it.
    const [row] = await db.select().from(schema.expenses).where(eq(schema.expenses.id, id));
    expect(row!.deletedAt).not.toBeNull();
    expect(row!.ct).toBe(edit.ct);
    expect(row!.updatedBy).toBe(GRACE); // the last thing that happened to it is still the delete

    // created, edited, deleted — in that order, by version and by time.
    const log = await logFor(id);
    expect(log.map((a) => a.type)).toEqual(['expense.created', 'expense.updated', 'expense.deleted']);
    expect(log[1]!.id).toBe(edit.snapshot.activityId);
    expect(log[1]!.createdAt.getTime()).toBeLessThan(log[2]!.createdAt.getTime());

    // And Grace, who deleted it, is sent both again on her next pull.
    const { changes } = await sync(GRACE, [], graceCursor);
    expect(changes.expenses.map((e) => e.id)).toEqual([id]);
    expect(changes.expenses[0]!.deletedAt).not.toBeNull();
    expect(changes.activity.map((a) => a.type)).toEqual(['expense.updated', 'expense.deleted']);
  });

  it('is the same for a payment', async () => {
    const id = randomUUID();
    await sync(ADA, [{ type: 'payment.upsert', groupId: GROUP, data: version(id) }]);
    await sync(GRACE, [{ type: 'payment.delete', groupId: GROUP, data: { paymentId: id } }]);
    const edit = version(id);
    const { results } = await sync(ADA, [{ type: 'payment.upsert', groupId: GROUP, data: edit }]);
    expect(results[0]).toMatchObject({ status: 'applied' });

    const [row] = await db.select().from(schema.payments).where(eq(schema.payments.id, id));
    expect(row!.deletedAt).not.toBeNull();
    expect(row!.ct).toBe(edit.ct);
    expect((await logFor(id)).map((a) => a.type)).toEqual(['payment.created', 'payment.updated', 'payment.deleted']);
  });

  it('does not stop an undelete from working afterwards', async () => {
    const id = randomUUID();
    await sync(ADA, [{ type: 'expense.upsert', groupId: GROUP, data: version(id) }]);
    await sync(GRACE, [{ type: 'expense.delete', groupId: GROUP, data: { expenseId: id } }]);
    await sync(ADA, [{ type: 'expense.upsert', groupId: GROUP, data: version(id) }]);
    const { results } = await sync(GRACE, [{ type: 'expense.restore', groupId: GROUP, data: version(id) }]);
    expect(results[0]).toMatchObject({ status: 'applied' });
    const [row] = await db.select().from(schema.expenses).where(eq(schema.expenses.id, id));
    expect(row!.deletedAt).toBeNull();
  });
});

d('a photo that arrives after its expense was deleted', () => {
  beforeEach(reset);

  it('is attached ahead of the delete, so undeleting the expense brings it back', async () => {
    const expenseId = randomUUID();
    await sync(ADA, [{ type: 'expense.upsert', groupId: GROUP, data: version(expenseId) }]);
    await sync(GRACE, [{ type: 'expense.delete', groupId: GROUP, data: { expenseId } }]);

    const photo = randomUUID();
    const { results } = await sync(ADA, [
      { type: 'attachment.upsert', groupId: GROUP, data: { id: photo, expenseId, groupId: GROUP, keyEpoch: 0 } },
    ]);
    expect(results[0]).toMatchObject({ status: 'applied' });

    // Live, so the bytes that follow it can still be uploaded.
    const [row] = await db.select().from(schema.attachments).where(eq(schema.attachments.id, photo));
    expect(row!.deletedAt).toBeNull();

    const added = (await logFor(photo))[0]!;
    const [deleted] = await db
      .select()
      .from(schema.activity)
      .where(and(eq(schema.activity.entityId, expenseId), eq(schema.activity.type, 'expense.deleted')));
    expect(added.type).toBe('attachment.added');
    expect(added.version).toBeLessThan(deleted!.version);
    expect(added.createdAt.getTime()).toBeLessThan(deleted!.createdAt.getTime());
  });

  it('still cannot be *restored* onto an expense that is deleted', async () => {
    const expenseId = randomUUID();
    await sync(ADA, [{ type: 'expense.upsert', groupId: GROUP, data: version(expenseId) }]);
    await sync(GRACE, [{ type: 'expense.delete', groupId: GROUP, data: { expenseId } }]);
    const { results } = await sync(ADA, [
      {
        type: 'attachment.restore',
        groupId: GROUP,
        data: { id: randomUUID(), expenseId, groupId: GROUP, keyEpoch: 0 },
      },
    ]);
    expect(results[0]).toMatchObject({ status: 'rejected' });
  });
});
