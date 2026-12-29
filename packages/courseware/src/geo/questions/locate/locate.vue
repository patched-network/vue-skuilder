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
      <button v-if="held" type="button" class="geo-button geo-button--on" @click="confirm()">Check</button>
      <span class="geo-hint">
        {{ byDistance ? 'Anywhere inside the circle counts.' : '' }}
        <template v-if="held">Tap elsewhere to change it.</template>
        <template v-else-if="touching">Tap to choose, then check. Drag to pan, pinch to zoom.</template>
        <template v-else>Drag to pan. Zoom with + and −, scroll or pinch; 0 resets.</template>
      </span>
    </template>
  </GeoFrame>
</template>

<script lang="ts">
import { computed, defineComponent, onBeforeUnmount, PropType, ref, shallowRef } from 'vue';
import { useQuestionView, useViewable } from '@vue-skuilder/common-ui';
import { ViewData } from '@vue-skuilder/common';
import { GeoLocate, LocateAnswer } from './index';
import GeoFrame from '../../components/GeoFrame.vue';
import type { FrameResult, GeoStage } from '../../components/types';
import { useGeoCard } from '../../components/useGeoCard';
import { BAD, GOOD, NEARBY, PICK, TAP } from '../../colors';
import { circle, distanceM, gradeTap, labelPoint, nearestVertex, pickFeature, reachM, TapGrade } from '../../geometry';
import type { GeoFeature, Position } from '../../pack';

/** How far off a line can be hit, in screen pixels. */
const MOUSE_PX = 14;
const FINGER_PX = 22;

/** What a pointer is on: a feature, or just a spot where distance is what counts. */
interface Aim {
  at: Position;
  slackM: number;
  picked?: GeoFeature;
}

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
    /** a finger's choice, waiting to be confirmed */
    const held = shallowRef<Aim>();
    const touching = ref(window.matchMedia('(hover: none)').matches);
    let confirm = () => {};
    let left = false;
    onBeforeUnmount(() => (left = true));

    function begin({ map, pack, feature }: GeoStage) {
      const q = question.value!;
      const target = feature(q.feature);
      map.showRoads(!q.blank);
      byDistance.value = q.blank || target.geom.type === 'Point';

      // Show what a pointer is aiming at: the street it would choose (unnamed), or, where lighting
      // candidates would give them away, the area that counts.
      const aimAt = (at: Position, slackPx: number): Aim | undefined => {
        const slackM = map.metres(slackPx);
        if (byDistance.value) return { at, slackM };
        const picked = pickFeature(at, pack.features, target.kind, slackM);
        return picked && { at, slackM, picked };
      };
      const show = (aim: Aim | undefined) => {
        const geom = aim && (aim.picked?.geom ?? circle(aim.at, reachM(target.kind, aim.slackM)));
        map.highlight(geom ? [{ geom, color: PICK }] : []);
      };

      let lit: GeoFeature | undefined;
      map.onHover((at) => {
        // A finger's choice stays put until it's confirmed or moved.
        if (result.value || held.value) return;
        const aim = at && aimAt(at, MOUSE_PX);
        if (aim?.picked && aim.picked === lit) return;
        lit = aim?.picked;
        show(aim);
      });

      map.onTap((tap, touch) => {
        if (result.value) return;
        if (!touch) {
          held.value = undefined;
          const aim = aimAt(tap, MOUSE_PX);
          if (aim) answerWith(aim); // nothing lit, nothing chosen
          return;
        }
        // A finger has no hover, so the first tap shows what it hit and a second one, or Check, settles it.
        touching.value = true;
        const was = held.value;
        const again =
          was &&
          (was.picked
            ? pickFeature(tap, pack.features, target.kind, map.metres(FINGER_PX)) === was.picked
            : distanceM(tap, circle(was.at, reachM(target.kind, was.slackM))) === 0);
        if (again) return answerWith(was);
        held.value = aimAt(tap, FINGER_PX);
        show(held.value);
      });
      confirm = () => {
        if (held.value && !result.value) answerWith(held.value);
      };

      function answerWith({ at, slackM, picked }: Aim) {
        const grade = gradeTap(at, target, pack.features, slackM, q.blank, picked);
        const answer: LocateAnswer = { ...grade, tap: at };
        submit(answer);
        void respond(at, grade);
      }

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

    return { ...viewableUtils, ...questionUtils, question, result, byDistance, held, touching, begin, confirm: () => confirm() };
  },
});
</script>
