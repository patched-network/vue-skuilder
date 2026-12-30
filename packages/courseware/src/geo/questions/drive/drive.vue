<template>
  <GeoFrame
    v-if="question"
    data-viewable="GeoDriveView"
    :pack="question.pack"
    :result="result"
    :dwell-ms="4000"
    @ready="begin"
    @next="$emit('ready-to-advance')"
  >
    <template #prompt>
      Drive from <strong>{{ from }}</strong> to <strong>{{ to }}</strong>
    </template>
    <template #controls>
      <span class="geo-hint">Pick {{ need }} roads, in order.</span>
      <button
        v-for="(o, i) in options"
        :key="o.id"
        type="button"
        :class="['geo-button', { 'geo-button--on': chosen.includes(o.id) }]"
        :aria-pressed="chosen.includes(o.id)"
        @click="toggle(i)"
      >
        {{ i + 1 }}. {{ o.name }}<template v-if="chosen.includes(o.id)"> ({{ ordinal(o.id) }})</template>
      </button>
      <button type="button" class="geo-button" :disabled="chosen.length !== need" @click="check">Check</button>
    </template>
  </GeoFrame>
</template>

<script lang="ts">
import { computed, defineComponent, PropType, ref, shallowRef } from 'vue';
import { useQuestionView, useViewable } from '@vue-skuilder/common-ui';
import { ViewData } from '@vue-skuilder/common';
import { GeoDrive, GeoDriveAnswer } from './index';
import { gradeDrive } from './grade';
import GeoFrame from '../../components/GeoFrame.vue';
import type { FrameResult, GeoStage } from '../../components/types';
import { shuffled, useDigitKeys, useEnterKey, useGeoCard } from '../../components/useGeoCard';
import { BAD, GOOD, PICK } from '../../colors';
import { labelOnRoute, labelPoint } from '../../geometry';
import type { GeoFeature, GeoRoute } from '../../pack';

export default defineComponent({
  name: 'GeoDriveView',

  components: { GeoFrame },

  props: {
    data: {
      type: Array as PropType<ViewData[]>,
      required: true,
    },
    modifyDifficulty: {
      type: Number,
      required: false,
      default: 0,
    },
  },

  emits: ['emitResponse', 'ready-to-advance'],

  setup(props, { emit }) {
    const viewableUtils = useViewable(props, emit, 'GeoDriveView');
    const questionUtils = useQuestionView<GeoDrive>(viewableUtils);
    questionUtils.question.value = new GeoDrive(props.data);
    const question = computed(() => questionUtils.question.value);
    const { startClock, submit } = useGeoCard(viewableUtils, questionUtils);

    const result = ref<FrameResult>();
    const options = shallowRef<GeoFeature[]>([]);
    const chosen = ref<string[]>([]);
    const from = ref('…');
    const to = ref('…');
    const need = ref(0);
    let stage: GeoStage | undefined;
    let route: GeoRoute | undefined;

    const ends = (s: GeoStage, r: GeoRoute) => {
      const [a, b] = [s.feature(r.a), s.feature(r.b)];
      return {
        marks: [a, b].map((f) => ({ geom: f.geom, color: PICK })),
        labels: [a, b].map((f) => ({ text: f.name, at: labelPoint(f.geom), strong: true })),
      };
    };

    function begin(s: GeoStage) {
      const q = question.value!;
      const r = s.pack.routes?.find((x) => x.id === q.route);
      if (!r) throw new Error(`No route ${q.route} in ${q.pack}.`);
      options.value = shuffled([...r.roads, ...r.distractors].map(s.feature));
      from.value = s.feature(r.a).name;
      to.value = s.feature(r.b).name;
      need.value = r.roads.length;
      const { marks, labels } = ends(s, r);
      s.map.highlight(marks);
      s.map.label(labels);
      stage = s;
      route = r;
      startClock();
    }

    function toggle(i: number) {
      const id = options.value[i]?.id;
      if (!id || result.value) return;
      if (chosen.value.includes(id)) chosen.value = chosen.value.filter((x) => x !== id);
      else if (chosen.value.length < need.value) chosen.value = [...chosen.value, id];
    }
    useDigitKeys(toggle);

    const ordinal = (id: string) => chosen.value.indexOf(id) + 1;

    /** Returns whether there was an answer to check. */
    function check(): boolean {
      if (!stage || !route || result.value || chosen.value.length !== need.value) return false;
      const s = stage;
      const r = route;
      const { ok } = gradeDrive(chosen.value, r.roads);
      const { marks, labels } = ends(s, r);
      const wrong = chosen.value.filter((id) => !r.roads.includes(id)).map(s.feature);

      s.map.highlight([
        ...wrong.map((f) => ({ geom: f.geom, color: BAD })),
        { geom: r.path, color: GOOD },
        ...marks,
      ]);
      s.map.label([
        ...labels,
        ...r.roads.map(s.feature).map((f) => ({ text: f.name, at: labelOnRoute(r.path, f.geom) })),
        ...wrong.map((f) => ({ text: f.name, at: labelPoint(f.geom) })),
      ]);
      const way = r.roads.map((id) => s.feature(id).name).join(', then ');
      result.value = { ok, text: `${ok ? 'Yes' : 'Not quite'}: ${way} (${r.km} km).` };
      const answer: GeoDriveAnswer = { chose: chosen.value, roads: r.roads };
      submit(answer);
      return true;
    }
    useEnterKey(check);

    return {
      ...viewableUtils,
      ...questionUtils,
      question,
      result,
      options,
      chosen,
      from,
      to,
      need,
      begin,
      toggle,
      ordinal,
      check,
    };
  },
});
</script>
