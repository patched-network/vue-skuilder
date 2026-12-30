<template>
  <div class="geo-frame">
    <div class="geo-frame__prompt text-h5"><slot name="prompt"></slot></div>
    <div class="geo-frame__status" role="status">
      <span v-if="loadError">The map didn't load. {{ loadError }}</span>
      <template v-else-if="result">
        <span :class="result.ok ? 'geo-ok' : 'geo-miss'">{{ result.text }}</span>
        <button v-if="!result.ok" ref="nextButton" type="button" class="geo-button" @click="moveOn">
          Next
        </button>
      </template>
      <span v-else-if="!ready" class="geo-hint">Loading map…</span>
      <slot v-else name="controls"></slot>
    </div>
    <div ref="mapEl" class="geo-frame__map" :data-ready="ready"></div>
  </div>
</template>

<script lang="ts">
import { defineComponent, nextTick, onBeforeUnmount, onMounted, PropType, ref, watch } from 'vue';
import { GeoFeature, loadGeoPack } from '../pack';
import { createZoneMap, ZoneMap } from '../zoneMap';
import type { FrameResult, GeoStage } from './types';

/** The session ignores a request to move on until it has saved the answer, so keep asking. */
const RETRY_MS = 500;

/** The parts every geo card shares: prompt, map, verdict, and moving on. */
export default defineComponent({
  name: 'GeoFrame',

  props: {
    pack: { type: String, required: true },
    /** set once answered; a correct one moves on by itself */
    result: { type: Object as PropType<FrameResult>, required: false, default: undefined },
    /** how long a correct answer stays up */
    dwellMs: { type: Number, required: false, default: 1600 },
  },

  emits: {
    ready: (_stage: GeoStage) => true,
    next: () => true,
  },

  setup(props, { emit }) {
    const mapEl = ref<HTMLElement>();
    const nextButton = ref<HTMLButtonElement>();
    const ready = ref(false);
    const loadError = ref('');
    let map: ZoneMap | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const moveOn = () => {
      clearTimeout(timer);
      emit('next');
      timer = setTimeout(moveOn, RETRY_MS);
    };
    let gone = false;

    onMounted(async () => {
      try {
        const pack = await loadGeoPack(props.pack);
        if (gone || !mapEl.value) return;
        const created = await createZoneMap(mapEl.value, pack, !!mapEl.value.closest('.v-theme--dark'));
        if (gone) return created.destroy();
        map = created;
        const byId = new Map(pack.features.map((f) => [f.id, f]));
        const feature = (id: string): GeoFeature => {
          const f = byId.get(id);
          if (!f) throw new Error(`No ${id} in ${props.pack}.`);
          return f;
        };
        emit('ready', { map, pack, feature });
        ready.value = true;
      } catch (e) {
        console.error('[GeoFrame] map failed to load', e);
        loadError.value = e instanceof Error ? e.message : String(e);
      }
    });

    watch(
      () => props.result,
      (r) => {
        if (!r) return;
        if (r.ok) timer = setTimeout(moveOn, props.dwellMs);
        else void nextTick(() => nextButton.value?.focus());
      }
    );

    onBeforeUnmount(() => {
      gone = true;
      clearTimeout(timer);
      map?.destroy();
    });

    return { mapEl, nextButton, ready, loadError, moveOn };
  },
});
</script>

<style scoped>
.geo-frame {
  width: 100%;
  min-width: min(860px, 86vw);
}
.geo-frame__status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-height: 48px;
  padding: 4px 0;
}
.geo-frame__map {
  height: 60vh;
  min-height: 320px;
  border-radius: 8px;
  overflow: hidden;
}
/* Phones: leave room under the prompt and options, clear of the session's timer. */
@media (max-width: 600px) {
  .geo-frame {
    min-width: 82vw;
  }
  .geo-frame__map {
    height: 44vh;
    min-height: 240px;
  }
}
.geo-ok {
  color: #2f8a4c;
}
.geo-miss {
  color: #c0392b;
}
.geo-hint,
.geo-frame :slotted(.geo-hint) {
  opacity: 0.7;
}
.geo-button,
.geo-frame :slotted(.geo-button) {
  padding: 4px 14px;
  border: 1px solid currentColor;
  border-radius: 6px;
}
@media (pointer: coarse) {
  .geo-button,
  .geo-frame :slotted(.geo-button) {
    min-height: 44px;
    padding: 8px 16px;
  }
}
.geo-frame :slotted(.geo-button:disabled) {
  opacity: 0.4;
}
.geo-frame :slotted(.geo-button--on) {
  background: #3b6fd8;
  border-color: #3b6fd8;
  color: #fff;
}
.geo-frame__map :deep(.geo-label) {
  padding: 0 5px;
  border: 1px solid #b3ac9c;
  border-radius: 4px;
  background: #fff;
  color: #1f1e1c;
  font-size: 12px;
  white-space: nowrap;
  pointer-events: none;
}
.geo-frame__map :deep(.geo-label--strong) {
  font-size: 14px;
  font-weight: 700;
}
</style>
