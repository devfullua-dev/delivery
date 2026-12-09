import { ensureDatabase, migrate } from "./migrate";
import { seed } from "./seed";

/** Prepare the environment: create DB if needed, apply migrations, idempotent seed. */
async function main() {
  const retries = Number(process.env.SETUP_RETRIES ?? 30);
  for (let i = 1; ; i++) {
    try {
      await ensureDatabase();
      break;
    } catch (e) {
      if (i >= retries) throw e;
      console.log(JSON.stringify({ evt: "setup.wait_db", attempt: i, error: (e as Error).message }));
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await migrate();
  await seed();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
