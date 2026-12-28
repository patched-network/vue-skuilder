import { Question, ViewComponent } from '@vue-skuilder/common-ui';
import { Answer, Evaluation, ViewData } from '@vue-skuilder/common';
import type { TapGrade } from '../../geometry';
import type { Position } from '../../pack';
import LocateView from './locate.vue';
import { GeoLocateDataShape } from './shapes.js';

/**
 * The view grades the tap, because only it knows the zoom level and has the pack loaded. The
 * record keeps where they tapped and what they hit, so mix-ups can be read back later.
 */
export interface LocateAnswer extends TapGrade {
  tap: Position;
}

/** "Tap Granville Street": find a named feature on an unlabelled map. */
export class GeoLocate extends Question {
  public static dataShapes = [GeoLocateDataShape];
  public static views: ViewComponent[] = [LocateView];
  public static acceptsUserData = false;

  public pack: string;
  public feature: string;
  public prompt: string;
  public blank: boolean;

  constructor(data: ViewData[]) {
    super(data);
    this.pack = data[0].pack as string;
    this.feature = data[0].feature as string;
    this.prompt = data[0].prompt as string;
    this.blank = data[0].context === 'blank';
  }

  public isCorrect(answer: Answer): boolean {
    return (answer as LocateAnswer).ok;
  }

  /**
   * Accuracy only. Panning and zooming to find a street isn't hesitation, so time isn't scored.
   *
   * A correct tap also counts `found:<feature>`, which courses use to hold back harder cards
   * about a feature until the learner has placed it.
   */
  public evaluate(answer: Answer, _timeSpent: number): Evaluation {
    const { ok, score } = answer as LocateAnswer;
    return {
      isCorrect: ok,
      performance: ok ? { _global: score, [`found:${this.feature}`]: null } : score,
    };
  }

  public dataShapes() {
    return GeoLocate.dataShapes;
  }

  public views() {
    return GeoLocate.views;
  }
}
