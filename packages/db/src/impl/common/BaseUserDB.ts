import {
  DocType,
  DocTypePrefixes,
  StrategyStateDoc,
  buildStrategyStateId,
  HYDRATION_MARKER_ID,
  type HydrationMarker,
  type UserHydrationStatus,
} from '@db/core';
import { areQuestionRecords, getCardHistoryID } from '@db/core/util';
import { CourseElo, Status } from '@vue-skuilder/common';
import moment, { Moment } from 'moment';
import { GuestUsername } from '../../core/types/types-legacy';
import { logger } from '../../util/logger';

import {
  ClassroomRegistrationDoc,
  UserCourseSetting,
  UserDBInterface,
  UsrCrsDataInterface,
} from '@db/core';
import {
  ActivityRecord,
  CourseRegistration,
  CourseRegistrationDoc,
  ScheduledCard,
  UserConfig,
} from '@db/core/types/user';
import { DocumentUpdater, getLapses, getStreak } from '@db/study';
import { CardHistory, CardRecord } from '../../core/types/types-legacy';
import { UserOutcomeRecord } from '../../core/types/userOutcome';
import { StudySessionDoc } from '../../core/types/studySession';
import type { SyncStrategy } from './SyncStrategy';
import { filterAllDocsByPrefix, getStartAndEndKeys, REVIEW_TIME_FORMAT } from './userDBKeys';
import {
  getLocalUserDB,
  scheduleCardReviewLocal,
  removeScheduledCardReviewLocal,
} from './userDBHelpers';
import { PouchError } from '../couch/types';
import type { AdoptSessionResult } from './types';
import UpdateQueue, { Update } from '../couch/updateQueue';
import { UsrCrsData } from '../couch/user-course-relDB';
import { getCredentialledCourseConfig } from '../couch/index';

const log = (s: any) => {
  logger.info(s);
};

// logger.log(`Connecting to remote: ${remoteStr}`);

interface DesignDoc {
  _id: string;
  views: {
    [viewName: string]: {
      map: string; // String representation of the map function
    };
  };
}

/**
 * How long the initial pull of a user's data may go without progress (a
 * batch of documents written locally) before we give up and report `failed`.
 *
 * A stall window rather than a total: the pull's length scales with the
 * account and the device. A long-term learner's database is megabytes
 * (mostly session records and card history), and on an old phone writing it
 * into IndexedDB takes well over a minute while making steady progress. A
 * fixed total failed such accounts on every launch. No progress for this long
 * still means an unusable connection.
 */
const HYDRATION_STALL_MS = 15_000;

/**
 * Backstop on the pull's total length, however steady: init() (and so app
 * startup and login) waits on it.
 */
const HYDRATION_MAX_MS = 5 * 60_000;

/**
 * Reject if `start(progress)`'s promise has not settled within `maxMs`, or has
 * gone `stallMs` without a call to `progress`.
 *
 * Note the underlying work is not cancelled by this: callers that need the
 * operation stopped must do so themselves.
 */
