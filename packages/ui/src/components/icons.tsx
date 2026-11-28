import type { ReactNode } from "react"

/* Linear's signature 14x14 status rings & priority/load signal bars + 15x15 1.4px geometric icons */

export function StatusRing({
  state,
  size = 14,
}: {
  state: "todo" | "progress" | "done" | "warning" | "blocked"
  size?: number
}) {
  if (state === "done") {
    return (
      <svg
        aria-hidden="true"
        data-slot="status-ring"
        data-state={state}
        width={size}
        height={size}
        viewBox="0 0 14 14"
        fill="none"
        className="shrink-0"
      >
        <circle cx="7" cy="7" r="6" fill="#27A644" />
        <path
          d="M4.5 7.1L6.2 8.8L9.6 5.3"
          stroke="white"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (state === "progress") {
    return (
      <svg
        aria-hidden="true"
        data-slot="status-ring"
        data-state={state}
        width={size}
        height={size}
        viewBox="0 0 14 14"
        fill="none"
        className="shrink-0"
      >
        <circle cx="7" cy="7" r="5.5" stroke="#EAB308" strokeWidth="1.4" />
        <path d="M7 1.5A5.5 5.5 0 0 1 12.5 7A5.5 5.5 0 0 1 7 12.5Z" fill="#EAB308" />
      </svg>
    )
  }
  if (state === "warning") {
    return (
      <svg
        aria-hidden="true"
        data-slot="status-ring"
        data-state={state}
        width={size}
        height={size}
        viewBox="0 0 14 14"
        fill="none"
        className="shrink-0"
      >
        <circle
          cx="7"
          cy="7"
          r="5.5"
          stroke="#F59E0B"
          strokeWidth="1.4"
          strokeDasharray="2.2 1.8"
        />
        <circle cx="7" cy="7" r="2.2" fill="#F59E0B" />
      </svg>
    )
  }
  if (state === "blocked") {
    return (
      <svg
        aria-hidden="true"
        data-slot="status-ring"
        data-state={state}
        width={size}
        height={size}
        viewBox="0 0 14 14"
        fill="none"
        className="shrink-0"
      >
        <circle cx="7" cy="7" r="5.5" stroke="#E5484D" strokeWidth="1.4" />
        <path d="M4.8 4.8L9.2 9.2" stroke="#E5484D" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg
      aria-hidden="true"
      data-slot="status-ring"
      data-state={state}
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      className="shrink-0"
    >
      <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeOpacity="0.38" strokeWidth="1.4" />
    </svg>
  )
}

export function LoadBars({ used, max }: { used: number; max: number }) {
  const ratio = max > 0 ? used / max : 0
  const activeBars = ratio === 0 ? 0 : ratio < 0.35 ? 1 : ratio < 0.65 ? 2 : ratio < 0.9 ? 3 : 4
  return (
    <svg
      aria-hidden="true"
      data-slot="load-bars"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      className="shrink-0"
    >
      {[
        { x: 1.5, y: 9, h: 3.5 },
        { x: 4.7, y: 6.8, h: 5.7 },
        { x: 7.9, y: 4.5, h: 8.0 },
        { x: 11.1, y: 2.2, h: 10.3 },
      ].map((b, idx) => (
        <rect
          key={b.x}
          x={b.x}
          y={b.y}
          width="1.9"
          height={b.h}
          rx="0.7"
          fill={
            idx < activeBars
              ? activeBars === 4
                ? "#F59E0B"
                : "var(--fg-primary)"
              : "var(--fg-quaternary)"
          }
          fillOpacity={idx < activeBars ? 0.9 : 0.4}
        />
      ))}
    </svg>
  )
}

type IconProps = { className?: string; size?: number }

function glyph(children: ReactNode) {
  return function Icon({ size = 15, className }: IconProps) {
    return (
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
      >
        {children}
      </svg>
    )
  }
}

export const Icons = {
  Eye: glyph(
    <>
      <path d="M1.5 8s2.4-4.5 6.5-4.5 6.5 4.5 6.5 4.5-2.4 4.5-6.5 4.5S1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="1.9" />
    </>,
  ),
  EyeOff: glyph(
    <path d="m2 2 12 12M6.6 3.7 8 3.5c4.1 0 6.5 4.5 6.5 4.5s-.6 1.2-1.9 2.4M3.7 5.2A11 11 0 0 0 1.5 8s2.4 4.5 6.5 4.5q1.4 0 2.6-.6" />,
  ),
  Copy: glyph(
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 3.5v-.4a1 1 0 0 0-1-1H3.5A1.4 1.4 0 0 0 2.1 3.5v6a1 1 0 0 0 1 1h.4" />
    </>,
  ),
  Upload: glyph(<path d="M8 10V2.5m-3 3 3-3 3 3M2.5 10v3.5h11V10" />),
  Download: glyph(<path d="M8 2.5V10M5 7l3 3 3-3M2.5 11v2.5h11V11" />),
  Refresh: glyph(<path d="M13 6a5.2 5.2 0 1 0 .1 3.5M13 2.8V6H9.8" />),
  Shield: glyph(<path d="m8 1.8 5 2v4.1c0 3-2.3 5-5 6.3-2.7-1.3-5-3.3-5-6.3V3.8Z" />),
  Logout: glyph(<path d="M7 2.5H3v11h4m-1-5.5h8m-3-3 3 3-3 3" />),
  AlertCircle: glyph(
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 4.8v3.6M8 11h.01" />
    </>,
  ),
  Sidebar: ({ size = 15, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <rect
        x="2"
        y="2.5"
        width="12"
        height="11"
        rx="2.2"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <line x1="6" y1="2.5" x2="6" y2="13.5" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  ),
  Doc: ({ size = 15, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <rect x="3" y="2" width="10" height="12" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M5.5 5.5H10.5M5.5 8H10.5M5.5 10.5H8.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  ),
  Chart: ({ size = 15, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M2.5 12.5H13.5M4.5 10V7.5M8 10V4M11.5 10V6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  ),
  Users: ({ size = 15, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <circle cx="6.5" cy="5.5" r="2.3" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M2.5 13C2.8 10.8 4.4 9.6 6.5 9.6C8.6 9.6 10.2 10.8 10.5 13"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <path
        d="M10.3 3.7C11.3 4 12 4.9 12 6C12 7.1 11.3 8 10.3 8.3M13.5 12.8C13.3 11.2 12.3 10.2 10.8 9.9"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  ),
  Cpu: ({ size = 15, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <rect x="4" y="4" width="8" height="8" rx="1.8" stroke="currentColor" strokeWidth="1.35" />
      <rect
        x="6.3"
        y="6.3"
        width="3.4"
        height="3.4"
        rx="0.6"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M6 2V4M10 2V4M6 12V14M10 12V14M2 6H4M2 10H4M12 6H14M12 10H14"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  ),
  Graph: ({ size = 15, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <circle cx="4" cy="8" r="2" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="11.5" cy="4" r="2" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="11.5" cy="12" r="2" stroke="currentColor" strokeWidth="1.35" />
      <path d="M5.8 7.1L9.7 4.9M5.8 8.9L9.7 11.1" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  ),
  Search: ({ size = 14, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <circle cx="7.2" cy="7.2" r="4.5" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M10.6 10.6L13.5 13.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  ),
  Layers: ({ size = 15, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M8 2.5L13.5 5.5L8 8.5L2.5 5.5L8 2.5Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path
        d="M2.5 8.3L8 11.3L13.5 8.3M2.5 11L8 14L13.5 11"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Key: ({ size = 15, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <circle cx="5.8" cy="8.5" r="3" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M8.3 6.8L13.2 3.5M11.2 4.9L12.6 6.5M12.8 3.8L14 5.2"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  ),
  Sparkle: ({ size = 14, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M8 2L9.4 6.6L14 8L9.4 9.4L8 14L6.6 9.4L2 8L6.6 6.6L8 2Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Plus: ({ size = 14, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M8 3.2V12.8M3.2 8H12.8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  ),
  Check: ({ size = 13, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M3.2 8.3L6.4 11.5L12.8 4.8"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Close: ({ size = 13, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M4.2 4.2L11.8 11.8M11.8 4.2L4.2 11.8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  ),
  ChevronRight: ({ size = 12, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M6 3.8L10.2 8L6 12.2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  ChevronDown: ({ size = 12, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M4.2 6.2L8 10L11.8 6.2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  ArrowUp: ({ size = 13, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M8 12.8V3.5M8 3.5L4.2 7.3M8 3.5L11.8 7.3"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Lock: ({ size = 13, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <rect
        x="3.5"
        y="7"
        width="9"
        height="6.5"
        rx="1.6"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <path
        d="M5.5 7V5C5.5 3.6 6.6 2.5 8 2.5C9.4 2.5 10.5 3.6 10.5 5V7"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  ),
  Sun: ({ size = 14, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <circle cx="8" cy="8" r="2.8" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M8 1.8V3.2M8 12.8V14.2M1.8 8H3.2M12.8 8H14.2M3.6 3.6L4.6 4.6M11.4 11.4L12.4 12.4M12.4 3.6L11.4 4.6M4.6 11.4L3.6 12.4"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  ),
  Moon: ({ size = 14, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M12.8 9.8A5.2 5.2 0 0 1 6.2 3.2A5.3 5.3 0 1 0 12.8 9.8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Filter: ({ size = 13, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M2.5 4.5H13.5M4.8 8H11.2M6.8 11.5H9.2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  ),
  External: ({ size = 12, className }: IconProps) => (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <path
        d="M6.5 3.5H4A1.5 1.5 0 0 0 2.5 5V12A1.5 1.5 0 0 0 4 13.5H11A1.5 1.5 0 0 0 12.5 12V9.5M9.5 2.5H13.5V6.5M13.2 2.8L7.5 8.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
}
