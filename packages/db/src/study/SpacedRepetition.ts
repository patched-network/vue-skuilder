import { CardHistory, CardRecord, QuestionRecord } from '@db/core/types/types-legacy';
import { areQuestionRecords } from '@db/core/util';
import { Update } from '@db/impl/couch/updateQueue';
import moment from 'moment';
import { isTaggedPerformance } from '@vue-skuilder/common';
import { logger } from '../util/logger';

type Moment = moment.Moment;
const duration = moment.duration;

/**
 * Longest interval (seconds) after a correct answer flagged `fluent: false`.
 * Matches the 20h floor in `lastSuccessfulInterval`: due again next day.
 */
const SLOW_CORRECT_MAX_INTERVAL = 20 * 60 * 60;

/**
 * Interval (seconds) after a correct same-session re-show (`reshow`): the
 * learner saw the answer minutes earlier, so the success is not evidence of
 * retention. Due again next day, with no growth.
 */
export const RESHOW_RELEARN_INTERVAL = 20 * 60 * 60;

// ============================================================================
// LEECHES
// ============================================================================
//
// A leech is a card the learner keeps failing. Left alone, a failed card stays
// due and comes back every session to be failed again (fail, re-show, relearn
// in 20h, fail): drill on the one item they can't yet do. Instead a leech is
// rested on each real failure, for LEECH_REST_BASE_DAYS · 1.5ⁿ days, n being
// the times it has already been rested (`CardHistory.leechRests`). It returns
// due as a probe: a hit schedules normally, a miss rests it again, longer.
//
// A card missed on its re-show too takes the same rest, leech or not
// (SrsService.scheduleFailedOut).
//
// Real views only: a first attempt (`priorAttemps === 0`) that isn't a
// same-session re-show. Retries and re-shows say nothing new.
//
// ============================================================================

/** Real views considered by the leech test, most recent first. */
export const LEECH_WINDOW = 5;
/** Misses among the last {@link LEECH_WINDOW} real views that make a leech. */
export const LEECH_MIN_MISSES = 3;
/** First rest, in days. */
export const LEECH_REST_BASE_DAYS = 3;
/** Growth per prior rest. */
export const LEECH_REST_GROWTH = 1.5;
/** Longest rest, in days. */
export const LEECH_REST_MAX_DAYS = 60;

/**
 * Whether the card is a leech: at least {@link LEECH_MIN_MISSES} misses in its
 * last {@link LEECH_WINDOW} real views (records in time order, current last).
 */
export function isLeech(records: QuestionRecord[]): boolean {
  const real = records.filter((r) => r.priorAttemps === 0 && !r.reshow);
  const recent = real.slice(-LEECH_WINDOW);
  return recent.filter((r) => !r.isCorrect).length >= LEECH_MIN_MISSES;
}

/** Rest in seconds for a leech already rested `priorRests` times. */
export function leechRestInterval(priorRests: number): number {
  const days = Math.min(
    LEECH_REST_MAX_DAYS,
    LEECH_REST_BASE_DAYS * Math.pow(LEECH_REST_GROWTH, Math.max(0, priorRests))
  );
  return days * 24 * 60 * 60;
}

export interface DocumentUpdater {
  update<T extends PouchDB.Core.Document<object>>(id: string, update: Update<T>): Promise<T>;
}

/**
 * Returns the minimum number of seconds that should pass before a
 * card is redisplayed for review / practice.
 *
 * @param cardHistory The user's history working with the given card
 */
export function newInterval(user: DocumentUpdater, cardHistory: CardHistory<CardRecord>): number {
  if (areQuestionRecords(cardHistory)) {
    return newQuestionInterval(user, cardHistory);
  } else {
    return 100000; // random - replace
  }
}

