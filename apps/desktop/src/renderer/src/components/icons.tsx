import type { ObjectRef } from "@tessera/core";

const base = {
  width: 14,
  height: 14,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

/** Small line icons for the kinds of objects in the tree. */
export function KindIcon({ kind, className = "" }: { kind: ObjectRef["kind"]; className?: string }) {
  switch (kind) {
    case "database":
    case "keyspace":
      return (
        <svg {...base} className={className}>
          <ellipse cx="8" cy="3.5" rx="5" ry="2" />
          <path d="M3 3.5v9c0 1.1 2.2 2 5 2s5-.9 5-2v-9M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" />
        </svg>
      );
    case "schema":
      return (
        <svg {...base} className={className}>
          <path d="M1.5 4.5V12a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1H8L6.5 3h-4a1 1 0 0 0-1 1.5Z" />
        </svg>
      );
    case "view":
      return (
        <svg {...base} className={className}>
          <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
          <circle cx="8" cy="8" r="2" />
        </svg>
      );
    case "collection":
      return (
        <svg {...base} className={className}>
          <path d="M5.5 2.5c-1.5 0-2 .7-2 2v1.8c0 .9-.6 1.7-1.5 1.7.9 0 1.5.8 1.5 1.7v1.8c0 1.3.5 2 2 2M10.5 2.5c1.5 0 2 .7 2 2v1.8c0 .9.6 1.7 1.5 1.7-.9 0-1.5.8-1.5 1.7v1.8c0 1.3-.5 2-2 2" />
        </svg>
      );
    case "keyPattern":
      return (
        <svg {...base} className={className}>
          <circle cx="5" cy="8" r="2.5" />
          <path d="M7.5 8h7M12 8v2.5M14.5 8v2" />
        </svg>
      );
    default:
      return (
        <svg {...base} className={className}>
          <rect x="1.5" y="2.5" width="13" height="11" rx="1" />
          <path d="M1.5 6h13M1.5 9.5h13M6 6v7.5" />
        </svg>
      );
  }
}

export function ChevronIcon({ open, className = "" }: { open: boolean; className?: string }) {
  return (
    <svg {...base} width={12} height={12} className={`transition-transform ${open ? "rotate-90" : ""} ${className}`}>
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

export function RefreshIcon({ className = "" }: { className?: string }) {
  return (
    <svg {...base} className={className}>
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3" />
    </svg>
  );
}
