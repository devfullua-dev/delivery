import { Client } from "pg";
import { ensureDatabase, migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";

export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://delivery:delivery@localhost:5440/delivery_test";
  await ensureDatabase(url);
  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await c.end();
  process.env.LOG_SILENT = "true";
  await migrate(url);
  await seed({ databaseUrl: url, historyOrders: 200 });
}
