import {
	createContext,
	useCallback,
	useContext,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type ReactNode,
} from "react";
import { toast } from "sonner";
import type {
	NimiAppScope,
	NimiAppSessionSnapshot,
} from "@nimiplatform/app-shell";
import { EditorCore } from "@/core";
import {
	copyGuestProjectToNimiScope,
	type CopyGuestProjectResult,
} from "@/nimi/guest-project-transfer";
import { useNimiShellState } from "@/nimi/shell-context";
import { storageService } from "@/services/storage/service";

export const GUEST_WORKSPACE_KEY = "guest:local";
export const GUEST_SAMPLE_PROJECT_ID = "opencut-guest-sample";
const GUEST_EDIT_CONTINUITY_KEY = "opencut:active-guest-edit:v1";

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

export interface SaveGuestProjectCopyResult extends CopyGuestProjectResult {
	readonly editedDuringCopy: boolean;
}

export interface OpenCutWorkspaceContextValue {
	readonly isGuestWorkspace: boolean;
	readonly connectedScope: NimiAppScope | null;
	readonly canTransferOrSwitchToPersonal: boolean;
	readonly isCopyingToPersonal: boolean;
	readonly openPersonalWorkspace: (options?: {
		projectId?: string;
	}) => Promise<boolean>;
	readonly saveGuestProjectCopyToPersonal: (options?: {
		projectId?: string;
	}) => Promise<SaveGuestProjectCopyResult | null>;
}

const DEFAULT_WORKSPACE_CONTEXT: OpenCutWorkspaceContextValue = {
	isGuestWorkspace: false,
	connectedScope: null,
	canTransferOrSwitchToPersonal: false,
	isCopyingToPersonal: false,
	openPersonalWorkspace: async () => false,
	saveGuestProjectCopyToPersonal: async () => null,
};

const OpenCutWorkspaceContext = createContext<OpenCutWorkspaceContextValue>(
	DEFAULT_WORKSPACE_CONTEXT,
);

export function useOpenCutWorkspace(): OpenCutWorkspaceContextValue {
	return useContext(OpenCutWorkspaceContext);
}

interface LiveShellState {
	readonly snapshot: NimiAppSessionSnapshot;
	readonly scope: NimiAppScope | null;
	readonly revoked: boolean;
}

const scopeWorkspaceIds = new WeakMap<NimiAppScope, number>();
let nextScopeWorkspaceId = 1;
let mountedViewKey: string | null = null;
let retainedGuestWorkspace = false;
let pendingPersonalSwitch = false;
let pendingPersonalHash: string | null = null;
let latestShellState: LiveShellState | null = null;
let workspaceControllerRevision = 0;
const workspaceControllerListeners = new Set<() => void>();

function subscribeWorkspaceController(listener: () => void): () => void {
	workspaceControllerListeners.add(listener);
	return () => {
		workspaceControllerListeners.delete(listener);
	};
}

function getWorkspaceControllerRevision(): number {
	return workspaceControllerRevision;
}

function emitWorkspaceControllerChange(): void {
	workspaceControllerRevision += 1;
	for (const listener of workspaceControllerListeners) {
		listener();
	}
}

