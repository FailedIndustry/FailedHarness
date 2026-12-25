import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import HarnessCheckouts from "./ForkMigrations/003_HarnessCheckouts.ts";
import HarnessProjects from "./ForkMigrations/004_HarnessProjects.ts";
import ReviewComments from "./ForkMigrations/002_ReviewComments.ts";
import ReviewPackets from "./ForkMigrations/001_ReviewPackets.ts";
import { checkMigrationHistory, migrationManifest, runMigrations } from "./Migrations.ts";

const sharedLedger = [
  [120, "ReviewPackets", ReviewPackets],
  [121, "ReviewComments", ReviewComments],
  [122, "HarnessCheckouts", HarnessCheckouts],
  [123, "HarnessProjects", HarnessProjects],
] as const;
const RECORDED_AT = "2026-11-01 09:00:00";

const ledger = Effect.fn("test.ledger")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: number; name: string; at: string }>`
    SELECT migration_id AS id, name, created_at AS at FROM ${sql(table)} ORDER BY migration_id
  `;
  return rows.map((row) => [row.id, row.name, row.at === RECORDED_AT] as const);
});

describe("fork migrations", () => {
  it.effect.each([0, 2, 4])(
    "upgrades a database holding %i of them under upstream's ids",
    (applied) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 119 });
        for (const [id, name, migration] of sharedLedger.slice(0, applied)) {
          yield* migration;
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES (${id}, ${name}, ${RECORDED_AT})`;
        }
        if (applied === 4) {
          yield* sql`INSERT INTO harness_projects (project_id, cache_path) VALUES ('project', '/cache')`;
        }

        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([id]) => id > 119),
        );
        assert.deepStrictEqual(
          yield* ledger("effect_sql_migrations"),
          migrationManifest.map(([id, name]) => [id, name, false] as const),
        );
        assert.deepStrictEqual(
          yield* ledger("fork_sql_migrations"),
          sharedLedger.map(([, name], index) => [index + 1, name, index < applied] as const),
        );
        assert.lengthOf(yield* sql`SELECT * FROM harness_projects`, applied === 4 ? 1 : 0);

        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("reports such a database as upgradable from upstream's last migration in it", () => {
    const recorded = migrationManifest
      .filter(([id]) => id <= 119)
      .map(([id, name]) => ({ id, name: name as string }));
    const result = checkMigrationHistory([
      ...recorded,
      ...sharedLedger.map(([id, name]) => ({ id, name })),
    ]);
    assert.strictEqual(result.latest, 119);
  });
});
