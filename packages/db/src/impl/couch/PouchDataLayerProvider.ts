// db/src/impl/couch/PouchDataLayerProvider.ts

import {
  AdminDBInterface,
  ClassroomDBInterface,
  CoursesDBInterface,
  CourseDBInterface,
  DataLayerProvider,
  UserDBInterface,
} from '../../core/interfaces';
import { logger } from '../../util/logger';
import { initializeDataDirectory } from '../../util/dataDirectory';

import { AdminDB } from './adminDB';
import { StudentClassroomDB, TeacherClassroomDB } from './classroomDB';
import { CourseDB, CoursesDB } from './courseDB';
import { CourseSyncService, type CourseSyncStatus } from './CourseSyncService';

import { BaseUser } from '../common';
import { CouchDBSyncStrategy } from './CouchDBSyncStrategy';

export class CouchDataLayerProvider implements DataLayerProvider {
  private initialized: boolean = false;
  private userDB!: UserDBInterface;
  private currentUsername: string = '';

  // the scoped list of courseIDs for a UI focused on a specific course
  // or group of courses
  private _courseIDs: string[] = [];

  /**
   * One CourseDB per course, so its caches (navigator, ELO pool, tags) last
   * across sessions and card hydration. Rebuilt when the local replica it reads
   * from changes (becomes ready, or is replaced); a session keeps the instance
   * it started with.
   */
  private _courseDBs = new Map<string, { db: CourseDB; localDB: PouchDB.Database | null }>();

  constructor(coursIDs?: string[]) {
    if (coursIDs) {
      this._courseIDs = coursIDs;
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Check if we are in a Node.js environment
    const isNodeEnvironment =
      typeof process !== 'undefined' && process.versions != null && process.versions.node != null;

    if (isNodeEnvironment) {
      logger.info(
        'CouchDataLayerProvider: Running in Node.js environment, creating guest UserDB for testing.'
      );
      await initializeDataDirectory();
      // In Node.js (testing) environment, create a guest user instance
      const syncStrategy = new CouchDBSyncStrategy();
      this.userDB = await BaseUser.instance(syncStrategy);
    } else {
      // Assume browser-like environment, proceed with user session logic
      // Let CouchDBSyncStrategy.getCurrentUsername() handle both logged-in and guest users
      const syncStrategy = new CouchDBSyncStrategy();
      this.userDB = await BaseUser.instance(syncStrategy);
      this.currentUsername = this.userDB.getUsername();
      logger.debug(`Current username: ${this.currentUsername}`);
    }

    this.initialized = true;
  }

  async teardown(): Promise<void> {
    // Close connections, etc.
    this.initialized = false;
  }

  getUserDB(): UserDBInterface {
    return this.userDB;
  }

  getCourseDB(courseId: string): CourseDBInterface {
    // If the CourseSyncService has a ready local replica for this course,
    // pass it to CourseDB so reads (pipeline, card hydration) run locally.
    // Writes always go to the remote DB (handled inside CourseDB).
    const localDB = CourseSyncService.getInstance().getLocalDB(courseId);
    const cached = this._courseDBs.get(courseId);
    if (cached && cached.localDB === localDB) return cached.db;

    const db = new CourseDB(courseId, async () => this.getUserDB(), localDB ?? undefined);
    this._courseDBs.set(courseId, { db, localDB });
    return db;
  }

  /**
   * Trigger local sync for a course. Call during app initialization or
   * pre-session loading for courses that opt in via CourseConfig.localSync.
   *
   * Safe to call multiple times — concurrent calls coalesce. Returns when
   * sync is complete (or immediately if already synced / disabled).
   *
   * @param courseId - The course to sync locally
   * @param forceEnabled - Skip CourseConfig check and sync regardless.
   *   Use when the caller already knows local sync is desired.
   */
  async ensureCourseSynced(courseId: string, forceEnabled?: boolean): Promise<void> {
    return CourseSyncService.getInstance().ensureSynced(courseId, forceEnabled);
  }

  getCourseSyncStatus(courseId: string): CourseSyncStatus {
    return CourseSyncService.getInstance().getStatus(courseId);
  }

  getCoursesDB(): CoursesDBInterface {
    return new CoursesDB(this._courseIDs);
  }

  async getClassroomDB(
    classId: string,
    type: 'student' | 'teacher'
  ): Promise<ClassroomDBInterface> {
    if (type === 'student') {
      return await StudentClassroomDB.factory(classId, this.getUserDB());
    } else {
      return await TeacherClassroomDB.factory(classId);
    }
  }

  getAdminDB(): AdminDBInterface {
    return new AdminDB();
  }

  isReadOnly(): boolean {
    return false;
  }
}
