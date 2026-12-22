import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { Toaster } from 'sonner';
import type { NimiAppSessionSnapshot } from '@nimiplatform/app-shell';
import { EditorCore } from '@/core';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ensureGuestEntryProject } from '@/nimi/guest-sample';
import { NimiShellProvider, OpenCutThemeProvider } from '@/nimi/shell-context';
import {
  OpenCutWorkspaceGate,
  readStoredActiveGuestEdit,
  resolveAuthorizedScope,
  resolveWorkspaceTarget,
  syncEditorWorkspaceScope,
  syncEditorWorkspaceTarget,
  teardownActiveEditorCore,
} from '@/nimi/workspace-scope';
import { storageService } from '@/services/storage/service';
import Projects from '@/app/projects/page';
import Editor from '@/app/editor/[project_id]/page';
import '@/app/globals.css';

export {
  resolveAuthorizedScope,
  resolveWorkspaceTarget,
  syncEditorWorkspaceScope,
  syncEditorWorkspaceTarget,
  teardownActiveEditorCore,
};

function GuestWorkspaceEntry() {
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    const storedGuestEditId = readStoredActiveGuestEdit();
    const resolveEntryProject = storedGuestEditId
      ? storageService
          .loadProject({ id: storedGuestEditId })
          .then((found) => (found ? storedGuestEditId : ensureGuestEntryProject()))
          .catch(() => ensureGuestEntryProject())
      : ensureGuestEntryProject();
    void resolveEntryProject
      .then((projectId) => {
        if (cancelled) return;
        navigate(projectId ? `/editor/${projectId}` : '/projects', { replace: true });
      })
      .catch((error) => {
        console.error('Failed to prepare guest sample project:', error);
        if (!cancelled) {
          navigate('/projects', { replace: true });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [navigate]);

  return (
    <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground" role="status">
      Opening sample project…
    </div>
  );
}

function EditorWorkspace({ isGuest }: { isGuest: boolean }) {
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
              <Route
                path="/"
                element={isGuest ? <GuestWorkspaceEntry /> : <Navigate replace to="/projects" />}
              />
            </Routes>
          </HashRouter>
        </TooltipProvider>
      </div>
      <Toaster richColors />
    </>
  );
}

function WaitingForSession({
  snapshot,
  revoked,
}: {
  snapshot: NimiAppSessionSnapshot;
  revoked: boolean;
}) {
  const message = revoked
    ? 'Your Nimi session is paused or signed out.'
    : snapshot.identity.status === 'signed-out'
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
        renderWorkspace={(workspaceKey, { isGuest }) => (
          <EditorWorkspace key={workspaceKey} isGuest={isGuest} />
        )}
        renderWaiting={(snapshot, { revoked }) => (
          <WaitingForSession snapshot={snapshot} revoked={revoked} />
        )}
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
