import { faults } from '../faults.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { configuration, handler, httpReady, listen, apiRequest, containsSecret } from '../common.mjs';
import { database } from '../database.mjs';
import { writeLedger } from './ledger.mjs';

export function createWorker(env, dependencies, faultControl) {
  const config = configuration('worker', env);
  return (faultControl ?? faults('worker', config, { clock: { now: Date.now, setTimeout, clearTimeout } })).wrap(handler('worker', config, dependencies));
}

export async function workOnce(store, config) {
  try {
    return await processJob(store, config);
  } catch (error) {
    // The shared queue retains the job; the normal loop delay backs off retries.
    if (error.status === 423) return;
    throw error;
  }
}

// The worker fills an idle ledger with synthetic entries up to this bound, then only processes submitted
// jobs: a test fixture must not grow without limit on its host (one entry per second is ~340 MiB a day).
export const SYNTHETIC_LEDGER_LIMIT = 1000;

async function processJob(store, config) {
  let { job } = await apiRequest(config, '/internal/jobs');
  if (!job) {
    if ((await store.rows()).length >= SYNTHETIC_LEDGER_LIMIT) return null;
    job = { id: `synthetic-${randomUUID()}`, payload: 'Daisy synthetic ledger entry' };
    await apiRequest(config, '/internal/jobs', { method: 'POST', body: JSON.stringify(job) });
    // Always read the shared FIFO, including submissions that arrived meanwhile.
    ({ job } = await apiRequest(config, '/internal/jobs'));
  }
  if (!job) throw new Error('API returned no queued job after submission');
  if (containsSecret(job, config.token)) throw new Error('Secret-bearing job refused');
  const row = await writeLedger(store, job);
  // Completion is acknowledged only after file durability and its SQL commit.
  return apiRequest(config, '/internal/complete', { method: 'POST', body: JSON.stringify({ sequence: row.sequence }) });
}

// An orchestrator often starts the worker together with the API it depends on (Kubernetes scales both
// back up after a checkpoint fence). An API that is not ready yet at startup is not a flow failure.
export const API_STARTUP_WAIT_MS = 60000;

export async function awaitApiAtStartup(check, { deadlineMs, now, sleep }) {
  const deadline = now() + deadlineMs;
  for (;;) {
    try { await check(); return true; } catch { if (now() >= deadline) return false; }
    await sleep(1000);
  }
}

// Names why the flow stopped. Error messages, HTTP statuses and network codes never carry the token;
// the check is a guard against a future message that would.
export function flowFailure(error, token) {
  const parts = [error instanceof Error ? error.message : 'non-error thrown'];
  if (error?.status !== undefined) parts.push(`status ${error.status}`);
  if (error?.cause?.code !== undefined) parts.push(`cause ${error.cause.code}`);
  const text = parts.join(', ');
  return containsSecret(text, token) ? 'cause withheld: it would reveal the token' : text;
}

if (import.meta.main) {
  let db;
  try {
    const config = configuration('worker', process.env);
    const control = faults('worker', config, { clock: { now: Date.now, setTimeout, clearTimeout } });
    if (!await control.start()) process.exit(1);
    db = database(config.databaseUrl);
    try { await db.initialize(); } catch { throw new Error('DATABASE_URL unavailable or incompatible ledger schema'); }
    const abort = new AbortController();
    let failed = false;
    const loop = (async () => {
      const apiReady = () => httpReady(new URL('/health/ready', config.apiUrl), 'api');
      if (!await awaitApiAtStartup(apiReady, { deadlineMs: API_STARTUP_WAIT_MS, now: Date.now, sleep: (ms) => delay(ms, undefined, { signal: abort.signal }).catch(() => {}) })) {
        if (abort.signal.aborted) return;
        console.error(`Worker gave up after ${API_STARTUP_WAIT_MS} ms waiting for the API at startup; exiting for a restart`);
        process.exit(1);
      }
      while (!abort.signal.aborted) {
        try { await control.beforeWork(); await workOnce(db, config); } catch (error) {
          failed = true;
          console.error(`Worker ledger flow failed; writes stopped: ${flowFailure(error, config.token)}`);
          break;
        }
        await delay(1000, undefined, { signal: abort.signal }).catch(() => {});
      }
    })();
    listen('worker', 8082, createWorker(process.env, {
      api: async () => {
        if (failed) throw new Error('Worker stopped');
        await httpReady(new URL('/health/ready', config.apiUrl), 'api');
        await apiRequest(config, '/internal/jobs');
      }, postgres: db.ready,
    }, control), async () => { control.close(); abort.abort(); await loop; await db.close(); });
  } catch (error) { console.error(error.message); await db?.close(); process.exitCode = 1; }
}
