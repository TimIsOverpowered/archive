import { Kysely, PostgresDialect, SafeNullComparisonPlugin } from 'kysely';
import { Pool } from 'pg';
import { getBaseConfig } from '../config/env.ts';
import type { TenantConfig } from '../config/types.ts';
import { Db } from '../constants.ts';
import { sleep } from '../utils/delay.ts';
import { extractErrorDetails } from '../utils/error.ts';
import { getLogger } from '../utils/logger.ts';
import type { StreamerDB } from './streamer-types.ts';
import { isConnectionError } from './utils/errors.ts';
import { buildPgBouncerUrl } from './utils/pg-bouncer.ts';

interface PgPoolEntry {
  pool: InstanceType<typeof Pool>;
  db: Kysely<StreamerDB>;
  lastAccessedAt: number;
}

class PoolManager {
  private pools = new Map<string, PgPoolEntry>();
  private cleanupIntervalId: NodeJS.Timeout | null = null;
  private creationLocks = new Map<string, Promise<Kysely<StreamerDB>>>();
  /**
   * Running jobs per tenant. Jobs keep the Kysely instance they got at start for
   * their whole run (a game upload can go hours without a query), so a held pool
   * is never evicted: destroying it would make the job's next query fail with
   * "driver has already been destroyed".
   */
  private holds = new Map<string, number>();

  hold(tenantId: string): void {
    this.holds.set(tenantId, (this.holds.get(tenantId) ?? 0) + 1);
  }

  release(tenantId: string): void {
    const count = (this.holds.get(tenantId) ?? 0) - 1;
    if (count > 0) this.holds.set(tenantId, count);
    else this.holds.delete(tenantId);
    // Releasing counts as use, so the idle timer starts from the end of the job.
    this.touchPool(tenantId);
  }

  private isHeld(tenantId: string): boolean {
    return (this.holds.get(tenantId) ?? 0) > 0;
  }

  constructor(private readonly PoolCtor: typeof Pool = Pool) {}

  getClient(tenantId: string): Kysely<StreamerDB> | undefined {
    const entry = this.pools.get(tenantId);
    if (entry) {
      entry.lastAccessedAt = Date.now();
      return entry.db;
    }
    return undefined;
  }

  async createClient(config: TenantConfig): Promise<Kysely<StreamerDB>> {
    const existing = this.pools.get(config.id);
    if (existing) return existing.db;

    const inflight = this.creationLocks.get(config.id);
    if (inflight) return inflight;

    let resolveCreation!: (db: Kysely<StreamerDB>) => void;
    const creationPromise = new Promise<Kysely<StreamerDB>>((resolve) => {
      resolveCreation = resolve;
    }).finally(() => this.creationLocks.delete(config.id));

    this.creationLocks.set(config.id, creationPromise);

    const totalConns = this.pools.size * Db.POOL_MAX_PER_TENANT;
    if (totalConns >= Db.POOL_GLOBAL_MAX_CONNECTIONS) {
      const evicted = await this.evictOldestIdleClient();
      if (!evicted) {
        throw new Error('Global connection limit reached. System under heavy load.');
      }
    }

    const pgbouncerUrl = getBaseConfig().PGBOUNCER_URL;
    const url = buildPgBouncerUrl(pgbouncerUrl, config.database.name);

    const pool = new this.PoolCtor({
      connectionString: url,
      max: Db.POOL_MAX_PER_TENANT,
      query_timeout: Db.QUERY_TIMEOUT_MS,
    });
    const db = new Kysely<StreamerDB>({
      dialect: new PostgresDialect({ pool }),
      plugins: [new SafeNullComparisonPlugin()],
    });

    this.pools.set(config.id, { pool, db, lastAccessedAt: Date.now() });
    resolveCreation(db);

    return creationPromise;
  }

  async closeClient(tenantId: string): Promise<void> {
    const entry = this.pools.get(tenantId);
    if (entry) {
      try {
        await entry.db.destroy();
      } catch (error) {
        getLogger().warn({ tenantId, error: extractErrorDetails(error) }, 'Failed to disconnect DB pool');
      }
      this.pools.delete(tenantId);
    }
  }

  async evictOldestIdleClient(): Promise<boolean> {
    let oldestEntry: [string, PgPoolEntry] | null = null;
    for (const [tenantId, entry] of this.pools.entries()) {
      if (this.isHeld(tenantId)) continue;
      if (!oldestEntry || entry.lastAccessedAt < oldestEntry[1].lastAccessedAt) {
        oldestEntry = [tenantId, entry];
      }
    }

    if (!oldestEntry) return false;

    const [tenantId, entry] = oldestEntry;
    if (entry.pool.idleCount === entry.pool.totalCount) {
      await this.closeClient(tenantId);
      getLogger().info({ tenantId }, 'Evicted oldest idle client due to MAX_CLIENTS limit');
      return true;
    }

    return false;
  }

