<template>
  <div v-if="sessionPrepared" class="StudySession">
    <v-row v-if="!frameless" align="center">
      <!-- <h1 class="text-h3" v-if="courseNames[courseID]">{{ courseNames[courseID] }}:</h1> -->
      <v-spacer></v-spacer>
      <v-progress-circular v-if="loading" color="primary" indeterminate size="32" width="4" />
    </v-row>

    <!-- Debug Panel (only visible if window.debugMode is true) -->
    <session-controller-debug v-if="debugMode" :session-controller="sessionController" />

    <br v-if="!frameless" />

    <div v-if="sessionFinished" class="session-finished-area">
      <slot name="session-finished" :session-record="sessionRecord" :report="sessionController?.report">
        <div class="text-h4">
          <p>Study session finished! Great job!</p>
          <p v-if="sessionController">{{ sessionController.report }}</p>
          <!-- <p>
            Start <a @click="$emit('session-finished')">another study session</a>, or try
            <router-link :to="`/edit/${courseID}`">adding some new content</router-link> to challenge yourself and others!
          </p> -->
          <heat-map :activity-records-getter="() => user.getActivityRecords()" />
        </div>
      </slot>
    </div>

    <div v-else ref="shadowWrapper" class="card-transition-container" :inert="studyPaused || undefined">
      <transition :name="transitionName" :mode="resolvedTransitionMode">
        <card-viewer
          v-if="view"
          ref="cardViewer"
          :key="cardID"
          :class="loading ? 'muted' : ''"
          :view="view"
          :data="data"
          :card_id="cardID"
          :course_id="courseID"
          :session-order="cardCount"
          :user_elo="user_elo(courseID)"
          :card_elo="card_elo"
          :frameless="frameless"
          @emit-response="processResponse($event)"
          @request-replan="handleReplanRequest"
          @ready-to-advance="handleReadyToAdvance"
        />
      </transition>
    </div>

    <template v-if="!frameless">
      <br />
      <div v-if="sessionController">
        <span v-for="i in sessionController.failedCount" :key="i" class="text-h5">•</span>
      </div>
    </template>

    <!--
      todo: reinstate tag editing at session-time ?

    <div v-if="!sessionFinished && editTags">
      <p>Add tags to this card:</p>
      <sk-tags-input :course-i-d="courseID" :card-i-d="cardID" />
    </div> -->

    <study-pause-scrim v-if="!hideFooter && !sessionFinished" class="pause-scrim" />
    <v-row v-if="!hideFooter" align="center" class="footer-controls pa-5">
      <v-col cols="auto" class="d-flex flex-grow-0 mr-auto">
        <StudySessionTimer
          :time-remaining="timeRemaining"
          :session-time-limit="sessionTimeLimit"
          @add-time="incrementSessionClock"
        />
      </v-col>

      <v-spacer></v-spacer>

      <v-col cols="auto" class="footer-right">
        <SkMouseTrap />
      </v-col>
    </v-row>
  </div>
</template>

<script lang="ts">
import { defineComponent, markRaw, PropType } from 'vue';
import { ViewComponent } from '../composables';
import { isQuestionView } from '../composables/CompositionViewable';
import { isAway, setStudyPaused, studyPaused } from '../utils/attention';
import HeatMap from './HeatMap.vue';
import SkMouseTrap from './SkMouseTrap.vue';
import { alertUser } from './SnackbarService';
import StudyPauseScrim from './StudyPauseScrim.vue';
import StudySessionTimer from './StudySessionTimer.vue';
import CardViewer from './cardRendering/CardViewer.vue';
import SessionControllerDebug from './SessionControllerDebug.vue';

import { CourseElo, Status, toCourseElo, ViewData } from '@vue-skuilder/common';
import {
  CardHistory,
  CardRecord,
  ClassroomDBInterface,
  ContentSourceID,
  CourseRegistrationDoc,
  DataLayerProvider,
  getStudySource,
  HydratedCard,
  SessionAction,
  OutcomeObserver,
  perfMark,
  ReplanOptions,
  ResponseResult,
  SessionController,
  StudyContentSource,
  StudySessionRecord,
  UserDBInterface,
} from '@vue-skuilder/db';
import confetti from 'canvas-confetti';

import { StudySessionConfig, CardTransitionPreset, CardTransitionMode } from './StudySession.types';
import type { SessionStateSnapshotProvider } from '@vue-skuilder/db';

