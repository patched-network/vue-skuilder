// packages/db/src/impl/common/SyncStrategy.ts

import type { AccountCreationResult, AdoptSessionResult, AuthenticationResult } from './types';

/**
 * Strategy interface for handling user data synchronization
 * Different implementations handle remote sync vs local-only storage
 */
export interface SyncStrategy {
  /**
   * Set up the remote database for a user
   * @param username The username to set up remote DB for
   * @returns PouchDB database instance (may be same as local for no-op)
   */
  setupRemoteDB(username: string): PouchDB.Database;

  /**
   * Get the database to use for write operations (local-first approach)
   * @param username The username to get write DB for
   * @returns PouchDB database instance for write operations
   */
  getWriteDB?(username: string): PouchDB.Database;

  /**
   * Pull the remote database into the local one and RESOLVE WHEN DONE.
   *
   * Distinct from startSync(): this is a one-shot, awaitable catch-up used to
   * populate an empty local mirror before the user object is handed out. A
   * strategy that omits it declares that it has no remote worth waiting for.
   *
   * Mechanism only — BaseUser owns the policy (whether to run it, timeout,
   * marker bookkeeping, resulting hydration state).
   *
   * @param localDB The local PouchDB instance
   * @param remoteDB The remote PouchDB instance
   * @param onProgress Call whenever the pull makes progress (e.g. a batch
   *   written locally). BaseUser's timeout counts time without progress, so a
   *   strategy that never calls it gets one stall window for the whole pull.
   * @returns Count of documents written locally, and — only when the pull is
   *   known to have landed the remote's complete current state — the sequence
   *   it corresponds to, for startSync() to resume from. Omitted means "no
   *   safe shortcut, walk from the checkpoint".
   */
  hydrate?(
    localDB: PouchDB.Database,
    remoteDB: PouchDB.Database,
    onProgress?: () => void
  ): Promise<{ docsWritten: number; lastSeq?: string | number }>;

  /**
   * Start synchronization between local and remote databases
   * @param localDB The local PouchDB instance
   * @param remoteDB The remote PouchDB instance
   * @param since Sequence to start the pull from, as returned by a hydrate()
   *   in the same session. Omit to resume from the stored checkpoint.
   */
  startSync(
    localDB: PouchDB.Database,
    remoteDB: PouchDB.Database,
    since?: string | number
  ): void;

  /**
   * Stop synchronization (optional - for cleanup)
   */
  stopSync?(): void;

  /**
   * Whether this strategy supports account creation
   */
  canCreateAccount(): boolean;

  /**
   * Whether this strategy supports authentication
   */
  canAuthenticate(): boolean;

  /**
   * Create a new user account (if supported)
   * @param username The username for the new account
   * @param password The password for the new account
   */
  createAccount?(username: string, password: string): Promise<AccountCreationResult>;

  /**
   * Authenticate a user (if supported)
   * @param username The username to authenticate
   * @param password The password to authenticate with
   */
  authenticate?(username: string, password: string): Promise<AuthenticationResult>;

  /**
   * Log out the current user (if supported)
   */
  logout?(): Promise<AuthenticationResult>;

  /**
   * Adopt a remote session established outside this client (e.g. a server that
   * verified a third-party sign-in and set the session cookie), optionally
   * migrating a guest account's local data into it (if supported).
   * @param migrateFromGuest Guest username whose local data should be carried
   *   over. The caller must capture it BEFORE the session switched, since the
   *   remote now reports the adopted user.
   */
  adoptSession?(migrateFromGuest?: string): Promise<AdoptSessionResult>;

  /**
   * Get the current logged-in username
   * Returns the username if logged in, or a default guest username
   */
  getCurrentUsername(): Promise<string>;
}

/**
 * Base class for sync strategies with common functionality
 */
export abstract class BaseSyncStrategy implements SyncStrategy {
  abstract setupRemoteDB(username: string): PouchDB.Database;
  abstract startSync(
    localDB: PouchDB.Database,
    remoteDB: PouchDB.Database,
    since?: string | number
  ): void;
  abstract canCreateAccount(): boolean;
  abstract canAuthenticate(): boolean;
  abstract getCurrentUsername(): Promise<string>;

  stopSync?(): void {
    // Default no-op implementation
  }

  async createAccount(_username: string, _password: string): Promise<AccountCreationResult> {
    throw new Error('Account creation not supported by this sync strategy');
  }

  async authenticate(_username: string, _password: string): Promise<AuthenticationResult> {
    throw new Error('Authentication not supported by this sync strategy');
  }

  async logout(): Promise<AuthenticationResult> {
    throw new Error('Logout not supported by this sync strategy');
  }
}
