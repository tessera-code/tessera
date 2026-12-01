import type { EngineId } from "@tessera/core";

/**
 * A small lettered tile per engine. Plain letters rather than vendor logos,
 * which are trademarks.
 */
const BADGES: Record<EngineId, { letters: string; className: string }> = {
  postgres: { letters: "Pg", className: "bg-[#336791] text-white" },
  mysql: { letters: "My", className: "bg-[#00758f] text-white" },
  sqlite: { letters: "Sq", className: "bg-[#0f80cc] text-white" },
  mssql: { letters: "Ms", className: "bg-[#a91d22] text-white" },
  oracle: { letters: "Or", className: "bg-[#c74634] text-white" },
  mongodb: { letters: "Mo", className: "bg-[#13aa52] text-white" },
  redis: { letters: "Rd", className: "bg-[#d82c20] text-white" },
  cassandra: { letters: "Ca", className: "bg-[#1287b1] text-white" },
  dynamodb: { letters: "Dy", className: "bg-[#4053d6] text-white" },
  memory: { letters: "Me", className: "bg-[#4b5263] text-white" },
};

export function EngineBadge({ engine, title }: { engine: EngineId; title?: string }) {
  const badge = BADGES[engine];
  return (
    <span
      title={title}
      aria-hidden={title ? undefined : true}
      className={`inline-flex size-6 shrink-0 items-center justify-center rounded text-[10px] font-bold tracking-tight ${badge.className}`}
    >
      {badge.letters}
    </span>
  );
}
