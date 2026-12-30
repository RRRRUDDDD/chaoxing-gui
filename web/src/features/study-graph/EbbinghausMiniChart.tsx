import { useMemo } from 'react';
import { STAGE_STRENGTH_DAYS, clampStage } from './layout';

export interface EbbinghausMiniChartProps {
  stage?: number | string | null;
  retention?: number | null;
  nextReviewDue?: string | null;
}

export function EbbinghausMiniChart({
  stage = 0,
  retention = 0,
  nextReviewDue = null,
}: EbbinghausMiniChartProps) {
  const safeStage = clampStage(stage);
  const strength = STAGE_STRENGTH_DAYS[safeStage] ?? 0.5;
  const safeRetention = Math.max(0, Math.min(1, Number(retention) || 0));
  const pct = Math.round(safeRetention * 100);

  const W = 280;
  const H = 88;
  const padL = 8;
  const padR = 8;
  const padT = 10;
  const padB = 16;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const horizonDays = strength * 1.4;

  const { linePath, areaPath, dotX, dotY, warnY } = useMemo(() => {
    const steps = 28;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= steps; i += 1) {
      const ratio = i / steps;
      const t = ratio * horizonDays;
      const r = Math.exp(-t / strength);
      const x = padL + ratio * plotW;
      const y = padT + (1 - r) * plotH;
      pts.push([Number(x.toFixed(1)), Number(y.toFixed(1))]);
    }
    const line = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p[0]} ${p[1]}`).join(' ');
    const area = `${line} L ${padL + plotW} ${padT + plotH} L ${padL} ${padT + plotH} Z`;
    const clampedR = Math.max(0.05, Math.min(1, safeRetention || 0.05));
    const elapsedDays = safeRetention <= 0 ? horizonDays : Math.min(horizonDays, -Math.log(clampedR) * strength);
    const dx = padL + (elapsedDays / horizonDays) * plotW;
    const dy = padT + (1 - safeRetention) * plotH;
    const wy = padT + (1 - 0.7) * plotH;
    return { linePath: line, areaPath: area, dotX: dx, dotY: dy, warnY: wy };
  }, [horizonDays, plotH, plotW, safeRetention, strength]);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-semibold text-on-surface tnum">当前留存 {pct}%</span>
        <span className="text-[11px] text-on-surface-variant tnum">
          阶段 {safeStage}/6 · 周期 {strength < 1 ? '12小时' : `${strength}天`}
          {nextReviewDue ? ` · 下次 ${String(nextReviewDue).slice(0, 10)}` : ''}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-[88px] w-full rounded-[12px] bg-surface-container-low"
        role="img"
        aria-label={`艾宾浩斯遗忘曲线，阶段 ${safeStage}，当前留存率 ${pct}%`}
      >
        <path d={areaPath} fill="var(--md-sys-color-primary-container)" opacity="0.45" />
        <line
          x1={padL}
          y1={warnY}
          x2={padL + plotW}
          y2={warnY}
          stroke="var(--md-sys-color-warning)"
          strokeWidth="1"
          strokeDasharray="4 3"
        />
        <text x={padL + plotW - 2} y={warnY - 3} textAnchor="end" fontSize="9" fill="var(--md-sys-color-warning)">
          70% 复习警戒线
        </text>
        <path d={linePath} fill="none" stroke="var(--md-sys-color-primary)" strokeWidth="2" strokeLinecap="round" />
        <circle
          cx={dotX}
          cy={dotY}
          r="4.5"
          fill="var(--md-sys-color-primary)"
          stroke="var(--md-sys-color-surface-container-lowest)"
          strokeWidth="2"
        />
        <text x={padL} y={H - 3} fontSize="9" fill="var(--md-sys-color-on-surface-variant)">刚复习</text>
        <text x={padL + plotW} y={H - 3} textAnchor="end" fontSize="9" fill="var(--md-sys-color-on-surface-variant)">
          {horizonDays < 1 ? `${Math.round(horizonDays * 24)}小时` : `${Math.round(horizonDays)}天`}
        </text>
      </svg>
    </div>
  );
}

export default EbbinghausMiniChart;
