import { describe, it, expect, vi, afterEach } from 'vitest';
import { SessionController } from '../../src/study/SessionController';
import type { StudySessionDoc } from '../../src/core/types/studySession';

/**
 * The session record's close write: status + tally must be stored without
 * waiting on the host's end-state snapshot, so unloading the page while the
 * end screen is up can't leave a finished session `open`.
 */

function makeController(opts: { snapshot: (phase: 'start' | 'end') => Promise<Record<string, unknown>> }) {
  const puts: StudySessionDoc[] = [];
  const userDB = {
    getUsername: () => 'learner',
    putStudySession: vi.fn(async (doc: StudySessionDoc) => {
      puts.push(structuredClone(doc));
    }),
  };
  const dataLayer = {
    getUserDB: () => userDB,
    getCourseDB: () => ({}),
  };

  const ctrl = new SessionController(
    [],
    300,
    dataLayer as never,
    () => ({}) as never,
    undefined,
    { courseId: 'course', stateSnapshotProvider: opts.snapshot }
  );

  // As prepareSession() leaves it: the open record written.
  const c = ctrl as unknown as {
    _sessionDoc: StudySessionDoc;
    _openDocPromise: Promise<void>;
  };
  c._sessionDoc = {
    _id: 'SESSION::course::learner::s1',
    docType: 'STUDY_SESSION' as never,
    sessionId: 's1',
    courseId: 'course',
    userId: 'learner',
    startTime: new Date().toISOString(),
    status: 'open',
    plannedSeconds: 300,
    config: { defaultBatchLimit: 20, sourceCount: 0 },
    initialQueues: { supplyQ: 0, failedQ: 0 },
  };
  c._openDocPromise = Promise.resolve();

  return { ctrl, puts };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  vi.useRealTimers();
});

describe('SessionController close write', () => {
  it('stores status and tally before the end-state snapshot resolves', async () => {
    let releaseSnapshot!: (s: Record<string, unknown>) => void;
    const { ctrl, puts } = makeController({
      snapshot: () => new Promise((r) => (releaseSnapshot = r)),
    });

    const ended = ctrl.endSession();
    await ctrl.whenSessionRecordClosed();

    expect(puts).toHaveLength(1);
    expect(puts[0].status).toBe('closed');
    expect(puts[0].endTime).toBeTypeOf('string');
    expect(puts[0].tally).toMatchObject({ cardsPresented: 0, responses: 0 });
    expect(puts[0].stateAtEnd).toBeUndefined();

    releaseSnapshot({ elo: 1000 });
    await ended;

    expect(puts).toHaveLength(2);
    expect(puts[1].status).toBe('closed');
    expect(puts[1].stateAtEnd).toEqual({ elo: 1000 });
  });

  it('keeps the first write if the snapshot times out', async () => {
    vi.useFakeTimers();
    const { ctrl, puts } = makeController({ snapshot: () => new Promise(() => {}) });

    const ended = ctrl.endSession();
    await vi.advanceTimersByTimeAsync(3500);
    await ended;

    expect(puts).toHaveLength(1);
    expect(puts[0].status).toBe('closed');
  });

  it('returns the in-flight close to later calls; a late abandon is a no-op', async () => {
    let releaseSnapshot!: (s: Record<string, unknown>) => void;
    const { ctrl, puts } = makeController({
      snapshot: () => new Promise((r) => (releaseSnapshot = r)),
    });

    const first = ctrl.endSession('closed');
    const second = ctrl.endSession('abandoned');
    expect(second).toBe(first);

    let secondDone = false;
    void second.then(() => (secondDone = true));
    await flush();
    expect(secondDone).toBe(false); // still waiting on the snapshot write

    releaseSnapshot({});
    await second;
    expect(puts.every((p) => p.status === 'closed')).toBe(true);
  });
});
