/**
 * Tree-shaken Chart.js 4 wrapper for cartesian charts (line, area, bar, stacked bar).
 *
 * - Heatmap and Funnel now render as pure DOM components (no chartjs-chart-matrix or Legend plugin).
 * - Fixed-height container with `maintainAspectRatio: false` prevents iframe resize feedback loops.
 * - Inline 14-line crosshair plugin draws a subtle vertical guide on hover.
 * - Delegates all scale/partial-bucket/tooltip configuration to pure `buildChartJsConfig`.
 */

import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  type ChartConfiguration,
  Filler,
  LinearScale,
  LineController,
  LineElement,
  type Plugin,
  PointElement,
  Tooltip,
} from "chart.js";
import { useEffect, useRef } from "preact/hooks";
import {
  buildChartJsConfig,
  type CartesianModel,
  type ChartThemeColors,
  type ValueFormat,
} from "../../../src/ui/transforms.ts";

Chart.register(
  BarController,
  BarElement,
  CategoryScale,
  Filler,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
);

function createCrosshairPlugin(lineColor: string): Plugin {
  return {
    id: "hapsuCrosshair",
    afterDatasetsDraw(chart) {
      const active = chart.tooltip?.getActiveElements?.();
      if (!active || active.length === 0) return;
      const x = active[0]?.element?.x;
      const area = chart.chartArea;
      if (typeof x !== "number" || !area) return;
      const ctx = chart.ctx;
      ctx.save();
      ctx.beginPath();
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = lineColor;
      ctx.moveTo(x, area.top);
      ctx.lineTo(x, area.bottom);
      ctx.stroke();
      ctx.restore();
    },
  };
}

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
  readonly model: CartesianModel;
  readonly chartType: "line" | "bar" | "stacked_bar" | "area";
  readonly yFormat: ValueFormat;
  readonly ariaLabel: string;
  readonly themeVersion: number;
  readonly partialLastBucket?: boolean | undefined;
  readonly interval?: "hour" | "day" | "week" | undefined;
  readonly showTotalInTooltip?: boolean | undefined;
}

export function ChartCanvas({
  model,
  chartType,
  yFormat,
  ariaLabel,
  themeVersion,
  partialLastBucket,
  interval,
  showTotalInTooltip,
}: ChartCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const chartRef = useRef<Chart | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    chartRef.current?.destroy();
    chartRef.current = null;

    const colors = readThemeColors();
    const config = buildChartJsConfig({
      model,
      chartType,
      yFormat,
      colors,
      animate: !reducedMotion(),
      partialLastBucket,
      interval,
      showTotalInTooltip,
      hideLegend: true,
    }) as unknown as ChartConfiguration;

    if (!model.horizontal) {
      config.plugins = [createCrosshairPlugin(colors.border)];
    }

    chartRef.current = new Chart(canvas, config);
    return () => {
      chartRef.current?.destroy();
      chartRef.current = null;
    };
  }, [model, chartType, yFormat, themeVersion, partialLastBucket, interval, showTotalInTooltip]);

  return (
    <div class="chart-box">
      <canvas ref={canvasRef} role="img" aria-label={ariaLabel} />
    </div>
  );
}
