/**
 * An animated chart: monthly values grow in as bars, a 3-month average draws
 * itself on top, then the peak gets a callout. The data is a prop, so the
 * same video renders any series:
 *
 *   npm run studio
 *   npm run render                                   → out/video.mp4
 *   npx khepri render src/video.tsx -o out/q.mp4 --props '{"data":[{"label":"Q1","value":12},{"label":"Q2","value":19}]}'
 *   npx khepri render src/video.tsx -o out/square.mp4 --size 1:1
 */

import { z } from 'zod';
import { defineComposition, Easing, interpolate, spring } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, mountReact, useProps, useTime, useVideoConfig } from '@khepri-video/react';

const schema = z.object({
  title: z.string().max(48),
  subtitle: z.string().max(80),
  /** Appended to values, e.g. "k" or "%". */
  unit: z.string().max(4),
  data: z
    .array(z.object({ label: z.string().max(6), value: z.number().nonnegative() }))
    .min(2)
    .max(24),
  source: z.string().max(80),
  barColor: z.string().regex(/^#[0-9a-f]{6}$/i),
  lineColor: z.string().regex(/^#[0-9a-f]{6}$/i),
});
type Props = z.infer<typeof schema>;

const composition = defineComposition({
  id: '{{ID}}',
  schema,
  defaultProps: {
    title: 'Monthly active users, 2026',
    subtitle: 'Thousands of people who opened the app at least once that month',
    unit: 'k',
    data: [
      { label: 'Jan', value: 245 },
      { label: 'Feb', value: 262 },
      { label: 'Mar', value: 251 },
      { label: 'Apr', value: 284 },
      { label: 'May', value: 301 },
      { label: 'Jun', value: 296 },
      { label: 'Jul', value: 322 },
      { label: 'Aug', value: 341 },
      { label: 'Sep', value: 335 },
      { label: 'Oct', value: 368 },
      { label: 'Nov', value: 412 },
      { label: 'Dec', value: 397 },
    ],
    source: 'Sample data. Replace it in src/video.tsx or with --props.',
    barColor: '#3e63dd',
    lineColor: '#e5590f',
  },
  fps: 30,
  durationInFrames: 270, // 9 s
  size: ['16:9', '1:1'],
});

// Light theme. Text always uses these inks, never the series colours.
const SURFACE = '#f6f5f1';
const INK = '#16181d';
const INK_2 = '#5d6270';
const GRID = '#16181d14';

// Timeline (seconds).
const BARS_AT = 0.9;
const STAGGER = 0.07;
const LINE_AT = 2.7;
const LINE_FOR = 1.6;
const PEAK_AT = 4.8;

/** A round axis maximum and step (1, 2, 2.5 or 5 × 10ⁿ) for about `ticks` gridlines. */
function niceScale(max: number, ticks = 5): { top: number; step: number } {
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  return { top: Math.ceil(max / step) * step, step };
}

const fmt = (v: number) => Math.round(v).toLocaleString('en-US'); // always pass a locale

function Chart() {
  const { title, subtitle, unit, data, source, barColor, lineColor } = useProps<Props>();
  const { width, height } = useVideoConfig();
  const t = useTime();
  const u = Math.min(width, height) / 1080;
  const square = width / height < 1.2;

  // ---- geometry (pixels) ----
  const padX = (square ? 80 : 120) * u;
  const top = (square ? 390 : 320) * u; // header height
  const bottom = (square ? 150 : 140) * u; // x labels + source
  const axisW = 90 * u; // y labels
  const plot = { x: padX + axisW, y: top, w: width - 2 * padX - axisW, h: height - top - bottom };
  const { top: yMax, step } = niceScale(Math.max(...data.map((d) => d.value)) * 1.08);
  const y = (v: number) => plot.y + plot.h - (v / yMax) * plot.h;
  const slot = plot.w / data.length;
  const barW = Math.min(slot * 0.62, 96 * u);
  const cx = (i: number) => plot.x + slot * (i + 0.5);

  // ---- animation ----
  const intro = spring({ time: t - 0.1, damping: 22 });
  const grid = interpolate(t, [0.4, 1.1], [0, 1], { easing: Easing.outCubic });
  const grow = data.map((_, i) => spring({ time: t - BARS_AT - i * STAGGER, damping: 17, stiffness: 120 }));
  const peak = data.reduce((best, d, i) => (d.value > data[best]!.value ? i : best), 0);
  const focus = interpolate(t, [PEAK_AT, PEAK_AT + 0.5], [0, 1], { easing: Easing.inOutCubic });
  const callout = spring({ time: t - PEAK_AT - 0.15, damping: 15 });

  // 3-month trailing average, drawn left to right.
  const avg = data.map((_, i) => {
    const w = data.slice(Math.max(0, i - 2), i + 1);
    return w.reduce((n, d) => n + d.value, 0) / w.length;
  });
  const pts = avg.map((v, i) => [cx(i), y(v)] as const);
  const segs = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i]![0], p[1] - pts[i]![1]));
  const total = segs.reduce((a, b) => a + b, 0);
  const drawn = interpolate(t, [LINE_AT, LINE_AT + LINE_FOR], [0, 1], { easing: Easing.inOutCubic }) * total;
  // The pen's position at `drawn` along the polyline.
  let pen = pts[0]!;
  for (let i = 0, acc = 0; i < segs.length; acc += segs[i]!, i++) {
    if (drawn <= acc + segs[i]!) {
      const k = (drawn - acc) / segs[i]!;
      pen = [pts[i]![0] + (pts[i + 1]![0] - pts[i]![0]) * k, pts[i]![1] + (pts[i + 1]![1] - pts[i]![1]) * k];
      break;
    }
    pen = pts[i + 1]!;
  }

  // Headline number counts up with the bars.
  const first = data[0]!.value;
  const last = data[data.length - 1]!.value;
  const change = first > 0 ? ((last - first) / first) * 100 : 0;
  const counted = interpolate(t, [BARS_AT, BARS_AT + 0.4 + data.length * STAGGER], [0, change], { easing: Easing.outCubic });

  const label = { fontSize: 28 * u, fill: INK_2, fontVariantNumeric: 'tabular-nums' } as const;

  return (
    <AbsoluteFill style={{ background: SURFACE, color: INK, fontFamily: 'Inter', fontFeatureSettings: '"cv11"' }}>
      {/* Header */}
      <div
        style={{
          position: 'absolute',
          left: padX,
          right: padX,
          top: (square ? 80 : 84) * u,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: 40 * u,
          opacity: intro,
          transform: `translateY(${(1 - intro) * 24 * u}px)`,
        }}
      >
        <div style={{ maxWidth: square ? 640 * u : 1150 * u }}>
          <h1 style={{ margin: 0, fontSize: (square ? 52 : 64) * u, fontWeight: 750, letterSpacing: '-0.03em', lineHeight: 1.08 }}>{title}</h1>
          <p style={{ margin: `${14 * u}px 0 0`, fontSize: 30 * u, color: INK_2, lineHeight: 1.35 }}>{subtitle}</p>
          <div style={{ display: 'flex', gap: 36 * u, marginTop: 22 * u, fontSize: 28 * u, color: INK_2 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 12 * u }}>
              <span style={{ width: 22 * u, height: 22 * u, borderRadius: 4 * u, background: barColor }} /> Monthly
            </span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 12 * u }}>
              <span style={{ width: 30 * u, height: 4 * u, borderRadius: 2 * u, background: lineColor }} /> 3-month average
            </span>
          </div>
        </div>
        <div style={{ textAlign: 'right', flex: 'none' }}>
          <div style={{ fontSize: (square ? 84 : 96) * u, fontWeight: 800, letterSpacing: '-0.04em', lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>
            {change >= 0 ? '+' : '−'}
            {fmt(Math.abs(counted))}%
          </div>
          <div style={{ marginTop: 10 * u, fontSize: 28 * u, color: INK_2 }}>
            {data[0]!.label} → {data[data.length - 1]!.label}
          </div>
        </div>
      </div>

      <svg width={width} height={height} style={{ position: 'absolute', inset: 0 }}>
        {/* Gridlines + y labels (recessive) */}
        {Array.from({ length: Math.round(yMax / step) + 1 }, (_, k) => {
          const v = k * step;
          const delay = k * 0.06;
          const o = interpolate(t, [0.4 + delay, 1 + delay], [0, 1], { easing: Easing.outCubic });
          return (
            <g key={k} opacity={o}>
              <line x1={plot.x} x2={plot.x + plot.w * grid} y1={y(v)} y2={y(v)} stroke={k === 0 ? `${INK}55` : GRID} strokeWidth={(k === 0 ? 2 : 1.5) * u} />
              <text x={plot.x - 20 * u} y={y(v) + 10 * u} textAnchor="end" {...label}>
                {v === 0 ? '0' : `${fmt(v)}${unit}`}
              </text>
            </g>
          );
        })}

        {/* Bars: rounded data end, square at the baseline, a gap between neighbours */}
        {data.map((d, i) => {
          const h = Math.max(0, (d.value / yMax) * plot.h * grow[i]!);
          const r = Math.min(8 * u, h / 2, barW / 2);
          const x = cx(i) - barW / 2;
          const yb = plot.y + plot.h;
          const dim = i === peak ? 1 : 1 - 0.55 * focus;
          return (
            <g key={i} opacity={dim}>
              <path
                d={`M${x},${yb} V${yb - h + r} Q${x},${yb - h} ${x + r},${yb - h} H${x + barW - r} Q${x + barW},${yb - h} ${x + barW},${yb - h + r} V${yb} Z`}
                fill={barColor}
              />
              <text x={cx(i)} y={yb + 46 * u} textAnchor="middle" {...label} opacity={Math.min(1, grow[i]! * 2)}>
                {d.label}
              </text>
            </g>
          );
        })}

        {/* 3-month average */}
        {drawn > 0 && (
        <polyline
          points={pts.map((p) => p.join(',')).join(' ')}
          fill="none"
          stroke={lineColor}
          strokeWidth={5 * u}
          strokeLinejoin="round"
          strokeLinecap="round"
          strokeDasharray={`${drawn} ${total + 1}`}
          opacity={1 - 0.4 * focus}
        />
        )}
        {drawn > 0 && <circle cx={pen[0]} cy={pen[1]} r={9 * u} fill={lineColor} stroke={SURFACE} strokeWidth={4 * u} opacity={1 - 0.4 * focus} />}

        {/* Peak callout */}
        {callout > 0.001 && (
          <g opacity={Math.min(1, callout * 1.5)} transform={`translate(${cx(peak)}, ${y(data[peak]!.value) - 26 * u}) scale(${0.8 + 0.2 * callout})`}>
            <rect x={-120 * u} y={-98 * u} width={240 * u} height={84 * u} rx={16 * u} fill={INK} />
            <path d={`M${-14 * u},${-15 * u} L0,0 L${14 * u},${-15 * u} Z`} fill={INK} />
            <text x={0} y={-66 * u} textAnchor="middle" fontSize={24 * u} fill="#ffffffaa" fontWeight={500}>
              Peak · {data[peak]!.label}
            </text>
            <text x={0} y={-30 * u} textAnchor="middle" fontSize={34 * u} fill="#fff" fontWeight={750}>
              {fmt(data[peak]!.value)}
              {unit}
            </text>
          </g>
        )}
      </svg>

      <div style={{ position: 'absolute', left: padX, bottom: 40 * u, fontSize: 26 * u, color: INK_2, opacity: grid }}>{source}</div>
    </AbsoluteFill>
  );
}

mountReact(composition, Chart, { setup: () => loadInter() });
