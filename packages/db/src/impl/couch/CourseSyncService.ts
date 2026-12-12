import pouch from './pouchdb-setup';
import { getCourseDB } from '.';
import { logger } from '../../util/logger';
import { perfMark } from '../../util/perfMarks';
import type { CourseConfig } from '@vue-skuilder/common';

// ============================================================================
// COURSE SYNC SERVICE
// ============================================================================
//
// Manages client-side PouchDB replicas of course databases.
//
// Courses opt in to local sync via CourseConfig.localSync.enabled. When
// enabled, the service performs a one-shot replication from remote CouchDB
// to a local PouchDB on first visit, then incremental sync on subsequent
// visits. Pipeline scoring, tag hydration, and card lookup then run against
// the local replica — eliminating network round trips from the study-session
// hot path.
//
// Read/write split:
//   Local DB  = read-only snapshot (pipeline, filters, card lookup)
//   Remote DB = all writes (ELO updates, tag mutations, admin ops)
//
// This avoids propagating per-interaction ELO write noise to every syncing
// client. Each client's local snapshot refreshes on the next page load.
//
// A replica that completed a sync on an earlier page load carries a
// `_local/` marker, and is handed out as ready immediately; its refresh
// (epoch check, incremental pull, view warming) runs in the background, into
// the same DB. Sessions may therefore start on the previous visit's data and
// catch up seconds later. If that refresh finds the remote DB recreated (an
// epoch change), the replica is NOT destroyed under running readers: the
// marker is dropped, this page keeps the outdated copy, and the next page
// load rebuilds it from scratch (the path a device without a replica takes).
//
// Seeding: an app can bundle a dump of the course DB (`configure({ seeds })`).
// A device with no replica loads it instead of replicating, so the first
// launch needs no network, and the first refresh pulls only what changed since
// the dump (revisions match, so unchanged docs aren't transferred). The dump
// must be taken from the server the app syncs with, not a fresh seed of the
// same content: different revisions would make every doc a conflict.
//
// Remote off (`configure({ remote: false })` / `setRemoteEnabled`): no request
// to the server at all. A device uses its replica, or the seed, as is.
//
// Live replication is intentionally NOT supported. The remote course DB
// receives high-frequency ELO updates from all concurrent users — live
// sync would cause constant re-indexing of local PouchDB views.
//
// ============================================================================

/**
 * Sync state for a single course database.
 */
export type CourseSyncState =
  | 'not-started'
  | 'checking-config'
  | 'seeding'
  | 'syncing'
  | 'warming-views'
  | 'ready'
  | 'disabled'
  | 'error';

/**
 * Written into the local replica when a sync completes. `_local/` docs don't
 * replicate, so it describes this device's copy.
 */
const SYNC_MARKER_ID = '_local/sk-course-sync-complete';

/** Written into a replica built from a seed: which dump it came from. */
const SEED_RECORD_ID = '_local/sk-course-seed';

/**
 * Written when a refresh finds the remote DB recreated (a new epoch). The
 * next page load then rebuilds from the server rather than from the seed,
 * which was taken before the recreation.
 */
const SEED_STALE_ID = '_local/sk-course-seed-stale';

/** Docs per bulkDocs call when loading a seed; the main thread gets a turn between. */
const SEED_BATCH = 1000;

/**
 * A dump of a course DB, bundled with an app (see the header). `docs` are as
 * the server's `_all_docs?include_docs=true` returns them, `_rev` included.
 */
export interface CourseSeed {
  courseId: string;
  /** The server DB's `update_seq` when the dump was taken. Informational. */
  updateSeq?: string | number;
  /** When the dump was taken (ISO). Informational. */
  takenAt?: string;
  docs: Array<{ _id: string; _rev: string; [key: string]: unknown }>;
}

/** Loads a course's seed, e.g. by fetching a file bundled with the app. */
export type CourseSeedLoader = () => Promise<CourseSeed>;

/**
 * Detailed sync status for observability.
 */
