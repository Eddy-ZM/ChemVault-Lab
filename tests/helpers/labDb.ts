import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";

export function labDb(through = 9999): D1Database {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON");
  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql") && Number(name.substring(0,4)) <= through)
    .sort()) {
    sql.exec(readFileSync("migrations/" + file, "utf8"));
  }
  function prepare(query: string, params: (string | number | null)[] = []) {
    function execute() {
      const previous = sql.prepare("SELECT total_changes() AS n").get()!.n;
      const results = sql.prepare(query).all(...params);
      const changes = Number(sql.prepare("SELECT total_changes() AS n").get()!.n) - Number(previous);
      return { success: true, results, meta: { changes } };
    }
    return {
      bind: (...values: (string | number | null)[]) => prepare(query, values),
      first: async (key?: string) => {
        const row = sql.prepare(query).get(...params);
        return (key ? row?.[key] : row) ?? null;
      },
      all: async () => execute(),
      run: async () => execute(),
      execute,
    };
  }
  return {
    prepare,
    batch: async (statements: ReturnType<typeof prepare>[]) => {
      sql.exec("BEGIN");
      try {
        const results = statements.map((stmt) => stmt.execute());
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
    exec: async (query: string) => sql.exec(query),
  } as unknown as D1Database;
}
