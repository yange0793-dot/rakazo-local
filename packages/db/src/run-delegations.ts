import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { Prisma } from "./client.js";

/**
 * The caller holds the originating thread and any helper-history thread locks, then the
 * managed-work locks, before calling this. Terminal roots are included only when they
 * have delegates, which can still be working. No recipient thread becomes another root.
 *
 * Dispatch must hold its source run FOR SHARE and recheck that it is running before
 * creating a delegate, after taking thread/ticket locks. Cancellation takes the matching
 * run locks here and never reaches for a recipient thread afterward.
 */
export async function lockRunDelegationDescendantsInTransaction(
  tx: Prisma.TransactionClient,
  roots: Prisma.RunWhereInput & { spaceId: string },
): Promise<string[]> {
  const sourceRuns = await tx.run.findMany({
    where: {
      AND: [
        roots,
        {
          OR: [
            { status: { in: [...ACTIVE_RUN_STATUSES] } },
            { delegatedRuns: { some: { spaceId: roots.spaceId } } },
          ],
        },
      ],
    },
    select: { id: true },
  });
  if (!sourceRuns.length) return [];
  const rootIds = new Set(sourceRuns.map((run) => run.id));
  const readTree = () => tx.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE delegated_runs AS (
      SELECT id FROM runs
      WHERE "spaceId" = ${roots.spaceId} AND id IN (${Prisma.join([...rootIds])})
      UNION
      SELECT child.id FROM runs child
      JOIN delegated_runs parent ON child."delegatedFromRunId" = parent.id
      WHERE child."spaceId" = ${roots.spaceId}
    )
    SELECT id FROM delegated_runs ORDER BY id`;

  let runs = await readTree();
  while (runs.length) {
    // A dispatch can commit while these locks wait. If it grew the tree, release only
    // these run locks and acquire the full set in order, retaining the caller's locks.
    await tx.$executeRaw`SAVEPOINT delegated_run_cancellation`;
    await tx.$queryRaw`
      SELECT id FROM runs
      WHERE "spaceId" = ${roots.spaceId} AND id IN (${Prisma.join(runs.map((run) => run.id))})
      ORDER BY id FOR UPDATE`;
    const current = await readTree();
    const locked = new Set(runs.map((run) => run.id));
    if (current.every((run) => locked.has(run.id))) {
      await tx.$executeRaw`RELEASE SAVEPOINT delegated_run_cancellation`;
      return current.flatMap((run) => (rootIds.has(run.id) ? [] : [run.id]));
    }
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT delegated_run_cancellation`;
    await tx.$executeRaw`RELEASE SAVEPOINT delegated_run_cancellation`;
    runs = current;
  }
  return [];
}
