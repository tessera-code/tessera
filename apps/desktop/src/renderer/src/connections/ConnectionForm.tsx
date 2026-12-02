import { useId, useMemo, useState, type ReactNode } from "react";
import type { ConnectionField } from "@tessera/core";
import type { ConnectionSummary, EngineInfo, IpcError } from "../../../shared/ipc";
import { api } from "../api";
import { Button, Spinner } from "../components/ui";
import { EngineBadge } from "./EngineBadge";
import { COLOR_TAGS, fileTitle, initialForm, initialValues, toTestInput, validate, type FormErrors, type FormState } from "./form-model";
import { toIpcError } from "./useConnections";

export interface ConnectionFormProps {
  engines: EngineInfo[];
  /** The connection being edited; absent when creating one. */
  existing?: ConnectionSummary | undefined;
  canSavePasswords: boolean;
  onSubmit: (form: FormState, engine: EngineInfo, connect: boolean) => Promise<void>;
  onCancel: () => void;
}

type TestState = { state: "idle" } | { state: "testing" } | { state: "ok"; durationMs: number } | { state: "failed"; error: IpcError };

export function ConnectionForm({ engines, existing, canSavePasswords, onSubmit, onCancel }: ConnectionFormProps) {
  const firstEngine = engines.find((e) => e.engine === existing?.engine) ?? engines[0]!;
  const [form, setForm] = useState<FormState>(() => initialForm({ engine: firstEngine, existing, canSavePasswords }));
  const [errors, setErrors] = useState<FormErrors>({});
  const [test, setTest] = useState<TestState>({ state: "idle" });
  const [submitting, setSubmitting] = useState<"save" | "connect" | null>(null);
  const [submitError, setSubmitError] = useState<IpcError | null>(null);
  const engine = useMemo(() => engines.find((e) => e.engine === form.engine) ?? firstEngine, [engines, form.engine, firstEngine]);
  const id = useId();

  const change = (patch: Partial<FormState> | ((f: FormState) => Partial<FormState>)) => {
    setForm((f) => ({ ...f, ...(typeof patch === "function" ? patch(f) : patch) }));
    setTest({ state: "idle" });
    setSubmitError(null);
  };
  const setValue = (key: string, value: string | boolean) => {
    change((f) => ({ values: { ...f.values, [key]: value } }));
    if (errors[key]) setErrors(({ [key]: _, ...rest }) => rest);
  };
  const changeEngine = (next: EngineInfo) => {
    const options = existing?.engine === next.engine ? existing.options : {};
    change({ engine: next.engine, values: initialValues(next.connectionFields, options) });
    setErrors({});
  };

  const runTest = async () => {
    const { name: _, ...fieldErrors } = validate(form, engine);
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) return;
    setTest({ state: "testing" });
    try {
      const { durationMs } = await api.db.testConnection(toTestInput(form, engine, existing));
      setTest({ state: "ok", durationMs });
    } catch (err) {
      setTest({ state: "failed", error: toIpcError(err) });
    }
  };

  const submit = async (connect: boolean) => {
    const found = validate(form, engine);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      document.getElementById(`${id}-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    setSubmitting(connect ? "connect" : "save");
    setSubmitError(null);
    try {
      await onSubmit(form, engine, connect);
    } catch (err) {
      setSubmitError(toIpcError(err));
    } finally {
      // Also when saving was called off (e.g. the user kept their staged edits).
      setSubmitting(null);
    }
  };

  const busy = submitting !== null;
  const passwordSaved = existing?.hasPassword === true && existing.engine === engine.engine;

  return (
    <form
      noValidate
      aria-labelledby={`${id}-title`}
      className="mx-auto w-full max-w-xl px-8 py-8"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) onCancel();
      }}
    >
      <h2 id={`${id}-title`} className="text-xl font-semibold">
        {existing ? `Edit ${existing.name}` : "New connection"}
      </h2>

      <div className="mt-6 space-y-5">
        <Field id={`${id}-name`} label="Name" error={errors["name"]}>
          <input
            id={`${id}-name`}
            autoFocus
            value={form.name}
            maxLength={200}
            placeholder="e.g. Production orders"
            onChange={(e) => {
              change({ name: e.target.value });
              if (errors["name"]) setErrors(({ name: _, ...rest }) => rest);
            }}
            className={inputClass(errors["name"])}
          />
        </Field>

        <Field id={`${id}-engine`} label="Database type">
          <div className="flex items-center gap-2">
            <EngineBadge engine={engine.engine} />
            <select
              id={`${id}-engine`}
              value={form.engine}
              onChange={(e) => changeEngine(engines.find((x) => x.engine === e.target.value)!)}
              className={inputClass()}
            >
              {engines.map((e) => (
                <option key={e.engine} value={e.engine}>
                  {e.displayName}
                </option>
              ))}
            </select>
          </div>
        </Field>

        <fieldset className="grid grid-cols-6 gap-x-3 gap-y-5">
          <legend className="sr-only">{engine.displayName} settings</legend>
          {engine.connectionFields.map((field) => (
            <div key={field.key} className={fieldSpan(field, engine.connectionFields)}>
              <EngineField
                id={`${id}-${field.key}`}
                field={field}
                value={form.values[field.key] ?? ""}
                error={errors[field.key]}
                onChange={(v) => setValue(field.key, v)}
                // Choosing a file names an unnamed connection after it.
                onFileChosen={(path) => change((f) => (f.name.trim() ? {} : { name: fileTitle(path) }))}
              />
            </div>
          ))}
        </fieldset>

        {engine.usesPassword && (
          <Field id={`${id}-password`} label="Password">
            <input
              id={`${id}-password`}
              type="password"
              autoComplete="off"
              value={form.password}
              placeholder={passwordSaved && form.savePassword ? "Saved. Type a new one to replace it." : ""}
              onChange={(e) => change({ password: e.target.value })}
              className={inputClass()}
            />
            <label className="mt-2 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 accent-accent"
                checked={form.savePassword}
                disabled={!canSavePasswords}
                onChange={(e) => change({ savePassword: e.target.checked })}
              />
              <span>
                Save password in the system keychain
                <span className="block text-xs text-muted">
                  {!canSavePasswords
                    ? "This computer has no secure password storage, so Tessera asks for the password when you connect."
                    : form.savePassword
                      ? "It's encrypted by your operating system and never written to Tessera's settings."
                      : passwordSaved
                        ? "The saved password will be forgotten. Tessera asks for it when you connect."
                        : "Tessera asks for the password when you connect."}
                </span>
              </span>
            </label>
          </Field>
        )}

        <div className="space-y-2">
          <span className="text-sm font-medium">Colour tag</span>
          <div role="radiogroup" aria-label="Colour tag" className="flex flex-wrap gap-2">
            {COLOR_TAGS.map((tag) => {
              const checked = form.color === tag.value;
              return (
                <button
                  key={tag.label}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  aria-label={tag.label}
                  title={tag.label}
                  onClick={() => change({ color: tag.value })}
                  className={`flex size-7 items-center justify-center rounded-full border outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    checked ? "border-text" : "border-border"
                  }`}
                >
                  {tag.value ? (
                    <span className="size-5 rounded-full" style={{ background: tag.value }} />
                  ) : (
                    <span aria-hidden className="text-xs text-muted">
                      ⊘
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <p className="text-xs text-muted">Shown beside the connection, so production stands out.</p>
        </div>

        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 accent-accent"
            checked={form.readOnly}
            onChange={(e) => change({ readOnly: e.target.checked })}
          />
          <span>
            Read-only
            <span className="block text-xs text-muted">Tessera refuses to insert, change or delete data through this connection.</span>
          </span>
        </label>
      </div>

      <TestResult test={test} />
      {submitError && (
        <Alert tone="danger" title={submitError.message}>
          {submitError.detail}
        </Alert>
      )}

      <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-border pt-5">
        <Button onClick={() => void runTest()} disabled={test.state === "testing" || busy}>
          {test.state === "testing" && <Spinner />}
          Test connection
        </Button>
        <span className="flex-1" />
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          {submitting === "save" && <Spinner />}
          Save
        </Button>
        <Button variant="primary" onClick={() => void submit(true)} disabled={busy}>
          {submitting === "connect" && <Spinner />}
          Save and connect
        </Button>
      </div>
    </form>
  );
}

function TestResult({ test }: { test: TestState }) {
  if (test.state === "ok") return <Alert tone="success" title={`Connected successfully in ${test.durationMs} ms.`} />;
  if (test.state === "failed") {
    return (
      <Alert tone="danger" title={test.error.message}>
        {test.error.detail}
      </Alert>
    );
  }
  return null;
}

export function Alert({ tone, title, children }: { tone: "success" | "danger" | "warning"; title: string; children?: ReactNode }) {
  const tones = {
    success: "border-success/40 bg-success/10 text-success",
    danger: "border-danger/40 bg-danger/10 text-danger",
    warning: "border-warning/40 bg-warning/10 text-warning",
  };
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={`mt-5 rounded-md border px-3 py-2 text-sm ${tones[tone]}`}>
      <p className="font-medium">{title}</p>
      {children && !(typeof children === "string" && title.includes(children.trim())) && (
        <pre className="mt-1 whitespace-pre-wrap break-words font-sans text-xs text-text/80">{children}</pre>
      )}
    </div>
  );
}

function EngineField({
  id,
  field,
  value,
  error,
  onChange,
  onFileChosen,
}: {
  id: string;
  field: ConnectionField;
  value: string | boolean;
  error?: string | undefined;
  onChange: (value: string | boolean) => void;
  onFileChosen?: (path: string) => void;
}) {
  if (field.kind === "file") {
    return (
      <FileField
        id={id}
        field={field}
        value={String(value)}
        error={error}
        onChange={(path) => onChange(path)}
        onChosen={(path) => onFileChosen?.(path)}
      />
    );
  }
  if (field.kind === "boolean") {
    return (
      <label className="flex items-start gap-2 text-sm">
        <input id={id} type="checkbox" className="mt-0.5 accent-accent" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        <span>
          {field.label}
          {field.help && <span className="block text-xs text-muted">{field.help}</span>}
        </span>
      </label>
    );
  }
  return (
    <Field id={id} label={field.label} required={field.required} error={error} help={field.help}>
      {field.kind === "select" ? (
        <select id={id} value={String(value)} onChange={(e) => onChange(e.target.value)} className={inputClass(error)}>
          {field.choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          value={String(value)}
          inputMode={field.kind === "number" ? "numeric" : undefined}
          placeholder={field.placeholder}
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          className={inputClass(error)}
        />
      )}
    </Field>
  );
}

/** A file path: typed, or chosen (or created) with the system file picker. */
function FileField({
  id,
  field,
  value,
  error,
  onChange,
  onChosen,
}: {
  id: string;
  field: Extract<ConnectionField, { kind: "file" }>;
  value: string;
  error?: string | undefined;
  onChange: (path: string) => void;
  onChosen: (path: string) => void;
}) {
  const [note, setNote] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const pick = async (create: boolean) => {
    setNote(null);
    setFailure(null);
    const options = { title: create ? `Create a new ${field.label.toLowerCase()}` : `Choose a ${field.label.toLowerCase()}`, ...(field.filters ? { filters: field.filters } : {}) };
    try {
      let path: string | null;
      if (create) {
        const created = await api.files.create({ ...options, defaultName: "database.sqlite" });
        path = created?.path ?? null;
        if (created?.existed) setNote("That file already exists, so it will be opened as it is. Nothing was replaced.");
        else if (created) setNote("Created a new, empty database.");
      } else {
        path = await api.files.choose(options);
      }
      if (path) {
        onChange(path);
        onChosen(path);
      }
    } catch (err) {
      setFailure(toIpcError(err).message);
    }
  };
  return (
    <Field id={id} label={field.label} required={field.required} error={error ?? failure ?? undefined} help={note ?? field.help}>
      <div className="flex gap-2">
        <input
          id={id}
          value={value}
          placeholder={field.placeholder}
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => {
            setNote(null);
            onChange(e.target.value);
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          className={`${inputClass(error)} min-w-0 flex-1`}
        />
        <Button onClick={() => void pick(false)}>Browse…</Button>
        {field.allowCreate && <Button onClick={() => void pick(true)}>New…</Button>}
      </div>
    </Field>
  );
}

function Field({
  id,
  label,
  required,
  error,
  help,
  children,
}: {
  id: string;
  label: string;
  required?: boolean | undefined;
  error?: string | undefined;
  help?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium">
        {label}
        {required && <span className="text-muted"> *</span>}
      </label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="mt-1 text-xs text-danger">
          {error}
        </p>
      ) : (
        help && <p className="mt-1 text-xs text-muted">{help}</p>
      )}
    </div>
  );
}

const inputClass = (error?: string) =>
  `w-full rounded-md border bg-bg px-3 py-1.5 text-sm outline-none focus:border-accent ${error ? "border-danger" : "border-border"}`;

/** Lays fields out on a 6-column grid: short number fields share a row with the field before them. */
function fieldSpan(field: ConnectionField, fields: ConnectionField[]): string {
  const next = fields[fields.indexOf(field) + 1];
  if (field.kind === "number") return "col-span-2";
  if (next?.kind === "number" && field.kind === "text") return "col-span-4";
  return "col-span-6";
}