interface StudyRefs {
  shadowWrapper: HTMLDivElement;
  cardViewer: InstanceType<typeof CardViewer>;
}

type StudyInstance = ReturnType<typeof defineComponent> & {
  $refs: StudyRefs;
};

export default defineComponent({
  name: 'StudySession',

  ref: {} as StudyRefs,

  components: {
    CardViewer,
    StudyPauseScrim,
    StudySessionTimer,
    SkMouseTrap,
    HeatMap,
    SessionControllerDebug,
  },

  props: {
    sessionTimeLimit: {
      type: Number,
      required: true,
    },
    contentSources: {
      type: Array as PropType<ContentSourceID[]>,
      required: true,
    },
    user: {
      type: Object as PropType<UserDBInterface>,
      required: true,
    },
    dataLayer: {
      type: Object as PropType<DataLayerProvider>,
      required: true,
    },
    sessionConfig: {
      type: Object as PropType<StudySessionConfig>,
      default: () => ({ likesConfetti: false }),
    },
    getViewComponent: {
      type: Function as PropType<(viewId: string) => ViewComponent>,
      required: true,
    },
    frameless: {
      type: Boolean,
      default: false,
    },
    hideFooter: {
      type: Boolean,
      default: false,
    },
    transitionName: {
      type: String as PropType<CardTransitionPreset | string>,
      default: 'component-fade',
    },
    transitionMode: {
      type: String as PropType<CardTransitionMode>,
      default: 'out-in',
    },
  },

  emits: [
    'session-finished',
    'session-started',
    'card-loaded',
    'card-response',
    'time-changed',
    'session-prepared',
    'session-error',
    'replan-requested',
  ],

  setup() {
    return { studyPaused };
  },

  data() {
    return {
      // editTags: false,
      cardID: '',
      view: null as ViewComponent | null,
      data: [] as ViewData[],
      courseID: '',
      card_elo: 1000,
      courseNames: {} as { [courseID: string]: string },
      cardCount: 1,
      sessionController: null as SessionController<ViewComponent> | null,
      sessionPrepared: false,
      sessionFinished: false,
      sessionRecord: [] as StudySessionRecord[],
      percentageRemaining: 100,
      timerIsActive: true,
      loading: false,
      userCourseRegDoc: null as CourseRegistrationDoc | null,
      sessionContentSources: [] as StudyContentSource[],
      timeRemaining: 300, // 5 minutes * 60 seconds
      replanPending: false,
      replanOptions: null as ReplanOptions | null,
      deferredNextCardAction: null as SessionAction | null,
      intervalHandler: null as ReturnType<typeof setInterval> | null,
      cardType: '',
      debugMode: (window as any).debugMode === true,
      focusBeforePause: null as HTMLElement | null,
    };
  },

  computed: {
    currentCard(): StudySessionRecord {
      return this.sessionRecord[this.sessionRecord.length - 1];
    },
    /**
     * Vue's <transition> mode accepts 'out-in' | 'in-out' | undefined; our
     * 'default' preset value means "simultaneous", i.e. no mode. (This prop
     * was declared but never bound until 2026-07; presets documented as
     * "use with mode=out-in" ran simultaneous, leaving both cards in-flow
     * mid-transition.)
     */
    resolvedTransitionMode(): 'out-in' | 'in-out' | undefined {
      return this.transitionMode === 'default' ? undefined : this.transitionMode;
    },
  },

  watch: {
    studyPaused(on: boolean) {
      this.syncClock();
      // The card is inert while paused, which drops focus from e.g. a text input. Give it back after.
      if (on) {
        const el = document.activeElement;
        const card = this.$refs.shadowWrapper as HTMLElement | undefined;
        this.focusBeforePause = el instanceof HTMLElement && card?.contains(el) ? markRaw(el) : null;
      } else {
        const el = this.focusBeforePause;
        this.focusBeforePause = null;
        if (el) void this.$nextTick(() => el.focus());
      }
    },
  },

  // watch: {
  //   editCard: {
  //     async handler(value: boolean) {
  //       if (value) {
  //         this.dataInputFormStore.dataInputForm.dataShape = await getCardDataShape(this.courseID, this.cardID);

  //         const cfg = await getCredentialledCourseConfig(this.courseID);
  //         this.dataInputFormStore.dataInputForm.course = cfg!;

  //         this.editCardReady = true;

  //         for (const oldField in this.dataInputFormStore.dataInputForm.localStore) {
  //           if (oldField) {
  //             console.log(`[Study] Removing old data: ${oldField}`);
  //             delete this.dataInputFormStore.dataInputForm.localStore[oldField];
  //           }
  //         }

  //         for (const field in this.data[0]) {
  //           if (field) {
  //             console.log(`[Study] Writing ${field}: ${this.data[0][field]} to the dataInputForm state...`);
  //             this.dataInputFormStore.dataInputForm.localStore[field] = this.data[0][field];
  //           }
  //         }
  //       } else {
  //         this.editCardReady = false;
  //       }
  //     },
  //   },
  // },

  async created() {
    this.userCourseRegDoc = await this.user.getCourseRegistrationsDoc();
    console.log('[StudySession] Created lifecycle hook - starting initSession');
    await this.initSession();
    console.log('[StudySession] InitSession completed in created hook');
  },

  mounted() {
    window.addEventListener('focus', this.syncClock);
    window.addEventListener('blur', this.syncClock);
    document.addEventListener('visibilitychange', this.syncClock);
  },

  beforeUnmount() {
    window.removeEventListener('focus', this.syncClock);
    window.removeEventListener('blur', this.syncClock);
    document.removeEventListener('visibilitychange', this.syncClock);
    setStudyPaused(false);
    // Torn down mid-session (route change, parent v-if) = abandoned.
    // `endSession` is idempotent, so a naturally-ended session keeps `closed`.
    if (this.sessionController && !this.sessionFinished) {
      void this.sessionController.endSession('abandoned');
    }
    if (this.intervalHandler) {
      clearInterval(this.intervalHandler);
    }
  },

  errorCaptured(err: unknown, _instance: unknown, info: string) {
    console.error(`[StudySession] Card render error (${info}), skipping card "${this.cardID}":`, err);
    if (this.sessionController) {
      void this.sessionController.nextCard().then((card) => this.loadCard(card));
    }
    return false; // prevent propagation
  },

  methods: {
    /**
     * Handle a `ready-to-advance` event from a card view that previously
     * submitted with `deferAdvance: true`. Triggers the stashed navigation.
     */
    async handleReadyToAdvance() {
      const action = this.deferredNextCardAction;
      if (!action) {
        console.warn('[StudySession] ready-to-advance received but no deferred action stashed — ignoring');
        return;
      }
      console.log(`[StudySession] ready-to-advance received — advancing with stashed action: ${action}`);
      this.deferredNextCardAction = null;
      this.loadCard(await this.sessionController!.nextCard(action));
    },

    /**
     * Handle a replan request from a card view component.
     *
     * Card views emit 'request-replan' when they've made state changes that
     * should be reflected in the session's content queue (e.g. a GPC intro
     * unlocking new exercise cards).
     *
     * The replan is deferred — not fired immediately. processResponse()
     * checks this flag after submitResponse() has recorded ELO/tag
     * interactions, ensuring the pipeline sees fully up-to-date state.
     *
     * Accepts either a ReplanOptions object (new API) or a bare hints
     * Record (legacy). SessionController.requestReplan() normalises both.
     */
    handleReplanRequest(options?: ReplanOptions) {
      if (this.sessionController) {
        const label = (options as ReplanOptions)?.label;
        const tag = label ? ` [${label}]` : '';
        console.log(`[StudySession] Replan requested by card view${tag}, deferring until after response processing`);
        this.replanPending = true;
        this.replanOptions = (options as ReplanOptions) ?? null;
      }
    },

    user_elo(courseID: string): CourseElo {
      const courseDoc = this.userCourseRegDoc!.courses.find((c) => c.courseID === courseID);
      if (courseDoc) {
        return toCourseElo(courseDoc.elo);
      }
      return toCourseElo(undefined);
    },

    handleClassroomMessage() {
      return (v: unknown) => {
        alertUser({
          text: this.user?.getUsername() || '[Unknown user]',
          status: Status.ok,
        });
        console.log(`[StudySession] There was a change in the classroom DB:`);
        console.log(`[StudySession] change: ${v}`);
        console.log(`[StudySession] Stringified change: ${JSON.stringify(v)}`);
        return {};
      };
    },

    incrementSessionClock() {
      const max = 60 * this.sessionTimeLimit - this.timeRemaining;
      this.sessionController!.addTime(Math.min(max, 60));
      this.tick();
    },

    /** The session clock runs only while the learner is here: page visible, window focused, not paused. */
    syncClock() {
      const away = isAway();
      // Not before the session is ready: its record takes the planned length from the clock.
      if (!this.sessionController || !this.sessionPrepared) return;
      if (away) this.sessionController.pauseClock();
      else this.sessionController.resumeClock();
    },

    tick() {
      // Also checked here: moving from an iframe to another window sends this page no blur event.
      this.syncClock();
      this.timeRemaining = this.sessionController!.secondsRemaining;

      this.percentageRemaining =
        this.timeRemaining > 60
          ? 100 * (this.timeRemaining / (60 * this.sessionTimeLimit))
          : 100 * (this.timeRemaining / 60);

      this.$emit('time-changed', this.timeRemaining);

      if (this.timeRemaining === 0) {
        clearInterval(this.intervalHandler!);
      }
    },

    async initSession() {
      let sessionClassroomDBs: ClassroomDBInterface[] = [];
      try {
        console.log(`[StudySession] starting study session w/ sources: ${JSON.stringify(this.contentSources)}`);
        console.log('[StudySession] Beginning preparation process');

        this.sessionContentSources = markRaw(
          (
            await Promise.all(
              this.contentSources.map(async (s) => {
                try {
                  return await getStudySource(s, this.user);
                } catch (e) {
                  console.error(`Failed to load study source: ${s.type}/${s.id}`, e);
                  return null;
                }
              })
            )
          ).filter((s): s is StudyContentSource => s !== null)
        );

        this.timeRemaining = this.sessionTimeLimit * 60;

        sessionClassroomDBs = await Promise.all(
          this.contentSources
            .filter((s) => s.type === 'classroom')
            .map(async (c) => await this.dataLayer.getClassroomDB(c.id, 'student'))
        );

        sessionClassroomDBs.forEach((_db) => {
          // db.setChangeFcn(this.handleClassroomMessage());
        });

        const scOptions: {
          defaultBatchLimit?: number;
          outcomeObservers?: OutcomeObserver[];
          courseId?: string;
          stateSnapshotProvider?: SessionStateSnapshotProvider;
        } = {};
        if (this.sessionConfig?.defaultBatchLimit !== undefined) {
          scOptions.defaultBatchLimit = this.sessionConfig.defaultBatchLimit;
        }
        if (this.sessionConfig?.outcomeObservers?.length) {
          scOptions.outcomeObservers = this.sessionConfig.outcomeObservers;
        }
        // A session can span several sources; the first course-type one owns
        // the record. Absent it, the controller skips session recording.
        const recordingCourseId = this.contentSources.find((s) => s.type === 'course')?.id;
        if (recordingCourseId) {
          scOptions.courseId = recordingCourseId;
        }
        if (this.sessionConfig?.sessionStateSnapshot) {
          scOptions.stateSnapshotProvider = this.sessionConfig.sessionStateSnapshot;
        }

        this.sessionController = markRaw(
          new SessionController<ViewComponent>(
            this.sessionContentSources,
            60 * this.sessionTimeLimit,
            this.dataLayer,
            this.getViewComponent,
            undefined, // mixer — use default
            scOptions
          )
        );
        this.sessionController.sessionRecord = this.sessionRecord;

        // Apply init hints as SESSION-DURABLE hints (e.g. post-lesson boost
        // tags). Routed through the controller's session-hints accumulator so
        // they are re-merged into every pipeline run for the rest of the
        // session — rather than being consumed by the initial plan alone and
        // then clobbered by the first (replace-mode) auto-replan.
        if (this.sessionConfig?.initHints) {
          this.sessionController.setSessionHints(this.sessionConfig.initHints);
          console.log('[StudySession] Applied init hints as session-durable hints');
        }

        await this.sessionController.prepareSession();
        this.intervalHandler = setInterval(this.tick, 1000);

        this.sessionPrepared = true;

        console.log('[StudySession] Session preparation complete, emitting session-prepared event');
        this.$emit('session-prepared');
        console.log('[StudySession] Event emission completed');
      } catch (error) {
        console.error('[StudySession] Error during session preparation:', error);
        // Notify parent component about the error
        this.$emit('session-error', { message: 'Failed to prepare study session', error });
        // Stop here. The controller exists (constructed before prepareSession),
        // so falling through would call nextCard() against the same failed
        // source: a doomed wedge-breaker loop and a second, redundant error.
        return;
      }

      try {
        this.contentSources
          .filter((s) => s.type === 'course')
          .forEach(
            async (c) => (this.courseNames[c.id] = (await this.dataLayer.getCoursesDB().getCourseConfig(c.id)).name)
          );

        console.log(`[StudySession] Session created:
          ${this.sessionController?.toString() || 'Session controller not initialized'}
          User courses: ${this.contentSources
            .filter((s) => s.type === 'course')
            .map((c) => c.id)
            .toString()}
          User classrooms: ${sessionClassroomDBs.map((db: any) => db._id).toString() || 'No classrooms'}
        `);
      } catch (error) {
        console.error('[StudySession] Error during final session setup:', error);
      }

      if (this.sessionController) {
        try {
          this.$emit('session-started');
          this.loadCard(await this.sessionController.nextCard());
        } catch (error) {
          console.error('[StudySession] Error loading next card:', error);
          this.$emit('session-error', { message: 'Failed to load study card', error });
        }
      } else {
        console.error('[StudySession] Cannot load card: session controller not initialized');
        this.$emit('session-error', { message: 'Study session initialization failed' });
      }
    },

    countCardViews(course_id: string, card_id: string): number {
      return this.sessionRecord.filter((r) => r.card.course_id === course_id && r.card.card_id === card_id).length;
    },

    async processResponse(this: StudyInstance, r: CardRecord) {
      this.$emit('card-response', r);

      this.timerIsActive = true;

      r.cardID = this.cardID;
      r.courseID = this.courseID;
      // The single chokepoint every response passes through en route to
      // putCardRecord.
      r.sessionId = this.sessionController?.sessionId;
      // A card drawn from the failed queue is a re-show of one already failed
      // this session; stamp it so grading and later reads can tell.
      const status = this.currentCard.item.status;
      if (status === 'failed-new' || status === 'failed-review') r.reshow = true;
      this.currentCard.records.push(r);

      console.log(`[StudySession] StudySession.processResponse is running...`);
      // DEBUG: Added logging to track hanging issue - can be removed if issue resolved
      // console.log(`[StudySession] About to call logCardRecord...`);
      
      const cardHistory = this.logCardRecord(r).catch((e: unknown) => {
        console.error(`[StudySession] putCardRecord failed:`, e);
        throw e;
      });
      // console.log(`[StudySession] logCardRecord called, cardHistory promise created...`);

      // Get view constraints for response processing
      let maxAttemptsPerView = 1;
      let maxSessionViews = 1;
      if (isQuestionView(this.$refs.cardViewer?.$refs.activeView)) {
        const view = this.$refs.cardViewer.$refs.activeView;
        maxAttemptsPerView = view.maxAttemptsPerView;
        maxSessionViews = view.maxSessionViews;
      }
      const sessionViews = this.countCardViews(this.courseID, this.cardID);

      // Process response through SessionController
      // DEBUG: Added logging to track hanging issue - can be removed if issue resolved
      // console.log(`[StudySession] About to call submitResponse...`);
      const result: ResponseResult = await this.sessionController!.submitResponse(
        r,
        cardHistory,
        this.userCourseRegDoc!,
        this.currentCard,
        this.courseID,
        this.cardID,
        maxAttemptsPerView,
        maxSessionViews,
        sessionViews
      );
      // DEBUG: Added logging to track hanging issue - can be removed if issue resolved
      // console.log(`[StudySession] submitResponse completed, result:`, result);

      // Handle UI feedback based on result
      try {
        this.handleUIFeedback(result);
      } catch (error) {
        console.error(`[StudySession] Error handling UI feedback: ${error}.\n\nResult: ${JSON.stringify(result)}`);
      }

      // Fire deferred replan if requested — state is now fully recorded
      if (this.replanPending) {
        const opts = this.replanOptions;
        const label = opts?.label;
        const tag = label ? ` [${label}]` : '';
        console.log(`[StudySession] Firing deferred replan (post-submitResponse)${tag}`);
        this.replanPending = false;
        this.replanOptions = null;
        void this.sessionController!.requestReplan(opts ?? undefined);
        this.$emit('replan-requested');
      }

      // Handle navigation based on result
      if (result.deferred) {
        // Card requested deferred advancement — stash the action and wait
        // for a `ready-to-advance` event from the view before navigating.
        console.log(`[StudySession] Deferred advance — stashing action: ${result.nextCardAction}`);
        this.deferredNextCardAction = result.nextCardAction;
      } else if (result.shouldLoadNextCard) {
        this.loadCard(await this.sessionController!.nextCard(result.nextCardAction));
      }

      // Clear feedback shadow if requested
      if (result.shouldClearFeedbackShadow) {
        this.clearFeedbackShadow();
      }
    },

    handleUIFeedback(result: ResponseResult) {
      if (result.isCorrect) {
        // Handle correct response UI
        if (!this.frameless) {
          try {
            const shadowWrapper = this.$refs.shadowWrapper as HTMLDivElement | undefined;
            if (shadowWrapper && result.performanceScore !== undefined) {
              shadowWrapper.setAttribute('style', `--r: ${255 * (1 - result.performanceScore)}; --g:${255}`);
              shadowWrapper.classList.add('correct');
            }
          } catch (e) {
            console.warn(`[StudySession] Error setting shadowWrapper style: ${e}`);
          }
        }

        // Show confetti for correct responses
        if (this.sessionConfig.likesConfetti) {
          confetti({
            origin: {
              y: 1,
              x: 0.25 + 0.5 * Math.random(),
            },
            disableForReducedMotion: true,
            angle: 60 + 60 * Math.random(),
          });
        }
      } else {
        // Handle incorrect response UI
        if (!this.frameless) {
          try {
            const shadowWrapper = this.$refs.shadowWrapper as HTMLDivElement | undefined;
            if (shadowWrapper) {
              shadowWrapper.classList.add('incorrect');
            }
          } catch (e) {
            console.warn(`[StudySession] Error setting shadowWrapper style: ${e}`);
          }
        }
      }
    },

    clearFeedbackShadow() {
      if (this.frameless) return;

      setTimeout(() => {
        try {
          if (this.$refs.shadowWrapper) {
            (this.$refs.shadowWrapper as HTMLElement).classList.remove('correct', 'incorrect');
          }
        } catch (e) {
          // swallow error
          console.warn(`[StudySession] Error clearing shadowWrapper style: ${e}`);
        }
      }, 1250);
    },

    async logCardRecord(r: CardRecord): Promise<CardHistory<CardRecord>> {
      console.log(`[StudySession] About to call user.putCardRecord...`);
      const result = await this.user!.putCardRecord(r);
      console.log(`[StudySession] user.putCardRecord completed`);
      return result;
    },

    async loadCard(card: HydratedCard | null) {
      if (this.loading) {
        console.warn(`Attempted to load card while loading another...`);
        return;
      }

      console.log(`[StudySession] loading: ${JSON.stringify(card)}`);
      if (card === null) {
        setStudyPaused(false);
        this.sessionFinished = true;
        this.$emit('session-finished', this.sessionRecord);
        return;
      }
      this.cardType = card.item.status;

      this.loading = true;

      this.cardCount++;
      this.data = card.data;
      this.view = markRaw(card.view as ViewComponent);
      this.cardID = card.item.cardID;
      this.courseID = card.item.courseID;
      this.card_elo = card.item.elo || 1000;

      this.sessionRecord.push({
        card: {
          course_id: card.item.courseID,
          card_id: card.item.cardID,
          card_elo: this.card_elo,
          tags: card.tags ?? [],
        },
        item: card.item,
        records: [],
      });

      this.$emit('card-loaded', {
        courseID: card.item.courseID,
        cardID: card.item.cardID,
        cardCount: this.cardCount,
      });
      // cardCount starts at 1; the record pushed above is this session's first.
      if (this.sessionRecord.length === 1) perfMark('sk:first-card', { cardID: card.item.cardID });

      this.loading = false;
    },
  },
});
</script>

