export function AmberLogo({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 select-none ${className}`}>
      <svg
        width="24"
        height="24"
        viewBox="0 0 28 28"
        fill="none"
        aria-hidden="true"
        className="shrink-0 text-[var(--text-primary)]"
      >
        {/* Left bracket */}
        <path
          d="M8.75 4.5H5.75C4.78 4.5 4 5.28 4 6.25V21.75C4 22.72 4.78 23.5 5.75 23.5H8.75"
          stroke="currentColor"
          strokeWidth="2.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Right bracket, split for the amber dot */}
        <path
          d="M19.25 4.5H22.25C23.22 4.5 24 5.28 24 6.25V9.25"
          stroke="currentColor"
          strokeWidth="2.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M24 18.75V21.75C24 22.72 23.22 23.5 22.25 23.5H19.25"
          stroke="currentColor"
          strokeWidth="2.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Amber accent dot */}
        <circle cx="24" cy="14" r="2.2" fill="var(--amber)" />
        {/* Monogram A */}
        <path
          d="M9.75 19.5L14 8.5L18.25 19.5M11.15 16.25H16.85"
          stroke="currentColor"
          strokeWidth="2.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>

      <span className="font-mono text-[16px] font-semibold leading-none tracking-[-0.02em] text-[var(--text-primary)]">
        amber
      </span>
    </span>
  );
}
