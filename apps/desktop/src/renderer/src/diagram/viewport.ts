/** Panning and zooming: the diagram point (0, 0) is drawn at (x, y), and everything is `scale` times its size. */
export interface View {
  x: number;
  y: number;
  scale: number;
}

export const MIN_SCALE = 0.1;
export const MAX_SCALE = 2.5;
const MARGIN = 24;

const clamp = (scale: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));

/** Zooms by `factor`, keeping the screen point (px, py) over the same spot of the diagram. */
export function zoomAt(view: View, factor: number, px: number, py: number): View {
  const scale = clamp(view.scale * factor);
  const k = scale / view.scale;
  return { scale, x: px - (px - view.x) * k, y: py - (py - view.y) * k };
}

/** Shows the whole diagram, centred, at no more than its real size. */
export function fitView(width: number, height: number, viewWidth: number, viewHeight: number): View {
  if (width <= 0 || height <= 0 || viewWidth <= 0 || viewHeight <= 0) return { x: MARGIN, y: MARGIN, scale: 1 };
  const scale = clamp(Math.min(1, (viewWidth - 2 * MARGIN) / width, (viewHeight - 2 * MARGIN) / height));
  return { scale, x: (viewWidth - width * scale) / 2, y: Math.max(MARGIN, (viewHeight - height * scale) / 2) };
}

/** Moves the view so the diagram box (x, y, width, height) is in the middle of the screen, at the current zoom. */
export function centreOn(view: View, box: { x: number; y: number; width: number; height: number }, viewWidth: number, viewHeight: number): View {
  return { ...view, x: viewWidth / 2 - (box.x + box.width / 2) * view.scale, y: viewHeight / 2 - (box.y + box.height / 2) * view.scale };
}
