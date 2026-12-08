import type { ReactNode } from "react";
import type {
	NimiAppScope,
	NimiAppSessionSnapshot,
} from "@nimiplatform/app-shell";
import { EditorCore } from "@/core";
import { storageService } from "@/services/storage/service";
import { useNimiShellState } from "@/nimi/shell-context";

const scopeWorkspaceIds = new WeakMap<NimiAppScope, number>();
let nextScopeWorkspaceId = 1;

export function getScopeWorkspaceKey(scope: NimiAppScope): string {
	let id = scopeWorkspaceIds.get(scope);
	if (id === undefined) {
		id = nextScopeWorkspaceId++;
		scopeWorkspaceIds.set(scope, id);
	}
	return `${scope.viewKey}:${id}`;
}

export function teardownActiveEditorCore(expected?: EditorCore | null): void {
	const existing = EditorCore.peekInstance();
	if (!existing) return;
	if (expected && existing !== expected) return;
	existing.playback.pause();
	existing.save.stop();
	existing.project.closeProject();
	EditorCore.reset();
}

export function resolveAuthorizedScope(
	snapshot: NimiAppSessionSnapshot,
	scope: NimiAppScope | null,
): NimiAppScope | null {
	if (snapshot.identity.status !== "signed-in") return null;
	if (snapshot.identity.signal.aborted) return null;
	if (!scope || scope.signal.aborted) return null;
	return scope;
}

export function syncEditorWorkspaceScope(nextScope: NimiAppScope | null): void {
	const normalized =
		nextScope && !nextScope.signal.aborted ? nextScope : null;
	if (storageService.getNimiScope() === normalized) {
		return;
	}
	// Synchronously pause playback, stop autosave, close the active project, and
	// reset the EditorCore singleton BEFORE binding the next storage scope so a
	// newly rendered workspace never reads the prior account's singleton.
	teardownActiveEditorCore();
	storageService.setNimiScope(normalized);
}

export function OpenCutWorkspaceGate({
	renderWorkspace,
	renderWaiting,
}: {
	renderWorkspace: (workspaceKey: string, scope: NimiAppScope) => ReactNode;
	renderWaiting: (snapshot: NimiAppSessionSnapshot) => ReactNode;
}) {
	const { snapshot, scope } = useNimiShellState();
	const activeScope = resolveAuthorizedScope(snapshot, scope);
	syncEditorWorkspaceScope(activeScope);

	if (!activeScope) {
		return <>{renderWaiting(snapshot)}</>;
	}
	return <>{renderWorkspace(getScopeWorkspaceKey(activeScope), activeScope)}</>;
}