function withStallTimeout<T>(
  start: (progress: () => void) => Promise<T>,
  { stallMs, maxMs }: { stallMs: number; maxMs: number },
  label: string
): Promise<T> {
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let fail: (e: Error) => void = () => {};

  const timedOut = new Promise<never>((_resolve, reject) => {
    fail = reject;
  });
  const armStall = () => {
    if (stallTimer !== undefined) clearTimeout(stallTimer);
    stallTimer = setTimeout(
      () => fail(new Error(`${label} timed out: no progress for ${stallMs}ms`)),
      stallMs
    );
  };

  armStall();
  maxTimer = setTimeout(() => fail(new Error(`${label} timed out after ${maxMs}ms`)), maxMs);

  return Promise.race([start(armStall), timedOut]).finally(() => {
    if (stallTimer !== undefined) clearTimeout(stallTimer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
  }) as Promise<T>;
}

/**
 * Base user database implementation that uses a pluggable sync strategy.
 * Handles local storage operations and delegates sync/remote operations to the strategy.
 */
export class BaseUser implements UserDBInterface, DocumentUpdater {
  private static _instance: BaseUser;
  private static _initialized: boolean = false;

  public static Dummy(syncStrategy: SyncStrategy): BaseUser {
    return new BaseUser('Me', syncStrategy);
  }

  static readonly DOC_IDS = {
    CONFIG: 'CONFIG',
    COURSE_REGISTRATIONS: 'CourseRegistrations',
    CLASSROOM_REGISTRATIONS: 'ClassroomRegistrations',
  };

  // private email: string;
  private _username: string;
  private syncStrategy: SyncStrategy;

  public getUsername(): string {
    return this._username;
  }

  public isLoggedIn(): boolean {
    return !this._username.startsWith(GuestUsername);
  }

  public remote(): PouchDB.Database {
    return this.remoteDB;
  }

  private localDB!: PouchDB.Database;
  private remoteDB!: PouchDB.Database;
  private writeDB!: PouchDB.Database; // Database to use for write operations (local-first approach)
  private updateQueue!: UpdateQueue;

  private _hydration: UserHydrationStatus = { state: 'not-required' };
  /** See scanScheduledCards. Bumped by every write to scheduled reviews. */
  private _scheduledScan: { generation: number; scan: Promise<ScheduledCard[]> } | null = null;
  private _scheduledGeneration = 0;
  /** In-flight hydration, so concurrent callers can wait for a real answer. */
  private _hydrationPromise: Promise<void> | null = null;
  /**
   * Sequence the local mirror was filled to by a hydration that succeeded in
   * THIS init(), handed to startSync() so the live pull can skip history it
   * would otherwise re-walk. Undefined whenever there is no such guarantee —
   * hydration skipped, not required, or failed. Never persisted; see the
   * `since` note in CouchDBSyncStrategy.startSync().
   */
  private _hydratedSeq?: string | number;

  /**
   * How far the local mirror can be trusted, RIGHT NOW. See
   * {@link UserHydrationStatus}.
   *
   * This is a snapshot, and during login it can legitimately read
   * `hydrating` — prefer awaitHydration() anywhere a decision hangs on the
   * answer.
   */
  public hydrationStatus(): UserHydrationStatus {
    return { ...this._hydration };
  }

  /**
   * The hydration status once it has settled — never `hydrating`.
   *
   * Resolves immediately unless a pull is in flight. Exists for callers that
   * must decide something (a route guard, a first-run branch) and would
   * otherwise sample `hydrating` and guess. Since init() is awaited by both
   * app startup and login(), that only happens when something navigates
   * concurrently with a login still in progress — a window that stretches to
   * HYDRATION_MAX_MS on a slow connection (in practice the pull's
   * own length on the device, or HYDRATION_STALL_MS once it stops progressing).
   */
  public async awaitHydration(): Promise<UserHydrationStatus> {
    // hydrateLocalMirror() records failures rather than throwing, so this
    // cannot reject — but a stray rejection must not become the caller's
    // problem when a status is available either way.
    try {
      await this._hydrationPromise;
    } catch {
      // fall through to the recorded status
    }
    return this.hydrationStatus();
  }

  /**
   * Whether a missing document may be treated as genuinely absent, allowing
   * callers to create it with defaults.
   *
   * False only when hydration failed or is still running: a 404 then may just
   * mean "not pulled down yet", and materializing a default would both lie to
   * the user and, once live sync starts, push a rev-1 document that loses to
   * the real one — silently discarding it.
   */
  private canMaterializeDefaults(): boolean {
    return this._hydration.state !== 'failed' && this._hydration.state !== 'hydrating';
  }

  public async createAccount(
    username: string,
    password: string
  ): Promise<{
    status: Status;
    error: string;
  }> {
    if (!this.syncStrategy.canCreateAccount()) {
      throw new Error('Account creation not supported by current sync strategy');
    }

    if (!this._username.startsWith(GuestUsername)) {
      throw new Error(
        `Cannot create a new account while logged in:
Currently logged-in as ${this._username}.`
      );
    }

    const result = await this.syncStrategy.createAccount!(username, password);

    // If account creation was successful, update the username and reinitialize
    if (result.status === Status.ok) {
      log(`Account created successfully, updating username to ${username}`);
      this._username = username;
      try {
        localStorage.removeItem('sk-guest-uuid');
      } catch (e) {
        logger.warn('localStorage not available (Node.js environment):', e);
      }
      await this.init();
    }

    return {
      status: result.status,
      error: result.error || '',
    };
  }
  public async login(username: string, password: string) {
    if (!this.syncStrategy.canAuthenticate()) {
      throw new Error('Authentication not supported by current sync strategy');
    }

    if (!this._username.startsWith(GuestUsername) && this._username != username) {
      if (this._username != username) {
        throw new Error(`Cannot change accounts while logged in.
        Log out of account ${this.getUsername()} before logging in as ${username}.`);
      }
      logger.warn(`User ${this._username} is already logged in, but executing login again.`);
    }

    const loginResult = await this.syncStrategy.authenticate!(username, password);
    if (loginResult.ok) {
      log(`Logged in as ${username}`);
      this._username = username;
      try {
        localStorage.removeItem('sk-guest-uuid');
      } catch (e) {
        logger.warn('localStorage not available (Node.js environment):', e);
      }
      await this.init();
    }
    return loginResult;
  }

  /**
   * Adopt a remote session that was established outside this client — e.g. a
   * backend verified a third-party sign-in (Google) and set the session cookie
   * on its response. Afterwards the user is logged in exactly as after
   * login(): username switched, guest pointer cleared, init() re-run.
   *
   * @param opts.migrateGuestData Carry the current guest account's local data
   *   into the adopted account. Pass true for a freshly created account (as
   *   createAccount() does), false for an existing one (as login() does).
   */
  public async adoptSession(opts: { migrateGuestData: boolean }): Promise<AdoptSessionResult> {
    if (!this.syncStrategy.canAuthenticate() || !this.syncStrategy.adoptSession) {
      throw new Error('Session adoption not supported by current sync strategy');
    }

    // Captured from memory, not the remote: the remote session already
    // belongs to the adopted user.
    const guestUsername = this._username.startsWith(GuestUsername) ? this._username : undefined;
    if (!guestUsername) {
      throw new Error(`Cannot adopt a session while logged in.
      Log out of account ${this.getUsername()} first.`);
    }

    const result = await this.syncStrategy.adoptSession(
      opts.migrateGuestData ? guestUsername : undefined
    );
    if (result.ok && result.username) {
      log(`Adopted session for ${result.username}`);
      this._username = result.username;
      try {
        localStorage.removeItem('sk-guest-uuid');
      } catch (e) {
        logger.warn('localStorage not available (Node.js environment):', e);
      }
      await this.init();
    }
    return result;
  }

  public async resetUserData(): Promise<{ status: Status; error?: string }> {
    // Only allow reset for local-only sync strategies
    if (this.syncStrategy.canAuthenticate()) {
      return {
        status: Status.error,
        error:
          'Reset user data is only available for local-only mode. Use logout instead for remote sync.',
      };
    }

    try {
      const localDB = getLocalUserDB(this._username);

      // Get all documents to identify user data to clear
      const allDocs = await localDB.allDocs({ include_docs: false });

      // Identify documents to delete (preserve authentication and user identity)
      const docsToDelete = allDocs.rows
        .filter((row) => {
          const id = row.id;
          // Delete user progress data but preserve authentication and user identity
          return (
            id.startsWith(DocTypePrefixes[DocType.CARDRECORD]) || // Card interaction history
            id.startsWith(DocTypePrefixes[DocType.SCHEDULED_CARD]) || // Scheduled reviews
            id.startsWith(DocTypePrefixes[DocType.STRATEGY_STATE]) || // Strategy state (user prefs, progression)
            id.startsWith(DocTypePrefixes[DocType.USER_OUTCOME]) || // Evolutionary orchestration outcomes
            id.startsWith(DocTypePrefixes[DocType.STRATEGY_LEARNING_STATE]) || // Strategy learning state
            id === BaseUser.DOC_IDS.COURSE_REGISTRATIONS || // Course registrations
            id === BaseUser.DOC_IDS.CLASSROOM_REGISTRATIONS || // Classroom registrations
            id === BaseUser.DOC_IDS.CONFIG // User config
          );
        })
        .map((row) => ({ _id: row.id, _rev: row.value.rev, _deleted: true }));

      if (docsToDelete.length > 0) {
        await localDB.bulkDocs(docsToDelete);
      }

      // Reinitialize to create fresh default documents
      await this.init();

      return { status: Status.ok };
    } catch (error) {
      logger.error('Failed to reset user data:', error);
      return {
        status: Status.error,
        error: error instanceof Error ? error.message : 'Unknown error during reset',
      };
    }
  }

  public async logout() {
    if (!this.syncStrategy.canAuthenticate()) {
      // For strategies that don't support authentication, just switch to guest
      this._username = await this.syncStrategy.getCurrentUsername();
      await this.init();
      return { ok: true };
    }

    const ret = await this.syncStrategy.logout!();

    // Mint a FRESH guest identity on logout rather than re-adopting whatever
    // sk-guest-uuid happens to survive in localStorage. A stale UUID can point
    // at an already-consumed guest DB (one previously migrated into a real
    // account); re-adopting it would resurface that account's progress and, on
    // the next signup, migrate it into the new account. Clearing the pointer
    // forces accomodateGuest() to generate a new UUID + empty guest DB.
    try {
      localStorage.removeItem('sk-guest-uuid');
    } catch (e) {
      logger.warn('localStorage not available (Node.js environment):', e);
    }

    // return to 'guest' mode
    this._username = await this.syncStrategy.getCurrentUsername();
    await this.init();

    return ret;
  }

  public async get<T>(id: string): Promise<T & PouchDB.Core.RevisionIdMeta> {
    return this.localDB.get<T>(id);
  }

  public update<T extends PouchDB.Core.Document<object>>(id: string, update: Update<T>) {
    return this.updateQueue.update(id, update);
  }

  /**
   * Create a default doc after a 404. Concurrent first reads (e.g. two
   * components on a brand-new user) both see the 404 and both create; the
   * loser's conflict just means the doc now exists, which is what it wanted.
   */
  private async putDefaultUnlessCreated<T extends object>(doc: PouchDB.Core.PutDocument<T>) {
    try {
      await this.localDB.put<T>(doc);
    } catch (e) {
      if ((e as PouchError).status !== 409) throw e;
    }
  }

  public async getCourseRegistrationsDoc(): Promise<
    CourseRegistrationDoc & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta
  > {
    logger.debug(`Fetching courseRegistrations for ${this.getUsername()}`);

    let ret;

    try {
      const regDoc = await this.localDB.get<CourseRegistrationDoc>(
        BaseUser.DOC_IDS.COURSE_REGISTRATIONS
      );
      return regDoc;
    } catch (e) {
      const err = e as PouchError;
      if (err.status === 404) {
        if (!this.canMaterializeDefaults()) {
          throw new Error(
            `Cannot read course registrations for ${this._username}: the local mirror is ` +
              `unavailable (hydration state '${this._hydration.state}'). Refusing to create an ` +
              `empty registration doc — that would report an existing user as unregistered, and ` +
              `then lose to their real document once sync resumes.`
          );
        }
        await this.putDefaultUnlessCreated<CourseRegistrationDoc>({
          _id: BaseUser.DOC_IDS.COURSE_REGISTRATIONS,
          courses: [],
          studyWeight: {},
        });
        ret = await this.getCourseRegistrationsDoc();
      } else {
        throw new Error(
          `Unexpected error ${JSON.stringify(e)} in getOrCreateCourseRegistrationDoc...`
        );
      }
    }

    return ret;
  }

  public async getActiveCourses() {
    const reg = await this.getCourseRegistrationsDoc();
    return reg.courses.filter((c) => {
      return c.status === undefined || c.status === 'active';
    });
  }

  /**
   * Returns a promise of the card IDs that the user has
   * a scheduled review for.
   *
   */
  public async getActiveCards() {
    return (await this.scanScheduledCards()).map((doc) => ({
      courseID: doc.courseId,
      cardID: doc.cardId,
    }));
  }

  /**
   * The user's scheduled reviews (`card_review_*`), all of them: one `allDocs`
   * scan shared by concurrent readers. A pipeline run's generators start
   * together (`CompositeGenerator`), and each used to scan the range itself
   * (`getActiveCards` from ELO and Prescribed, `getReviewstoDate` from SRS).
   * Sharing only an in-flight scan keeps reads as fresh as before; a schedule
   * or removal of a review starts a new scan for anyone reading after it.
   * Docs are shared between callers: copy before mutating.
   */
  private scanScheduledCards(): Promise<ScheduledCard[]> {
    const inFlight = this._scheduledScan;
    if (inFlight && inFlight.generation === this._scheduledGeneration) return inFlight.scan;

    const keys = getStartAndEndKeys(DocTypePrefixes[DocType.SCHEDULED_CARD]);
    const entry = {
      generation: this._scheduledGeneration,
      scan: this.remoteDB
        .allDocs<ScheduledCard>({
          startkey: keys.startkey,
          endkey: keys.endkey,
          include_docs: true,
        })
        .then((res) => res.rows.map((row) => row.doc!)),
    };
    this._scheduledScan = entry;
    const done = () => {
      if (this._scheduledScan === entry) this._scheduledScan = null;
    };
    entry.scan.then(done, done);
    return entry.scan;
  }

  public async getActivityRecords(): Promise<ActivityRecord[]> {
    try {
      const hist = await this.getHistory();

      const allRecords: ActivityRecord[] = [];
      if (!Array.isArray(hist)) {
        logger.error('getHistory did not return an array:', hist);
        return allRecords;
      }

      // Sample the first few records to understand structure
      let sampleCount = 0;

      for (let i = 0; i < hist.length; i++) {
        try {
          if (hist[i] && Array.isArray(hist[i]!.records)) {
            hist[i]!.records.forEach((record: CardRecord) => {
              try {
                // Skip this record if timeStamp is missing
                if (!record.timeStamp) {
                  return;
                }

                let timeStamp;

                // Handle different timestamp formats
                if (typeof record.timeStamp === 'object') {
                  // It's likely a Moment object
                  if (typeof record.timeStamp.toDate === 'function') {
                    // It's definitely a Moment object
                    timeStamp = record.timeStamp.toISOString();
                  } else if (record.timeStamp instanceof Date) {
                    // It's a Date object
                    timeStamp = record.timeStamp.toISOString();
                  } else {
                    // Log a sample of unknown object types, but don't flood logger
                    if (sampleCount < 3) {
                      logger.warn('Unknown timestamp object type:', record.timeStamp);
                      sampleCount++;
                    }
                    return;
                  }
                } else if (typeof record.timeStamp === 'string') {
                  // It's already a string, but make sure it's a valid date
                  const date = new Date(record.timeStamp);
                  if (isNaN(date.getTime())) {
                    return; // Invalid date string
                  }
                  timeStamp = record.timeStamp;
                } else if (typeof record.timeStamp === 'number') {
                  // Assume it's a Unix timestamp (milliseconds since epoch)
                  timeStamp = new Date(record.timeStamp).toISOString();
                } else {
                  // Unknown type, skip
                  return;
                }

                allRecords.push({
                  timeStamp,
                  courseID: record.courseID || 'unknown',
                  cardID: record.cardID || 'unknown',
                  timeSpent: record.timeSpent || 0,
                  type: 'card_view',
                });
                // eslint-disable-next-line @typescript-eslint/no-unused-vars
              } catch (err) {
                // Silently skip problematic records to avoid flooding logs
              }
            });
          }
        } catch (err) {
          logger.error('Error processing history item:', err);
        }
      }

      logger.debug(`Found ${allRecords.length} activity records`);
      return allRecords;
    } catch (err) {
      logger.error('Error in getActivityRecords:', err);
      return [];
    }
  }

  private async getReviewstoDate(targetDate: Moment, course_id?: string) {
    const reviews = await this.scanScheduledCards();

    log(
      `Fetching ${this._username}'s scheduled reviews${
        course_id ? ` for course ${course_id}` : ''
      }.`
    );
    return reviews
      .filter((doc) => {
        if (doc._id.startsWith(DocTypePrefixes[DocType.SCHEDULED_CARD])) {
          const date = moment.utc(
            doc._id.substr(DocTypePrefixes[DocType.SCHEDULED_CARD].length),
            REVIEW_TIME_FORMAT
          );
          if (targetDate.isAfter(date)) {
            if (course_id === undefined || doc.courseId === course_id) {
              return true;
            }
          }
        }
      })
      .map((doc) => ({ ...doc }));
  }

  public async getReviewsForcast(daysCount: number, course_id?: string) {
    const time = moment.utc().add(daysCount, 'days');
    return this.getReviewstoDate(time, course_id);
  }

  public async getPendingReviews(course_id?: string) {
    const now = moment.utc();
    return this.getReviewstoDate(now, course_id);
  }

  public async getScheduledReviewCount(course_id: string): Promise<number> {
    return (await this.getPendingReviews(course_id)).length;
  }

  public async getRegisteredCourses() {
    const regDoc = await this.getCourseRegistrationsDoc();
    return regDoc.courses.filter((c) => {
      return !c.status || c.status === 'active' || c.status === 'maintenance-mode';
    });
  }

  public async getCourseRegDoc(courseID: string) {
    const regDocs = await this.getCourseRegistrationsDoc();
    const ret = regDocs.courses.find((c) => c.courseID === courseID);
    if (ret) {
      return ret;
    } else {
      throw new Error(`Course registration not found for course ID: ${courseID}`);
    }
  }

  public async registerForCourse(course_id: string, previewMode: boolean = false) {
    return this.getCourseRegistrationsDoc()
      .then((doc: CourseRegistrationDoc) => {
        const status = previewMode ? 'preview' : 'active';
        logger.debug(`Registering for ${course_id} with status: ${status}`);

        const regItem: CourseRegistration = {
          status: status,
          courseID: course_id,
          user: true,
          admin: false,
          moderator: false,
          elo: {
            global: {
              score: 1000,
              count: 0,
            },
            tags: {},
            misc: {},
          },
        };

        if (
          doc.courses.filter((course) => {
            return course.courseID === regItem.courseID;
          }).length === 0
        ) {
          log(`It's a new course registration!`);
          doc.courses.push(regItem);
          doc.studyWeight[course_id] = 1;
        } else {
          doc.courses.forEach((c) => {
            log(`Found the previously registered course!`);
            if (c.courseID === course_id) {
              c.status = status;
            }
          });
        }

        return this.localDB.put<CourseRegistrationDoc>(doc);
      })
      .catch((e) => {
        log(`Registration failed because of: ${JSON.stringify(e)}`);
        throw e;
      });
  }
  public async dropCourse(course_id: string, dropStatus: CourseRegistration['status'] = 'dropped') {
    return this.getCourseRegistrationsDoc().then((doc) => {
      let index: number = -1;
      for (let i = 0; i < doc.courses.length; i++) {
        if (doc.courses[i].courseID === course_id) {
          index = i;
        }
      }

      if (index !== -1) {
        // remove from the relative-weighting of course study
        delete doc.studyWeight[course_id];
        // set drop status
        doc.courses[index].status = dropStatus;
      } else {
        throw new Error(
          `User ${this.getUsername()} is not currently registered for course ${course_id}`
        );
      }

      return this.localDB.put<CourseRegistrationDoc>(doc);
    });
  }

  public async getCourseInterface(courseId: string): Promise<UsrCrsDataInterface> {
    return new UsrCrsData(this, courseId);
  }

  public async getUserEditableCourses() {
    let courseIDs: string[] = [];

    const registeredCourses = await this.getCourseRegistrationsDoc();

    courseIDs = courseIDs.concat(
      registeredCourses.courses.map((course) => {
        return course.courseID;
      })
    );

    const cfgs = await Promise.all(
      courseIDs.map(async (id) => {
        return await getCredentialledCourseConfig(id);
      })
    );
    return cfgs;
  }

  public async getConfig(): Promise<UserConfig & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta> {
    const defaultConfig: PouchDB.Core.Document<UserConfig> = {
      _id: BaseUser.DOC_IDS.CONFIG,
      darkMode: false,
      likesConfetti: false,
      sessionTimeLimit: 5,
    };

    try {
      const cfg = await this.localDB.get<UserConfig>(BaseUser.DOC_IDS.CONFIG);
      logger.debug('Raw config from DB:', cfg);

      return cfg;
    } catch (e) {
      const err = e as PouchError;
      if (err.name && err.name === 'not_found') {
        if (!this.canMaterializeDefaults()) {
          throw new Error(
            `Cannot read config for ${this._username}: the local mirror is unavailable ` +
              `(hydration state '${this._hydration.state}'). Refusing to write a default config ` +
              `over what may be an existing one.`
          );
        }
        await this.putDefaultUnlessCreated<UserConfig>(defaultConfig);
        return this.getConfig();
      } else {
        logger.error(`Error setting user default config:`, e);
        throw new Error(`Error returning the user's configuration: ${JSON.stringify(e)}`);
      }
    }
  }

  public async setConfig(items: Partial<UserConfig>) {
    logger.debug(`Setting Config items ${JSON.stringify(items)}`);

    const c = await this.getConfig();
    const put = await this.localDB.put<UserConfig>({
      ...c,
      ...items,
    });

    if (put.ok) {
      logger.debug(`Config items set: ${JSON.stringify(items)}`);
    } else {
      logger.error(`Error setting config items: ${JSON.stringify(put)}`);
    }
  }

  /**
   *
   * This function should be called *only* by the pouchdb datalayer provider
   * auth store.
   *
   *
   * Anyone else seeking the current user should use the auth store's
   * exported `getCurrentUser` method.
   *
   */
  public static async instance(syncStrategy: SyncStrategy, username?: string): Promise<BaseUser> {
    if (username) {
      BaseUser._instance = new BaseUser(username, syncStrategy);
      await BaseUser._instance.init();
      return BaseUser._instance;
    } else if (BaseUser._instance && BaseUser._initialized) {
      // log(`USER.instance() returning user ${BaseUser._instance._username}`);
      return BaseUser._instance;
    } else if (BaseUser._instance) {
      return new Promise((resolve) => {
        (function waitForUser() {
          if (BaseUser._initialized) {
            return resolve(BaseUser._instance);
          } else {
            setTimeout(waitForUser, 50);
          }
        })();
      });
    } else {
      const guestUsername = await syncStrategy.getCurrentUsername();
      BaseUser._instance = new BaseUser(guestUsername, syncStrategy);
      await BaseUser._instance.init();
      return BaseUser._instance;
    }
  }

  private constructor(username: string, syncStrategy: SyncStrategy) {
    BaseUser._initialized = false;
    this._username = username;
    this.syncStrategy = syncStrategy;
    this.setDBandQ();
  }

  private setDBandQ() {
    this.localDB = getLocalUserDB(this._username);
    this.remoteDB = this.syncStrategy.setupRemoteDB(this._username);
    // writeDB follows local-first pattern: static mode writes to local, CouchDB writes to remote/local as appropriate
    this.writeDB = this.syncStrategy.getWriteDB
      ? this.syncStrategy.getWriteDB(this._username)
      : this.localDB;
    this.updateQueue = new UpdateQueue(this.localDB, this.writeDB);
  }

  private async init() {
    BaseUser._initialized = false;

    // Skip admin user
    if (this._username === 'admin') {
      BaseUser._initialized = true;
      return;
    }

    // Cancel replication left over from the previous identity BEFORE rebinding
    // the DB handles below. init() runs on every identity change (login,
    // logout, account creation, data reset), and each one points localDB /
    // remoteDB somewhere new — so without this, the prior sync keeps running
    // against handles nobody holds a reference to anymore.
    //
    // Logout is the case that bites: the guest branch of startSync() never
    // replaces the handle (it only ever assigns when a sync is actually
    // started), so the departing user's live sync survived indefinitely. Its
    // session cookie is gone by then, leaving it to 401-and-retry forever.
    this.syncStrategy.stopSync?.();

    this.setDBandQ();

    // Populate the local mirror BEFORE anything can read it, and before live
    // sync can push local state upward. See hydrateLocalMirror().
    //
    // Retained (not just awaited) so awaitHydration() can hand the same
    // promise to anything that asks mid-flight. Assigned synchronously with
    // respect to init()'s entry, so no caller can observe a previous
    // identity's promise here.
    this._hydrationPromise = this.hydrateLocalMirror();
    await this._hydrationPromise;

    // _hydratedSeq is set only by a hydration that just succeeded above, for
    // this identity — see hydrateLocalMirror(). Anything else leaves it
    // undefined and the live sync resumes from its own checkpoint.
    this.syncStrategy.startSync(this.localDB, this.remoteDB, this._hydratedSeq);
    this.applyDesignDocs().catch((error) => {
      log(`Error in applyDesignDocs background task: ${error}`);
      if (error && typeof error === 'object') {
        log(`Full error details in applyDesignDocs: ${JSON.stringify(error)}`);
      }
    });
    this.deduplicateReviews().catch((error) => {
      log(`Error in deduplicateReviews background task: ${error}`);
      if (error && typeof error === 'object') {
        log(`Full error details in background task: ${JSON.stringify(error)}`);
      }
    });
    BaseUser._initialized = true;
  }

  /**
   * Pull this account's documents into the local mirror, if that hasn't
   * happened on this device before.
   *
   * Runs between setDBandQ() and startSync() — after the handles exist, before
   * anything can observe an empty local DB or replicate one upward.
   *
   * Never throws: a failure is recorded as `failed` state and reported through
   * hydrationStatus(), because throwing here would abort init() and leave
   * BaseUser._initialized false forever (BaseUser.instance() polls it with no
   * ceiling). Callers decide what a failure means for them.
   */
  private async hydrateLocalMirror(): Promise<void> {
    // Clear first: init() reruns on every identity change, and a sequence from
    // the departing account would be meaningless against the incoming one's
    // database. Every path below either sets it or leaves it unset.
    this._hydratedSeq = undefined;

    // Guests and static-mode users have no remote — setupRemoteDB() hands back
    // the local database itself, so there is nothing to pull from.
    if (this.localDB.name === this.remoteDB.name || !this.syncStrategy.hydrate) {
      this._hydration = { state: 'not-required' };
      return;
    }

    if (await this.hasHydrationMarker()) {
      // A full pull already completed on this device, so local reads return
      // real data and live sync will close any gap. Blocking here would break
      // offline startup to re-fetch what we already have.
      this._hydration = { state: 'stale' };
      return;
    }

    this._hydration = { state: 'hydrating' };
    const start = Date.now();

    try {
      const { docsWritten, lastSeq } = await withStallTimeout(
        (progress) => this.syncStrategy.hydrate!(this.localDB, this.remoteDB, progress),
        { stallMs: HYDRATION_STALL_MS, maxMs: HYDRATION_MAX_MS },
        `Hydration of local mirror for ${this._username}`
      );
      this._hydratedSeq = lastSeq;
      await this.writeHydrationMarker();
      this._hydration = {
        state: 'hydrated',
        docsWritten,
        durationMs: Date.now() - start,
      };
      log(
        `Hydrated local mirror for ${this._username}: ` +
          `${docsWritten} docs in ${this._hydration.durationMs}ms`
      );
    } catch (e) {
      // Cancel the pull if it is merely slow rather than dead — otherwise it
      // races the live sync we are about to start over the same documents.
      this.syncStrategy.stopSync?.();
      this._hydration = {
        state: 'failed',
        durationMs: Date.now() - start,
        error: e instanceof Error ? e.message : String(e),
      };
      logger.error(`Failed to hydrate local mirror for ${this._username}:`, e);
    }
  }

  /**
   * Has a full pull completed on this device for the CURRENT account?
   *
   * The marker is a `_local/` document, which never replicates — so its
   * presence describes this device's mirror and cannot arrive from elsewhere.
   */
  private async hasHydrationMarker(): Promise<boolean> {
    try {
      const marker = await this.localDB.get<HydrationMarker>(HYDRATION_MARKER_ID);
      return marker.username === this._username;
    } catch {
      // Absent, or unreadable — either way, treat as never hydrated. The cost
      // of a false negative is one redundant pull.
      return false;
    }
  }

  private async writeHydrationMarker(): Promise<void> {
    try {
      let existingRev: string | undefined;
      try {
        existingRev = (await this.localDB.get<HydrationMarker>(HYDRATION_MARKER_ID))._rev;
      } catch {
        // First hydration on this device.
      }

      await this.localDB.put<HydrationMarker>({
        _id: HYDRATION_MARKER_ID,
        _rev: existingRev,
        username: this._username,
        hydratedAt: new Date().toISOString(),
      });
    } catch (e) {
      // Costs a redundant pull on next startup, not correctness.
      logger.warn(`Could not write hydration marker for ${this._username}: ${e}`);
    }
  }

  private static designDocs: DesignDoc[] = [
    {
      _id: '_design/reviewCards',
      views: {
        reviewCards: {
          map: `function (doc) {
            if (doc._id && doc._id.indexOf('card_review') === 0 && doc.courseId && doc.cardId) {
              emit(doc._id, doc.courseId + '-' + doc.cardId);
            }
          }`,
        },
      },
    },
  ];

  private async applyDesignDocs() {
    log(`Starting applyDesignDocs for user: ${this._username}`);
    log(`Remote DB name: ${this.remoteDB.name || 'unknown'}`);

    if (this._username === 'admin') {
      // Skip admin user
      log('Skipping design docs for admin user');
      return;
    }

    log(`Applying ${BaseUser.designDocs.length} design docs`);
    for (const doc of BaseUser.designDocs) {
      log(`Applying design doc: ${doc._id}`);
      try {
        // Try to get existing doc
        try {
          const existingDoc = await this.remoteDB.get(doc._id);
          // Update existing doc
          await this.remoteDB.put({
            ...doc,
            _rev: existingDoc._rev,
          });
        } catch (e: unknown) {
          // NB: PouchDB errors are plain objects ({error, reason, status, name,
          // message, ...}), not Error instances — `e instanceof Error` is false
          // for them. Check `.name` directly. The outer catch at line ~697
          // already does this correctly; mirror that style here so the
          // not_found → "create new doc" path actually fires for fresh user DBs.
          if ((e as { name?: string })?.name === 'not_found') {
            // Create new doc
            await this.remoteDB.put(doc);
          } else {
            throw e; // Re-throw unexpected errors
          }
        }
      } catch (error: unknown) {
        if ((error as any).name && (error as any).name === 'conflict') {
          logger.warn(`Design doc ${doc._id} update conflict - will retry`);
          // Wait a bit and try again
          await new Promise((resolve) => setTimeout(resolve, 1000));
          await this.applyDesignDoc(doc); // Recursive retry
        } else {
          logger.error(`Failed to apply design doc ${doc._id}:`, error);
          throw error;
        }
      }
    }
  }

  // Helper method for single doc update with retry
  private async applyDesignDoc(doc: DesignDoc, retries = 3): Promise<void> {
    try {
      const existingDoc = await this.remoteDB.get(doc._id);
      await this.remoteDB.put({
        ...doc,
        _rev: existingDoc._rev,
      });
    } catch (e: unknown) {
      // NB: PouchDB errors are plain objects, not Error instances — see
      // applyDesignDocs() above. Check `.name` directly so the conflict-retry
      // path actually fires.
      if ((e as { name?: string })?.name === 'conflict' && retries > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return this.applyDesignDoc(doc, retries - 1);
      }
      throw e;
    }
  }

  /**
   * Logs a record of the user's interaction with the card and returns the card's
   * up-to-date history.
   *
   * **Automatic Initialization:**
   * If this is the user's first interaction with the card (CardHistory doesn't exist),
   * this method automatically creates the CardHistory document with initial values
   * (lapses: 0, streak: 0, bestInterval: 0).
   *
   * **Error Handling:**
   * - Handles 404 errors by creating initial CardHistory document
   * - Re-throws all other errors from UpdateQueue
   *
   * // [ ] #db-refactor extract to a smaller scope - eg, UserStudySession
   *
   * @param record - The recent recorded interaction between user and card
   * @returns The updated state of the card's CardHistory data
   * @throws Error if document creation fails or non-404 database error occurs
   */

  public async putCardRecord<T extends CardRecord>(
    record: T
  ): Promise<CardHistory<CardRecord> & PouchDB.Core.RevisionIdMeta> {
    const cardHistoryID = getCardHistoryID(record.courseID, record.cardID);
    // stringify the current record to make it writable to couchdb
    record.timeStamp = moment.utc(record.timeStamp).toString() as unknown as Moment;

    const append = (h: CardHistory<T>): CardHistory<T> => {
      h.records.push(record);
      h.bestInterval = h.bestInterval || 0;
      // Scheduling (SpacedRepetition.newQuestionInterval) re-derives
      // lapses/streak from `records` on every call, so these persisted
      // fields are informational — kept current so the stored doc reads
      // truthfully when inspected outside a session.
      if (areQuestionRecords(h)) {
        h.lapses = getLapses(h.records);
        h.streak = getStreak(h.records);
      } else {
        h.lapses = h.lapses || 0;
        h.streak = h.streak || 0;
      }
      return h;
    };
    const appendToExisting = async () => {
      const cardHistory = await this.update<CardHistory<T>>(cardHistoryID, append);
      // Convert timestamps to moment objects
      cardHistory.records = cardHistory.records.map<T>((record) => {
        const ret: T = {
          ...(record as object),
        } as T;
        ret.timeStamp = moment.utc(record.timeStamp);
        return ret;
      });
      return cardHistory;
    };

    try {
      return await appendToExisting();
    } catch (e) {
      const reason = e as PouchError;
      if (reason.status === 404) {
        try {
          const initCardHistory: CardHistory<T> = {
            _id: cardHistoryID,
            cardID: record.cardID,
            courseID: record.courseID,
            records: [record],
            lapses: 0,
            streak: 0,
            bestInterval: 0,
          };
          const putResult = await this.writeDB.put<CardHistory<T>>(initCardHistory);
          return { ...initCardHistory, _rev: putResult.rev };
        } catch (creationError) {
          // Another record for this card created the doc first (two first
          // records in flight at once): it exists now, so append to it.
          if ((creationError as PouchError).name === 'conflict') {
            return appendToExisting();
          }
          throw new Error(
            `Failed to create CardHistory for ${cardHistoryID}. Reason: ${creationError}`
          );
        }
      } else {
        throw new Error(`putCardRecord failed because of:
  name:${reason.name}
  error: ${reason.error}
  message: ${reason.message}`);
      }
    }
  }

  private async deduplicateReviews() {
    try {
      log('Starting deduplication of scheduled reviews...');
      log(`Remote DB name: ${this.remoteDB.name || 'unknown'}`);
      log(`Write DB name: ${this.writeDB.name || 'unknown'}`);
      /**
       * Maps the qualified-id of a scheduled review card to
       * the docId of the same scheduled review.
       *
       * EG: {
       *  courseId-cardId: 'card_review_2021-06--17:12:165'
       * }
       */
      const reviewsMap: { [index: string]: string } = {};
      const duplicateDocIds: string[] = [];

      log(
        `Attempting to query remoteDB for reviewCards/reviewCards. Database: ${this.remoteDB.name || 'unknown'}`
      );
      const scheduledReviews = await this.remoteDB.query<{
        id: string;
        value: string;
      }>('reviewCards/reviewCards');

      log(`Found ${scheduledReviews.rows.length} scheduled reviews to process`);

      // First pass: identify duplicates
      scheduledReviews.rows.forEach((r) => {
        const qualifiedCardId = r.value; // courseId-cardId
        const docId = r.key; // card_review_2021-06--17:12:165

        if (reviewsMap[qualifiedCardId]) {
          // this card is scheduled more than once! mark the earlier one for deletion
          log(`Found duplicate scheduled review for card: ${qualifiedCardId}`);
          log(
            `Marking earlier review ${reviewsMap[qualifiedCardId]} for deletion, keeping ${docId}`
          );
          duplicateDocIds.push(reviewsMap[qualifiedCardId]);
          // replace with the later-dated scheduled review
          reviewsMap[qualifiedCardId] = docId;
        } else {
          // note that this card is scheduled for review
          reviewsMap[qualifiedCardId] = docId;
        }
      });

      // Second pass: remove duplicates
      if (duplicateDocIds.length > 0) {
        log(`Removing ${duplicateDocIds.length} duplicate reviews...`);
        const deletePromises = duplicateDocIds.map(async (docId) => {
          try {
            const doc = await this.remoteDB.get(docId);
            this._scheduledGeneration++;
            await this.writeDB.remove(doc);
            log(`Successfully removed duplicate review: ${docId}`);
          } catch (error) {
            log(`Failed to remove duplicate review ${docId}: ${error}`);
          }
        });

        await Promise.all(deletePromises);
        log(`Deduplication complete. Processed ${duplicateDocIds.length} duplicates`);
      } else {
        log('No duplicate reviews found');
      }
    } catch (error) {
      log(`Error during review deduplication: ${error}`);
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) {
        log(
          `Database not found (404) during review deduplication. Database: ${this.remoteDB.name || 'unknown'}`
        );
        log(
          `This might indicate the user database doesn't exist or the reviewCards view isn't available`
        );
      }
      // Log full error details for debugging
      if (error && typeof error === 'object') {
        log(`Full error details: ${JSON.stringify(error)}`);
      }
    }
  }

  /**
   * Returns a promise of the card IDs that the user has
   * encountered in the past.
   *
   * @param course_id optional specification of individual course
   */
  async getSeenCards(course_id?: string) {
    // Doc IDs follow the pattern: cardH-{courseId}-{cardId}
    // (see getCardHistoryID in core/util)
    const basePrefix = DocTypePrefixes[DocType.CARDRECORD];
    let filterPrefix = basePrefix;
    if (course_id) {
      filterPrefix += `-${course_id}-`;
    }
    const docs = await filterAllDocsByPrefix(this.localDB, filterPrefix, {
      include_docs: false,
    });
    const ret: PouchDB.Core.DocumentId[] = [];
    docs.rows.forEach((row) => {
      if (row.id.startsWith(filterPrefix)) {
        // Strip the full prefix to return bare cardId
        ret.push(row.id.substr(filterPrefix.length));
      }
    });
    return ret;
  }

  /**
   *
   * @returns A promise of the cards that the user has seen in the past.
   */
  async getHistory() {
    const cards = await filterAllDocsByPrefix<CardHistory<CardRecord>>(
      this.remoteDB,
      DocTypePrefixes[DocType.CARDRECORD],
      {
        include_docs: true,
        attachments: false,
      }
    );
    return cards.rows.map((r) => r.doc);
  }

  async updateCourseSettings(course_id: string, settings: UserCourseSetting[]) {
    void this.getCourseRegistrationsDoc().then((doc) => {
      const crs = doc.courses.find((c) => c.courseID === course_id);
      if (crs) {
        if (crs.settings === null || crs.settings === undefined) {
          crs.settings = {};
        }
        settings.forEach((setting) => {
          crs!.settings![setting.key] = setting.value;
        });
      }

      return this.localDB.put(doc);
    });
  }
  async getCourseSettings(course_id: string) {
    const regDoc = await this.getCourseRegistrationsDoc();
    const crsDoc = regDoc.courses.find((c) => c.courseID === course_id);

    if (crsDoc) {
      return crsDoc.settings;
    } else {
      throw new Error(`getCourseSettings Failed:
      User is not registered for course ${course_id}`);
    }
  }

  private async getOrCreateClassroomRegistrationsDoc(): Promise<
    ClassroomRegistrationDoc & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta
  > {
    let ret;

    try {
      ret = await this.remoteDB.get<ClassroomRegistrationDoc>(
        BaseUser.DOC_IDS.CLASSROOM_REGISTRATIONS
      );
    } catch (e) {
      const err = e as PouchError;

      if (err.status === 404) {
        // doc does not exist. Create it and then run this fcn again.
        await this.writeDB.put<ClassroomRegistrationDoc>({
          _id: BaseUser.DOC_IDS.CLASSROOM_REGISTRATIONS,
          registrations: [],
        });
        ret = await this.getOrCreateClassroomRegistrationsDoc();
      } else {
        // Properly serialize error information
        const errorDetails = {
          name: err.name,
          status: err.status,
          message: err.message,
          reason: err.reason,
          error: err.error,
        };

        logger.error(
          'Database error in getOrCreateClassroomRegistrationsDoc (private method):',
          errorDetails
        );

        throw new Error(
          `Database error accessing classroom registrations: ${err.message || err.name || 'Unknown error'} (status: ${err.status})`
        );
      }
    }

    logger.debug(`Returning classroom registrations doc: ${JSON.stringify(ret)}`);
    return ret;
  }

  /**
   * Retrieves the list of active classroom IDs where the user is registered as a student.
   *
   * @returns Promise<string[]> - Array of classroom IDs, or empty array if classroom
   *                              registration document is unavailable due to database errors
   *
   * @description This method gracefully handles database connectivity issues by returning
   *              an empty array when the classroom registrations document cannot be accessed.
   *              This ensures that users can still access other application features even
   *              when classroom functionality is temporarily unavailable.
   */
  public async getActiveClasses(): Promise<string[]> {
    try {
      return (await this.getOrCreateClassroomRegistrationsDoc()).registrations
        .filter((c) => c.registeredAs === 'student')
        .map((c) => c.classID);
    } catch (error) {
      logger.warn(
        'Failed to load classroom registrations, continuing without classroom data:',
        error
      );
      // Return empty array so user can still access other features
      return [];
    }
  }

  public async scheduleCardReview(review: {
    user: string;
    course_id: string;
    card_id: PouchDB.Core.DocumentId;
    time: Moment;
    scheduledFor: ScheduledCard['scheduledFor'];
    schedulingAgentId: ScheduledCard['schedulingAgentId'];
  }) {
    this._scheduledGeneration++;
    return scheduleCardReviewLocal(this.writeDB, review);
  }
  public async removeScheduledCardReview(reviewId: string): Promise<void> {
    this._scheduledGeneration++;
    return removeScheduledCardReviewLocal(this.writeDB, reviewId);
  }

  public async registerForClassroom(
    _classId: string,
    _registerAs: 'student' | 'teacher' | 'aide' | 'admin'
  ): Promise<PouchDB.Core.Response> {
    return registerUserForClassroom(this._username, _classId, _registerAs);
  }

  public async dropFromClassroom(classId: string): Promise<PouchDB.Core.Response> {
    return dropUserFromClassroom(this._username, classId);
  }
  public async getUserClassrooms(): Promise<ClassroomRegistrationDoc> {
    return getUserClassrooms(this._username);
  }

  public async updateUserElo(courseId: string, elo: CourseElo): Promise<PouchDB.Core.Response> {
    return updateUserElo(this._username, courseId, elo);
  }

  public async getStrategyState<T>(courseId: string, strategyKey: string): Promise<T | null> {
    const docId = buildStrategyStateId(courseId, strategyKey);
    try {
      const doc = await this.localDB.get<StrategyStateDoc<T>>(docId);
      return doc.data;
    } catch (e) {
      const err = e as PouchError;
      if (err.status === 404) {
        // `null` here means "this user has no such state" — a first-run signal
        // consumers act on. When the mirror is untrusted we cannot honestly say
        // that, so fail instead of reporting an established user as new.
        if (!this.canMaterializeDefaults()) {
          throw new Error(
            `Cannot read strategy state '${strategyKey}' for ${this._username}: the local mirror ` +
              `is unavailable (hydration state '${this._hydration.state}').`
          );
        }
        return null;
      }
      throw e;
    }
  }

  public async putStrategyState<T>(courseId: string, strategyKey: string, data: T): Promise<void> {
    const docId = buildStrategyStateId(courseId, strategyKey);
    let existingRev: string | undefined;

    try {
      const existing = await this.localDB.get<StrategyStateDoc<T>>(docId);
      existingRev = existing._rev;
    } catch (e) {
      const err = e as PouchError;
      if (err.status !== 404) {
        throw e;
      }
    }

    const doc: StrategyStateDoc<T> = {
      _id: docId,
      _rev: existingRev,
      docType: DocType.STRATEGY_STATE,
      courseId,
      strategyKey,
      data,
      updatedAt: new Date().toISOString(),
    };

    await this.localDB.put(doc);
  }

  /**
   * Open and close write the same `_id`, so the 409 path is the expected
   * route for the second write, not an error case.
   */
  public async putStudySession(doc: StudySessionDoc): Promise<void> {
    try {
      await this.localDB.put(doc);
    } catch (err: any) {
      if (err.status === 409) {
        const existing = await this.localDB.get(doc._id);
        await this.localDB.put({ ...doc, _rev: existing._rev });
      } else {
        throw err;
      }
    }
  }

  public async getStudySessions(courseId?: string): Promise<StudySessionDoc[]> {
    const prefix = courseId
      ? `${DocTypePrefixes[DocType.STUDY_SESSION]}::${courseId}::`
      : `${DocTypePrefixes[DocType.STUDY_SESSION]}::`;
    const keys = getStartAndEndKeys(prefix);

    const res = await this.localDB.allDocs<StudySessionDoc>({
      startkey: keys.startkey,
      endkey: keys.endkey,
      include_docs: true,
    });

    return res.rows
      .map((r) => r.doc)
      .filter((d): d is StudySessionDoc & PouchDB.Core.RevisionIdMeta => !!d)
      .sort((a, b) => b.startTime.localeCompare(a.startTime));
  }

  public async putUserOutcome(record: UserOutcomeRecord): Promise<void> {
    try {
      await this.localDB.put(record);
    } catch (err: any) {
      if (err.status === 409) {
        // Overwrite if exists
        const existing = await this.localDB.get(record._id);
        (record as any)._rev = existing._rev;
        await this.localDB.put(record);
      } else {
        throw err;
      }
    }
  }

  public async deleteStrategyState(courseId: string, strategyKey: string): Promise<void> {
    const docId = buildStrategyStateId(courseId, strategyKey);
    try {
      const doc = await this.localDB.get(docId);
      await this.localDB.remove(doc);
    } catch (e) {
      const err = e as PouchError;
      if (err.status === 404) {
        return;
      }
      throw e;
    }
  }
}

