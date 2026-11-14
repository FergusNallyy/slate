/** Registers every ShapeUtil. Call once at startup, before the first render. */

import { registerShapeUtil } from '@/render/shapes';
import { arrowUtil } from '@/render/shapes/arrow';
import { drawUtil } from '@/render/shapes/draw';
import { frameUtil } from '@/render/shapes/frame';
import { geoUtil } from '@/render/shapes/geo';
import { groupUtil } from '@/render/shapes/group';
import { imageUtil } from '@/render/shapes/image';
import { lineUtil } from '@/render/shapes/line';
import { noteUtil } from '@/render/shapes/note';
import { textUtil } from '@/render/shapes/text';

export function registerAllShapeUtils(): void {
  registerShapeUtil(geoUtil);
  registerShapeUtil(drawUtil);
  registerShapeUtil(textUtil);
  registerShapeUtil(noteUtil);
  registerShapeUtil(imageUtil);
  registerShapeUtil(lineUtil);
  registerShapeUtil(arrowUtil);
  registerShapeUtil(frameUtil);
  registerShapeUtil(groupUtil);
}
