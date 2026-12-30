import { createEffect, createMemo, createSignal, Show } from "solid-js";
import uPlot from "uplot";

import { sameData } from "./api.ts";
import { UNKNOWN } from "./format.ts";

export interface Point {
  runId: number;
  name: string;
  /** `null` is a gap in the line and not a zero. */
  value: number | null;
}

interface ChartProps {
  title: string;
  points: Point[];
  format: (value: number | null) => string;
  /** From 0 to 1, whatever the values are, so that a small change does not look large. */
  isShare?: boolean;
  note?: string | undefined;
}

const HEIGHT = 170;
const INK = "#5f5f5c";
const GRID = "#e2e2de";
const LINE = "#257de0";
const FONT = "11px system-ui, sans-serif";

/** One metric over the runs, the oldest on the left. */
export function TrendChart(props: ChartProps) {
  const points = createMemo(() => props.points, { equals: sameData });
  const [hovered, setHovered] = createSignal<number | null>(null);
  const known = () => points().filter(({ value }) => value !== null).length;
  const shown = () => points()[hovered() ?? -1] ?? points().at(-1);
  return (
    <figure class="panel">
      <figcaption>
        <h3>{props.title}</h3>
        <p class="truncate">
          <strong class="text-base tabular-nums">{props.format(shown()?.value ?? null)}</strong>{" "}
          <span class="text-muted">{shown()?.name}</span>
        </p>
      </figcaption>
      <Show when={known() > 0} fallback={<p class="text-muted py-8">None of these runs has this value.</p>}>
        <Plot {...props} points={points()} onHover={setHovered} />
        <Show when={props.note}>
          <p class="text-muted text-xs">{props.note}</p>
        </Show>
        <Show when={known() < points().length}>
          <p class="text-muted text-xs">
            Without a value: {points().length - known()} of {points().length} runs
          </p>
        </Show>
      </Show>
    </figure>
  );
}

function Plot(props: ChartProps & { onHover: (index: number | null) => void }) {
  let box: HTMLDivElement;
  createEffect(
    () => ({ title: props.title, points: props.points, format: props.format, isShare: props.isShare === true }),
    ({ title, points, format, isShare }) => {
      const axis = { stroke: INK, font: FONT, grid: { stroke: GRID, width: 1 }, ticks: { show: false } };
      const plot = new uPlot(
        {
          width: box.clientWidth,
          height: HEIGHT,
          legend: { show: false },
          cursor: { y: false, drag: { x: false, y: false }, points: { size: 10 } },
          scales: {
            x: { time: false, range: () => [-0.5, points.length - 0.5] },
            y: { range: isShare ? () => [0, 1] : (_plot, _min, max) => [0, max > 0 ? max * 1.1 : 1] },
          },
          series: [
            {},
            { label: title, stroke: LINE, width: 2, spanGaps: false, points: { show: true, size: 8, fill: LINE } },
          ],
          axes: [
            {
              ...axis,
              size: 28,
              grid: { show: false },
              incrs: [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000],
              values: (_plot, places) => places.map((place) => (points[place] ? `#${points[place].runId}` : "")),
            },
            { ...axis, size: isShare ? 56 : 84, values: (_plot, values) => values.map((value) => format(value)) },
          ],
          hooks: { setCursor: [({ cursor }) => props.onHover(cursor.idx ?? null)] },
        },
        [points.map((_, index) => index), points.map(({ value }) => value)],
        box,
      );
      const resize = new ResizeObserver(() => {
        if (box.clientWidth !== plot.width) plot.setSize({ width: box.clientWidth, height: HEIGHT });
      });
      resize.observe(box);
      return () => {
        resize.disconnect();
        plot.destroy();
      };
    },
  );
  const spoken = () =>
    `${props.title} by run: ${props.points.map(({ runId, value }) => `#${runId} ${value === null ? UNKNOWN : props.format(value)}`).join(", ")}`;
  return <div ref={(element) => (box = element)} class="mt-2 overflow-hidden" role="img" aria-label={spoken()} />;
}