export function accomodateGuest(): {
  username: string;
  firstVisit: boolean;
} {
  logger.log('[funnel] accomodateGuest() called');

  // Check if localStorage is available (browser environment)
  if (typeof localStorage === 'undefined') {
    logger.log(
      '[funnel] localStorage not available (Node.js environment), returning default guest'
    );
    return {
      username: GuestUsername + 'nodejs-test',
      firstVisit: true,
    };
  }

  const dbUUID = 'sk-guest-uuid';
  let firstVisit: boolean;

  const existingUUID = localStorage.getItem(dbUUID);
  logger.log('[funnel] Checking localStorage for key:', dbUUID);
  logger.log('[funnel] Existing UUID value:', existingUUID);
  logger.log('[funnel] existingUUID !== null:', existingUUID !== null);

  if (existingUUID !== null) {
    firstVisit = false;
    logger.log(`[funnel] Returning guest ${existingUUID} "logging in".`);
  } else {
    firstVisit = true;
    logger.log('[funnel] No existing UUID, generating new one...');
    const uuid = generateUUID();
    logger.log('[funnel] Generated UUID:', uuid);
    logger.log('[funnel] UUID length:', uuid.length);

    try {
      localStorage.setItem(dbUUID, uuid);
      logger.log('[funnel] Successfully stored UUID in localStorage');
      const verification = localStorage.getItem(dbUUID);
      logger.log('[funnel] Verification read from localStorage:', verification);
    } catch (e) {
      logger.error('[funnel] ERROR storing UUID:', e);
    }

    logger.log(`[funnel] Accommodating a new guest with account: ${uuid}`);
  }

  const finalUUID = localStorage.getItem(dbUUID);
  const finalUsername = GuestUsername + finalUUID;
  logger.log('[funnel] Final UUID from localStorage:', finalUUID);
  logger.log('[funnel] GuestUsername constant:', GuestUsername);
  logger.log('[funnel] Final username to return:', finalUsername);

  return {
    username: finalUsername,
    firstVisit: firstVisit,
  };

  // Use cryptographically secure UUID generation
  function generateUUID() {
    logger.log('[funnel] Inside generateUUID()');

    // Use crypto.randomUUID() if available (Node 14.17+ / modern browsers)
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      const uuid = crypto.randomUUID();
      logger.log('[funnel] Generated UUID using crypto.randomUUID():', uuid);
      return uuid;
    }

    // Fallback for older environments: use crypto.getRandomValues()
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);

      // Set version (4) and variant bits according to RFC 4122
      bytes[6] = (bytes[6] & 0x0f) | 0x40; // Version 4
      bytes[8] = (bytes[8] & 0x3f) | 0x80; // Variant 10

      const uuid = [
        Array.from(bytes.slice(0, 4))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join(''),
        Array.from(bytes.slice(4, 6))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join(''),
        Array.from(bytes.slice(6, 8))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join(''),
        Array.from(bytes.slice(8, 10))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join(''),
        Array.from(bytes.slice(10, 16))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join(''),
      ].join('-');

      logger.log('[funnel] Generated UUID using crypto.getRandomValues():', uuid);
      return uuid;
    }

    // Last resort fallback (should never happen in modern environments)
    logger.warn('[funnel] crypto API not available, using timestamp-based UUID (NOT SECURE)');
    let d = new Date().getTime();
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      d += performance.now();
    }
    const uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (d + Math.random() * 16) % 16 | 0;
      d = Math.floor(d / 16);
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
    logger.log('[funnel] Generated UUID (fallback):', uuid);
    return uuid;
  }
}

