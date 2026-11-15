import { randomUUID } from 'node:crypto';
import type { BrowserContext, Page } from '@playwright/test';
import { ME, expect, seedExpense, seedGroup, seedGroupKey, signIn, test, type ApiState } from '../fixtures/api';

const GROUP = 'eeeeeeee-7777-4eee-8eee-eeeeeeeeeeee';
const BOB = 'aaaa0000-0000-4000-8000-0000000000b0';

/**
 * A write made offline that loses to somebody else's on the way in.
 *
 * The first sync after being offline pulls before it pushes. That pull brings
 * the other person's change, which the device held back because its own write
 * to the same row was still queued — and then moved its cursor past it. When
 * the queued write was refused a moment later, nothing ever sent the server's
 * row again, so the device went on showing its own version of something that
 * no longer existed anywhere else: a balance nobody else in the group had.
 */

/** Bob, on his own phone, deletes the expense while this device is offline. */
function bobDeletes(api: ApiState, expenseId: string): void {
  const row = api.expenses.get(GROUP)!.find((e) => e.id === expenseId)!;
  const next = () => Math.max(api.groups.get(GROUP)!.version, ...api.expenses.get(GROUP)!.map((e) => e.version),
    ...api.activity.map((a) => a.version)) + 1;
  row.deletedAt = new Date().toISOString();
  row.updatedBy = BOB;
  row.version = next();
  api.activity.push({
    id: randomUUID(),
    groupId: GROUP,
    version: row.version,
    actorId: BOB,
    type: 'expense.deleted',
    entityType: 'expense',
    entityId: expenseId,
    payload: {},
    createdAt: row.deletedAt,
  });
}

async function goOffline(context: BrowserContext, api: ApiState): Promise<void> {
  api.networkDown = true;
  await context.setOffline(true);
}

async function goOnline(context: BrowserContext, api: ApiState): Promise<void> {
  api.networkDown = false;
  await context.setOffline(false);
}

/**
 * Wait until a sync has actually tried and failed. That is what being offline
 * means to the app; going back online before it has noticed is just a
 * slower network.
 */
async function aSyncFails(page: Page): Promise<void> {
  await page.waitForEvent('console', { predicate: (m) => m.text().startsWith('sync deferred'), timeout: 15_000 });
}

function seed(api: ApiState): void {
  seedGroup(api, GROUP, 'Flat', [
    { userId: ME.id, displayName: ME.displayName, isPlaceholder: false, role: 'admin' },
    { userId: BOB, displayName: 'Bob', isPlaceholder: false },
  ]);
}

test('a comment made offline on an expense deleted meanwhile does not linger on this device', async ({
  page,
  context,
  api,
}) => {
  seed(api);
  await seedGroupKey(api, GROUP);
  const id = await seedExpense(api, GROUP, 'Dinner', ME.id, 4000, 0, [BOB]);

  await signIn(page);
  await page.goto(`/g/${GROUP}/e/${id}`);
  await expect(page.getByText('Dinner').first()).toBeVisible({ timeout: 15_000 });

  await goOffline(context, api);
  await page.getByPlaceholder(/comment/i).fill('who had the wine?');
  await page.getByRole('button', { name: 'Post' }).click();
  await expect(page.getByText('who had the wine?')).toBeVisible();
  await aSyncFails(page);

  bobDeletes(api, id);
  await goOnline(context, api);

  // The server refuses it: comments only hang off an expense that exists.
  await expect.poll(() => api.mutations.some((m) => m.type === 'comment.create'), { timeout: 20_000 }).toBe(true);
  // And this device stops showing a comment that nobody else will ever see.
  // The group's feed, not the expense page: a deleted expense's page hides
  // its comments either way, so it would pass whether the row lingered or not.
  await page.goto(`/g/${GROUP}?tab=activity`);
  await expect(page.getByText('deleted an expense').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('commented')).toHaveCount(0);
});

test('an expense edited offline and deleted meanwhile does not come back on this device', async ({
  page,
  context,
  api,
}) => {
  seed(api);
  await seedGroupKey(api, GROUP);
  const id = await seedExpense(api, GROUP, 'Dinner', ME.id, 4000, 0, [BOB]);

  await signIn(page);
  await page.goto(`/g/${GROUP}/e/${id}`);
  await expect(page.getByText('Dinner').first()).toBeVisible({ timeout: 15_000 });

  await goOffline(context, api);
  await page.getByRole('button', { name: 'edit', exact: true }).click();
  await page.getByPlaceholder('What was it?').fill('Dinner and wine');
  await page.getByRole('button', { name: /^(Save|Update)/ }).first().click();
  await expect(page.getByText('Dinner and wine').first()).toBeVisible();
  await aSyncFails(page);

  bobDeletes(api, id);
  await goOnline(context, api);
  await expect.poll(() => api.mutations.some((m) => m.type === 'expense.upsert'), { timeout: 20_000 }).toBe(true);

  // Everybody else's group no longer has it, so neither may this one.
  await page.goto(`/g/${GROUP}`);
  await expect(page.getByText('No expenses yet')).toBeVisible({ timeout: 15_000 });
});
