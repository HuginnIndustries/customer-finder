// spec-M35 web/state — shared UI state helpers: the API context, hash routing (the server serves only `/`), async
// actions with pending / error states that always re-enable their controls (spec-R173), loads guarded by a sequence
// number so a stale response never overwrites newer state (spec-R179), and operation runs that are cancelled when
// their view closes (spec-R174).
import { createContext } from "preact";
import { useCallback, useContext, useEffect, useRef, useState } from "preact/hooks";
import type { ProgressEvent } from "../../src/server/api-types.js";
import { type Api, errorText, type OperationFinal } from "./api.js";

export const ApiContext = createContext<Api | null>(null);

export function useApi(): Api {
  const api = useContext(ApiContext);
  if (!api) throw new Error("ApiContext missing");
  return api;
}

/** `#/<view>[/<arg>]` → `{view, arg}`. */
export function parseHash(hash: string): { view: string; arg: string | null } {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  return { view: parts[0] ?? "prospects", arg: parts[1] ?? null };
}

export function useRoute(): { view: string; arg: string | null; go: (to: string) => void } {
  const [hash, setHash] = useState(() => (typeof location === "undefined" ? "" : location.hash));
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const go = useCallback((to: string) => {
    location.hash = `#/${to}`;
    setHash(`#/${to}`);
  }, []);
  return { ...parseHash(hash), go };
}

/** True while the component is mounted (late results of a closed view are dropped, spec-R174). */
export function useMounted(): { readonly current: boolean } {
  const ref = useRef(true);
  useEffect(() => {
    ref.current = true;
    return () => {
      ref.current = false;
    };
  }, []);
  return ref;
}

export interface Action {
  pending: boolean;
  error: string | null;
  done: string | null;
  /** Runs `fn`; returns its value or undefined on error (the error is shown, the control re-enabled). */
  run<T>(fn: () => Promise<T>, doneText?: string | ((v: T) => string)): Promise<T | undefined>;
  clear(): void;
}

/** One async action's pending / success / error state (spec-R173). */
export function useAction(): Action {
  const mounted = useMounted();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const run = useCallback(
    async <T>(fn: () => Promise<T>, doneText?: string | ((v: T) => string)) => {
      setPending(true);
      setError(null);
      setDone(null);
      try {
        const v = await fn();
        if (mounted.current && doneText) setDone(typeof doneText === "function" ? doneText(v) : doneText);
        return v;
      } catch (e) {
        if (mounted.current) setError(errorText(e));
        return undefined;
      } finally {
        if (mounted.current) setPending(false);
      }
    },
    [mounted],
  );
  const clear = useCallback(() => {
    setError(null);
    setDone(null);
  }, []);
  return { pending, error, done, run, clear };
}

/** A load whose late answers are ignored once a newer load started (sequence number, spec-R179). */
export function useLoad<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
): { data: T | null; error: string | null; loading: boolean; reload: () => void } {
  const mounted = useMounted();
  const seq = useRef(0);
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const mine = ++seq.current;
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    fn(ctl.signal).then(
      (v) => {
        if (mounted.current && mine === seq.current) {
          setData(v);
          setLoading(false);
        }
      },
      (e: unknown) => {
        if (mounted.current && mine === seq.current && !ctl.signal.aborted) {
          setError(errorText(e));
          setLoading(false);
        }
      },
    );
    return () => ctl.abort();
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}

export interface OperationRun<T> {
  running: boolean;
  events: ProgressEvent[];
  final: OperationFinal<T> | null;
  error: string | null;
  /** Starts an operation (`start` returns its id) and follows it; resolves with the final state (null if closed). */
  start(begin: () => Promise<{ operationId: string } | null>): Promise<OperationFinal<T> | null>;
  cancel(): void;
  reset(): void;
}

/**
 * An operation owned by a view: progress over SSE, a Cancel button, and — when the view unmounts — a keepalive cancel
 * request and no further state updates (spec-R142, R174).
 */
export function useOperation<T = unknown>(): OperationRun<T> {
  const api = useApi();
  const mounted = useMounted();
  const current = useRef<{ id: string; ctl: AbortController } | null>(null);
  const [running, setRunning] = useState(false);
  const [events, setEvents] = useState<ProgressEvent[]>([]);
  const [final, setFinal] = useState<OperationFinal<T> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () => () => {
      const c = current.current;
      if (c) {
        api.cancel(c.id);
        c.ctl.abort();
        current.current = null;
      }
    },
    [api],
  );

  const start = useCallback(
    async (begin: () => Promise<{ operationId: string } | null>) => {
      setRunning(true);
      setEvents([]);
      setFinal(null);
      setError(null);
      const ctl = new AbortController();
      try {
        const acc = await begin();
        if (!acc || !mounted.current) {
          if (acc && !mounted.current) api.cancel(acc.operationId);
          if (mounted.current) setRunning(false);
          return null;
        }
        current.current = { id: acc.operationId, ctl };
        const f = await api.watch<T>(
          acc.operationId,
          (e) => {
            if (mounted.current && current.current?.ctl === ctl) setEvents((xs) => [...xs, e]);
          },
          ctl.signal,
        );
        if (!mounted.current || current.current?.ctl !== ctl) return null;
        current.current = null;
        setFinal(f);
        setRunning(false);
        return f;
      } catch (e) {
        if (!mounted.current || ctl.signal.aborted) return null;
        current.current = null;
        setError(errorText(e));
        setRunning(false);
        return null;
      }
    },
    [api, mounted],
  );

  const cancel = useCallback(() => {
    const c = current.current;
    if (c) api.cancel(c.id);
  }, [api]);

  const reset = useCallback(() => {
    setEvents([]);
    setFinal(null);
    setError(null);
  }, []);

  return { running, events, final, error, start, cancel, reset };
}

/** Prospect status labels (SM1). */
export const STATUS_LABELS: Record<string, string> = {
  new: "New",
  researching: "Researching",
  contacted: "Contacted",
  qualified: "Qualified",
  converted: "Converted",
  lost: "Lost",
};