const userCoursesDoc = 'CourseRegistrations';
const userClassroomsDoc = 'ClassroomRegistrations';

async function getOrCreateClassroomRegistrationsDoc(
  user: string
): Promise<ClassroomRegistrationDoc & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta> {
  let ret;

  try {
    ret = await getLocalUserDB(user).get<ClassroomRegistrationDoc>(userClassroomsDoc);
  } catch (e) {
    const err = e as PouchError;

    if (err.status === 404) {
      // doc does not exist. Create it and then run this fcn again.
      await getLocalUserDB(user).put<ClassroomRegistrationDoc>({
        _id: userClassroomsDoc,
        registrations: [],
      });
      ret = await getOrCreateClassroomRegistrationsDoc(user);
    } else {
      // Properly serialize error information
      const errorDetails = {
        name: err.name,
        status: err.status,
        message: err.message,
        reason: err.reason,
        error: err.error,
      };

      logger.error(
        'Database error in getOrCreateClassroomRegistrationsDoc (standalone function):',
        errorDetails
      );

      throw new Error(
        `Database error accessing classroom registrations: ${err.message || err.name || 'Unknown error'} (status: ${err.status})`
      );
    }
  }

  return ret;
}

async function getOrCreateCourseRegistrationsDoc(
  user: string
): Promise<CourseRegistrationDoc & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta> {
  let ret;

  try {
    ret = await getLocalUserDB(user).get<CourseRegistrationDoc>(userCoursesDoc);
  } catch (e) {
    const err = e as PouchError;
    if (err.status === 404) {
      // doc does not exist. Create it and then run this fcn again.
      await getLocalUserDB(user).put<CourseRegistrationDoc>({
        _id: userCoursesDoc,
        courses: [],
        studyWeight: {},
      });
      ret = await getOrCreateCourseRegistrationsDoc(user);
    } else {
      throw new Error(
        `Unexpected error ${JSON.stringify(e)} in getOrCreateCourseRegistrationDoc...`
      );
    }
  }

  return ret;
}