export function getHashEditorProjectId(): string | null {
	if (typeof window === "undefined") return null;
	const hash = window.location?.hash ?? "";
	if (!hash.startsWith("#/editor/")) return null;
	const rest = hash.slice("#/editor/".length).split(/[?#]/, 1)[0] ?? "";
	if (!rest) return null;
	try {
		return decodeURIComponent(rest);
	} catch {
		return rest;
	}
}

export function rememberActiveGuestEdit(projectId: string): void {
	if (typeof window === "undefined" || !projectId) return;
	try {
		window.sessionStorage.setItem(GUEST_EDIT_CONTINUITY_KEY, projectId);
	} catch {
		// Ignore sessionStorage restrictions.
	}
}

export function clearActiveGuestEdit(expectedProjectId?: string): void {
	if (typeof window === "undefined") return;
	try {
		if (expectedProjectId !== undefined) {
			const current = window.sessionStorage.getItem(GUEST_EDIT_CONTINUITY_KEY);
			if (current !== expectedProjectId) return;
		}
		window.sessionStorage.removeItem(GUEST_EDIT_CONTINUITY_KEY);
	} catch {
		// Ignore sessionStorage restrictions.
	}
}

export function readStoredActiveGuestEdit(): string | null {
	if (typeof window === "undefined") return null;
	try {
		const value = window.sessionStorage.getItem(GUEST_EDIT_CONTINUITY_KEY);
		return value && value.trim() ? value : null;
	} catch {
		return null;
	}
}

export function hasActiveGuestEditSession(
	currentViewKey: string | null = mountedViewKey,
): boolean {
	if (currentViewKey === GUEST_WORKSPACE_KEY) {
		if (retainedGuestWorkspace) return true;
		if (EditorCore.peekInstance()?.project.getActiveOrNull() !== null) {
			return true;
		}
		if (getHashEditorProjectId() !== null) {
			return true;
		}
		return false;
	}

	if (currentViewKey === null) {
		const storedProjectId = readStoredActiveGuestEdit();
		if (!storedProjectId) return false;
		const hashProjectId = getHashEditorProjectId();
		if (hashProjectId !== null) {
			return hashProjectId === storedProjectId;
		}
		if (typeof window !== "undefined") {
			const hash = window.location?.hash ?? "";
			if (hash === "" || hash === "#" || hash === "#/") {
				return true;
			}
		}
		return false;
	}

	return false;
}

export function requestPersonalWorkspaceSwitch({
	projectId,
}: {
	projectId?: string;
} = {}): void {
	retainedGuestWorkspace = false;
	pendingPersonalSwitch = true;
	pendingPersonalHash = projectId
		? `#/editor/${encodeURIComponent(projectId)}`
		: "#/projects";
	clearActiveGuestEdit();
	emitWorkspaceControllerChange();
}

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
	if (snapshot.identity.status !== "signed-in" || snapshot.pendingRevocation) {
		return null;
	}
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
	hasActiveGuestEdit,
	preferPersonalWorkspace = pendingPersonalSwitch,
}: {
	snapshot: NimiAppSessionSnapshot;
	scope: NimiAppScope | null;
	revoked?: boolean;
	allowGuest?: boolean;
	currentViewKey?: string | null;
	hasActiveGuestEdit?: boolean;
	preferPersonalWorkspace?: boolean;
}): OpenCutWorkspaceTarget {
	const isInGuestWorkspace = currentViewKey === GUEST_WORKSPACE_KEY;

	// Revocation always locks cold starts and authenticated personal workspaces
	// immediately, while preserving an already-mounted local guest workspace
	// (which holds zero personal Nimi data).
	if (revoked || snapshot.pendingRevocation) {
		if (allowGuest && isInGuestWorkspace) {
			return { kind: "guest", viewKey: GUEST_WORKSPACE_KEY };
		}
		return { kind: "waiting" };
	}

	const activeScope = resolveAuthorizedScope(snapshot, scope);
	const webKey =
		snapshot.identity.status === "signed-in" &&
		!snapshot.identity.signal.aborted &&
		!snapshot.pendingRevocation
			? snapshot.webView?.viewKey ?? null
			: null;

	// Never flash guest on cold start while initial session status is checking,
	// but keep an already-mounted guest workspace alive across background rechecks.
	if (snapshot.identity.status === "checking") {
		if (allowGuest && isInGuestWorkspace) {
			return { kind: "guest", viewKey: GUEST_WORKSPACE_KEY };
		}
		return { kind: "waiting" };
	}

	// Decouple using Nimi AI from transferring project storage ownership:
	// while actively editing a guest project, stay in guest storage unless the
	// user explicitly switches to their personal workspace with an active scope.
	const switchingToPersonal = preferPersonalWorkspace && activeScope !== null;
	const keepGuestForEdit =
		allowGuest &&
		!switchingToPersonal &&
		(hasActiveGuestEdit ?? hasActiveGuestEditSession(currentViewKey));

	if (keepGuestForEdit) {
		return { kind: "guest", viewKey: GUEST_WORKSPACE_KEY };
	}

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

	// Wait while connecting a signed-in personal workspace.
	if (snapshot.identity.status === "signed-in") {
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

function replaceLocationHash(nextHash: string): void {
	if (typeof window === "undefined") return;
	try {
		window.history.replaceState(
			null,
			"",
			`${window.location.pathname}${window.location.search}${nextHash}`,
		);
	} catch {
		window.location.hash = nextHash;
	}
}

function clearStaleEditorHashOnWorkspaceSwitch(): void {
	if (typeof window === "undefined") return;
	const hash = window.location?.hash;
	if (!hash || !hash.startsWith("#/editor/")) return;
	replaceLocationHash("#/");
}

function applyHashOnWorkspaceSwitch(nextTarget: OpenCutWorkspaceTarget): void {
	const desiredPersonalHash =
		nextTarget.kind === "authenticated" ? pendingPersonalHash : null;
	pendingPersonalHash = null;
	if (desiredPersonalHash) {
		replaceLocationHash(desiredPersonalHash);
		return;
	}
	clearStaleEditorHashOnWorkspaceSwitch();
}

export function syncEditorWorkspaceTarget(
	target: OpenCutWorkspaceTarget,
	options?: {
		readonly isSignedIn?: boolean;
		readonly revoked?: boolean;
	},
): void {
	const nextViewKey = target.kind === "waiting" ? null : target.viewKey;
	if (nextViewKey !== mountedViewKey) {
		const previousViewKey = mountedViewKey;
		// Dispose the previous project before the next view can read the singleton.
		teardownActiveEditorCore();
		mountedViewKey = nextViewKey;
		if (previousViewKey !== null) {
			applyHashOnWorkspaceSwitch(target);
		} else {
			pendingPersonalHash = null;
		}
	}

	const previousScope = storageService.getNimiScope();
	if (target.kind === "guest") {
		pendingPersonalSwitch = false;
		pendingPersonalHash = null;
		if (options?.isSignedIn && !options?.revoked) {
			retainedGuestWorkspace = true;
		} else if (options?.isSignedIn === false || options?.revoked) {
			retainedGuestWorkspace = false;
		}
		previousScope?.signal.removeEventListener("abort", suspendEditorStorage);
		storageService.setGuestMode(true);
		EditorCore.peekInstance()?.save.setStorageAvailable(true);
		return;
	}

	retainedGuestWorkspace = false;
	pendingPersonalSwitch = false;
	if (target.kind === "waiting") {
		pendingPersonalHash = null;
		if (options?.revoked) {
			clearActiveGuestEdit();
		}
	} else {
		clearActiveGuestEdit();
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
	latestShellState = null;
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
	useSyncExternalStore(
		subscribeWorkspaceController,
		getWorkspaceControllerRevision,
		getWorkspaceControllerRevision,
	);
	const { shell, snapshot, scope, revoked = false } = useNimiShellState();
	const effectiveRevoked = revoked || snapshot.pendingRevocation;
	const guestAllowed =
		allowGuest ?? shell?.bootstrap.accessMode !== "auth-required";
	const connectedScope = effectiveRevoked
		? null
		: resolveAuthorizedScope(snapshot, scope);

	latestShellState = {
		snapshot,
		scope,
		revoked: effectiveRevoked,
	};

	const [isCopyingToPersonal, setIsCopyingToPersonal] = useState(false);
	const isCopyingRef = useRef(false);
	const isSwitchingRef = useRef(false);

	const target = resolveWorkspaceTarget({
		snapshot,
		scope,
		revoked: effectiveRevoked,
		allowGuest: guestAllowed,
	});
	syncEditorWorkspaceTarget(target, {
		isSignedIn:
			snapshot.identity.status === "signed-in" &&
			!snapshot.identity.signal.aborted,
		revoked: effectiveRevoked,
	});

	const openPersonalWorkspace = useCallback(
		async (options?: { projectId?: string }): Promise<boolean> => {
			if (isCopyingRef.current || isSwitchingRef.current) return false;
			if (!storageService.isGuestMode()) return false;
			const current = latestShellState;
			if (!current || current.revoked) return false;
			const initialScope = resolveAuthorizedScope(
				current.snapshot,
				current.scope,
			);
			if (!initialScope) return false;
			const initialIdentityViewKey =
				current.snapshot.identity.status === "signed-in"
					? current.snapshot.identity.viewKey
					: null;

			isSwitchingRef.current = true;
			try {
				const editor = EditorCore.peekInstance();
				if (
					editor &&
					storageService.isGuestMode() &&
					editor.project.getActiveOrNull() &&
					editor.save.getIsDirty()
				) {
					let flushThrew = false;
					try {
						await editor.save.flush();
					} catch (error) {
						flushThrew = true;
						console.error(
							"Failed to flush local guest draft before opening My Projects:",
							error,
						);
					}
					if (flushThrew || editor.save.getIsDirty()) {
						toast.error("Could not save your local edits", {
							description:
								"Your local editor stayed open so nothing was lost. Please try again.",
						});
						return false;
					}
				}

				const afterFlush = latestShellState;
				const activeScope =
					!afterFlush || afterFlush.revoked
						? null
						: resolveAuthorizedScope(afterFlush.snapshot, afterFlush.scope);
				const afterFlushIdentityViewKey =
					afterFlush && afterFlush.snapshot.identity.status === "signed-in"
						? afterFlush.snapshot.identity.viewKey
						: null;
				if (
					!activeScope ||
					!storageService.isGuestMode() ||
					(options?.projectId !== undefined &&
						afterFlushIdentityViewKey !== initialIdentityViewKey)
				) {
					toast.error("Unable to open My Projects", {
						description: "Reconnect to Nimi and try again.",
					});
					return false;
				}

				requestPersonalWorkspaceSwitch({ projectId: options?.projectId });
				return true;
			} finally {
				isSwitchingRef.current = false;
			}
		},
		[],
	);

	const saveGuestProjectCopyToPersonal = useCallback(
		async (options?: {
			projectId?: string;
		}): Promise<SaveGuestProjectCopyResult | null> => {
			if (isCopyingRef.current || isSwitchingRef.current) return null;
			if (!storageService.isGuestMode()) return null;
			const current = latestShellState;
			const liveScope =
				!current || current.revoked
					? null
					: resolveAuthorizedScope(current.snapshot, current.scope);
			if (!liveScope || !current) {
				toast.error("Connect to Nimi first", {
					description:
						"Sign in and connect to Nimi before saving a copy to My Projects.",
				});
				return null;
			}
			const sourceIdentityViewKey =
				current.snapshot.identity.status === "signed-in"
					? current.snapshot.identity.viewKey
					: null;

			const editor = EditorCore.peekInstance();
			const activeProjectId =
				editor?.project.getActiveOrNull()?.metadata.id ?? null;
			const sourceProjectId = options?.projectId ?? activeProjectId;
			if (!sourceProjectId) {
				return null;
			}

			const isCopyingActiveProject =
				editor !== null && activeProjectId === sourceProjectId;
			let mutatedDuringCopy = false;
			const initialDirtyRevision = isCopyingActiveProject
				? editor.save.getDirtyRevision()
				: 0;
			const unsubscribers: Array<() => void> = [];
			if (isCopyingActiveProject) {
				const markEdited = () => {
					mutatedDuringCopy = true;
				};
				unsubscribers.push(
					editor.scenes.subscribe(markEdited),
					editor.timeline.subscribe(markEdited),
					editor.media.subscribe(markEdited),
				);
			}

			let result: SaveGuestProjectCopyResult | null = null;
			let canOpenCopyNow = false;
			isCopyingRef.current = true;
			setIsCopyingToPersonal(true);
			try {
				const copied = await copyGuestProjectToNimiScope({
					scope: liveScope,
					projectId: sourceProjectId,
					editor,
				});

				const editedDuringCopy =
					isCopyingActiveProject &&
					(mutatedDuringCopy ||
						editor.save.getDirtyRevision() !== initialDirtyRevision);

				const afterCopy = latestShellState;
				const verifiedScope =
					!afterCopy || afterCopy.revoked
						? null
						: resolveAuthorizedScope(afterCopy.snapshot, afterCopy.scope);
				const afterCopyIdentityViewKey =
					afterCopy && afterCopy.snapshot.identity.status === "signed-in"
						? afterCopy.snapshot.identity.viewKey
						: null;
				canOpenCopyNow =
					Boolean(verifiedScope) &&
					verifiedScope === liveScope &&
					sourceIdentityViewKey !== null &&
					afterCopyIdentityViewKey === sourceIdentityViewKey &&
					storageService.isGuestMode();

				result = {
					...copied,
					editedDuringCopy,
				};
			} catch (error) {
				toast.error("Failed to save copy to My Projects", {
					description:
						error instanceof Error
							? error.message
							: "Your local draft was kept intact.",
				});
				return null;
			} finally {
				for (const unsubscribe of unsubscribers) {
					unsubscribe();
				}
				isCopyingRef.current = false;
				setIsCopyingToPersonal(false);
			}

			const savedCopy = result;
			toast.success("Saved copy to My Projects", {
				description: savedCopy.editedDuringCopy
					? `"${savedCopy.projectName}" was copied to My Projects. You made new edits while copying, so your local draft stayed open.`
					: `"${savedCopy.projectName}" was saved to My Projects. Your local draft stayed open on this device.`,
				...(canOpenCopyNow
					? {
							action: {
								label: "Open in My Projects",
								onClick: () => {
									const latest = latestShellState;
									const currentIdentityViewKey =
										latest &&
										!latest.revoked &&
										latest.snapshot.identity.status === "signed-in" &&
										!latest.snapshot.identity.signal.aborted
											? latest.snapshot.identity.viewKey
											: null;
									if (
										sourceIdentityViewKey === null ||
										currentIdentityViewKey !== sourceIdentityViewKey
									) {
										toast.error("Signed-in account changed", {
											description:
												"This copy was saved under a different Nimi account. Your local draft stayed open.",
										});
										return;
									}
									void openPersonalWorkspace({
										projectId: savedCopy.projectId,
									});
								},
							},
						}
					: {}),
			});
			return savedCopy;
		},
		[openPersonalWorkspace],
	);

	const isGuestWorkspace = target.kind === "guest";
	const workspaceContextValue = useMemo<OpenCutWorkspaceContextValue>(
		() => ({
			isGuestWorkspace,
			connectedScope,
			canTransferOrSwitchToPersonal:
				isGuestWorkspace && connectedScope !== null,
			isCopyingToPersonal,
			openPersonalWorkspace,
			saveGuestProjectCopyToPersonal,
		}),
		[
			isGuestWorkspace,
			connectedScope,
			isCopyingToPersonal,
			openPersonalWorkspace,
			saveGuestProjectCopyToPersonal,
		],
	);

	if (target.kind === "waiting") {
		return (
			<>
				{renderWaiting(snapshot, {
					revoked: effectiveRevoked,
				})}
			</>
		);
	}
	return (
		<OpenCutWorkspaceContext.Provider value={workspaceContextValue}>
			{renderWorkspace(target.viewKey, { isGuest: isGuestWorkspace })}
		</OpenCutWorkspaceContext.Provider>
	);
}
