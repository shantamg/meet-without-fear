/**
 * Named statements keep their plan (lib/prisma-pg.ts createStatementNamer), and requests of different users share
 * the connection that keeps it. This proves that row-level security, not the query, decides what each run returns:
 *
 *   - the client is production's (createPrismaClient: role guard, identity binding, batching) as mwf_app, with one
 *     connection;
 *   - the query names BOTH users' ids and nothing about the caller, so a policy that let both through, or a plan that
 *     kept one caller, returns the wrong rows. The last test opens the policy to show that it would;
 *   - it runs on generic plans, on custom plans and on Postgres's own choice between them, and again on a new connection.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build FEEL_HEARD_B
 */
import type { PrismaClient } from '../../generated/prisma/client';
import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, openTargetRun, type TargetRun } from './target-roles';

jest.setTimeout(120_000);

const PAIRS = 12;
/** The first two runs of a statement are unnamed. */
const RUNS_BEFORE_NAMING = 2;

interface KeptPlan {
  pid: number;
  name: string;
  statement: string;
  generic: number;
  custom: number;
}

// Not skipped on another shape, as the other target suites are: a privacy proof that did not run must not pass.
describe('kept plans under row-level security (target, as mwf_app)', () => {
  let run: TargetRun;
  let ada: string;
  let bob: string;
  let client: PrismaClient;

  beforeAll(async () => {
    if (!isTargetShape()) throw new Error('The kept-plan privacy proof needs the target schema shape (GOLDEN_SHAPE)');
    run = await openTargetRun('FEEL_HEARD_B', `plans_${process.pid}`);
    ({ adaUser: ada, bobUser: bob } = await adaAndBob(run));
  });
  afterAll(async () => {
    if (run) await run.drop();
  });
  beforeEach(async () => {
    const { createPrismaClient } = await import('../../lib/prisma');
    client = createPrismaClient({ url: `${process.env.APP_DATABASE_URL}?connection_limit=1` });
  });
  afterEach(async () => {
    await client.$disconnect();
  });

  const bothUsers = (db: Pick<PrismaClient, 'user'> = client) =>
    db.user.findMany({ where: { id: { in: [ada, bob] } }, select: { id: true } }).then(rows => rows.map(r => r.id));
  const asSignedOut = async <T>(fn: () => Promise<T>): Promise<T> => {
    const { runWithContext } = await import('../../lib/request-context');
    return runWithContext({ turnId: 't', requestId: 'r', startTime: 0 }, fn);
  };

  /** What the connection says about itself and the plan it keeps for `bothUsers`. */
  async function keptPlan(): Promise<KeptPlan> {
    const plans = await client.$queryRaw<KeptPlan[]>`
      SELECT pg_backend_pid() AS pid, name, statement, generic_plans::int AS generic, custom_plans::int AS custom
      FROM pg_prepared_statements WHERE statement LIKE 'SELECT "public"."user"."id"%'`;
    expect(plans).toHaveLength(1);
    expect(plans[0].name).toMatch(/^mwf_\d+$/);
    // The two ids are the only parameters, and nothing in the text names the caller.
    expect(plans[0].statement).toMatch(/IN \(\$1,\$2\)/);
    expect(plans[0].statement).not.toMatch(/current_|setting/);
    return plans[0];
  }

  /** A fresh connection under `mode`, checked to be subject to the policies. Returns its process id. */
  async function connectWith(mode: string): Promise<number> {
    await client.$executeRawUnsafe(`SET plan_cache_mode = ${mode}`);
    const [me] = await client.$queryRaw<Array<{ pid: number; role: string; rls: boolean; mode: string }>>`
      SELECT pg_backend_pid() AS pid, current_user::text AS role, row_security_active('public."user"') AS rls,
             current_setting('plan_cache_mode') AS mode`;
    expect(me).toMatchObject({ role: 'mwf_app', rls: true, mode });
    return me.pid;
  }

  async function alternate(): Promise<void> {
    for (let i = 0; i < PAIRS; i++) {
      expect(await actingAs(ada, () => bothUsers())).toEqual([ada]);
      expect(await actingAs(bob, () => bothUsers())).toEqual([bob]);
    }
  }

  async function signedOutThenAfterAnError(): Promise<void> {
    expect(await asSignedOut(() => bothUsers())).toEqual([]);
    const failing = actingAs(bob, () =>
      client.$transaction(async tx => {
        expect(await bothUsers(tx as never)).toEqual([bob]);
        await tx.$executeRaw`SELECT 1 / 0`;
      }),
    );
    await expect(failing).rejects.toThrow(/division by zero/);
    expect(await actingAs(ada, () => bothUsers())).toEqual([ada]);
  }

  it.each(['force_generic_plan', 'force_custom_plan', 'auto'])(
    '%s: each caller reads only their own row from one kept statement',
    async mode => {
      const pid = await connectWith(mode);
      await alternate();
      const after = await keptPlan();
      expect(after.pid).toBe(pid);
      const named = 2 * PAIRS - RUNS_BEFORE_NAMING;
      expect(after.generic + after.custom).toBe(named);
      if (mode === 'force_generic_plan') expect(after.generic).toBe(named);
      if (mode === 'force_custom_plan') expect(after.custom).toBe(named);

      await signedOutThenAfterAnError();
      const end = await keptPlan();
      expect(end).toMatchObject({ pid, name: after.name, statement: after.statement });
      expect(end.generic + end.custom).toBe(named + 3);
      console.info('kept plan', JSON.stringify({ mode, afterPairs: after, atEnd: end }));

      // The pool replaces the connection: the client still knows the name, the new connection prepares it afresh.
      await client.$disconnect();
      const newPid = await connectWith(mode);
      expect(newPid).not.toBe(pid);
      await alternate();
      await signedOutThenAfterAnError();
      const replaced = await keptPlan();
      expect(replaced).toMatchObject({ pid: newPid, name: after.name });
      expect(replaced.generic + replaced.custom).toBe(2 * PAIRS + 3);
      console.info('kept plan, new connection', JSON.stringify({ mode, replaced }));
    },
  );

  it('would notice a leak: with the policy opened, the same kept statement returns both users', async () => {
    const pid = await connectWith('force_generic_plan');
    await alternate();
    await run.sql(`CREATE POLICY leak ON "user" FOR SELECT TO app_access USING (true)`);
    try {
      const leaked = await actingAs(ada, () => bothUsers());
      expect([...leaked].sort()).toEqual([ada, bob].sort());
      await expect(alternate()).rejects.toThrow();
      console.info('policy opened', JSON.stringify({ rows: leaked.length, plan: await keptPlan() }));
    } finally {
      await run.sql(`DROP POLICY leak ON "user"`);
    }
    await alternate();
    expect((await keptPlan()).pid).toBe(pid);
  });
});
