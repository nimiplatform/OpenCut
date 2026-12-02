import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ThemeProvider, useTheme } from 'next-themes';
import type { ReactNode } from 'react';
import { Toaster } from 'sonner';
import { NimiAppSessionProvider, NimiAppAccessGate, NimiConnectionDock, useNimiAppSession, type NimiAppSession } from '@nimiplatform/kit/auth/app';
import { NimiThemeProvider, OverlayShell, TooltipProvider } from '@nimiplatform/kit/ui';
import { NimiAppChrome } from '@nimiplatform/kit/ui/app-chrome';
import { AppModelConfigSurface } from '@nimiplatform/kit/features/model-config';
import Projects from '@/app/projects/page';
import Editor from '@/app/editor/[project_id]/page';
import app from '../package.json';
import '@/app/globals.css';

type Carrier = 'desktop' | 'web';
const language = navigator.language.startsWith('zh') ? 'zh' : 'en';

function EditorWorkspace() {
  const [configOpen, setConfigOpen] = useState(false);
  const { snapshot } = useNimiAppSession();
  const scope = snapshot.runtime.status === 'connected' ? snapshot.runtime.scope : null;
  useEffect(() => { if (!scope) setConfigOpen(false); }, [scope]);
  return <>
    <div className="flex items-center justify-end border-b border-border px-3 py-1">
      <button type="button" className="rounded px-2 py-1 text-sm hover:bg-muted disabled:opacity-50" disabled={!scope} onClick={() => setConfigOpen(true)}>Caption model</button>
    </div>
    <OverlayShell open={configOpen && !!scope} kind="drawer" size="M" title="Caption model" closeLabel="Close"
      onClose={() => setConfigOpen(false)} contentClassName="min-h-0 flex-1 overflow-y-auto p-4">
      {scope && <AppModelConfigSurface scope={scope} appId="io.github.nimiplatform.opencut" capabilityContracts={['audio.transcribe']} language={language} contentLayer="dialog" />}
    </OverlayShell>
    <div className="opencut-workspace"><HashRouter><Routes>
      <Route path="/projects" element={<Projects />} />
      <Route path="/editor/:project_id" element={<Editor />} />
      <Route path="/" element={<Navigate replace to="/projects" />} />
    </Routes></HashRouter></div>
    <Toaster richColors />
  </>;
}

function EditorTheme({ children }: { children: ReactNode }) {
  const { resolvedTheme } = useTheme();
  return <NimiThemeProvider accentPack="nimi-accent" scheme={resolvedTheme === "light" ? "light" : "dark"}>{children}</NimiThemeProvider>;
}

export function mountEditor(session: NimiAppSession, carrier: Carrier) {
  const root = createRoot(document.getElementById('root')!);
  root.render(<ThemeProvider attribute="data-theme" defaultTheme="dark">
    <EditorTheme><TooltipProvider><NimiAppSessionProvider session={session}>
      <div className="opencut-window">
        {carrier === 'desktop' && <NimiAppChrome metadata={{ name: 'OpenCut', license: app.license, version: app.version }} locale={language} />}
        {carrier === 'web'
          ? <NimiAppAccessGate language={language} title="OpenCut" retainWebView webApp={{}}>{() => <EditorWorkspace />}</NimiAppAccessGate>
          : <NimiAppAccessGate language={language} title="OpenCut" requireRuntime={false}><EditorWorkspace /><NimiConnectionDock language={language} /></NimiAppAccessGate>}
      </div>
    </NimiAppSessionProvider></TooltipProvider></EditorTheme>
  </ThemeProvider>);
  void session.start();
  return () => { session.dispose(); root.unmount(); };
}
