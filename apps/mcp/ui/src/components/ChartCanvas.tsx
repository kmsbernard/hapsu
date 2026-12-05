/**
 * Tree-shaken Chart.js 4 + chartjs-chart-matrix wrapper.
 *
 * - Always renders inside a fixed-height container with `maintainAspectRatio: false` to prevent
 *   feedback resize loops between Chart.js responsive mode and MCP Apps iframe auto-resize.
 * - Delegates all scale/tooltip configuration to the pure DOM-free `buildChartJsConfig` in
 *   `src/ui/transforms.ts` so axis roles and formatting are unit-tested in Vitest.
 * - Reads resolved host CSS variables via `getComputedStyle` and refreshes on `themeVersion`.
 * - Tooltips render on Canvas (no HTML injection surface from untrusted event/series strings).
 */

import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  type ChartConfiguration,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
} from "chart.js";
import { MatrixController, MatrixElement } from "chartjs-chart-matrix";
import { useEffect, useRef } from "preact/hooks";
import {
  buildChartJsConfig,
  type CartesianModel,
  type ChartThemeColors,
  type HeatmapModel,
  type ValueFormat,
} from "../../../src/ui/transforms.ts";

Chart.register(
  BarController,
  BarElement,
  CategoryScale,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  MatrixController,
  MatrixElement,
  PointElement,
  Tooltip,
);

function readThemeColors(): ChartThemeColors {
  const style = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    text: pick("--h-text", "#0f172a"),
    muted: pick("--h-text-muted", "#64748b"),
    border: pick("--h-border", "#e2e8f0"),
    bg: pick("--h-bg", "#ffffff"),
  };
}

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
  );
}

export interface ChartCanvasProps {
  readonly model: CartesianModel | HeatmapModel;
  readonly chartType: "line" | "bar" | "stacked_bar" | "area" | "heatmap";
  readonly yFormat: ValueFormat;
  readonly ariaLabel: string;
  readonly themeVersion: number;
}

export function ChartCanvas({
  model,
  chartType,
  yFormat,
  ariaLabel,
  themeVersion,
}: ChartCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const chartRef = useRef<Chart | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    chartRef.current?.destroy();
    chartRef.current = null;

    const config = buildChartJsConfig({
      model,
      chartType,
      yFormat,
      ariaLabel,
      colors: readThemeColors(),
      animate: !reducedMotion(),
    }) as unknown as ChartConfiguration;

    chartRef.current = new Chart(canvas, config);
    return () => {
      chartRef.current?.destroy();
      chartRef.current = null;
    };
  }, [model, chartType, yFormat, ariaLabel, themeVersion]);

  return (
    <div class="chart-box">
      <canvas ref={canvasRef} role="img" aria-label={ariaLabel} />
    </div>
  );
}
