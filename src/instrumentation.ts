export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { startWorkers } = await import("./lib/domain/workers");
    startWorkers();
  }
}
