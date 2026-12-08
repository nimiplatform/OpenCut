import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Toaster } from 'sonner';
import type { NimiAppSessionSnapshot } from '@nimiplatform/app-shell';
import { EditorCore } from '@/core';
import { TooltipProvider } from '@/components/ui/tooltip';
import { NimiShellProvider, OpenCutThemeProvider, useNimiShellState } from '@/nimi/shell-context';
import {
  OpenCutWorkspaceGate,
  resolveAuthorizedScope,
  syncEditorWorkspaceScope,
  teardownActiveEditorCore,
} from '@/nimi/workspace-scope';
import { OpenCaptionModelSettings } from '@/subtitles/model-settings';
import Projects from '@/app/projects/page';
import Editor from '@/app/editor/[project_id]/page';
import iconUrl from '../assets/app-icon.png';
import '@/app/globals.css';

export { resolveAuthorizedScope, syncEditorWorkspaceScope, teardownActiveEditorCore };

function WorkspaceChrome({ showModelPill }: { showModelPill: boolean }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
      <span className="flex items-center gap-2 text-sm font-semibold">
        <img src={iconUrl} width="22" height="22" alt="" />
        OpenCut
      </span>
      <div className="flex items-center gap-2">
        {showModelPill ? <nimi-model-pill slot-id="transcribe" /> : null}
        <nimi-status-pill variant="compact" align="end" />
      </div>
    </div>
  );
}

function EditorWorkspace() {
  const { openModelDrawer } = useNimiShellState();
  const openSettings = () => openModelDrawer('transcribe');

  useEffect(() => {
    const editor = EditorCore.getInstance();
    return () => {
      // Only reset if this workspace still owns the live EditorCore singleton;
      // scope transitions reset synchronously before the next workspace mounts.
      teardownActiveEditorCore(editor);
    };
  }, []);

  return (
    <OpenCaptionModelSettings.Provider value={openSettings}>
      <WorkspaceChrome showModelPill />
      <div className="opencut-workspace">
        <TooltipProvider>
          <HashRouter>
            <Routes>
              <Route path="/projects" element={<Projects />} />
              <Route path="/editor/:project_id" element={<Editor />} />
              <Route path="/" element={<Navigate replace to="/projects" />} />
            </Routes>
          </HashRouter>
        </TooltipProvider>
      </div>
      <Toaster richColors />
    </OpenCaptionModelSettings.Provider>
  );
}

function WaitingForSession({ snapshot }: { snapshot: NimiAppSessionSnapshot }) {
  const message = snapshot.identity.status === 'signed-out'
    ? 'Sign in with Nimi to open your projects.'
    : snapshot.identity.status === 'unavailable'
      ? 'Nimi authentication is currently unavailable.'
      : 'Connecting to Nimi Runtime…';

  return (
    <>
      <WorkspaceChrome showModelPill={false} />
      <div
        className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground"
        role="status"
        aria-live="polite"
      >
        {message}
      </div>
    </>
  );
}

export function OpenCutApp() {
  return (
    <div className="opencut-window">
      <OpenCutWorkspaceGate
        renderWorkspace={(workspaceKey) => <EditorWorkspace key={workspaceKey} />}
        renderWaiting={(snapshot) => <WaitingForSession snapshot={snapshot} />}
      />
    </div>
  );
}

export function mountEditor() {
  const root = createRoot(document.getElementById('root')!);
  root.render(
    <OpenCutThemeProvider>
      <NimiShellProvider>
        <OpenCutApp />
      </NimiShellProvider>
    </OpenCutThemeProvider>,
  );
  return () => {
    root.unmount();
    syncEditorWorkspaceScope(null);
  };
}
