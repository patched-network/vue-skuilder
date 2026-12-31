<!-- @vue-skuilder/common-ui/src/components/StudyPauseScrim.vue -->
<!--
  Greys its positioned ancestor while study is paused (StudySessionTimer), and keeps clicks and keys
  from what's behind it. StudySession has one with its own footer; an app that hides the footer and
  places its own timer places this too, and lifts the timer above it (z-index over 50).
-->
<template>
  <transition name="study-pause">
    <div v-if="paused" class="study-pause-scrim" aria-hidden="true"></div>
  </transition>
</template>

<script lang="ts">
import { defineComponent, onBeforeUnmount, watch } from 'vue';
import { studyPaused } from '../utils/attention';

export default defineComponent({
  name: 'StudyPauseScrim',

  setup() {
    // Cards and on-screen keyboards listen for keys on the page, so stop them on the way in. Only
    // the listeners are cut off: browser shortcuts, Tab, and Enter on the play button still work.
    const pressed = new Set<string>();
    const onKey = (e: KeyboardEvent) => {
      if (e.type === 'keydown' && !e.repeat) pressed.add(e.code);
      // A key already held when the pause began still gets its release, or it would look stuck.
      if (e.type === 'keyup' && !pressed.delete(e.code)) return;
      e.stopImmediatePropagation();
    };
    const events = ['keydown', 'keypress', 'keyup'] as const;
    const block = (on: boolean) => {
      pressed.clear();
      for (const type of events) {
        if (on) window.addEventListener(type, onKey, true);
        else window.removeEventListener(type, onKey, true);
      }
    };
    watch(studyPaused, block, { immediate: true, flush: 'sync' });
    onBeforeUnmount(() => block(false));

    return { paused: studyPaused };
  },
});
</script>

<style scoped>
.study-pause-scrim {
  position: absolute;
  inset: 0;
  z-index: 50;
  background: rgba(128, 128, 128, 0.3);
  backdrop-filter: grayscale(0.8);
  touch-action: none;
}

.study-pause-enter-active,
.study-pause-leave-active {
  transition: opacity 0.2s ease;
}
.study-pause-enter-from,
.study-pause-leave-to {
  opacity: 0;
}
</style>