  async evictIdleClients(): Promise<void> {
    const now = Date.now();
    const cutoff = now - Db.POOL_IDLE_TIMEOUT_MS;

    for (const [tenantId, entry] of this.pools.entries()) {
      const isFullyIdle = entry.pool.idleCount === entry.pool.totalCount;
      if (entry.lastAccessedAt < cutoff && isFullyIdle && !this.isHeld(tenantId)) {
        const idleDuration = now - entry.lastAccessedAt;

        try {
          await entry.db.destroy();
        } catch (error) {
          getLogger().warn({ tenantId, error: extractErrorDetails(error) }, 'Failed to disconnect during eviction');
        }

        this.pools.delete(tenantId);

        getLogger().info(
          { tenantId, idleDurationMs: idleDuration, activePools: this.pools.size },
          'DB pool evicted (idle timeout)'
        );
      }
    }
  }

  startCleanup(): void {
    if (this.cleanupIntervalId !== null) {
      return;
    }

    this.cleanupIntervalId = setInterval(() => {
      this.evictIdleClients().catch((error) => {
        getLogger().error({ error: extractErrorDetails(error) }, 'Error during idle pool eviction');
      });
    }, Db.POOL_CLEANUP_INTERVAL_MS);
  }

  stopCleanup(): void {
    if (this.cleanupIntervalId !== null) {
      clearInterval(this.cleanupIntervalId);
      this.cleanupIntervalId = null;
    }
  }

  reset(): void {
    this.stopCleanup();
    this.pools.clear();
    this.creationLocks.clear();
    this.holds.clear();
  }

  getCount(): number {
    return this.pools.size;
  }

  isPoolValid(tenantId: string): boolean {
    const entry = this.pools.get(tenantId);
    if (!entry) return false;
    return Date.now() - entry.lastAccessedAt <= Db.POOL_IDLE_TIMEOUT_MS;
  }

  touchPool(tenantId: string): boolean {
    const entry = this.pools.get(tenantId);
    if (entry) {
      entry.lastAccessedAt = Date.now();
    }
    return !!entry;
  }

  async closeAll(): Promise<void> {
    this.stopCleanup();

    const shutdownPromises = Array.from(this.pools.entries()).map(async ([tenantId, entry]) => {
      try {
        await entry.db.destroy();
      } catch (error) {
        getLogger().warn({ tenantId, error: extractErrorDetails(error) }, 'Failed to disconnect during shutdown');
      }
    });

    await Promise.all(shutdownPromises);

    this.pools.clear();
    this.creationLocks.clear();
  }
}

const poolManager = new PoolManager();

export { poolManager };

export function createPoolManager(PoolCtor: typeof Pool = Pool): PoolManager {
  return new PoolManager(PoolCtor);
}

export function getClient(tenantId: string): Kysely<StreamerDB> | undefined {
  return poolManager.getClient(tenantId);
}

export async function createClient(config: TenantConfig): Promise<Kysely<StreamerDB>> {
  return poolManager.createClient(config);
}

async function closeClient(tenantId: string): Promise<void> {
  return poolManager.closeClient(tenantId);
}

export async function closeAllClients(): Promise<void> {
  return poolManager.closeAll();
}

/** Keep this tenant's pool from being evicted until the matching releaseClient(). */
export function holdClient(tenantId: string): void {
  poolManager.hold(tenantId);
}

export function releaseClient(tenantId: string): void {
  poolManager.release(tenantId);
}

export function startClientCleanup(): void {
  poolManager.startCleanup();
}

export function stopClientCleanup(): void {
  poolManager.stopCleanup();
}

export function resetClientManager(): void {
  poolManager.reset();
}

/**
 * Check if pool is still valid (not evicted due to idle timeout)
 */
function isClientValid(tenantId: string): boolean {
  return poolManager.isPoolValid(tenantId);
}

/**
 * Touch pool to prevent eviction during long-running operations
 */
function touchClient(tenantId: string): boolean {
  return poolManager.touchPool(tenantId);
}

/**
 * Ensure pool is valid, recreate if evicted or invalid
 */
export async function ensureClient(tenantId: string, config: TenantConfig): Promise<Kysely<StreamerDB>> {
  let client = getClient(tenantId);

  if (!client || !isClientValid(tenantId)) {
    client = await createClient(config);
  } else {
    touchClient(tenantId);
  }

  return client;
}

/**
 * Wrap DB operation with automatic retry on connection failure
 */
export async function withDbRetry<T>(
  tenantId: string,
  config: TenantConfig,
  operation: (db: Kysely<StreamerDB>) => Promise<T>,
  options: { maxAttempts?: number; retryDelayMs?: number } = {}
): Promise<T> {
  const { maxAttempts = 3, retryDelayMs = 1000 } = options;

  if (maxAttempts < 1) {
    throw new Error('maxAttempts must be at least 1');
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const client = await ensureClient(tenantId, config);
      return await operation(client);
    } catch (error) {
      const isConnError = isConnectionError(error);

      if (!isConnError) {
        throw error;
      }

      if (attempt === maxAttempts - 1) {
        getLogger().error(
          { tenantId, attempt, error: extractErrorDetails(error) },
          'DB operation failed after max attempts'
        );
        throw error;
      }

      getLogger().error({ tenantId, attempt, error: extractErrorDetails(error) }, 'DB connection error, retrying...');

      await closeClient(tenantId).catch((err) => {
        getLogger().debug({ tenantId, error: extractErrorDetails(err) }, 'Failed to close invalid client');
      });

      await sleep(retryDelayMs);
    }
  }

  // Unreachable: the loop always returns or throws, but TS can't prove it.
  throw new Error('DB operation failed');
}
