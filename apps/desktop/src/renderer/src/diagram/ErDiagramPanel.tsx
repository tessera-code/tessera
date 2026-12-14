import { useEffect, useMemo, useRef, useState } from "react";
import type { ObjectRef } from "@tessera/core";
import type { ConnectionSummary, IpcError } from "../../../shared/ipc";
import { api } from "../api";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { Button, Spinner } from "../components/ui";
import { describeAll, type DescribedTables } from "./describe-all";
import { diagramSvg, svgToPng } from "./er-export";
import { layoutDiagram, type Layout, type Measure } from "./er-layout";
import { buildDiagram, describeDiagram, exportName, neighbours, tableKey, type Diagram, type DiagramTable } from "./er-model";
import { canvasMeasure, ErDrawing, SCREEN_PALETTE } from "./ErDrawing";
import { centreOn, fitView, zoomAt, type View } from "./viewport";

type LoadState =
  | { state: "loading"; done: number; total: number | null }
  | ({ state: "ok"; total: number } & DescribedTables)
  | { state: "failed"; error: IpcError };

/**
 * The ER diagram of a schema (or of a database's or connection's tables where
 * there are no schemas): reads every table's columns and foreign keys, lays
 * them out, and lets the user pick tables, pan, zoom and export the picture.
 */
