import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

const migrate = Migrator.make({});

type MigrationRow = { readonly id: number; readonly name: string };

// The migrator skips every id up to the highest one recorded, so a fork migration numbered among
// upstream's would hide upstream migrations merged later. These have their own ledger instead.
const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

const forkMigrationEntries = [
  [1, "ReviewPackets", () => import("./ForkMigrations/001_ReviewPackets.ts")],
  [2, "ReviewComments", () => import("./ForkMigrations/002_ReviewComments.ts")],
  [3, "HarnessCheckouts", () => import("./ForkMigrations/003_HarnessCheckouts.ts")],
  [4, "HarnessProjects", () => import("./ForkMigrations/004_HarnessProjects.ts")],
] as const;

const FORK_MIGRATION_HEAD = Math.max(...forkMigrationEntries.map(([id]) => id));

// Fork builds before the separate ledger recorded these in upstream's, where the same ids are
// now other migrations.
const SHARED_LEDGER_IDS = new Map<string, { readonly from: number; readonly to: number }>([
  ["ReviewPackets", { from: 120, to: 1 }],
  ["ReviewComments", { from: 121, to: 2 }],
  ["HarnessCheckouts", { from: 122, to: 3 }],
  ["HarnessProjects", { from: 123, to: 4 }],
]);

const isForkRow = ({ id, name }: MigrationRow) => SHARED_LEDGER_IDS.get(name)?.from === id;

/** The history as startup leaves it once the fork's rows have moved to their own ledger. */
export const withoutForkMigrations = (recorded: ReadonlyArray<MigrationRow>) =>
  recorded.some(isForkRow) ? recorded.filter((row) => !isForkRow(row)) : recorded;

export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* (
  recorded: ReadonlyArray<MigrationRow>,
) {
  if (recorded.some(isForkRow)) return true;
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return true;
  const [row] = yield* sql<{ latest: number | null }>`
    SELECT MAX(migration_id) AS latest FROM ${sql(FORK_MIGRATIONS_TABLE)}
  `;
  return (row?.latest ?? 0) < FORK_MIGRATION_HEAD;
});

/** Moves fork rows out of upstream's ledger, so the upstream migrations with their ids can run. */
export const adoptForkMigrations = Effect.fn("adoptForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations WHERE migration_id >= 120
  `;
  const forkRows = recorded.filter(isForkRow);
  if (forkRows.length === 0) return;
  yield* migrate({ loader: Effect.succeed([]), table: FORK_MIGRATIONS_TABLE });
  yield* sql.withTransaction(
    Effect.forEach(
      forkRows,
      ({ id, name }) =>
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name, created_at)
            SELECT ${SHARED_LEDGER_IDS.get(name)!.to}, name, created_at
            FROM effect_sql_migrations WHERE migration_id = ${id}
          `;
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${id}`;
        }),
      { discard: true },
    ),
  );
});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  return yield* migrate({
    loader: Effect.succeed(
      forkMigrationEntries.map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
    ),
    table: FORK_MIGRATIONS_TABLE,
  });
});