export interface CourseSyncStatus {
  state: CourseSyncState;
  /** Number of documents replicated (set after sync completes) */
  docsReplicated?: number;
  /** While `syncing`: documents written locally so far. */
  docsWritten?: number;
  /**
   * While `syncing`: the server DB's document count when the download began,
   * once known. Approximate as a total (design docs count, deletions don't).
   */
  docsTotal?: number;
  /** Total replication time in ms */
  syncTimeMs?: number;
  /** View warming time in ms */
  viewWarmTimeMs?: number;
  /** Error message if state is 'error' */
  error?: string;
}

/**
 * Internal tracking entry per course.
 */
interface SyncEntry {
  localDB: PouchDB.Database | null;
  status: CourseSyncStatus;
  /** Promise that resolves when sync is complete (or rejects on failure) */
  readyPromise: Promise<void> | null;
  /** As passed to ensureSynced, for refreshes started later (setRemoteEnabled). */
  forceEnabled?: boolean;
}

/**
 * Service that manages local PouchDB replicas of course databases.
 *
 * Usage:
 * ```typescript
 * const syncService = CourseSyncService.getInstance();
 *
 * // Trigger sync (typically on app load / pre-session)
 * await syncService.ensureSynced(courseId);
 *
 * // Get local DB for reads (returns null if sync not ready/enabled)
 * const localDB = syncService.getLocalDB(courseId);
 * ```
 *
 * The service is a singleton — course sync state is shared across the app.
 */
/**
 * Tuning knobs for one-shot remote→local replication.
 * Defaults are chosen for one-shot snapshot replication of bounded course
 * corpora (text/JSON docs, no large attachments). PouchDB's built-in
 * defaults (100/10) target live continuous sync — too conservative for
 * cold-load UX on a course of a few thousand docs.
 *
 * Apps with smaller/larger corpora can override via
 * `initializeDataLayer({ options: { courseSync: { replication: {...} } } })`.
 */
export interface ReplicationOptions {
  /** Docs per `_bulk_get` HTTP request. Higher = fewer roundtrips. */
  batchSize?: number;
  /** Concurrent batches in flight. */
  batchesLimit?: number;
}

const DEFAULT_REPLICATION: Required<ReplicationOptions> = {
  batchSize: 1000,
  batchesLimit: 5,
};

export class CourseSyncService {
  private static instance: CourseSyncService | null = null;

  private entries: Map<string, SyncEntry> = new Map();
  private replicationOptions: Required<ReplicationOptions> = DEFAULT_REPLICATION;
  private seeds: Map<string, CourseSeedLoader> = new Map();
  private remoteEnabled = true;

  private constructor() {}

  static getInstance(): CourseSyncService {
    if (!CourseSyncService.instance) {
      CourseSyncService.instance = new CourseSyncService();
    }
    return CourseSyncService.instance;
  }

  /**
   * Apply replication tuning. Typically called once from `initializeDataLayer`.
   * Partial overrides merge with defaults.
   */
  configure(opts: {
    replication?: ReplicationOptions;
    /** Per course ID: a bundled dump to build a replica from (see the header). */
    seeds?: Record<string, CourseSeedLoader>;
    /** False: never contact the server (see the header). Default true. */
    remote?: boolean;
  }): void {
    if (opts.seeds) {
      for (const [courseId, loader] of Object.entries(opts.seeds)) {
        this.seeds.set(courseId, loader);
      }
    }
    if (opts.remote !== undefined) {
      this.remoteEnabled = opts.remote;
    }
    if (opts.replication) {
      this.replicationOptions = {
        ...DEFAULT_REPLICATION,
        ...opts.replication,
      };
      logger.info(
        `[CourseSyncService] Replication configured: ` +
          `batch_size=${this.replicationOptions.batchSize}, ` +
          `batches_limit=${this.replicationOptions.batchesLimit}`
      );
    }
  }

