import { Question, ViewComponent } from '@vue-skuilder/common-ui';
import { Answer, Evaluation, ViewData } from '@vue-skuilder/common';
import DriveView from './drive.vue';
import { gradeDrive } from './grade';
import { GeoDriveDataShape } from './shapes.js';

export interface GeoDriveAnswer extends Answer {
  /** road ids in the order chosen */
  chose: string[];
  /** the route's own roads: they live in the pack, so the record carries them too */
  roads: string[];
}

/** "Drive from A to B": pick the roads, in order. */
export class GeoDrive extends Question {
  public static dataShapes = [GeoDriveDataShape];
  public static views: ViewComponent[] = [DriveView];
  public static acceptsUserData = false;

  public pack: string;
  public route: string;

  constructor(data: ViewData[]) {
    super(data);
    this.pack = data[0].pack as string;
    this.route = data[0].route as string;
  }

  public isCorrect(answer: Answer): boolean {
    const { chose, roads } = answer as GeoDriveAnswer;
    return gradeDrive(chose, roads).ok;
  }

  /** Not timed: working out a route is the point. */
  public evaluate(answer: Answer, _timeSpent: number): Evaluation {
    const { chose, roads } = answer as GeoDriveAnswer;
    const { ok, performance } = gradeDrive(chose, roads);
    return { isCorrect: ok, performance };
  }

  public dataShapes() {
    return GeoDrive.dataShapes;
  }

  public views() {
    return GeoDrive.views;
  }
}
