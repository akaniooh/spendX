import { useLayoutEffect, useRef, useState } from 'react';

export interface ChartPoint { t: number; v: number }

/**
 * Line chart with a value axis on the left, a time axis along the bottom and a hover read-out: moving the pointer
 * (or a finger) over the chart shows the exact time and value of the nearest point. Drawn at the real pixel width,
 * so the labels stay the same size on every screen.
 */
export function LineChart({ points, formatValue, ariaLabel, id, height: baseHeight = 280, fill = false }: { points: ChartPoint[]; formatValue: (v: number) => string; ariaLabel: string; id: string; height?: number; fill?: boolean }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [boxH, setBoxH] = useState(0);
  const [hover, setHover] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setWidth(Math.max(260, Math.round(r.width)));
      setBoxH(Math.round(r.height));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  if (points.length === 0) return null;
  // In fill mode the wrapper stretches to the space the card gives it and the chart is drawn to that height.
  const height = fill ? Math.max(baseHeight, boxH) : baseHeight;
  const pts = points.length === 1 ? [points[0], { t: points[0].t + 1, v: points[0].v }] : points;
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  let lo = Math.min(...pts.map((p) => p.v)), hi = Math.max(...pts.map((p) => p.v));
  if (hi === lo) { const d = Math.abs(hi) * 0.01 || 1; lo -= d; hi += d; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;

  const yTicks = [0, 1, 2, 3].map((i) => lo + ((hi - lo) * i) / 3);
  const yLabels = yTicks.map(formatValue);
  const T = 12, B = 28, R = 14;
  const L = Math.min(110, Math.max(...yLabels.map((l) => l.length)) * 7 + 18);
  const innerW = width - L - R, innerH = height - T - B;
  const x = (t: number) => L + (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * innerW);
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * innerH;

  const span = t1 - t0;
  const fmtAxis = (t: number) => (span <= 48 * 3_600_000
    ? new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: span <= 6 * 3_600_000 ? '2-digit' : undefined })
    : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  const fmtTip = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const xCount = width < 420 ? 3 : 5;
  const xTicks = Array.from({ length: xCount }, (_, i) => t0 + (span * i) / (xCount - 1));

  const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.t).toFixed(1)} ${y(p.v).toFixed(1)}`).join(' ');
  const area = `${line} L${x(t1).toFixed(1)} ${T + innerH} L${x(t0).toFixed(1)} ${T + innerH} Z`;

  const move = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    let best = 0, bestD = Infinity;
    pts.forEach((p, i) => { const d = Math.abs(x(p.t) - px); if (d < bestD) { bestD = d; best = i; } });
    setHover(best);
  };

  const hp = hover === null ? null : pts[hover];
  const tipLines = hp ? [fmtTip(hp.t), formatValue(hp.v)] : [];
  const tipW = hp ? Math.max(...tipLines.map((l) => l.length)) * 7.4 + 22 : 0;
  const tipH = 46;
  const tipX = hp ? (x(hp.t) + 14 + tipW > width - 4 ? x(hp.t) - 14 - tipW : x(hp.t) + 14) : 0;
  const tipY = hp ? Math.min(Math.max(y(hp.v) - tipH / 2, T), T + innerH - tipH) : 0;

  return (
    <div className={`lc${fill ? ' lc-fill' : ''}`} ref={wrap} style={fill ? { minHeight: baseHeight } : undefined}>
      <svg width={width} height={height} className={fill ? 'lc-svg-abs' : undefined} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel} onPointerMove={move} onPointerDown={move} onPointerLeave={() => setHover(null)}>
        <defs>
          <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity=".28" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {yTicks.map((tv, i) => (
          <g key={i}>
            <line className="lc-grid" x1={L} x2={width - R} y1={y(tv)} y2={y(tv)} />
            <text className="lc-label" x={L - 8} y={y(tv) + 4} textAnchor="end">{yLabels[i]}</text>
          </g>
        ))}
        {xTicks.map((tt, i) => (
          <text key={i} className="lc-label" x={x(tt)} y={height - 8} textAnchor={i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'}>{fmtAxis(tt)}</text>
        ))}
        <path d={area} fill={`url(#${id}-fill)`} />
        <path d={line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {hp && (
          <g className="lc-hover" pointerEvents="none">
            <line className="lc-cross" x1={x(hp.t)} x2={x(hp.t)} y1={T} y2={T + innerH} />
            <circle cx={x(hp.t)} cy={y(hp.v)} r="5" className="lc-dot" />
            <g transform={`translate(${tipX} ${tipY})`}>
              <rect className="lc-tip" width={tipW} height={tipH} rx="10" />
              <text className="lc-tip-time" x="11" y="18">{tipLines[0]}</text>
              <text className="lc-tip-value" x="11" y="36">{tipLines[1]}</text>
            </g>
          </g>
        )}
      </svg>
    </div>
  );
}
