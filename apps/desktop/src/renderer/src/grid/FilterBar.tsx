import { useEffect, useRef, useState } from "react";
import type { FieldInfo, Filter } from "@tessera/core";
import { Button } from "../components/ui";
import { describeFilter, FILTER_OPS, parseFilterValue } from "./query-model";

/**
 * The filters applied to a table, as chips. Clicking a chip edits it.
 * `editing` lets the grid open the editor for a column (header menu).
 */
export function FilterBar({
  fields,
  filters,
  onChange,
  editing,
  onEditingChange,
}: {
  fields: FieldInfo[];
  filters: Filter[];
  onChange: (filters: Filter[]) => void;
  /** Index of the filter being edited, "new" (optionally for a field), or null. */
  editing: { index: number | "new"; field?: string } | null;
  onEditingChange: (editing: { index: number | "new"; field?: string } | null) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5 text-xs">
      {filters.map((f, i) =>
        editing?.index === i ? (
          <FilterEditor
            key={i}
            fields={fields}
            initial={f}
            onApply={(next) => {
              onChange(filters.map((x, j) => (j === i ? next : x)));
              onEditingChange(null);
            }}
            onCancel={() => onEditingChange(null)}
          />
        ) : (
          <span key={i} className="inline-flex items-center rounded-full border border-accent/40 bg-accent/10">
            <button type="button" className="py-0.5 pl-2.5 pr-1 font-mono" onClick={() => onEditingChange({ index: i })} title="Edit filter">
              {describeFilter(f)}
            </button>
            <button
              type="button"
              aria-label={`Remove filter ${describeFilter(f)}`}
              className="rounded-full px-1.5 py-0.5 text-muted hover:text-text"
              onClick={() => onChange(filters.filter((_, j) => j !== i))}
            >
              ×
            </button>
          </span>
        ),
      )}
      {editing?.index === "new" ? (
        <FilterEditor
          fields={fields}
          initial={editing.field ? { field: editing.field, op: "eq" } : undefined}
          onApply={(f) => {
            onChange([...filters, f]);
            onEditingChange(null);
          }}
          onCancel={() => onEditingChange(null)}
        />
      ) : (
        <Button variant="ghost" className="px-2 py-0.5 text-xs" disabled={fields.length === 0} onClick={() => onEditingChange({ index: "new" })}>
          + Filter
        </Button>
      )}
      {filters.length > 1 && !editing && (
        <Button variant="ghost" className="px-2 py-0.5 text-xs text-muted" onClick={() => onChange([])}>
          Clear all
        </Button>
      )}
    </div>
  );
}

function FilterEditor({
  fields,
  initial,
  onApply,
  onCancel,
}: {
  fields: FieldInfo[];
  initial?: Filter | undefined;
  onApply: (f: Filter) => void;
  onCancel: () => void;
}) {
  const [field, setField] = useState(initial?.field ?? fields[0]?.name ?? "");
  const [op, setOp] = useState<Filter["op"]>(initial?.op ?? "contains");
  const [text, setText] = useState(initial?.value === undefined || initial.value === null ? "" : String(initial.value));
  const [error, setError] = useState<string | null>(null);
  const valueRef = useRef<HTMLInputElement>(null);
  const needsValue = FILTER_OPS.find((o) => o.op === op)?.needsValue ?? true;

  useEffect(() => {
    valueRef.current?.focus();
  }, []);

  const apply = () => {
    const info = fields.find((f) => f.name === field);
    const parsed = parseFilterValue(text, op, info);
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    onApply(needsValue ? { field, op, value: parsed.value } : { field, op });
  };

  const control = "rounded border border-border bg-bg px-1.5 py-0.5 outline-none focus:border-accent";
  return (
    <form
      className="inline-flex flex-wrap items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <select aria-label="Column" className={control} value={field} onChange={(e) => setField(e.target.value)}>
        {fields.map((f) => (
          <option key={f.name} value={f.name}>
            {f.name}
          </option>
        ))}
      </select>
      <select aria-label="Condition" className={control} value={op} onChange={(e) => setOp(e.target.value as Filter["op"])}>
        {FILTER_OPS.map((o) => (
          <option key={o.op} value={o.op}>
            {o.label}
          </option>
        ))}
      </select>
      {needsValue && (
        <input
          ref={valueRef}
          aria-label="Value"
          aria-invalid={error ? true : undefined}
          className={`${control} w-40 font-mono ${error ? "border-danger" : ""}`}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
        />
      )}
      <Button type="submit" variant="primary" className="px-2 py-0.5 text-xs">
        Apply
      </Button>
      <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={onCancel}>
        Cancel
      </Button>
      {error && (
        <span role="alert" className="text-danger">
          {error}
        </span>
      )}
    </form>
  );
}
