import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Toaster } from 'sonner';
import { EditorCore } from '@/core';
import { storageService } from '@/services/storage/service';
import { NimiShellProvider, OpenCutThemeProvider, useNimiShellState } from '@/nimi/shell-context';
import { OpenCaptionModelSettings } from '@/subtitles/model-settings';
import Projects from '@/app/projects/page';
import Editor from '@/app/editor/[project_id]/page';
import iconUrl from '../assets/app-icon.png';
import '@/app/globals.css';

function EditorWorkspace() {
  const { scope, openModelDrawer } = useNimiShellState();
  const openSettings = () => openModelDrawer('transcribe');

  useEffect(() => {
    const editor = EditorCore.getInstance();
    const mountedAccountScope = storageService.getAccountScope();
    return () => {
      editor.playback.pause();
      editor.save.stop();
      EditorCore.reset();
      if (
        storageService.getAccountScope() === mountedAccountScope
        && editor.project.getActiveOrNull()
        && editor.save.getIsDirty()
      ) {
        void editor.save.flush().finally(() => editor.project.closeProject());
      } else {
        editor.project.closeProject();
      }
    };
  }, []);

  return (
    <OpenCaptionModelSettings.Provider value={scope ? openSettings : null}>
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <img src={iconUrl} width="22" height="22" alt="" />
          OpenCut
        </span>
        <div className="flex items-center gap-2">
          <nimi-model-pill slot-id="transcribe" />
          <nimi-status-pill variant="compact" align="end" />
        </div>
      </div>
      <div className="opencut-workspace">
        <HashRouter>
          <Routes>
            <Route path="/projects" element={<Projects />} />
            <Route path="/editor/:project_id" element={<Editor />} />
            <Route path="/" element={<Navigate replace to="/projects" />} />
          </Routes>
        </HashRouter>
      </div>
      <Toaster richColors />
    </OpenCaptionModelSettings.Provider>
  );
}

function OpenCutApp() {
  const { viewKey, accountId } = useNimiShellState();
  storageService.setAccountScope(accountId);
  const workspaceKey = accountId ? `${accountId}:${viewKey}` : viewKey;
  return (
    <div className="opencut-window">
      <EditorWorkspace key={workspaceKey} />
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
  };
}
