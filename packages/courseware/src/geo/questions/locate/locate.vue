<template>
  <GeoFrame
    v-if="question"
    data-viewable="GeoLocateView"
    :pack="question.pack"
    :result="result"
    @ready="begin"
    @next="$emit('ready-to-advance')"
  >
    <template #prompt>
      Tap <strong>{{ question.prompt }}</strong>
    </template>
    <template #controls>
      <span class="geo-hint">
        {{ byDistance ? 'Anywhere inside the circle counts.' : '' }}
        Drag to pan. Zoom with + and −, scroll or pinch; 0 resets.
      </span>
    </template>
  </GeoFrame>
</template>

<script lang="ts">
import { computed, defineComponent, onBeforeUnmount, PropType, ref } from 'vue';
import { useQuestionView, useViewable } from '@vue-skuilder/common-ui';
import { ViewData } from '@vue-skuilder/common';
import { GeoLocate, LocateAnswer } from './index';
import GeoFrame from '../../components/GeoFrame.vue';
import type { FrameResult, GeoStage } from '../../components/types';
import { useGeoCard } from '../../components/useGeoCard';
import { BAD, GOOD, NEARBY, PICK, TAP } from '../../colors';
import { circle, gradeTap, labelPoint, nearestVertex, pickFeature, reachM, TapGrade } from '../../geometry';
import type { GeoFeature, Position } from '../../pack';

export default defineComponent({
  name: 'GeoLocateView',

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
    const viewableUtils = useViewable(props, emit, 'GeoLocateView');
    const questionUtils = useQuestionView<GeoLocate>(viewableUtils);
    questionUtils.question.value = new GeoLocate(props.data);
    const question = computed(() => questionUtils.question.value);
    const { startClock, submit } = useGeoCard(viewableUtils, questionUtils);
    const result = ref<FrameResult>();
    const byDistance = ref(false);
    let left = false;
    onBeforeUnmount(() => (left = true));

    function begin({ map, pack, feature }: GeoStage) {
      const q = question.value!;
      const target = feature(q.feature);
      map.showRoads(!q.blank);
      byDistance.value = q.blank || target.geom.type === 'Point';

      const slackM = () => map.metres(window.matchMedia('(pointer: coarse)').matches ? 22 : 14);
      const pick = (at: Position) => pickFeature(at, pack.features, target.kind, slackM());

      // With a mouse, show what a click would mean: the street it would choose (unnamed), or, where
      // lighting candidates would give them away, the area that counts. Touch has no hover.
      const hovers = window.matchMedia('(hover: hover)').matches;
      const picks = hovers && !byDistance.value;
      let lit: GeoFeature | undefined;
      if (hovers) {
        map.onHover((at) => {
          if (result.value) return;
          if (byDistance.value) {
            map.highlight(at ? [{ geom: circle(at, reachM(target.kind, slackM())), color: PICK }] : []);
            return;
          }
          const next = at && pick(at);
          if (next === lit) return;
          lit = next;
          map.highlight(lit ? [{ geom: lit.geom, color: PICK }] : []);
        });
      }

      map.onTap((tap) => {
        if (result.value) return;
        const picked = picks ? pick(tap) : undefined;
        if (picks && !picked) return; // nothing lit, nothing chosen
        const grade = gradeTap(tap, target, pack.features, slackM(), q.blank, picked);
        const answer: LocateAnswer = { ...grade, tap };
        submit(answer);
        void respond(tap, grade);
      });

      async function respond(tap: Position, g: TapGrade) {
        const hit = g.ok || g.hit === target.id ? undefined : feature(g.hit);
        const off = g.distM >= 1000 ? `${(g.distM / 1000).toFixed(1)} km` : `${g.distM} m`;
        const instead = hit ? (byDistance.value ? ` Nearest to your tap: ${hit.name}.` : ` That was ${hit.name}.`) : '';
        result.value = { ok: g.ok, text: g.ok ? 'Yes.' : `Off by ${off}.${instead}` };
        map.showRoads(true);

        if (!g.ok) {
          // Head for the target without marking it: the trip is a hint, and time to think again.
          map.highlight([
            ...(hit ? [{ geom: hit.geom, color: BAD }] : []),
            { geom: { type: 'Point', coordinates: tap }, color: TAP },
          ]);
          if (hit) map.label([{ text: hit.name, at: labelPoint(hit.geom) }]);
          await map.travelTo(target.geom);
          if (left) return;
        }
        reveal(tap, hit);
      }

      function reveal(tap: Position, hit: GeoFeature | undefined) {
        const near = (target.near ?? [])
          .flatMap((id) => pack.features.find((f) => f.id === id) ?? [])
          .filter((f) => f !== hit)
          .sort((a, b) => a.rank - b.rank)
          .slice(0, 4);
        // A landmark is easier to remember by the street it's on.
        const at = labelPoint(target.geom);
        const street = target.kind === 'landmark' ? pickFeature(at, pack.features, 'street', 200) : undefined;

        map.highlight([
          ...near.filter((f) => f.geom.type === 'Point').map((f) => ({ geom: f.geom, color: NEARBY })),
          ...(hit ? [{ geom: hit.geom, color: BAD }] : []),
          { geom: target.geom, color: GOOD },
          { geom: { type: 'Point', coordinates: tap }, color: TAP },
        ]);
        map.label([
          { text: target.name, at, strong: true },
          ...(hit ? [{ text: hit.name, at: labelPoint(hit.geom) }] : []),
          ...(street ? [{ text: street.name, at: nearestVertex(at, street.geom), optional: true }] : []),
          ...near.map((f) => ({ text: f.name, at: labelPoint(f.geom), optional: true })),
        ]);
      }

      startClock();
    }

    return { ...viewableUtils, ...questionUtils, question, result, byDistance, begin };
  },
});
</script>
