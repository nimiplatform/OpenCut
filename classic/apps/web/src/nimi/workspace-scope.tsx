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
let mountedViewKey: string | null = null;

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
	if (snapshot.identity.status !== "signed-in" || snapshot.pendingRevocation) return null;
	if (snapshot.identity.signal.aborted) return null;
	if (!scope || scope.signal.aborted) return null;
	return scope;
}

function suspendEditorStorage() {
	// Abort precedes the shell's React update. A pending write may settle in between.
	EditorCore.peekInstance()?.save.setStorageAvailable(false);
}

export function syncEditorWorkspaceScope(
	scope: NimiAppScope | null,
	viewKey: string | null = scope && getScopeWorkspaceKey(scope),
): void {
	if (viewKey !== mountedViewKey) {
		// Dispose the previous project before the next view can read the singleton.
		teardownActiveEditorCore();
		mountedViewKey = viewKey;
	}
	const previous = storageService.getNimiScope();
	if (previous === scope) return;
	previous?.signal.removeEventListener("abort", suspendEditorStorage);
	scope?.signal.addEventListener("abort", suspendEditorStorage, { once: true });
	storageService.setNimiScope(scope);
	EditorCore.peekInstance()?.save.setStorageAvailable(Boolean(scope));
}

export function OpenCutWorkspaceGate({
	renderWorkspace,
	renderWaiting,
}: {
	renderWorkspace: (workspaceKey: string) => ReactNode;
	renderWaiting: (snapshot: NimiAppSessionSnapshot) => ReactNode;
}) {
	const { snapshot, scope } = useNimiShellState();
	const activeScope = resolveAuthorizedScope(snapshot, scope);
	const webKey = snapshot.identity.status === "signed-in" && !snapshot.identity.signal.aborted &&
		!snapshot.pendingRevocation ? snapshot.webView?.viewKey : null;
	// A retained Web view owns the timeline. A connection only owns its I/O.
	const viewKey = activeScope
		? webKey ?? getScopeWorkspaceKey(activeScope)
		: webKey && webKey === mountedViewKey ? webKey : null;
	syncEditorWorkspaceScope(activeScope, viewKey);
	return <>{viewKey ? renderWorkspace(viewKey) : renderWaiting(snapshot)}</>;
}
