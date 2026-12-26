interface GrooveMarkProps {
  className?: string;
  size?: number;
}

export function GrooveMark({ className, size }: GrooveMarkProps) {
  return (
    <svg
      className={className}
      viewBox="0 0 48 48"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <g fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
        <circle cx="20.5" cy="25" r="16.5" />
        <circle cx="23.5" cy="24.4" r="11.5" />
        <circle cx="26.5" cy="23.8" r="6.5" />
        <circle cx="29.5" cy="23.2" r="1.8" fill="currentColor" stroke="none" />
      </g>
    </svg>
  );
}

export function GroovePrint({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 400 400"
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="xMidYMid slice"
    >
      <g fill="none" stroke="currentColor">
        {Array.from({ length: 18 }, (_, index) => {
          const r = 24 + index * 10.5;
          const cx = 198 + Math.min(index * 1.35, 22);
          const cy = 202 + Math.sin(index * 0.7) * 3;
          return (
            <circle
              key={index}
              cx={cx}
              cy={cy}
              r={r}
              strokeWidth={index % 3 === 0 ? 2.8 : 1.4}
              opacity={index % 4 === 0 ? 0.95 : 0.62}
            />
          );
        })}
        <circle cx="216" cy="201" r="7" fill="currentColor" stroke="none" />
      </g>
    </svg>
  );
}
