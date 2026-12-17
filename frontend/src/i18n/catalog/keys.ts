// Types only: the union of every English area, so `t()` is checked against all keys without loading any area.
import type { en as core } from './en/core';
import type { en as trips } from './en/trips';
import type { en as dashboard } from './en/dashboard';
import type { en as profile } from './en/profile';
import type { en as deleted } from './en/deleted';
import type { en as trip } from './en/trip';
import type { en as map } from './en/mapText';
import type { en as editor } from './en/editor';
import type { en as site } from './en/site';
import type { en as privacy } from './en/privacy';
import type { en as ai } from './en/ai';
import type { en as collab } from './en/collab';
import type { en as sheet } from './en/sheet';
import type { en as inapp } from './en/inapp';
import type { en as failure } from './en/failure';
import type { en as quick } from './en/quick';
import type { en as savedTrip } from './en/savedTrip';
import type { en as queue } from './en/queue';
import type { en as addplace } from './en/addplace';
import type { en as reorder } from './en/reorder';
import type { en as hints } from './en/hints';
import type { en as mapsheet } from './en/mapsheet';
import type { en as tripDocs } from './en/tripDocs';
import type { en as palette } from './en/palette';
import type { en as mapcanvas } from './en/mapcanvas';

export type English = typeof core &
  typeof trips &
  typeof dashboard &
  typeof profile &
  typeof deleted &
  typeof trip &
  typeof map &
  typeof editor &
  typeof site &
  typeof privacy &
  typeof ai &
  typeof collab &
  typeof sheet &
  typeof inapp &
  typeof failure &
  typeof quick &
  typeof savedTrip &
  typeof queue &
  typeof addplace &
  typeof reorder &
  typeof hints &
  typeof mapsheet &
  typeof tripDocs &
  typeof palette &
  typeof mapcanvas;
