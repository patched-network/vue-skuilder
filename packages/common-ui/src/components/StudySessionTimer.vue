<!-- @vue-skuilder/common-ui/src/components/StudySessionTimer.vue -->
<!--
  A ring showing the session time left. Hovering, focusing or tapping it shows the time, and turns
  the ring into a pause button. While paused, the time stays up, the ring is a play button, and
  "+1 min" is on offer if allowed. Pausing is page-wide (utils/attention); pair with
  StudyPauseScrim to grey and block what's behind.
-->
<template>
  <v-tooltip
    :model-value="open"
    location="right"
    :open-on-hover="false"
    persistent
    color="secondary"
    class="text-subtitle-1"
  >
    <template #activator="{ props }">
      <!-- mousedown.prevent: a clicked ring mustn't keep focus, or the next Space meant for the card
           would pause. Its own keys stop here for the same reason: cards listen on the page. -->
      <button
        ref="ring"
        type="button"
        class="timer-container"
        v-bind="props"
        :aria-label="label"
        @mousedown.prevent
        @click="tap"
        @keydown.enter.stop
        @keydown.space.stop
        @keyup.enter.stop
        @keyup.space.stop
        @pointerenter="hovered = $event.pointerType !== 'touch'"
        @pointerleave="hovered = false"
        @focus="focused = ring?.matches(':focus-visible') ?? false"
        @blur="focused = false"
      >
        <v-progress-circular
          alt="Time remaining in study session"
          size="64"
          width="8"
          rotate="0"
          :color="timerColor"
          :model-value="percentageRemaining"
        >
          <v-fade-transition>
            <v-icon v-if="open && canPause" size="large">{{ paused ? 'mdi-play' : 'mdi-pause' }}</v-icon>
          </v-fade-transition>
        </v-progress-circular>
      </button>
    </template>
    {{ formattedTimeRemaining }}
    <button v-if="paused && allowAddTime" type="button" class="add-time" @click="$emit('add-time')">+1 min</button>
  </v-tooltip>
</template>

<script lang="ts">
import { defineComponent, computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { setStudyPaused, studyPaused } from '../utils/attention';

/** How long a tap keeps the time up. */
const PEEK_MS = 4000;

export default defineComponent({
  name: 'StudySessionTimer',

  props: {
    /**
     * Time remaining in seconds
     */
    timeRemaining: {
      type: Number,
      required: true,
    },
    /**
     * Total session time limit in minutes
     */
    sessionTimeLimit: {
      type: Number,
      required: true,
      default: 5,
    },
    /**
     * Whether to offer "+1 min" while paused. Courses with a deliberate
     * session-dose policy (fixed, age-measured screen time) set this false so
     * the control is absent rather than present-but-inert.
     */
    allowAddTime: {
      type: Boolean,
      default: true,
    },
  },

  emits: ['add-time'],

  setup(props) {
    const ring = ref<HTMLButtonElement | null>(null);
    const hovered = ref(false);
    const focused = ref(false);
    /** Opened by a tap: there's no hover to end it, so it times out. */
    const peeking = ref(false);
    let peekTimer: ReturnType<typeof setTimeout> | undefined;

    const canPause = computed(() => props.timeRemaining > 0);
    const open = computed(() => studyPaused.value || hovered.value || focused.value || peeking.value);

    const endPeek = () => {
      clearTimeout(peekTimer);
      peeking.value = false;
    };
    const peek = () => {
      clearTimeout(peekTimer);
      peeking.value = true;
      peekTimer = setTimeout(endPeek, PEEK_MS);
    };

    const tap = () => {
      if (open.value && canPause.value) setStudyPaused(!studyPaused.value);
      if (!hovered.value) peek();
    };

    const onPointerDown = (e: PointerEvent) => {
      if (!ring.value?.contains(e.target as Node)) endPeek();
    };

    // Out of time: there's nothing left to pause, and no button to resume with.
    watch(canPause, (can) => {
      if (!can) setStudyPaused(false);
    });

    onMounted(() => document.addEventListener('pointerdown', onPointerDown));
    onBeforeUnmount(() => {
      document.removeEventListener('pointerdown', onPointerDown);
      clearTimeout(peekTimer);
      setStudyPaused(false); // the way to resume goes with the timer
    });

    const label = computed(() => {
      if (!open.value || !canPause.value) return 'Show time left';
      return studyPaused.value ? 'Resume' : 'Pause';
    });

    /**
     * Formats the time remaining into a readable string
     */
    const formattedTimeRemaining = computed(() => {
      let timeString = '';
      const seconds = props.timeRemaining;

      if (seconds > 60) {
        timeString = Math.floor(seconds / 60).toString() + ':';
      }

      const secondsRemaining = seconds % 60;
      timeString += secondsRemaining >= 10 ? secondsRemaining : '0' + secondsRemaining;

      if (seconds <= 60) {
        timeString += ' seconds';
      }

      timeString += studyPaused.value ? ' left (paused)' : ' left!';

      return timeString;
    });

    /**
     * Calculates the percentage of time remaining for the progress indicator
     */
    const percentageRemaining = computed(() => {
      return props.timeRemaining > 60
        ? 100 * (props.timeRemaining / (60 * props.sessionTimeLimit))
        : 100 * (props.timeRemaining / 60);
    });

    /**
     * Determines the color of the timer based on time remaining
     */
    const timerColor = computed(() => {
      if (studyPaused.value) return 'grey';
      return props.timeRemaining > 60 ? 'primary' : 'orange darken-3';
    });

    return {
      ring,
      hovered,
      focused,
      open,
      canPause,
      paused: studyPaused,
      label,
      tap,
      formattedTimeRemaining,
      percentageRemaining,
      timerColor,
    };
  },
});
</script>

<style scoped>
.timer-container {
  display: inline-flex;
  border-radius: 50%;
  cursor: pointer;
  touch-action: manipulation;
}

/* Tooltips ignore the pointer; this part of it is a control. */
.add-time {
  pointer-events: auto;
  min-width: 44px;
  min-height: 44px;
  margin-left: 8px;
  padding: 0 8px;
  border-radius: 6px;
}
.add-time:hover {
  background: rgba(128, 128, 128, 0.3);
}
</style>
