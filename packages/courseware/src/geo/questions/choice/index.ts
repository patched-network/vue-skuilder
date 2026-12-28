import { Question, ViewComponent } from '@vue-skuilder/common-ui';
import { Answer, ViewData } from '@vue-skuilder/common';
import ChoiceView from './choice.vue';
import { GeoChoiceDataShape } from './shapes.js';

export interface GeoChoiceAnswer extends Answer {
  /** id of the option chosen */
  chose: string;
}

/** A highlighted feature and four names: which is it, or which one meets it? */
export class GeoChoice extends Question {
  public static dataShapes = [GeoChoiceDataShape];
  public static views: ViewComponent[] = [ChoiceView];
  public static acceptsUserData = false;

  public pack: string;
  public ask: 'name' | 'crosses';
  public feature: string;
  public answer: string;
  public options: string[];

  constructor(data: ViewData[]) {
    super(data);
    this.pack = data[0].pack as string;
    this.ask = data[0].ask as 'name' | 'crosses';
    this.feature = data[0].feature as string;
    this.answer = data[0].answer as string;
    this.options = [this.answer, ...(data[0].distractors as string).split(',')];
  }

  public isCorrect(answer: Answer): boolean {
    return (answer as GeoChoiceAnswer).chose === this.answer;
  }

  /** Full marks up to 6 s, easing to 0.6 at 20 s: knowing a name is quicker than working it out. */
  protected displayedSkill(answer: Answer, timeSpent: number): number {
    if (!this.isCorrect(answer)) return 0;
    return 1 - 0.4 * Math.min(1, Math.max(0, timeSpent - 6000) / 14000);
  }

  public dataShapes() {
    return GeoChoice.dataShapes;
  }

  public views() {
    return GeoChoice.views;
  }
}
