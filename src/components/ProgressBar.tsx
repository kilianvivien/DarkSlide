interface ProgressBarProps {
  label: string;
  /** 0 to 1, or null when the length of the work is unknown. */
  fraction: number | null;
  className?: string;
}

export function ProgressBar({ label, fraction, className = '' }: ProgressBarProps) {
  const percent = fraction === null ? null : Math.round(fraction * 100);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      className={`h-1 overflow-hidden rounded-full bg-zinc-800 ${className}`}
    >
      {percent === null
        ? <div className="loading-bar h-full w-2/5 rounded-full bg-accent-400" />
        : <div className="progress-fill h-full rounded-full bg-accent-400 transition-[width] duration-300 ease-out" style={{ width: `${percent}%` }} />}
    </div>
  );
}
