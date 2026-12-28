<template>
  <GeoFrame
    v-if="question"
    data-viewable="GeoChoiceView"
    :pack="question.pack"
    :result="result"
    @ready="begin"
    @next="$emit('ready-to-advance')"
  >
    <template #prompt>
      <template v-if="question.ask === 'crosses'">
        Which of these meets <strong>{{ subject }}</strong>?
      </template>
      <template v-else>What's highlighted?</template>
    </template>
    <template #controls>
      <button v-for="(o, i) in options" :key="o.id" type="button" class="geo-button" @click="choose(i)">
        {{ i + 1 }}. {{ o.name }}
      </button>
    </template>
  </GeoFrame>
</template>

<script lang="ts">
import { computed, defineComponent, PropType, ref, shallowRef } from 'vue';
import { useQuestionView, useViewable } from '@vue-skuilder/common-ui';
import { ViewData } from '@vue-skuilder/common';
import { GeoChoice, GeoChoiceAnswer } from './index';
import GeoFrame from '../../components/GeoFrame.vue';
import type { FrameResult, GeoStage } from '../../components/types';
import { shuffled, useDigitKeys, useGeoCard } from '../../components/useGeoCard';
import { BAD, GOOD, PICK } from '../../colors';
import { labelPoint } from '../../geometry';
import type { GeoFeature } from '../../pack';

export default defineComponent({
  name: 'GeoChoiceView',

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
    const viewableUtils = useViewable(props, emit, 'GeoChoiceView');
    const questionUtils = useQuestionView<GeoChoice>(viewableUtils);
    questionUtils.question.value = new GeoChoice(props.data);
    const question = computed(() => questionUtils.question.value);
    const { startClock, submit } = useGeoCard(viewableUtils, questionUtils);

    const result = ref<FrameResult>();
    const options = shallowRef<GeoFeature[]>([]);
    const subject = ref('…');
    let stage: GeoStage | undefined;

    function begin(s: GeoStage) {
      const q = question.value!;
      const target = s.feature(q.feature);
      options.value = shuffled(q.options.map(s.feature));
      subject.value = target.name;
      s.map.highlight([{ geom: target.geom, color: PICK }]);
      stage = s;
      startClock();
    }

    function choose(i: number) {
      const chosen = options.value[i];
      if (!stage || !chosen || result.value) return;
      const q = question.value!;
      const target = stage.feature(q.feature);
      const right = stage.feature(q.answer);
      const ok = chosen === right;

      stage.map.highlight([
        ...(ok ? [] : [{ geom: chosen.geom, color: BAD }]),
        ...(target === right ? [] : [{ geom: target.geom, color: PICK }]),
        { geom: right.geom, color: GOOD },
      ]);
      stage.map.label(
        [...new Set([right, target, chosen])].map((f) => ({
          text: f.name,
          at: labelPoint(f.geom),
          strong: f === right,
        }))
      );
      result.value = { ok, text: ok ? 'Yes.' : `No, it's ${right.name}.` };
      const answer: GeoChoiceAnswer = { chose: chosen.id };
      submit(answer);
    }
    useDigitKeys(choose);

    return { ...viewableUtils, ...questionUtils, question, result, options, subject, begin, choose };
  },
});
</script>
