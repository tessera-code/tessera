import { BADGE_WIDTH, foreignKeyColumns, HEADER_HEIGHT, linkGeometry, PAD_X, ROW_HEIGHT, type Layout, type Measure } from "./er-layout";
import type { Diagram, DiagramLink, DiagramTable } from "./er-model";

/**
 * Draws an ER diagram as plain SVG, with every colour given by `palette`, so
 * the same drawing serves the screen (theme variables) and an exported file
 * (fixed colours that read well on paper).
 */

export interface Palette {
  background: string;
  table: string;
  header: string;
  headerText: string;
  border: string;
  text: string;
  muted: string;
  line: string;
  accent: string;
  primaryKey: string;
}

export const SCREEN_PALETTE: Palette = {
  background: "var(--color-bg)",
  table: "var(--color-panel)",
  header: "color-mix(in srgb, var(--color-accent) 18%, var(--color-panel))",
  headerText: "var(--color-text)",
  border: "var(--color-border)",
  text: "var(--color-text)",
  muted: "var(--color-muted)",
  line: "var(--color-muted)",
  accent: "var(--color-accent)",
  primaryKey: "var(--color-warning)",
};

export const PAPER_PALETTE: Palette = {
  background: "#ffffff",
  table: "#ffffff",
  header: "#e8eefc",
  headerText: "#111827",
  border: "#c3cad8",
  text: "#1f2937",
  muted: "#6b7280",
  line: "#7b8496",
  accent: "#2f63d8",
  primaryKey: "#b26b00",
};

export const FONT_SANS = 'system-ui, -apple-system, "Segoe UI", sans-serif';
export const FONT_MONO = 'ui-monospace, "Cascadia Mono", Consolas, monospace';

/** Measures with a canvas in the diagram's fonts: 12px names, 11px types. */
export function canvasMeasure(): Measure {
  const context = document.createElement("canvas").getContext("2d");
  const cache = new Map<string, number>();
  return (text, mono) => {
    const key = `${mono ? "m" : "s"}${text}`;
    let width = cache.get(key);
    if (width === undefined) {
      if (!context) return text.length * (mono ? 7.2 : 6.8);
      context.font = mono ? `11px ${FONT_MONO}` : `12px ${FONT_SANS}`;
      width = context.measureText(text).width;
      cache.set(key, width);
    }
    return width;
  };
}

/** `text`, cut short with an ellipsis to fit in `width`. */
function fit(text: string, width: number, mono: boolean, measure: Measure): string {
  if (measure(text, mono) <= width) return text;
  let end = text.length;
  while (end > 1 && measure(`${text.slice(0, end)}…`, mono) > width) end--;
  return `${text.slice(0, end)}…`;
}

export interface Emphasis {
  /** Tables to show at full strength; the rest fade. Null shows everything evenly. */
  tables: Set<string> | null;
  /** The table whose links are drawn in the accent colour. */
  focus: string | null;
  selected: string | null;
}

const NO_EMPHASIS: Emphasis = { tables: null, focus: null, selected: null };

