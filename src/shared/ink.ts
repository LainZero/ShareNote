// Ink stroke outline (pressure-sensitive) shared by the canvas and HTML export.
import { getStroke } from 'perfect-freehand';

export function strokePath(points: [number, number, number][], size: number, highlighter: boolean): string {
  if (!points.length) return '';
  const outline = getStroke(points, {
    size,
    thinning: highlighter ? 0 : 0.55,
    smoothing: 0.5,
    streamline: 0.4,
    simulatePressure: points.every((p) => p[2] === 0.5),
    last: true,
  });
  if (!outline.length) return '';
  const d = outline.reduce(
    (acc, [x0, y0], i, arr) => {
      const [x1, y1] = arr[(i + 1) % arr.length];
      acc.push(x0.toFixed(1), y0.toFixed(1), ((x0 + x1) / 2).toFixed(1), ((y0 + y1) / 2).toFixed(1));
      return acc;
    },
    ['M', ...outline[0].map((n) => n.toFixed(1)), 'Q'],
  );
  return d.join(' ') + ' Z';
}