  /**
   * Allow or forbid contact with the server from now on. Turning it on
   * refreshes the replicas already in use, in the background.
   */
  setRemoteEnabled(enabled: boolean): void {
    const was = this.remoteEnabled;
    this.remoteEnabled = enabled;
    if (!enabled || was) return;
    for (const [courseId, entry] of this.entries) {
      if (entry.status.state === 'ready' && entry.localDB) {
        void this.refreshInBackground(courseId, entry, entry.forceEnabled);
      }
    }
  }

  isRemoteEnabled(): boolean {
    return this.remoteEnabled;
  }

  /**
   * Reset the singleton (for testing).
   */
  static resetInstance(): void {
    if (CourseSyncService.instance) {
      // Close all local DBs
      for (const [, entry] of CourseSyncService.instance.entries) {
        if (entry.localDB) {
          entry.localDB.close().catch(() => {});
        }
      }
      CourseSyncService.instance.entries.clear();
    }
    CourseSyncService.instance = null;
  }

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  /**
   * Ensure a course's local replica is synced.
   *
   * On first call for a course:
   *   1. Fetches CourseConfig from remote to check localSync.enabled
   *   2. If enabled, performs one-shot replication remote → local
   *   3. Pre-warms PouchDB view indices (elo, getTags)
   *
   * On subsequent calls: returns immediately if already synced, or awaits
   * the in-flight sync if one is in progress.
   *
   * Safe to call multiple times — concurrent calls coalesce to one sync.
   *
   * @param courseId - The course to sync
   * @param forceEnabled - Skip the CourseConfig check and sync regardless.
   *   Useful when the caller already knows local sync is desired (e.g.,
   *   LettersPractice hardcodes this).
   */
  async ensureSynced(courseId: string, forceEnabled?: boolean): Promise<void> {
    const existing = this.entries.get(courseId);

    // Ready on this page load. Its epoch was checked on the way (by
    // performSync, or by the background refresh, which keeps an outdated
    // replica rather than destroy it under running sessions).
    if (existing?.status.state === 'ready' && existing.localDB) {
      return;
    }

    // Already disabled
    if (existing?.status.state === 'disabled') {
      return;
    }

    // Sync in flight — coalesce
    if (existing?.readyPromise) {
      return existing.readyPromise;
    }

    // Start a new sync
    const entry: SyncEntry = {
      localDB: null,
      status: { state: 'not-started' },
      readyPromise: null,
      forceEnabled,
    };
    this.entries.set(courseId, entry);

    entry.readyPromise = this.startSync(courseId, entry, forceEnabled);
    return entry.readyPromise;
  }

  /**
   * A replica completed on an earlier page load is ready now, refreshed in the
   * background. Otherwise: from the seed, if there is one (and it isn't known
   * to be outdated), else a full performSync. With remote off, never
   * performSync.
   */
  private async startSync(
    courseId: string,
    entry: SyncEntry,
    forceEnabled?: boolean
  ): Promise<void> {
    const localDB = new pouch(this.localDBName(courseId));
    if (await this.hasLocalDoc(localDB, SYNC_MARKER_ID)) {
      this.markReady(entry, localDB);
      perfMark('sk:course-sync-ready', { courseId, from: 'marker' });
      logger.info(`[CourseSyncService] Using this device's replica of course ${courseId}`);
      if (this.remoteEnabled) void this.refreshInBackground(courseId, entry, forceEnabled);
      return;
    }

    const seed = this.seeds.get(courseId);
    const seedStale = await this.hasLocalDoc(localDB, SEED_STALE_ID);

    if (!this.remoteEnabled) {
      if (seedStale) {
        // A complete replica, outdated by a server-side recreation: better
        // than the seed (no newer, as far as we know) or nothing. Stays
        // unmarked, so the next load with remote on rebuilds it.
        this.markReady(entry, localDB);
        perfMark('sk:course-sync-ready', { courseId, from: 'outdated' });
        return;
      }
      if (seed) return this.seedReplica(courseId, entry, localDB, seed, forceEnabled);
      entry.status = { state: 'disabled' };
      entry.readyPromise = null;
      logger.info(`[CourseSyncService] Remote off and no seed for course ${courseId}: no replica`);
      return;
    }

    if (seed && !seedStale) {
      return this.seedReplica(courseId, entry, localDB, seed, forceEnabled);
    }
    await this.performSync(courseId, entry, forceEnabled);
    if (entry.status.state === 'error' && seed) {
      // E.g. offline on the load meant to rebuild an outdated replica: the
      // seed beats nothing. Its refresh finds the epoch again, later.
      logger.info(`[CourseSyncService] Sync failed for course ${courseId}; building from the seed`);
      const fresh = new pouch(this.localDBName(courseId));
      return this.seedReplica(courseId, entry, fresh, seed, forceEnabled);
    }
  }