export async function updateUserElo(user: string, course_id: string, elo: CourseElo) {
  const regDoc = await getOrCreateCourseRegistrationsDoc(user);
  const course = regDoc.courses.find((c) => c.courseID === course_id)!;
  course.elo = elo;
  return getLocalUserDB(user).put(regDoc);
}

export async function registerUserForClassroom(
  user: string,
  classID: string,
  registerAs: 'student' | 'teacher' | 'aide' | 'admin'
) {
  log(`Registering user: ${user} in course: ${classID}`);
  return getOrCreateClassroomRegistrationsDoc(user).then((doc) => {
    const regItem = {
      classID: classID,
      registeredAs: registerAs,
    };

    if (
      doc.registrations.filter((reg) => {
        return reg.classID === regItem.classID && reg.registeredAs === regItem.registeredAs;
      }).length === 0
    ) {
      doc.registrations.push(regItem);
    } else {
      log(`User ${user} is already registered for class ${classID}`);
    }

    return getLocalUserDB(user).put(doc);
  });
}

export async function dropUserFromClassroom(user: string, classID: string) {
  return getOrCreateClassroomRegistrationsDoc(user).then((doc) => {
    let index: number = -1;

    for (let i = 0; i < doc.registrations.length; i++) {
      if (doc.registrations[i].classID === classID) {
        index = i;
      }
    }

    if (index !== -1) {
      doc.registrations.splice(index, 1);
    }
    return getLocalUserDB(user).put(doc);
  });
}

export async function getUserClassrooms(user: string) {
  return getOrCreateClassroomRegistrationsDoc(user);
}
