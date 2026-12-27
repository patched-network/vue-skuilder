// packages/db/src/impl/common/index.ts

export type { SyncStrategy } from './SyncStrategy';
export { BaseSyncStrategy } from './SyncStrategy';
export type {
  AccountCreationResult,
  AdoptSessionResult,
  AuthenticationResult,
  LoginFailureReason,
  UserSession,
  SyncConfig,
  SyncStatus,
} from './types';
export { BaseUser, accomodateGuest } from './BaseUserDB';
export {
  REVIEW_TIME_FORMAT,
  hexEncode,
  filterAllDocsByPrefix,
  getStartAndEndKeys,
} from './userDBKeys';
export {
  updateGuestAccountExpirationDate,
  getLocalUserDB,
  scheduleCardReviewLocal,
  removeScheduledCardReviewLocal,
} from './userDBHelpers';