<style scoped>
.footer-controls {
  position: fixed;
  bottom: 0;
  background-color: var(--v-background); /* Match your app's background color */
  z-index: 100;
}

.pause-scrim {
  position: fixed;
  z-index: 99; /* under the footer, which holds the timer */
}

.footer-right {
  position: fixed;
  bottom: 0;
  right: 0;
  background-color: var(--v-background); /* Match your app's background color */
  z-index: 100;
}

.correct {
  animation: varFade 1250ms ease-out;
}

.incorrect {
  animation: purpleFade 1250ms ease-out;
}

a {
  text-decoration: underline;
}

.StudySession {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* Let session-finished slot content fill the remaining column height (e.g.
   full-bleed end-screen heroes). The default fallback content is height:auto
   and unaffected beyond stretching to full width. */
.session-finished-area {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.card-transition-container {
  position: relative;
  overflow: hidden;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
}

@keyframes varFade {
  0% {
    box-shadow:
      rgba(var(--r), var(--g), 0, 0.25) 0px 7px 8px -4px,
      rgba(var(--r), var(--g), 0, 0.25) 0px 12px 17px 2px,
      rgba(var(--r), var(--g), 0, 0.25) 0px 5px 22px 4px;
  }
  100% {
    box-shadow: rgba(0, 150, 0, 0) 0px 0px;
  }
}

@keyframes greenFade {
  0% {
    box-shadow:
      rgba(0, 150, 0, 0.25) 0px 7px 8px -4px,
      rgba(0, 150, 0, 0.25) 0px 12px 17px 2px,
      rgba(0, 150, 0, 0.25) 0px 5px 22px 4px;
  }
  100% {
    box-shadow: rgba(0, 150, 0, 0) 0px 0px;
  }
}
@keyframes purpleFade {
  0% {
    box-shadow:
      rgba(115, 0, 75, 0.25) 0px 7px 8px -4px,
      rgba(115, 0, 75, 0.25) 0px 12px 17px 2px,
      rgba(115, 0, 75, 0.25) 0px 5px 22px 4px;
  }
  100% {
    box-shadow: rgba(115, 0, 75, 0) 0px 0px;
  }
}
</style>

<style>
/* Transition presets — unscoped so classes reach child component root elements.
   Vue's <Transition> adds these classes to the child's root DOM node, which
   may be a Vuetify component (v-card). Scoped selectors can fail to match
   when the scope attribute doesn't propagate through component boundaries. */

/* Preset: component-fade (default) — simple opacity crossfade, use with mode="out-in" */
.component-fade-enter-active,
.component-fade-leave-active {
  transition: opacity 0.2s ease;
}
.component-fade-enter-from,
.component-fade-leave-to {
  opacity: 0;
}

/* Preset: card-slide — backOutLeft exit / slide-in-right enter, use with mode="default" */
/* !important on position/inset: child components with scoped styles (e.g.
   `.gpc-intro[data-v-xxx] { position: relative }`) have higher specificity
   than this unscoped class. Without !important the leaving element stays
   in-flow and the enter/leave elements split vertical space — visible as
   the new card sliding in "low" then popping to center. */
.card-slide-leave-active {
  animation: cardBackOutLeft 400ms cubic-bezier(0.4, 0, 0.7, 0.2) both;
  position: absolute !important;
  inset: 0;
  margin: auto;
  height: fit-content;
  will-change: transform, opacity;
  pointer-events: none;
}
.card-slide-leave-active * {
  animation-play-state: paused !important;
  transition: none !important;
}
.card-slide-enter-active {
  animation: cardSlideInRight 250ms ease-out 100ms both;
  will-change: transform, opacity;
}

@keyframes cardBackOutLeft {
  0% {
    transform: translateX(0) scale(1);
    opacity: 1;
  }
  40% {
    transform: translateX(0) scale(0.88);
    opacity: 0.8;
  }
  100% {
    transform: translateX(-100%) scale(0.88);
    opacity: 0;
  }
}

@keyframes cardSlideInRight {
  0% {
    transform: translateX(60%);
    opacity: 0;
  }
  100% {
    transform: translateX(0);
    opacity: 1;
  }
}

/* Preset: card-scale — scale-down exit / gentle overshoot enter, use with mode="out-in" */
.card-scale-leave-active {
  transition: transform 150ms ease-in, opacity 150ms ease-in;
}
.card-scale-enter-active {
  transition: transform 200ms cubic-bezier(0.34, 1.4, 0.64, 1), opacity 150ms ease-out;
}
.card-scale-leave-to {
  transform: scale(0.92);
  opacity: 0;
}
.card-scale-enter-from {
  transform: scale(1.03);
  opacity: 0;
}
</style>
