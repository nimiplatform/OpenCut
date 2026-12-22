import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiShellElement,
} from '@nimiplatform/app-shell';

export type OpenCutSnapshot = Pick<NimiAppSessionSnapshot, 'identity' | 'view' | 'revoked'>;

const EMPTY_SNAPSHOT: OpenCutSnapshot = Object.freeze({
  identity: { status: 'checking' as const },
  revoked: false,
  view: null,
});

export interface NimiShellState {
  readonly shell: NimiShellElement | null;
  readonly scope: NimiAppScope | null;
  readonly snapshot: OpenCutSnapshot;
}

const NimiShellContext = createContext<NimiShellState>({
  shell: null,
  scope: null,
  snapshot: EMPTY_SNAPSHOT,
});

export function NimiShellProvider({
  children,
  value,
}: {
  children: ReactNode;
  value?: NimiShellState;
}) {
  if (value) {
    return (
      <NimiShellContext.Provider value={value}>
        {children}
      </NimiShellContext.Provider>
    );
  }

  return <LiveNimiShellProvider>{children}</LiveNimiShellProvider>;
}

function getReadyNimiShell(): NimiShellElement | null {
  const el = getNimiShell();
  return el?.ready ? el : null;
}

function LiveNimiShellProvider({ children }: { children: ReactNode }) {
  const [shell, setShell] = useState<NimiShellElement | null>(getReadyNimiShell);
  const [snapshot, setSnapshot] = useState<OpenCutSnapshot>(
    () => shell?.snapshot ?? EMPTY_SNAPSHOT,
  );
  const [scope, setScope] = useState<NimiAppScope | null>(
    () => snapshot.view?.scope ?? null,
  );
  useEffect(() => {
    const controller = new AbortController();
    const bind = (el: NimiShellElement) => {
      setShell(el);
      const sync = () => {
        const next = el.snapshot;
        setSnapshot(next);
        setScope(next.view?.scope ?? null);
      };
      for (const name of ['nimi:state-change', 'nimi:scope-change', 'nimi:revoked'] as const) {
        el.addEventListener(name, sync, { signal: controller.signal });
      }
      sync();
    };

    const existing = getReadyNimiShell();
    if (existing) {
      bind(existing);
    } else {
      void waitForNimiShell({ signal: controller.signal, timeoutMs: 0 })
        .then((el) => {
          if (!controller.signal.aborted) bind(el);
        })
        .catch(() => {});
    }

    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (!scope) return;
    if (scope.signal.aborted) {
      setScope(null);
      return;
    }
    const onAbort = () => {
      setScope((current) => (current === scope ? null : current));
    };
    scope.signal.addEventListener('abort', onAbort, { once: true });
    return () => {
      scope.signal.removeEventListener('abort', onAbort);
    };
  }, [scope]);

  return (
    <NimiShellContext.Provider value={{ shell, scope, snapshot }}>
      {children}
    </NimiShellContext.Provider>
  );
}

export function useNimiShellState(): NimiShellState {
  return useContext(NimiShellContext);
}

export type OpenCutScheme = 'dark' | 'light';

interface OpenCutThemeContextValue {
  readonly scheme: OpenCutScheme;
  readonly setScheme: (scheme: OpenCutScheme) => void;
}

const OpenCutThemeContext = createContext<OpenCutThemeContextValue>({
  scheme: 'dark',
  setScheme: () => {},
});

function resolveInitialScheme(): OpenCutScheme {
  if (typeof window === 'undefined') return 'dark';
  const preference = window.localStorage.getItem('theme');
  if (preference === 'light') return 'light';
  if (preference === 'dark') return 'dark';
  if (preference === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

export function OpenCutThemeProvider({ children }: { children: ReactNode }) {
  const [scheme, setScheme] = useState<OpenCutScheme>(resolveInitialScheme);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', scheme === 'dark');
    document.documentElement.style.colorScheme = scheme;
    document.documentElement.dataset.nimiScheme = scheme;
  }, [scheme]);

  return (
    <OpenCutThemeContext.Provider value={{ scheme, setScheme }}>
      {children}
    </OpenCutThemeContext.Provider>
  );
}

export function useOpenCutTheme(): OpenCutThemeContextValue {
  return useContext(OpenCutThemeContext);
}
