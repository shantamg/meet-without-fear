/**
 * Build golden templates from the same ordered SQL files as Prisma deploy.
 * Templates are never deployed to again, so they need no migration ledger.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DbTarget, createDatabase, dropDatabase, withClient } from './db';

const BACKEND = path.resolve(__dirname, '../../..');
const MIGRATIONS = path.join(BACKEND, 'prisma/migrations');

/** Require the target baseline first, followed by every incremental migration. */
export function targetMigrationPaths(): string[] {
  const dirs = fs
    .readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  const baselines = dirs.filter(name => name.endsWith('_target_shape_baseline'));
  if (baselines.length !== 1 || dirs[0] !== baselines[0]) {
    throw new Error(`Expected one target baseline first in ${MIGRATIONS}, found ${dirs.join(', ')}`);
  }
  return dirs.map(dir => path.join(MIGRATIONS, dir, 'migration.sql'));
}

/**
 * Names a target build may create or replace; everything else is refused.
 * The dev databases (mwf_target_dev/test/shadow) are NOT here: they are built
 * and recorded by TS-7c's `run-baseline.sh --dev`, never by hand.
 */
const BUILDABLE = /^(mwf_tfx_[a-z0-9_]+|mwf_trun_[a-z0-9_]+)$/;

/**
 * The owner of every target database and of every object in it (work-k5fk.10.1,
 * design note §6 layer 1): `mwf_migrator`, a NOSUPERUSER login, exactly as
 * `run-baseline.sh --as-migrator` deploys. No runtime role owns anything, so
 * the app (mwf_app), the AI (mwf_ai) and the worker (mwf_worker) run on nothing but their grants.
 */
export const TARGET_OWNER = 'mwf_migrator';

/** The migrator's login on `t`'s server (dev password; GOLDEN_MIGRATOR_PASSWORD / MIGRATOR_PASSWORD override). */
export function migratorTarget(t: DbTarget): DbTarget {
  const password = process.env.GOLDEN_MIGRATOR_PASSWORD ?? process.env.MIGRATOR_PASSWORD ?? 'mwf_migrator_dev';
  return { ...t, user: TARGET_OWNER, password };
}

/**
 * (Re)create `database` OWNED BY mwf_migrator and apply the migrations in
 * order, logged in as mwf_migrator (the superuser only creates and
 * drops the database). Refuses any name outside the target prefixes (never
 * meet_without_fear*, mwf_fx_*, mwf_run_*, ts6_*, ts7_*).
 */
export async function buildTargetDatabase(t: DbTarget, database: string): Promise<{ source: string }> {
  if (!BUILDABLE.test(database)) {
    throw new Error(
      `buildTargetDatabase: refusing "${database}" (allowed: mwf_tfx_*, mwf_trun_*; dev databases come from run-baseline.sh --dev)`,
    );
  }
  const files = targetMigrationPaths();
  const source = files.map(file => path.relative(BACKEND, file)).join(', ');
  await dropDatabase(t, database);
  await createDatabase(t, database, TARGET_OWNER);
  try {
    await withClient(
      migratorTarget(t),
      async c => {
        // Each file runs in one implicit transaction, as in Prisma migrate deploy.
        for (const file of files) await c.query(fs.readFileSync(file, 'utf8'));
      },
      database,
    );
  } catch (e) {
    await dropDatabase(t, database);
    throw new Error(`Applying target migrations to ${database} failed: ${(e as Error).message}`);
  }
  return { source };
}
