import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiShellElement,
} from '@nimiplatform/app-shell';

const EMPTY_SNAPSHOT: NimiAppSessionSnapshot = Object.freeze({
  identity: { status: 'checking' as const },
  runtime: { status: 'disconnected' as const },
  busy: 'none' as const,
  issue: null,
  pendingRevocation: false,
  webView: null,
});

export interface NimiShellState {
  readonly shell: NimiShellElement | null;
  readonly scope: NimiAppScope | null;
  readonly snapshot: NimiAppSessionSnapshot;
  readonly accountId: string | null;
  readonly viewKey: string;
  readonly openModelDrawer: (slotId?: string) => void;
}

const NimiShellContext = createContext<NimiShellState>({
  shell: null,
  scope: null,
  snapshot: EMPTY_SNAPSHOT,
  accountId: null,
  viewKey: 'pending',
  openModelDrawer: () => {},
});

export function NimiShellProvider({ children }: { children: ReactNode }) {
  const [shell, setShell] = useState<NimiShellElement | null>(() => getNimiShell());
  const [snapshot, setSnapshot] = useState<NimiAppSessionSnapshot>(
    () => getNimiShell()?.snapshot ?? EMPTY_SNAPSHOT,
  );
  const [scope, setScope] = useState<NimiAppScope | null>(() => getNimiShell()?.scope ?? null);

  useEffect(() => {
    const controller = new AbortController();
    let detach: (() => void) | null = null;

    const bind = (el: NimiShellElement) => {
      setShell(el);
      setSnapshot(el.snapshot);
      setScope(el.scope);
      const onStateChange = () => {
        setSnapshot(el.snapshot);
        setScope(el.scope);
      };
      const onScopeChange = () => {
        setScope(el.scope);
        setSnapshot(el.snapshot);
      };
      el.addEventListener('nimi:state-change', onStateChange);
      el.addEventListener('nimi:scope-change', onScopeChange);
      detach = () => {
        el.removeEventListener('nimi:state-change', onStateChange);
        el.removeEventListener('nimi:scope-change', onScopeChange);
      };
    };

    const existing = getNimiShell();
    if (existing?.ready) {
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
      detach?.();
    };
  }, []);

  const accountId = snapshot.identity.status === 'signed-in'
    ? snapshot.identity.user?.accountId ?? snapshot.identity.viewKey ?? null
    : null;

  const viewKey = snapshot.webView?.viewKey
    ?? (snapshot.identity.status === 'signed-in' ? snapshot.identity.viewKey : scope?.viewKey)
    ?? 'default';

  const openModelDrawer = (slotId?: string) => {
    (shell ?? getNimiShell())?.openModelDrawer(slotId);
  };

  return (
    <NimiShellContext.Provider value={{ shell, scope, snapshot, accountId, viewKey, openModelDrawer }}>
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