export function ErDiagramPanel({
  connection,
  target,
  onOpen,
  onNotice,
}: {
  connection: ConnectionSummary;
  /** The schema or database whose tables to show; an empty path means the connection's top level. */
  target: ObjectRef;
  /** Opens a table's data, on double-click. */
  onOpen: (ref: ObjectRef) => void;
  onNotice: (text: string) => void;
}) {
  const [load, setLoad] = useState<LoadState>({ state: "loading", done: 0, total: null });
  const [reloads, setReloads] = useState(0);
  const stopper = useRef<AbortController | null>(null);
  const targetKey = JSON.stringify(target.path);

  useEffect(() => {
    const controller = new AbortController();
    stopper.current = controller;
    let current = true;
    setLoad({ state: "loading", done: 0, total: null });
    (async () => {
      try {
        await api.licence.requirePaid(connection.id, "er-diagrams");
        const path = JSON.parse(targetKey) as string[];
        const listed = await api.db.listNamespaces(connection.id, path.length > 0 ? { path, kind: target.kind } : undefined);
        const tables: ObjectRef[] = listed.filter((n) => n.kind === "table").map((n) => ({ path: n.path, kind: n.kind }));
        if (!current) return;
        setLoad({ state: "loading", done: 0, total: tables.length });
        const result = await describeAll(tables, (ref) => api.db.describe(connection.id, ref), {
          signal: controller.signal,
          onProgress: (done) => current && setLoad({ state: "loading", done, total: tables.length }),
        });
        if (current) setLoad({ state: "ok", total: tables.length, ...result });
      } catch (err) {
        if (current) setLoad({ state: "failed", error: toIpcError(err) });
      }
    })();
    return () => {
      current = false;
      controller.abort();
    };
  }, [connection.id, targetKey, target.kind, reloads]);

  // Tables left out of the diagram; everything is shown at first.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [keysOnly, setKeysOnly] = useState(false);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [centreRequest, setCentreRequest] = useState<{ id: string } | null>(null);
  const [exporting, setExporting] = useState<"svg" | "png" | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const measure = useMemo(() => canvasMeasure(), []);

  const described = load.state === "ok" ? load.described : null;
  const all = useMemo(() => (described ? buildDiagram(target, described) : null), [described, target]);
  const diagram = useMemo(() => {
    if (!described) return null;
    const include = new Set(described.map((d) => tableKey(d.ref)).filter((id) => !hidden.has(id)));
    return buildDiagram(target, described, include);
  }, [described, hidden, target]);
  const layout = useMemo(() => (diagram ? layoutDiagram(diagram, keysOnly, measure) : null), [diagram, keysOnly, measure]);
  const containerName = target.path.length > 0 ? target.path.join(".") : connection.name;
  const visibleInList = (all?.tables ?? []).filter((t) => t.name.toLowerCase().includes(filter.trim().toLowerCase()));

  const exportAs = async (format: "svg" | "png") => {
    if (!diagram || !layout) return;
    setExporting(format);
    setExportError(null);
    try {
      const svg = diagramSvg(diagram, layout, measure);
      const saved = await api.files.saveImage(exportName(connection.name, target, format), format === "svg" ? svg.text : await svgToPng(svg));
      if (saved) onNotice(`Saved ${saved.split(/[\\/]/).pop()}`);
    } catch (err) {
      setExportError(toIpcError(err).message);
    } finally {
      setExporting(null);
    }
  };

  const toggle = (id: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  if (load.state === "failed") {
    return (
      <div className="p-4">
        <Alert tone="danger" title={load.error.message}>
          {load.error.detail}
        </Alert>
        <Button className="mt-3" onClick={() => setReloads((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  }

  if (load.state === "loading") {
    return (
      <div className="m-auto flex flex-col items-center gap-3 p-8 text-sm text-muted" role="status">
        <Spinner />
        <span>{load.total === null ? `Listing the tables of ${containerName}…` : `Reading table ${Math.min(load.done + 1, load.total)} of ${load.total}…`}</span>
        {load.total !== null && load.total > 0 && (
          <>
            <progress className="w-64 accent-accent" max={load.total} value={load.done} />
            <Button onClick={() => stopper.current?.abort()}>Stop and show what's read</Button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-sm">
        <span className="text-xs text-muted" role="status">
          {diagram ? describeDiagram(diagram) : ""}
          {load.stopped && ` (stopped after ${load.described.length + load.failed.length} of ${load.total})`}
        </span>
        <label className="ml-auto flex items-center gap-1.5 text-xs">
          <input type="checkbox" checked={keysOnly} onChange={(e) => setKeysOnly(e.target.checked)} />
          Key columns only
        </label>
        <Button onClick={() => void exportAs("svg")} disabled={!diagram?.tables.length || exporting !== null}>
          {exporting === "svg" && <Spinner />}
          Export SVG
        </Button>
        <Button onClick={() => void exportAs("png")} disabled={!diagram?.tables.length || exporting !== null}>
          {exporting === "png" && <Spinner />}
          Export PNG
        </Button>
        <Button variant="ghost" onClick={() => setReloads((n) => n + 1)} title="Read the tables again">
          Reload
        </Button>
      </div>
      {exportError && (
        <div className="px-4">
          <Alert tone="danger" title={exportError} />
        </div>
      )}
      {load.failed.length > 0 && (
        <div className="px-4">
          <Alert tone="warning" title={`Couldn't read ${load.failed.length} table${load.failed.length === 1 ? "" : "s"}, so ${load.failed.length === 1 ? "it isn't" : "they aren't"} shown.`}>
            {load.failed
              .slice(0, 5)
              .map((f) => `${f.ref.path[f.ref.path.length - 1]}: ${f.message}`)
              .join("\n")}
          </Alert>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div className="flex w-60 shrink-0 flex-col border-r border-border">
          <div className="flex items-center gap-1 border-b border-border p-2">
            <input
              type="search"
              aria-label="Filter tables"
              placeholder="Filter tables"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1 text-sm outline-none focus:border-accent"
            />
          </div>
          <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted">
            <span>
              {diagram?.tables.length ?? 0} of {all?.tables.length ?? 0} shown
            </span>
            <button type="button" className="ml-auto hover:text-text" onClick={() => setHidden(new Set())}>
              All
            </button>
            <button type="button" className="hover:text-text" onClick={() => setHidden(new Set((all?.tables ?? []).map((t) => t.id)))}>
              None
            </button>
          </div>
          <ul aria-label="Tables in the diagram" className="flex-1 overflow-y-auto py-1 text-sm">
            {visibleInList.map((t) => (
              <li key={t.id} className={`flex items-center gap-2 px-3 py-0.5 ${selected === t.id ? "bg-accent/15" : "hover:bg-white/5"}`}>
                <input type="checkbox" aria-label={`Show ${t.name}`} checked={!hidden.has(t.id)} onChange={() => toggle(t.id)} />
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate text-left disabled:text-muted"
                  disabled={hidden.has(t.id)}
                  title={hidden.has(t.id) ? `${t.name} isn't in the diagram` : `Find ${t.name} in the diagram`}
                  onClick={() => {
                    setSelected(t.id);
                    setCentreRequest({ id: t.id });
                  }}
                >
                  {t.name}
                </button>
              </li>
            ))}
            {all && all.tables.length === 0 && <li className="px-3 py-2 text-muted">{containerName} has no tables.</li>}
          </ul>
        </div>

        {diagram && layout && diagram.tables.length > 0 ? (
          <Canvas
            diagram={diagram}
            layout={layout}
            measure={measure}
            label={`ER diagram of ${containerName}: ${describeDiagram(diagram)}`}
            selected={selected}
            onSelect={setSelected}
            onOpen={(table) => onOpen(table.ref)}
            centreRequest={centreRequest}
          />
        ) : (
          <p className="m-auto p-8 text-center text-sm text-muted">{all?.tables.length ? "Tick tables on the left to show them." : `${containerName} has no tables to show.`}</p>
        )}
      </div>
    </div>
  );
}

const ZOOM_STEP = 1.25;

/** The diagram itself: drag to pan, wheel to zoom, click a table to pick out its links, double-click to open it. */
function Canvas({
  diagram,
  layout,
  measure,
  label,
  selected,
  onSelect,
  onOpen,
  centreRequest,
}: {
  diagram: Diagram;
  layout: Layout;
  measure: Measure;
  label: string;
  selected: string | null;
  onSelect: (id: string | null) => void;
  onOpen: (table: DiagramTable) => void;
  centreRequest: { id: string } | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [view, setView] = useState<View | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const drag = useRef<{ x: number; y: number; view: View; moved: boolean; pointer: number } | null>(null);
  // Set when a drag ends, so the click that follows isn't taken as a click on what's under the pointer.
  const dragged = useRef(false);
  const fittedFor = useRef<Layout | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    observer.observe(el);
    // The wheel zooms; React's wheel listeners are passive, so they couldn't stop the page from scrolling.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015));
      setView((v) => v && zoomAt(v, factor, e.clientX - r.left, e.clientY - r.top));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer.disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  // A new layout (other tables, or key columns only) is shown whole.
  useEffect(() => {
    if (size.width > 0 && fittedFor.current !== layout) {
      fittedFor.current = layout;
      setView(fitView(layout.width, layout.height, size.width, size.height));
    }
  }, [layout, size]);

  useEffect(() => {
    const target = centreRequest && layout.boxes.get(centreRequest.id);
    if (target) setView((v) => v && centreOn(v, target, size.width, size.height));
    // Only a new request moves the view, not a resize.
  }, [centreRequest]);

  const fit = () => setView(fitView(layout.width, layout.height, size.width, size.height));
  const zoom = (factor: number) => setView((v) => v && zoomAt(v, factor, size.width / 2, size.height / 2));
  const focus = hovered ?? selected;
  const emphasis = useMemo(() => ({ tables: focus ? neighbours(diagram, focus) : null, focus, selected }), [diagram, focus, selected]);

  return (
    <div
      ref={box}
      tabIndex={0}
      className="relative min-h-0 min-w-0 flex-1 cursor-grab overflow-hidden bg-bg outline-none focus-visible:ring-1 focus-visible:ring-accent active:cursor-grabbing"
      onPointerDown={(e) => {
        dragged.current = false;
        if (e.button !== 0 || !view) return;
        drag.current = { x: e.clientX, y: e.clientY, view, moved: false, pointer: e.pointerId };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const dx = e.clientX - d.x;
        const dy = e.clientY - d.y;
        if (!d.moved && Math.hypot(dx, dy) < 4) return;
        if (!d.moved) {
          d.moved = true;
          box.current?.setPointerCapture(d.pointer);
        }
        setView({ ...d.view, x: d.view.x + dx, y: d.view.y + dy });
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        if (!d?.moved) return;
        dragged.current = true;
        box.current?.releasePointerCapture(d.pointer);
      }}
      onClickCapture={(e) => {
        if (dragged.current) e.stopPropagation();
        dragged.current = false;
      }}
      onClick={() => onSelect(null)}
      onKeyDown={(e) => {
        const step = 60;
        if (e.key === "+" || e.key === "=") zoom(ZOOM_STEP);
        else if (e.key === "-") zoom(1 / ZOOM_STEP);
        else if (e.key === "0") fit();
        else if (e.key === "Escape" && selected) onSelect(null);
        else if (e.key.startsWith("Arrow")) {
          const dx = e.key === "ArrowLeft" ? step : e.key === "ArrowRight" ? -step : 0;
          const dy = e.key === "ArrowUp" ? step : e.key === "ArrowDown" ? -step : 0;
          setView((v) => v && { ...v, x: v.x + dx, y: v.y + dy });
        } else return;
        e.preventDefault();
        e.stopPropagation();
      }}
      aria-label="Diagram. Drag or use the arrow keys to move around; the wheel, + and - zoom; 0 fits it to the window."
    >
      {view && (
        <svg width="100%" height="100%" role="img" aria-label={label} className="block select-none">
          <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
            <ErDrawing
              diagram={diagram}
              layout={layout}
              palette={SCREEN_PALETTE}
              measure={measure}
              emphasis={emphasis}
              onTableEnter={setHovered}
              onTableLeave={() => setHovered(null)}
              onTableClick={(id) => onSelect(selected === id ? null : id)}
              onTableOpen={onOpen}
            />
          </g>
        </svg>
      )}
      <div className="absolute bottom-3 right-3 flex items-center gap-1 rounded-md border border-border bg-panel p-1 text-xs shadow" onPointerDown={(e) => e.stopPropagation()}>
        <Button variant="ghost" className="px-2 py-0.5" aria-label="Zoom out" title="Zoom out (-)" onClick={(e) => (e.stopPropagation(), zoom(1 / ZOOM_STEP))}>
          −
        </Button>
        <span className="w-10 text-center tabular-nums text-muted">{Math.round((view?.scale ?? 1) * 100)}%</span>
        <Button variant="ghost" className="px-2 py-0.5" aria-label="Zoom in" title="Zoom in (+)" onClick={(e) => (e.stopPropagation(), zoom(ZOOM_STEP))}>
          +
        </Button>
        <Button variant="ghost" className="px-2 py-0.5" title="Show the whole diagram (0)" onClick={(e) => (e.stopPropagation(), fit())}>
          Fit
        </Button>
      </div>
      <p className="pointer-events-none absolute bottom-3 left-3 text-xs text-muted">Click a table to pick out its links; double-click to open it.</p>
    </div>
  );
}
