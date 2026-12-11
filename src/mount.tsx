import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Toaster } from 'sonner';
import type { NimiAppSessionSnapshot } from '@nimiplatform/app-shell';
import { EditorCore } from '@/core';
import { TooltipProvider } from '@/components/ui/tooltip';
import { NimiShellProvider, OpenCutThemeProvider } from '@/nimi/shell-context';
import {
  OpenCutWorkspaceGate,
  resolveAuthorizedScope,
  syncEditorWorkspaceScope,
  teardownActiveEditorCore,
} from '@/nimi/workspace-scope';
import Projects from '@/app/projects/page';
import Editor from '@/app/editor/[project_id]/page';
import '@/app/globals.css';

export { resolveAuthorizedScope, syncEditorWorkspaceScope, teardownActiveEditorCore };

function EditorWorkspace() {
  useEffect(() => {
    const editor = EditorCore.getInstance();
    return () => {
      // Only reset if this workspace still owns the live EditorCore singleton;
      // scope transitions reset synchronously before the next workspace mounts.
      teardownActiveEditorCore(editor);
    };
  }, []);

  return (
    <>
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
    </>
  );
}

function WaitingForSession({ snapshot }: { snapshot: NimiAppSessionSnapshot }) {
  const message = snapshot.identity.status === 'signed-out'
    ? 'Sign in with Nimi to open your projects.'
    : snapshot.identity.status === 'unavailable'
      ? 'Nimi authentication is currently unavailable.'
      : 'Opening your projects…';

  return (
    <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground" role="status">
      {message}
    </div>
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