  private markReady(entry: SyncEntry, localDB: PouchDB.Database): void {
    entry.localDB = localDB;
    entry.status = { state: 'ready' };
    entry.readyPromise = null;
  }

  /**
   * Build the replica from a bundled dump: bulk-load it with its revisions,
   * warm the views, mark it complete. Then refresh it like any replica.
   */
  private async seedReplica(
    courseId: string,
    entry: SyncEntry,
    localDB: PouchDB.Database,
    loader: CourseSeedLoader,
    forceEnabled?: boolean
  ): Promise<void> {
    entry.status = { state: 'seeding' };
    try {
      const start = Date.now();
      const seed = await loader();
      if (seed.courseId !== courseId) {
        throw new Error(`seed is for course ${seed.courseId}, not ${courseId}`);
      }

      // Anything here without a marker is unfinished (an interrupted seed or
      // sync) or outdated: start clean.
      const info = await localDB.info();
      if (info.doc_count > 0 || info.update_seq) {
        await localDB.destroy();
        localDB = new pouch(this.localDBName(courseId));
      }
      entry.localDB = localDB;

      for (let i = 0; i < seed.docs.length; i += SEED_BATCH) {
        await localDB.bulkDocs(seed.docs.slice(i, i + SEED_BATCH), { new_edits: false });
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const seedTimeMs = Date.now() - start;
      perfMark('sk:course-sync-seeded', { courseId, docs: seed.docs.length, ms: seedTimeMs });

      entry.status = { state: 'warming-views' };
      const warmStart = Date.now();
      await this.warmViewIndices(localDB);
      const viewWarmTimeMs = Date.now() - warmStart;

      await localDB.put({
        _id: SEED_RECORD_ID,
        updateSeq: seed.updateSeq ?? null,
        takenAt: seed.takenAt ?? null,
        seededAt: new Date().toISOString(),
      });
      await this.writeSyncMarker(localDB);

      this.markReady(entry, localDB);
      entry.status = {
        state: 'ready',
        docsReplicated: seed.docs.length,
        syncTimeMs: seedTimeMs,
        viewWarmTimeMs,
      };
      perfMark('sk:course-sync-ready', { courseId, from: 'seed', viewWarmTimeMs });
      logger.info(
        `[CourseSyncService] Course ${courseId} seeded: ${seed.docs.length} docs in ${seedTimeMs}ms, ` +
          `views ${viewWarmTimeMs}ms`
      );
      if (this.remoteEnabled) void this.refreshInBackground(courseId, entry, forceEnabled);
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      logger.error(`[CourseSyncService] Seeding course ${courseId} failed: ${errorMsg}`);
      entry.status = { state: 'error', error: errorMsg };
      entry.readyPromise = null;
      try {
        await localDB.destroy();
      } catch {
        // Ignore cleanup errors
      }
      entry.localDB = null;
    }
  }

  /**
   * Bring a ready replica up to date without taking it away from readers.
   * Failures leave it ready (and outdated).
   */
  private async refreshInBackground(
    courseId: string,
    entry: SyncEntry,
    forceEnabled?: boolean
  ): Promise<void> {
    const localDB = entry.localDB!;
    try {
      if (!forceEnabled && !(await this.checkLocalSyncEnabled(courseId))) {
        await this.clearSyncMarker(localDB);
        logger.info(
          `[CourseSyncService] Local sync no longer enabled for course ${courseId}; replica kept for this page only`
        );
        return;
      }

      if (await this.isLocalEpochStale(courseId, localDB)) {
        await this.clearSyncMarker(localDB);
        await this.putLocalDoc(localDB, SEED_STALE_ID);
        logger.info(
          `[CourseSyncService] Remote DB recreated for course ${courseId}: keeping the outdated replica ` +
            `for this page; it is rebuilt on the next page load`
        );
        return;
      }

      const start = Date.now();
      const result = await this.replicate(this.getRemoteDB(courseId), localDB);
      const syncTimeMs = Date.now() - start;
      const warmStart = Date.now();
      await this.warmViewIndices(localDB);
      const viewWarmTimeMs = Date.now() - warmStart;
      await this.writeSyncMarker(localDB);
      entry.status = {
        state: 'ready',
        docsReplicated: result.docs_written,
        syncTimeMs,
        viewWarmTimeMs,
      };
      perfMark('sk:course-sync-refreshed', {
        courseId,
        docs: result.docs_written,
        syncTimeMs,
        viewWarmTimeMs,
      });
      logger.info(
        `[CourseSyncService] Background refresh of course ${courseId}: ` +
          `${result.docs_written} docs in ${syncTimeMs}ms, views ${viewWarmTimeMs}ms`
      );
    } catch (e) {
      logger.warn(
        `[CourseSyncService] Background refresh of course ${courseId} failed; replica kept as is: ${e}`
      );
    }
  }

  private async hasLocalDoc(localDB: PouchDB.Database, id: string): Promise<boolean> {
    try {
      await localDB.get(id);
      return true;
    } catch {
      return false;
    }
  }

  private async putLocalDoc(localDB: PouchDB.Database, id: string): Promise<void> {
    try {
      if (await this.hasLocalDoc(localDB, id)) return;
      await localDB.put({ _id: id, at: new Date().toISOString() });
    } catch (e) {
      logger.warn(`[CourseSyncService] Could not write ${id}: ${e}`);
    }
  }

  private async writeSyncMarker(localDB: PouchDB.Database): Promise<void> {
    try {
      let _rev: string | undefined;
      try {
        _rev = (await localDB.get(SYNC_MARKER_ID))._rev;
      } catch {
        // First completion on this device.
      }
      await localDB.put({ _id: SYNC_MARKER_ID, _rev, completedAt: new Date().toISOString() });
    } catch (e) {
      // Costs the next page load the full-sync path, not correctness.
      logger.warn(`[CourseSyncService] Could not write sync marker: ${e}`);
    }
  }

  private async clearSyncMarker(localDB: PouchDB.Database): Promise<void> {
    try {
      const marker = await localDB.get(SYNC_MARKER_ID);
      await localDB.remove(marker);
    } catch {
      // Absent already.
    }
  }

  /**
   * Get the local PouchDB for a course, or null if not available.
   *
   * Returns null when:
   *   - Local sync is not enabled for this course
   *   - Sync has not been triggered yet
   *   - Sync is still in progress
   *   - Sync failed
   */
  getLocalDB(courseId: string): PouchDB.Database | null {
    const entry = this.entries.get(courseId);
    if (entry?.status.state === 'ready' && entry.localDB) {
      return entry.localDB;
    }
    return null;
  }

  /**
   * Check whether a course has a ready local replica.
   */
  isReady(courseId: string): boolean {
    return this.entries.get(courseId)?.status.state === 'ready';
  }

  /**
   * Get detailed sync status for a course.
   */
  getStatus(courseId: string): CourseSyncStatus {
    return (
      this.entries.get(courseId)?.status ?? { state: 'not-started' }
    );
  }

  // --------------------------------------------------------------------------
  // Internal
  // --------------------------------------------------------------------------

  private async performSync(
    courseId: string,
    entry: SyncEntry,
    forceEnabled?: boolean
  ): Promise<void> {
    try {
      // Step 1: Check if local sync is enabled for this course
      if (!forceEnabled) {
        entry.status = { state: 'checking-config' };
        const enabled = await this.checkLocalSyncEnabled(courseId);
        if (!enabled) {
          entry.status = { state: 'disabled' };
          entry.readyPromise = null;
          logger.debug(
            `[CourseSyncService] Local sync disabled for course ${courseId}`
          );
          return;
        }
      }

      // Step 2: Create local PouchDB and replicate
      entry.status = { state: 'syncing' };
      const localDBName = this.localDBName(courseId);
      let localDB = new pouch(localDBName);

      // Check for stale local replica before replicating. If the remote DB
      // was wiped and recreated (e.g., `yarn db:seed`), the local PouchDB
      // has documents at rev 1-oldHash while the remote has 1-newHash for
      // the same _ids. PouchDB replication treats this as a conflict rather
      // than an update, and the stale revision can win — causing partial or
      // incorrect data. Destroying the stale local DB avoids this entirely.
      const stale = await this.isLocalEpochStale(courseId, localDB);
      if (stale) {
        logger.info(
          `[CourseSyncService] Stale local DB detected for course ${courseId} — destroying before sync`
        );
        await localDB.destroy();
        localDB = new pouch(localDBName);
      }

      entry.localDB = localDB;

      const remoteDB = this.getRemoteDB(courseId);
      const syncStart = Date.now();

      logger.info(
        `[CourseSyncService] Starting one-shot replication for course ${courseId} ` +
          `(batch_size=${this.replicationOptions.batchSize}, ` +
          `batches_limit=${this.replicationOptions.batchesLimit})`
      );

      // Progress for a UI: docs written so far, against the server's count.
      entry.status = { state: 'syncing', docsWritten: 0 };
      remoteDB
        .info()
        .then((info) => {
          if (entry.status.state === 'syncing') {
            entry.status = { ...entry.status, docsTotal: info.doc_count };
          }
        })
        .catch(() => {
          // No total: progress shows as a count.
        });
      const result = await this.replicate(remoteDB, localDB, (docsWritten) => {
        if (entry.status.state === 'syncing') entry.status = { ...entry.status, docsWritten };
      });
      const syncTimeMs = Date.now() - syncStart;
      perfMark('sk:course-sync-replicated', {
        courseId,
        docs: result.docs_written,
        ms: syncTimeMs,
      });

      logger.info(
        `[CourseSyncService] Replication complete for course ${courseId}: ` +
          `${result.docs_written} docs in ${syncTimeMs}ms`
      );

      // Step 3: Pre-warm view indices
      entry.status = { state: 'warming-views' };
      const warmStart = Date.now();
      await this.warmViewIndices(localDB);
      const viewWarmTimeMs = Date.now() - warmStart;

      logger.info(
        `[CourseSyncService] View indices warmed for course ${courseId} in ${viewWarmTimeMs}ms`
      );

      await this.writeSyncMarker(localDB);

      // Done
      entry.status = {
        state: 'ready',
        docsReplicated: result.docs_written,
        syncTimeMs,
        viewWarmTimeMs,
      };
      perfMark('sk:course-sync-ready', { courseId, from: 'sync', viewWarmTimeMs });
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      logger.error(
        `[CourseSyncService] Sync failed for course ${courseId}: ${errorMsg}`
      );
      entry.status = { state: 'error', error: errorMsg };
      entry.readyPromise = null;

      // Clean up the local DB on failure — don't leave a partial replica
      if (entry.localDB) {
        try {
          await entry.localDB.destroy();
        } catch {
          // Ignore cleanup errors
        }
        entry.localDB = null;
      }
    }
  }

  /**
   * Check CourseConfig.localSync.enabled on the remote DB.
   */
  private async checkLocalSyncEnabled(courseId: string): Promise<boolean> {
    try {
      const remoteDB = this.getRemoteDB(courseId);
      const config = await remoteDB.get<CourseConfig>('CourseConfig');
      return config.localSync?.enabled === true;
    } catch (e) {
      logger.warn(
        `[CourseSyncService] Could not read CourseConfig for ${courseId}, ` +
          `assuming local sync disabled: ${e}`
      );
      return false;
    }
  }

  /**
   * One-shot replication from remote to local.
   */
  private replicate(
    source: PouchDB.Database,
    target: PouchDB.Database,
    onProgress?: (docsWritten: number) => void
  ): Promise<PouchDB.Replication.ReplicationResultComplete<object>> {
    return new Promise((resolve, reject) => {
      void pouch.replicate(source, target, {
        // One-shot, not live. Local is a read-only snapshot.
        batch_size: this.replicationOptions.batchSize,
        batches_limit: this.replicationOptions.batchesLimit,
        // Keep the checkpoint on this device only. Otherwise every client,
        // anonymous ones included, leaves a _local doc in the server's course
        // DB (_local docs bypass validate_doc_update). The replication ID is
        // unchanged, so existing replicas keep their checkpoints.
        checkpoint: 'target',
      })
        .on('change', (info) => {
          onProgress?.(info.docs_written);
        })
        .on('complete', (info) => {
          resolve(info);
        })
        .on('error', (err) => {
          reject(err);
        });
    });
  }

  /**
   * Pre-warm PouchDB view indices by running a minimal query against each
   * design doc. This forces PouchDB to build the MapReduce index now
   * (during a loading phase) rather than on first pipeline query.
   */
  private async warmViewIndices(localDB: PouchDB.Database): Promise<void> {
    const viewsToWarm = ['elo', 'getTags'];

    for (const viewName of viewsToWarm) {
      try {
        await localDB.query(viewName, { limit: 1 });
        logger.debug(
          `[CourseSyncService] Warmed view index: ${viewName}`
        );
      } catch (e) {
        // View might not exist in this course DB — that's OK.
        // Not all courses have all design docs.
        logger.debug(
          `[CourseSyncService] Could not warm view ${viewName}: ${e}`
        );
      }
    }
  }

  /**
   * Check whether the local replica's `db-epoch` doc matches the remote.
   *
   * The seed script (and optionally upload-cards) writes a `db-epoch`
   * document with a numeric timestamp. If the remote epoch differs from
   * the local copy, the remote DB was recreated (e.g., `yarn db:seed`)
   * and the local PouchDB is stale.
   *
   * Returns `true` if stale (epoch mismatch or remote has epoch but local
   * doesn't). Returns `false` (not stale) if epochs match, or if the
   * remote doesn't have an epoch doc at all (backwards compat).
   */
  private async isLocalEpochStale(
    courseId: string,
    localDB: PouchDB.Database
  ): Promise<boolean> {
    try {
      const remoteDB = this.getRemoteDB(courseId);
      const remoteEpoch = await remoteDB.get<{ epoch: number }>('db-epoch');

      let localEpoch: { epoch: number } | null = null;
      try {
        localEpoch = await localDB.get<{ epoch: number }>('db-epoch');
      } catch {
        // No epoch doc locally: a DB never written to (this device's first
        // sync) has nothing to be stale; anything else (e.g. an interrupted
        // earlier sync) is.
        const info = await localDB.info();
        return info.doc_count > 0 || !!info.update_seq;
      }

      return remoteEpoch.epoch !== localEpoch.epoch;
    } catch {
      // Remote doesn't have db-epoch — no epoch tracking, not stale
      return false;
    }
  }

  /**
   * Get a remote PouchDB handle for a course.
   */
  private getRemoteDB(courseId: string): PouchDB.Database {
    return getCourseDB(courseId);
  }

  /**
   * Local DB naming convention.
   */
  private localDBName(courseId: string): string {
    return `coursedb-local-${courseId}`;
  }
}