function newQuestionInterval(user: DocumentUpdater, cardHistory: CardHistory<QuestionRecord>) {
  const records = cardHistory.records;
  const currentAttempt = records[records.length - 1];
  const lastInterval: number = lastSuccessfulInterval(records);

  if (lastInterval > cardHistory.bestInterval) {
    cardHistory.bestInterval = lastInterval;
    // update bestInterval on cardHistory in db
    user.update<CardHistory<QuestionRecord>>(cardHistory._id, {
      bestInterval: lastInterval,
    }).catch((e) => {
      logger.warn(`[SpacedRepetition] Failed to update bestInterval for ${cardHistory._id}: ${e?.message ?? e}`);
    });
  }

  if (currentAttempt.isCorrect) {
    const rawPerf = currentAttempt.performance;
    const numericPerf = isTaggedPerformance(rawPerf) ? rawPerf._global : rawPerf;
    const skill = Math.min(1.0, Math.max(0.0, numericPerf));
    logger.debug(`Demontrated skill: \t${skill}`);
    const interval: number = lastInterval * (0.75 + skill);
    cardHistory.lapses = getLapses(cardHistory.records);
    cardHistory.streak = getStreak(cardHistory.records);

    let ret = interval;
    if (
      cardHistory.lapses &&
      cardHistory.streak &&
      cardHistory.bestInterval &&
      (cardHistory.lapses >= 0 || cardHistory.streak >= 0)
    ) {
      // weighted average of best-ever performance vs current performance, based
      // on how often the card has been failed, and the current streak of success
      ret =
        (cardHistory.lapses * interval + cardHistory.streak * cardHistory.bestInterval) /
        (cardHistory.lapses + cardHistory.streak);
      logger.debug(`Weighted average interval calculation:
\t(${cardHistory.lapses} * ${interval} + ${cardHistory.streak} * ${cardHistory.bestInterval}) / (${cardHistory.lapses} + ${cardHistory.streak}) = ${ret}`);
    }

    if (currentAttempt.fluent === false) {
      // Correct but too slow: keep it coming back until it's fast on a first presentation.
      logger.debug(
        `Correct but not fluent: capping interval ${ret}s at ${SLOW_CORRECT_MAX_INTERVAL}s`
      );
      return Math.min(ret, SLOW_CORRECT_MAX_INTERVAL);
    }
    return ret;
  } else {
    return 0;
  }
}

/**
 * Returns the amount of time, in seconds, of the most recent successful
 * interval for this card. An interval is successful if the user answers
 * a question correctly on the first attempt, and not flagged as too slow.
 * Same-session re-shows (`reshow`) don't count: the answer was just shown.
 *
 * @param cardHistory The record of user attempts with the question
 */
function lastSuccessfulInterval(cardHistory: QuestionRecord[]): number {
  for (let i = cardHistory.length - 1; i >= 1; i--) {
    if (
      cardHistory[i].priorAttemps === 0 &&
      !cardHistory[i].reshow &&
      cardHistory[i].isCorrect &&
      cardHistory[i].fluent !== false
    ) {
      const lastInterval = secondsBetween(cardHistory[i - 1].timeStamp, cardHistory[i].timeStamp);
      const ret = Math.max(lastInterval, 20 * 60 * 60);
      logger.debug(`Last interval w/ this card was: ${lastInterval}s, returning ${ret}s`);
      return ret;
    }
  }

  return getInitialInterval(cardHistory); // used as a magic number here - indicates no prior intervals
}

/**
 * Number of trailing consecutive correct records (retries within a single
 * presentation count as separate records). Exported so the persisted
 * `CardHistory.streak` can be kept in step with this derivation.
 */
export function getStreak(records: QuestionRecord[]): number {
  let streak = 0;
  let index = records.length - 1;

  while (index >= 0 && records[index].isCorrect) {
    index--;
    streak++;
  }

  return streak;
}
/**
 * Total number of incorrect records on the card. Exported so the persisted
 * `CardHistory.lapses` can be kept in step with this derivation.
 */
export function getLapses(records: QuestionRecord[]): number {
  return records.filter((r) => r.isCorrect === false).length;
}

function getInitialInterval(cardHistory: QuestionRecord[]): number {
  logger.warn(`history of length: ${cardHistory.length} ignored!`);

  // todo make this a data-driven service, relying on:
  //  - global experience w/ the card (ie, what interval
  //      seems to be working well across the population)
  //  - the individual user (how do they respond in general
  //      when compared to the population)
  return 60 * 60 * 24 * 3; // 3 days
}

/**
 * Returns the time in seconds between two Moment objects
 * @param start The first time
 * @param end The second time
 */
function secondsBetween(start: Moment, end: Moment): number {
  // assertion guard against mis-typed json from database
  start = moment(start);
  end = moment(end);
  const ret = duration(end.diff(start)).asSeconds();
  // console.log(`From start: ${start} to finish: ${end} is ${ret} seconds`);
  return ret;
}
