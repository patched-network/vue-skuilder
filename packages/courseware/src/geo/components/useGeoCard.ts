import { onBeforeUnmount, onMounted } from 'vue';
import type { QuestionViewUtils, ViewableUtils } from '@vue-skuilder/common-ui';
import type { Question } from '@vue-skuilder/common-ui';
import type { Answer } from '@vue-skuilder/common';

/** Answering rules common to geo cards: one attempt, then the answer is shown. */
export function useGeoCard<Q extends Question>(viewable: ViewableUtils, questionUtils: QuestionViewUtils<Q>) {
  // The answer is shown after one try, so a second would only be a copy.
  questionUtils.maxAttemptsPerView.value = 1;
  return {
    /** The learner's clock starts when there's a map to look at. */
    startClock() {
      viewable.startTime.value = viewable.startTime.value.clone().add(viewable.timeSpent.value);
    },
    /** Record the answer now, but stay on the card until it asks to move on. */
    submit(answer: Answer) {
      questionUtils.submitAnswer(answer, undefined, { deferAdvance: true });
    },
  };
}

/** 1..9 press the matching option. */
export function useDigitKeys(press: (index: number) => void) {
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || !/^[1-9]$/.test(e.key)) return;
    if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return;
    press(Number(e.key) - 1);
  };
  onMounted(() => window.addEventListener('keydown', onKey));
  onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
}

/** Enter submits. `submit` says whether it did; if not, Enter keeps its usual meaning. */
export function useEnterKey(submit: () => boolean) {
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof HTMLElement) {
      if (e.target.closest('input, textarea, select')) return;
      // The app's own buttons and links still work; a card button left focused by a click doesn't count.
      if (e.target.closest('a, button') && !e.target.closest('.geo-frame')) return;
    }
    // Submitting may focus Next, and a held key would press it.
    if (e.repeat || submit()) e.preventDefault();
  };
  onMounted(() => window.addEventListener('keydown', onKey));
  onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
}

export function shuffled<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
