import type { ReactNode } from "react";
import type {
	NimiAppScope,
	NimiAppSessionSnapshot,
} from "@nimiplatform/app-shell";
import { EditorCore } from "@/core";
import { storageService } from "@/services/storage/service";
import { useNimiShellState } from "@/nimi/shell-context";

export const GUEST_WORKSPACE_KEY = "guest:local";
export const GUEST_SAMPLE_PROJECT_ID = "opencut-guest-sample";

export function isGuestProjectId(projectId: string): boolean {
	return projectId.startsWith("opencut-guest-");
}

export type OpenCutWorkspaceTarget =
	| {
			readonly kind: "authenticated";
			readonly viewKey: string;
			readonly scope: NimiAppScope | null;
	  }
	| {
			readonly kind: "guest";
			readonly viewKey: typeof GUEST_WORKSPACE_KEY;
	  }
	| {
			readonly kind: "waiting";
	  };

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

export function resolveWorkspaceTarget({
	snapshot,
	scope,
	revoked = false,
	allowGuest = true,
	currentViewKey = mountedViewKey,
}: {
	snapshot: NimiAppSessionSnapshot;
	scope: NimiAppScope | null;
	revoked?: boolean;
	allowGuest?: boolean;
	currentViewKey?: string | null;
}): OpenCutWorkspaceTarget {
	if (revoked || snapshot.pendingRevocation) {
		return { kind: "waiting" };
	}

	const activeScope = resolveAuthorizedScope(snapshot, scope);
	const webKey =
		snapshot.identity.status === "signed-in" &&
		!snapshot.identity.signal.aborted &&
		!snapshot.pendingRevocation
			? snapshot.webView?.viewKey ?? null
			: null;

	if (activeScope) {
		return {
			kind: "authenticated",
			viewKey: webKey ?? getScopeWorkspaceKey(activeScope),
			scope: activeScope,
		};
	}

	// A retained Web view owns the timeline across transient disconnects.
	if (webKey && webKey === currentViewKey) {
		return {
			kind: "authenticated",
			viewKey: webKey,
			scope: null,
		};
	}

	// Wait while checking session state or connecting a signed-in personal workspace.
	if (
		snapshot.identity.status === "checking" ||
		snapshot.identity.status === "signed-in"
	) {
		return { kind: "waiting" };
	}

	if (
		allowGuest &&
		(snapshot.identity.status === "signed-out" ||
			snapshot.identity.status === "unavailable")
	) {
		return { kind: "guest", viewKey: GUEST_WORKSPACE_KEY };
	}

	return { kind: "waiting" };
}

function suspendEditorStorage() {
	// Abort precedes the shell's React update. A pending write may settle in between.
	EditorCore.peekInstance()?.save.setStorageAvailable(false);
}

function clearStaleEditorHashOnWorkspaceSwitch(): void {
	if (typeof window === "undefined") return;
	const hash = window.location?.hash;
	if (!hash || !hash.startsWith("#/editor/")) return;
	try {
		window.history.replaceState(
			null,
			"",
			`${window.location.pathname}${window.location.search}#/`,
		);
	} catch {
		window.location.hash = "#/";
	}
}

export function syncEditorWorkspaceTarget(target: OpenCutWorkspaceTarget): void {
	const nextViewKey = target.kind === "waiting" ? null : target.viewKey;
	if (nextViewKey !== mountedViewKey) {
		const previousViewKey = mountedViewKey;
		// Dispose the previous project before the next view can read the singleton.
		teardownActiveEditorCore();
		mountedViewKey = nextViewKey;
		if (previousViewKey !== null) {
			clearStaleEditorHashOnWorkspaceSwitch();
		}
	}

	const previousScope = storageService.getNimiScope();
	if (target.kind === "guest") {
		previousScope?.signal.removeEventListener("abort", suspendEditorStorage);
		storageService.setGuestMode(true);
		EditorCore.peekInstance()?.save.setStorageAvailable(true);
		return;
	}

	const nextScope = target.kind === "authenticated" ? target.scope : null;
	if (previousScope !== nextScope || storageService.isGuestMode()) {
		previousScope?.signal.removeEventListener("abort", suspendEditorStorage);
		nextScope?.signal.addEventListener("abort", suspendEditorStorage, {
			once: true,
		});
		storageService.setNimiScope(nextScope);
	}
	EditorCore.peekInstance()?.save.setStorageAvailable(Boolean(nextScope));
}

export function syncEditorWorkspaceScope(
	scope: NimiAppScope | null,
	viewKey: string | null = scope && getScopeWorkspaceKey(scope),
): void {
	if (scope) {
		syncEditorWorkspaceTarget({
			kind: "authenticated",
			viewKey: viewKey ?? getScopeWorkspaceKey(scope),
			scope,
		});
		return;
	}
	if (viewKey === GUEST_WORKSPACE_KEY) {
		syncEditorWorkspaceTarget({ kind: "guest", viewKey: GUEST_WORKSPACE_KEY });
		return;
	}
	if (viewKey) {
		syncEditorWorkspaceTarget({
			kind: "authenticated",
			viewKey,
			scope: null,
		});
		return;
	}
	syncEditorWorkspaceTarget({ kind: "waiting" });
}

export function OpenCutWorkspaceGate({
	renderWorkspace,
	renderWaiting,
	allowGuest,
}: {
	renderWorkspace: (
		workspaceKey: string,
		context: { isGuest: boolean },
	) => ReactNode;
	renderWaiting: (
		snapshot: NimiAppSessionSnapshot,
		context: { revoked: boolean },
	) => ReactNode;
	allowGuest?: boolean;
}) {
	const { shell, snapshot, scope, revoked = false } = useNimiShellState();
	const guestAllowed =
		allowGuest ?? shell?.bootstrap.accessMode !== "auth-required";
	const target = resolveWorkspaceTarget({
		snapshot,
		scope,
		revoked,
		allowGuest: guestAllowed,
	});
	syncEditorWorkspaceTarget(target);
	if (target.kind === "waiting") {
		return (
			<>
				{renderWaiting(snapshot, {
					revoked: revoked || snapshot.pendingRevocation,
				})}
			</>
		);
	}
	return (
		<>
			{renderWorkspace(target.viewKey, { isGuest: target.kind === "guest" })}
		</>
	);
}
