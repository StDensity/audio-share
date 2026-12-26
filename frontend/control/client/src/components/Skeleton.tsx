interface SkeletonRowsProps {
  id: string;
  count?: number;
  className?: string;
}

/** Visual-only list placeholder; nearby StatusLine text carries the announcement. */
export function SkeletonRows({ id, count = 5, className = "" }: SkeletonRowsProps) {
  return (
    <div id={id} className={`skeleton-list ${className}`.trim()} data-skeleton="rows" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <div className="skeleton-row" key={index}>
          <span className="skeleton skeleton-art" />
          <span className="skeleton-lines">
            <span className="skeleton skeleton-title" />
            <span className="skeleton skeleton-subtitle" />
          </span>
        </div>
      ))}
    </div>
  );
}

interface SkeletonCardsProps {
  id: string;
  count?: number;
  className?: string;
}

export function SkeletonCards({ id, count = 4, className = "" }: SkeletonCardsProps) {
  return (
    <div id={id} className={`skeleton-card-grid ${className}`.trim()} data-skeleton="cards" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <span className="skeleton-card" key={index}>
          <span className="skeleton skeleton-card-art" />
          <span className="skeleton skeleton-card-title" />
          <span className="skeleton skeleton-card-meta" />
        </span>
      ))}
    </div>
  );
}