export function ErDrawing({
  diagram,
  layout,
  palette,
  measure,
  emphasis = NO_EMPHASIS,
  onTableEnter,
  onTableLeave,
  onTableClick,
  onTableOpen,
}: {
  diagram: Diagram;
  layout: Layout;
  palette: Palette;
  measure: Measure;
  emphasis?: Emphasis;
  onTableEnter?: (id: string) => void;
  onTableLeave?: () => void;
  onTableClick?: (id: string) => void;
  onTableOpen?: (table: DiagramTable) => void;
}) {
  const faded = (id: string) => emphasis.tables !== null && !emphasis.tables.has(id);
  const links = [...diagram.links].sort((a, b) => Number(touches(a, emphasis.focus)) - Number(touches(b, emphasis.focus)));
  return (
    <g fontFamily={FONT_SANS} fontSize={12}>
      {links.map((link) => {
        const g = linkGeometry(link, layout);
        if (!g) return null;
        const lit = touches(link, emphasis.focus);
        const dim = emphasis.focus !== null && !lit;
        const stroke = lit ? palette.accent : palette.line;
        return (
          <g key={link.id} style={{ opacity: dim ? 0.15 : 1 }}>
            <title>{`${tableName(diagram, link.from)} (${link.fields.join(", ")}) → ${tableName(diagram, link.to)} (${link.referencedFields.join(", ")}): ${link.name}`}</title>
            <path d={g.path} fill="none" style={{ stroke }} strokeWidth={lit ? 2 : 1.25} />
            {/* Many at the referring end (a crow's foot), one at the referenced end (a bar). */}
            <path
              d={`M ${g.from.x + g.from.side * 12} ${g.from.y} L ${g.from.x} ${g.from.y - 6} M ${g.from.x + g.from.side * 12} ${g.from.y} L ${g.from.x} ${g.from.y} M ${g.from.x + g.from.side * 12} ${g.from.y} L ${g.from.x} ${g.from.y + 6}`}
              fill="none"
              style={{ stroke }}
              strokeWidth={lit ? 2 : 1.25}
            />
            <path d={`M ${g.to.x + g.to.side * 8} ${g.to.y - 6} L ${g.to.x + g.to.side * 8} ${g.to.y + 6}`} fill="none" style={{ stroke }} strokeWidth={lit ? 2 : 1.25} />
          </g>
        );
      })}
      {diagram.tables.map((table) => {
        const box = layout.boxes.get(table.id);
        if (!box) return null;
        const rows = layout.rows.get(table.id) ?? [];
        const fks = foreignKeyColumns(table, diagram);
        const selected = emphasis.selected === table.id;
        const nameWidth = box.width - 2 * PAD_X;
        return (
          <g
            key={table.id}
            transform={`translate(${box.x} ${box.y})`}
            style={{ opacity: faded(table.id) ? 0.3 : 1, cursor: onTableClick ? "pointer" : undefined }}
            onPointerEnter={onTableEnter && (() => onTableEnter(table.id))}
            onPointerLeave={onTableLeave}
            onClick={onTableClick && ((e) => (e.stopPropagation(), onTableClick(table.id)))}
            onDoubleClick={onTableOpen && (() => onTableOpen(table))}
            data-table={table.id}
          >
            <title>{`${table.name}: ${table.fields.length} column${table.fields.length === 1 ? "" : "s"}`}</title>
            <rect width={box.width} height={box.height} rx={6} style={{ fill: palette.table, stroke: selected ? palette.accent : palette.border }} strokeWidth={selected ? 2 : 1} />
            <path
              d={`M 0 6 A 6 6 0 0 1 6 0 L ${box.width - 6} 0 A 6 6 0 0 1 ${box.width} 6 L ${box.width} ${HEADER_HEIGHT} L 0 ${HEADER_HEIGHT} Z`}
              style={{ fill: palette.header }}
            />
            <line x1={0} y1={HEADER_HEIGHT} x2={box.width} y2={HEADER_HEIGHT} style={{ stroke: palette.border }} />
            <text x={PAD_X} y={HEADER_HEIGHT / 2} dominantBaseline="central" fontWeight={600} style={{ fill: palette.headerText }}>
              {fit(table.name, nameWidth, false, measure)}
            </text>
            {rows.length === 0 && (
              <text x={PAD_X} y={HEADER_HEIGHT + ROW_HEIGHT / 2} dominantBaseline="central" fontStyle="italic" style={{ fill: palette.muted }}>
                {table.fields.length === 0 ? "No columns" : "No key columns"}
              </text>
            )}
            {rows.map((field, i) => {
              const y = HEADER_HEIGHT + i * ROW_HEIGHT + ROW_HEIGHT / 2;
              const type = fit(field.type, Math.max(40, nameWidth / 2), true, measure);
              const typeWidth = measure(type, true);
              const badge = field.isPrimaryKey ? "PK" : fks.has(field.name) ? "FK" : "";
              return (
                <g key={field.name}>
                  {badge && (
                    <text x={PAD_X} y={y} dominantBaseline="central" fontSize={9} fontWeight={700} style={{ fill: badge === "PK" ? palette.primaryKey : palette.accent }}>
                      {badge}
                    </text>
                  )}
                  <text x={PAD_X + BADGE_WIDTH} y={y} dominantBaseline="central" fontWeight={field.isPrimaryKey ? 600 : 400} style={{ fill: palette.text }}>
                    {fit(field.name, nameWidth - BADGE_WIDTH - typeWidth - 12, false, measure)}
                  </text>
                  <text x={box.width - PAD_X} y={y} dominantBaseline="central" textAnchor="end" fontFamily={FONT_MONO} fontSize={11} style={{ fill: palette.muted }}>
                    {type}
                  </text>
                </g>
              );
            })}
          </g>
        );
      })}
    </g>
  );
}

const touches = (link: DiagramLink, id: string | null) => id !== null && (link.from === id || link.to === id);
const tableName = (diagram: Diagram, id: string) => diagram.tables.find((t) => t.id === id)?.name ?? id;
