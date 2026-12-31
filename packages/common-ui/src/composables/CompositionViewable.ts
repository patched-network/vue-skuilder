// src/base-course/CompositionViewable.ts

import moment from 'moment';
import { customRef, ref, Ref } from 'vue';
import { CardRecord, QuestionRecord } from '@vue-skuilder/db';
import { HotKey } from '../utils/SkldrMouseTrap';
import { awayMsSince, isAway } from '../utils/attention';
import { Question } from './Displayable';
import { ViewData, Answer } from '@vue-skuilder/common';

// Core interfaces to ensure type safety
export interface ViewableUtils {
  startTime: Ref<moment.Moment>;
  hotKeys: Ref<HotKey[]>;
  /** ms on the card so far, leaving out time the learner was in another window or paused */
  timeSpent: Readonly<Ref<number>>;
  logger: ViewableLogger;
  getURL: (item: string, dataShapeIndex?: number) => string;
  emitResponse: (record: CardRecord) => void;
}

export interface ViewableLogger {
  log: (message?: unknown, ...params: unknown[]) => void;
  error: (message?: unknown, ...params: unknown[]) => void;
  warn: (message?: unknown, ...params: unknown[]) => void;
}

/**
 * Options that can be passed to `submitAnswer` to control framework behaviour.
 */
export interface SubmitAnswerOpts {
  /**
   * When true, the framework logs the card record and updates ELO/SRS but
   * does **not** advance to the next card. The view is expected to emit
   * `ready-to-advance` later to trigger navigation.
   */
  deferAdvance?: boolean;
}

export interface QuestionViewUtils<Q extends Question> {
  priorSessionViews: Ref<number>;
  priorAttempts: Ref<number>;
  priorAnswers: Ref<[Answer, string][]>;
  maxAttemptsPerView: Ref<number>;
  maxSessionViews: Ref<number>;
  question: Ref<Q | undefined>;
  submitAnswer: (answer: Answer, submittingClass?: string, opts?: SubmitAnswerOpts) => QuestionRecord;
}

// Base composable for viewable functionality
export function useViewable(
  props: { data: ViewData[] },
  emit: (event: 'emitResponse', ...args: unknown[]) => void,
  componentName: string
): ViewableUtils {
  const startTime = ref(moment.utc());
  isAway(); // time away is only known from the first time it's asked about
  const hotKeys = ref<HotKey[]>([]);

  const logger: ViewableLogger = {
    log: (message?: unknown, ...params: unknown[]) =>
      console.log(`[${componentName}]: `, message, ...params),
    error: (message?: unknown, ...params: unknown[]) =>
      console.error(`[${componentName}]: `, message, ...params),
    warn: (message?: unknown, ...params: unknown[]) =>
      console.warn(`[${componentName}]: `, message, ...params),
  };

  // Recomputed on every read. A computed caches its first read (moment.utc() isn't reactive),
  // so retries were recorded with the first attempt's time.
  const timeSpent = customRef<number>(() => ({
    get: () => {
      const start = startTime.value.valueOf();
      return Math.max(0, Date.now() - start - awayMsSince(start));
    },
    set: () => {},
  }));

  const getURL = (item: string, dataShapeIndex = 0): string => {
    try {
      if (props.data[dataShapeIndex]?.[item]) {
        return URL.createObjectURL(props.data[dataShapeIndex][item] as Blob);
      }
    } catch (error) {
      logger.error('Error creating URL for item:', item, error);
    }
    return '';
  };

  const emitResponse = (record: CardRecord) => {
    emit('emitResponse', record);
  };

  return {
    startTime,
    hotKeys,
    timeSpent,
    logger,
    getURL,
    emitResponse,
  };
}

// Question view composable
export function useQuestionView<Q extends Question>(
  viewableUtils: ViewableUtils
  // modifyDifficulty?: number
): QuestionViewUtils<Q> {
  const priorSessionViews = ref(0);
  const priorAttempts = ref(0);
  const priorAnswers = ref<[Answer, string][]>([]);
  const maxAttemptsPerView = ref(3);
  const maxSessionViews = ref(2);
  const question = ref<Q>();

  const submitAnswer = (answer: Answer, submittingClass?: string, opts?: SubmitAnswerOpts): QuestionRecord => {
    viewableUtils.logger.log('submitAnswer called...');

    if (!question.value) {
      throw new Error('Question not initialized');
    }

    priorAnswers.value.push([answer, submittingClass ?? '']);

    const timeSpent = viewableUtils.timeSpent.value;
    const evaluation = question.value.evaluate(answer, timeSpent);

    viewableUtils.logger.log(`evaluation of answer ${answer}:`, evaluation);

    const record: QuestionRecord = {
      ...evaluation,
      priorAttemps: priorAttempts.value,
      courseID: '',
      cardID: '',
      timeSpent,
      timeStamp: viewableUtils.startTime.value,
      userAnswer: answer,
    };

    // Merge deferAdvance from opts if provided (takes precedence over evaluate())
    if (opts?.deferAdvance !== undefined) {
      record.deferAdvance = opts.deferAdvance;
    }

    if (!evaluation.isCorrect) {
      priorAttempts.value++;
    }

    viewableUtils.emitResponse(record);
    return record;
  };

  return {
    priorSessionViews,
    priorAttempts,
    priorAnswers,
    maxAttemptsPerView,
    maxSessionViews,
    question,
    submitAnswer,
  };
}

// Helper functions
export function isQuestionView(component: unknown): component is QuestionViewUtils<Question> {
  return (
    typeof component === 'object' &&
    component !== null &&
    'submitAnswer' in component &&
    'priorAttempts' in component
  );
}

// Example usage in a child component:
/*
import { defineComponent, PropType } from 'vue';
import { useViewable, useQuestionView } from './CompositionViewable';
import { MyCustomQuestion } from './types';

export default defineComponent({
  name: 'MyCustomQuestionView',
  props: {
    data: {
      type: Array as PropType<ViewData[]>,
      required: true,
    },
    modifyDifficulty: Number,
  },
  setup(props, { emit }) {
    const viewableUtils = useViewable(props, emit, 'MyCustomQuestionView');
    const questionUtils = useQuestionView<MyCustomQuestion>(viewableUtils, props.modifyDifficulty);

    // Initialize question
    questionUtils.question.value = new MyCustomQuestion(props.data);

    // Add custom logic here
    const customMethod = () => {
      viewableUtils.logger.log('Custom method called');
      // ...
    };

    return {
      ...viewableUtils,
      ...questionUtils,
      customMethod,
    };
  },
  template: `
    <div data-viewable="MyCustomQuestionView">
      <!-- Your template here -->
    </div>
  `
});
*/
