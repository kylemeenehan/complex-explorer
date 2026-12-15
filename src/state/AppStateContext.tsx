import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { BigComplex } from '../math/bigfloat';
import type { View } from '../math/viewport';
import {
  DEFAULT_JULIA_VIEW,
  DEFAULT_MANDELBROT_VIEW,
  parseState,
  pathFor,
  serializeState,
  type AppState,
  type PageKind,
  type Settings,
} from './app-state';

type Update<T> = T | ((previous: T) => T);
const apply = <T,>(u: Update<T>, previous: T): T =>
  typeof u === 'function' ? (u as (p: T) => T)(previous) : u;

type AppStateApi = {
  state: AppState;
  page: PageKind;
  /** Like React's setState, these take a value or a function of the latest one. */
  setM: (v: Update<View>) => void;
  setJ: (v: Update<View>) => void;
  setC: (c: Update<BigComplex>) => void;
  updateSettings: (patch: Partial<Settings>) => void;
  resetM: () => void;
  resetJ: () => void;
  /** Path + query reproducing the current state on `page` (defaults to the current page). */
  linkTo: (page?: PageKind) => string;
};

/**
 * The parts of the API that never change, for components that need the state
 * only in event handlers. They don't re-render on every pan and zoom.
 */
type AppActions = Omit<AppStateApi, 'state'> & {
  /** The latest committed state. Call from event handlers, not render. */
  getState: () => AppState;
};

const Ctx = createContext<AppStateApi | null>(null);
const ActionsCtx = createContext<AppActions | null>(null);

/** How long the URL waits for interaction to settle before updating. */
const URL_DEBOUNCE_MS = 200;

/**
 * Holds the explorer state. It is initialised from the URL query, and the URL
 * is kept in sync (with history.replaceState, so panning doesn't flood the
 * back button). Remount it (with a new `key`) to load a different URL.
 */
export function AppStateProvider({
  page,
  initialSearch,
  children,
}: {
  page: PageKind;
  initialSearch: string;
  children: ReactNode;
}) {
  const [state, setState] = useState<AppState>(() => parseState(initialSearch));

  useEffect(() => {
    const t = window.setTimeout(() => {
      const url = `${pathFor(page)}?${serializeState(state, page)}`;
      if (url !== window.location.pathname + window.location.search) {
        window.history.replaceState(window.history.state, '', url);
      }
    }, URL_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [state, page]);

  const setM = useCallback(
    (m: Update<View>) => setState((s) => ({ ...s, m: apply(m, s.m) })),
    [],
  );
  const setJ = useCallback(
    (j: Update<View>) => setState((s) => ({ ...s, j: apply(j, s.j) })),
    [],
  );
  const setC = useCallback(
    (c: Update<BigComplex>) => setState((s) => ({ ...s, c: apply(c, s.c) })),
    [],
  );
  const updateSettings = useCallback(
    (patch: Partial<Settings>) =>
      setState((s) => ({ ...s, settings: { ...s.settings, ...patch } })),
    [],
  );
  const resetM = useCallback(() => setM(DEFAULT_MANDELBROT_VIEW), [setM]);
  const resetJ = useCallback(() => setJ(DEFAULT_JULIA_VIEW), [setJ]);
  const linkTo = useCallback(
    (target: PageKind = page) =>
      `${pathFor(target)}?${serializeState(state, target)}`,
    [state, page],
  );

  const latest = useRef(state);
  useLayoutEffect(() => {
    latest.current = state;
  }, [state]);

  const actions = useMemo<AppActions>(
    () => ({
      page,
      setM,
      setJ,
      setC,
      updateSettings,
      resetM,
      resetJ,
      getState: () => latest.current,
      linkTo: (target: PageKind = page) =>
        `${pathFor(target)}?${serializeState(latest.current, target)}`,
    }),
    [page, setM, setJ, setC, updateSettings, resetM, resetJ],
  );
  const api = useMemo(
    () => ({ ...actions, state, linkTo }),
    [actions, state, linkTo],
  );
  return (
    <ActionsCtx.Provider value={actions}>
      <Ctx.Provider value={api}>{children}</Ctx.Provider>
    </ActionsCtx.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAppState(): AppStateApi {
  const api = useContext(Ctx);
  if (!api) throw new Error('useAppState must be used inside AppStateProvider');
  return api;
}

/**
 * Like useAppState, without the state: the result never changes, so using it
 * doesn't re-render a component on every pan and zoom.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function useAppActions(): AppActions {
  const actions = useContext(ActionsCtx);
  if (!actions) {
    throw new Error('useAppActions must be used inside AppStateProvider');
  }
  return actions;
}
